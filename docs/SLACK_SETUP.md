# Pointing Relay at a real Slack workspace

Five minutes, one command to verify. At the end, Relay reads 🎫 reactions out of
a real channel and posts real drafted tickets back into the thread.

**Nothing here needs a public URL, a tunnel, or ngrok.** Relay's inbound path is
**Socket Mode**: your laptop dials *out* over WSS and Slack pushes events down
that socket. The HTTP Events API route still exists as a documented alternative
(§7) if you'd rather run a tunnel.

**Credentials live only in `.env`.** Relay reads them from the environment and
nowhere else — not from a file it hunts for, not from a secret store, never from
the repo. Nothing in this repo contains a token, and nothing should.

---

## 0. What you need

| you have | you need |
| --- | --- |
| a Slack app you administer | its **Bot User OAuth Token** (`xoxb-…`) |
| the same app | an **App-Level Token** (`xapp-…`) with `connections:write` |
| a channel to demo in | its **channel ID** (`C…`) |

If you already have a Slack app installed in your workspace (most likely), start
at §1 — you're adding scopes to it, not creating anything. If you can't retrieve
its bot token, jump to §6 first; that's the single most common blocker and it has
a five-minute answer.

---

## 1. Add the OAuth scopes

**api.slack.com/apps → your app → OAuth & Permissions → Bot Token Scopes.**

Add all of these:

| scope | what stops working without it |
| --- | --- |
| `chat:write` | Relay can't post anything — drafts, standups, incident pings |
| `reactions:read` | Relay never sees the 🎫 that triggers the draft pipeline |
| `reactions:write` | Relay can't acknowledge a message with a reaction |
| `channels:history` | can't read a **public** channel's thread |
| `groups:history` | can't read a **private** channel's thread |
| `channels:read` | can't resolve a public `#name` → channel id |
| `groups:read` | can't resolve a private `#name`, and can't tell if it's a member |
| `users:read` | can't turn a Slack user id into a name |
| `app_mentions:read` | `@Relay` mentions never arrive |

