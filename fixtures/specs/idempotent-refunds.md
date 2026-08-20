# Idempotent refunds for the payments gateway

Status: accepted · Owner: Payments · Reviewers: Platform, Checkout

## Problem

Refund creation is not idempotent. When a merchant's HTTP client retries a
`POST /v1/payments/:id/refund` — a socket timeout, a load balancer retry, an
impatient dashboard user double-clicking — the gateway creates a second refund
against the same payment. We have issued duplicate refunds to 41 merchants in
the last quarter, and each one is recovered by hand through a finance ticket.

The gateway already accepts an `Idempotency-Key` header on payment creation and
ignores it everywhere else. Refunds move money out, so this is the highest-value
place to close the gap.

## Goals

- A retried refund request with the same `Idempotency-Key` returns the original
  refund and its original HTTP status, and creates nothing new.
- A request that reuses a key with a *different* payload is rejected with
  `409 idempotency_key_reused`, not silently treated as a replay.
- Keys expire after 24 hours. After that the same key is a fresh request.
- No change to the response body of a first-time refund. Existing merchant
  integrations must not see a difference.

## Non-goals

- Idempotency for payouts, settlements or transfers. Refunds only.
- Cross-region key sharing. A key is scoped to the region that received it.
- Retrofitting keys onto requests already in flight at deploy time.

## The idempotency store

Keys live in a new `idempotency_keys` table, not in Redis: the record has to
survive a cache eviction or a duplicate refund gets through, and it has to be
written in the same transaction as the refund itself.

```
idempotency_keys
  key             text primary key   -- merchant-supplied, scoped by merchant_id
  merchant_id     text not null
  request_hash    text not null      -- sha256 of the canonical request body
  response_status smallint
  response_body   jsonb
  state           text not null      -- 'in_flight' | 'completed'
  created_at      timestamptz not null default now()
  expires_at      timestamptz not null
```

The `state` column is what makes concurrent retries safe. The first request
inserts the row as `in_flight` inside its own transaction; a concurrent retry
sees the existing row and returns `409 request_in_progress` rather than waiting,
because holding an HTTP connection open behind a lock is how we cause cascading
timeouts. The row moves to `completed` in the same transaction that commits the
refund, so a crash between the two leaves an `in_flight` row that the expiry
sweep reclaims.

A background sweep deletes rows past `expires_at`. It runs every ten minutes and
deletes in batches of 1000 so it never holds a long transaction.

## Request handling

The refund handler changes shape:

1. If no `Idempotency-Key` header is present, behave exactly as today. The header
   is optional and will stay optional — making it mandatory would break every
   existing integration.
2. Compute `request_hash` over the canonical request body: sorted keys, no
   whitespace, amount normalised to the minor unit.
3. Attempt to insert `(key, merchant_id, request_hash)` as `in_flight`.
   - Insert succeeds → this is a first-time request. Continue to the existing
     refund path, then store the status and body and mark the row `completed`.
   - Insert conflicts and the stored `request_hash` matches → this is a replay.
     Return the stored `response_status` and `response_body` verbatim.
   - Insert conflicts and the stored `request_hash` differs → return
     `409 idempotency_key_reused` with the key echoed back.
   - Insert conflicts and the row is still `in_flight` → return
     `409 request_in_progress`.

Key length is capped at 255 characters and keys are scoped per merchant, so two
merchants may use the same key string without colliding.

## Observability

We cannot ship this blind. The handler emits three counters:

- `refund.idempotency.replay` — a stored response was returned
- `refund.idempotency.conflict` — a key was reused with a different payload
- `refund.idempotency.in_flight` — a concurrent retry was refused

and one gauge, `refund.idempotency.keys_live`, sampled by the sweep. An alert
fires when `conflict` exceeds 10 per minute for five minutes, which almost
always means a merchant is generating keys from a non-unique source.

The oncall runbook needs a section on what each counter means and what to do
when the conflict alert fires, because the first response to a spike is to ask
the merchant how they generate keys, not to touch the gateway.

## Rollout

Behind `refunds.idempotency.enabled`, per-merchant. Off by default. We enable it
for the five merchants who filed duplicate-refund tickets last quarter, watch
the counters for a week, then ramp. The flag only gates the *new* branches — the
table and the sweep ship enabled, so there is no schema change during ramp.

## Testing

- A table-driven test for each of the four insert outcomes above.
- A concurrency test: two simultaneous requests with the same key produce
  exactly one refund and one `409 request_in_progress`.
- An expiry test: a key past `expires_at` is treated as new.
- The existing refund test suite must pass unchanged with no header present.