> **Private channels are the trap.** `channels:*` scopes do not cover private
> channels — `groups:*` do (Slack's API still calls private channels "groups").
> With only `channels:history`, reading a private channel returns **an empty
> thread and `ok: true`**: no error, no warning, just nothing. That failure looks
> exactly like "the demo didn't work" and costs you the room. Add both.
>
> The demo channel in this workspace, **`#relay-hack` (`C0BQXKC7GHM`)**, is
> private — so `groups:history` + `groups:read` are required, not optional.

Then, separately: **Basic Information → App-Level Tokens → Generate Token and
Scopes**, add the **`connections:write`** scope, and copy the `xapp-…` value.
(App-level tokens are a different thing from bot tokens: they authenticate the
app itself, not its bot user, and `apps.connections.open` is the only call Relay
makes with one.)

---

## 2. Turn on Socket Mode and subscribe to events

1. **Settings → Socket Mode → Enable Socket Mode.** (This is what makes the
   Request URL optional. If Slack tells you to disable Event Subscriptions'
   Request URL, that's expected — Socket Mode replaces it.)
2. **Features → Event Subscriptions → Enable Events.** With Socket Mode on there
   is **no Request URL to fill in.**
3. Under **Subscribe to bot events**, tick exactly these three:

   | event | why Relay wants it |
   | --- | --- |
   | `reaction_added` | the 🎫 that starts the F2 draft pipeline |
   | `message.channels` | messages in public channels Relay is in |
   | `message.groups` | messages in **private** channels Relay is in |
   | `app_mention` | someone `@`-mentions Relay |

   (`message.im`/`message.mpim` are unnecessary — Relay works in channels.)

Slack adds the matching scope automatically when you tick an event; if it asks
you to reinstall, do it.

---

## 3. Install (or reinstall) to the workspace

**OAuth & Permissions → Install to Workspace** (the button reads *Reinstall* if
it's already installed) → Allow.

**Scope changes only take effect on reinstall, and reinstalling can rotate the
bot token.** So: reinstall first, *then* copy the token.

Copy the **Bot User OAuth Token** (`xoxb-…`) from that same page.

---

## 4. Invite the bot to the channel and get the channel id

In Slack, in the channel you want to demo in:

```
/invite @YourAppName
```

A private channel is invisible to the API until the bot is a member — no error,
just nothing. Public channels also need this for posting.

Get the channel id: **channel name → View channel details → About → the ID at
the bottom** (`C…`), or copy the channel link and take the last path segment.

Relay accepts a `#name` too and resolves it via `conversations.list`, but the
**id is the documented path** — it's unambiguous, needs no extra API call, and
works identically for private channels.

For this hackathon: **`#relay-hack` → `C0BQXKC7GHM`** (private).

---

## 5. Set the env vars and verify

In `.env` (see `.env.example` for the annotated versions):

```bash
SLACK_MODE=real
SLACK_BOT_TOKEN=xoxb-…            # §3
SLACK_APP_TOKEN=xapp-…            # §1, connections:write
SLACK_DEFAULT_CHANNEL=C0BQXKC7GHM # §4 — id preferred over #name
SLACK_BOT_USER_ID=U…              # optional; slack:smoke prints it for you
```

Then run the one command that proves it all:

```bash
pnpm --filter @relay/server slack:smoke
```

It walks the whole outbound surface plus the Socket Mode handshake and prints
each result:

```
✓ auth.test              team=… bot=… (U…)
✓ resolveChannel         #relay-hack → C0BQXKC7GHM · private · bot is a member
✓ postMessage            ts=…
✓ postMessage(thread)    ts=… thread_ts=…
✓ addReaction            :ticket: added
✓ fetchThread            2 message(s): …
✓ apps.connections.open  got a wss url … — Socket Mode will connect
```

Look in the channel: a smoke message, a threaded reply under it, and a 🎫.

If a var is missing it **refuses to run** and tells you which one and where to
get it — it never touches the network and never throws a raw stack trace.

`SLACK_BOT_USER_ID` is optional but worth setting from `auth.test`'s output:
Relay posts into threads, and knowing its own id lets it ignore its own messages
instead of re-ingesting them.

Finally, run the server in real mode:

```bash
pnpm db:up
SLACK_MODE=real pnpm --filter @relay/server dev
# log line: "… slack=real · slack socket mode connecting"
# then: "slack(socket): connected"
```

React 🎫 to any message in the channel and watch the F2 pipeline draft a ticket
and reply in-thread.

---

## 6. Troubleshooting

### `auth.test` fails with `invalid_auth` / `not_authed` — "which app am I even holding?"

Two very different causes look identical, and `slack:smoke` prints both so you
can tell them apart in one command:

**(a) The token is stale.** Reinstalling an app can rotate its bot token, and
scope changes require a reinstall. Go back to **OAuth & Permissions** and copy
the token again.

**(b) The app isn't yours to hold.** If your workspace's bot (for example
**"Common Platform Agent"**) is provisioned and managed by an internal agent
platform rather than by your own entry in api.slack.com, then **its bot token
lives in that platform's secret store and is not retrievable from
api.slack.com** — the OAuth & Permissions page may not even show you a token, or
you may not have admin on the app at all. There is no way to extract it, and you
shouldn't try.

The fix is to create a Slack app **you** fully control:

1. **api.slack.com/apps → Create New App → From scratch**, name it `Relay`, pick
   your workspace.
2. Do §1 → §4 above on the new app.
3. `/invite @Relay` in `#relay-hack`. Two bots can sit in the same channel; the
   platform-managed one is unaffected.
4. Re-run `slack:smoke`.

This is the fallback path, and it's the reliable one — five minutes, and every
credential is yours.

### `missing_scope`

`slack:smoke` prints the scope Slack says it needs. Add it under **Bot Token
Scopes**, **reinstall** (scopes are inert until you do), copy the token again.

### `not_in_channel` on a post, or a successful post but `fetchThread` returns 0 messages

- `not_in_channel` → `/invite @YourApp` in that channel.
- Post works, read comes back empty → the private-channel scope gap. Add
  `groups:history` (and `groups:read`), reinstall.

### `channel_not_found`

Either the bot isn't in the channel, or you passed a `#name` without
`groups:read`/`channels:read`. Use the channel **id**.

### The server starts but no events ever arrive

- Is `SLACK_APP_TOKEN` set? Without it the server logs a warning at boot,
  outbound works, and nothing inbound ever happens.
- Is **Socket Mode** actually enabled (§2.1), and are the three bot events
  subscribed (§2.3)?
- `slack:smoke` ends with `apps.connections.open` — if that line is a `✗`, the
  app-level token or its `connections:write` scope is the problem.
- Reconnects are automatic (exponential backoff with jitter); a `disconnect` from
  Slack before a deploy is normal and self-heals.

### `ratelimited`

The adapter already honours Slack's `Retry-After` header and retries. If it
still gives up, wait a minute and re-run.

---

## 7. Alternative: the HTTP Events API behind a tunnel

Socket Mode is the default and the happy path. If you'd rather use a public URL,
the signed webhook route is still there and fully wired — same translator, same
events, same dedupe keys, so you can even run both at once without
double-processing.

1. Expose the server: `cloudflared tunnel --url http://localhost:4000` (or ngrok).
2. **Basic Information → Signing Secret** → put it in `.env` as
   `SLACK_SIGNING_SECRET`.
3. **Event Subscriptions → Request URL** → `https://<tunnel>/webhooks/slack`.
   Slack immediately POSTs a `url_verification` challenge; Relay echoes it back
   and the URL goes green.
4. Leave `SLACK_APP_TOKEN` unset (or turn Socket Mode off) if you want *only*
   the HTTP path.

Every request is verified two ways: an HMAC-SHA256 over `v0:{timestamp}:{body}`
compared in constant time, **and** a 5-minute freshness window on
`x-slack-request-timestamp` — a valid signature never expires on its own, so
without the window a captured delivery could be replayed at will.

---

## 8. What Relay does and doesn't do to your workspace

**Writes** (all from pipelines, all behind Relay's claim-first delivery guard, so
a restart mid-flight can't double-post):

- posts a drafted ticket into the thread you 🎫'd
- posts the daily standup digest into a team's channel
- posts an incident summary when an alert fires
- posts a cross-team dependency note
- adds a reaction

**Never**: deletes a message, edits someone else's message, DMs anyone, joins a
channel on its own, or reads a channel it wasn't invited to.

Adapter calls live only in pipelines — never in a reducer. That's deliberate and
load-bearing: reducers are deterministic and database-only, so
`pnpm rebuild` replays the entire event log **without re-firing a single Slack
message** at your workspace.

Sim mode (`SLACK_MODE=sim`, the default) still needs zero credentials and still
runs the complete 5-act demo against `sim_state`.
