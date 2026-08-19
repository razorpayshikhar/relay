# Relay — Design Specification

**The tracker that updates itself.** Agents do the work, the tracker does the bookkeeping, humans make the decisions.

- Source product spec: aidocs `doc_bhmjdwi44wh5tdar` (Relay v1.0, Team Fantastic Four, hackathon track: Internal AI & Automation). This document supersedes it for implementation purposes and is self-contained — the builder needs no external URLs.
- Date: 2026-08-19
- Scope decisions (approved): full F1–F9 phased · sim-first/real-ready integrations · pixel-faithful Linear dark UI clone.

---

## 1. Product summary

Razorpay runs on DevRev, and DevRev fails for one structural reason: the work record is disconnected from where work happens — GitHub, Slack, and AI agents' terminals. Humans are expected to manually sync the record, and they don't.

**Thesis: status is computed, never reported.** Relay observes GitHub, Slack, and agent activity as an event stream and maintains the work graph autonomously. Humans stop doing bookkeeping and only make decisions. Agents are first-class workers with identity, permissions, and trust scores.

### Product principles (binding)

1. **Event-sourced truth.** Every change (webhook, MCP call, UI action) is an immutable event; tickets/projects/reports are derived views.
2. **MCP is the primary API; the UI is the supervision layer.** Most writes come from agents, not forms.
3. **Provenance on everything.** Every artifact is labeled human vs. agent (and which agent).
4. **Human attention is the scarce resource.** The product routes decisions to humans and everything else around them.
5. **Linear-grade speed.** Sub-100ms perceived interactions, full keyboard control, cmd+K everything.

### Personas

| Persona | Needs |
|---|---|
| IC Engineer | Zero bookkeeping; a short ranked queue of decisions; PR review that's actually reviewable |
| EM / Lead | Live project status without asking; dependency visibility; who/what is blocked |
| AI Agent (Claude Code, Cursor, on-call bot) | Machine-readable context to start work; write API to narrate progress, raise blockers/dependencies |
| On-call | Alerts become triaged tickets with context automatically |

### Non-goals

DevRev data migration, human auth/SSO/RBAC (a seeded user switcher stands in), mobile, custom workflow builder, pager/escalation policies, billing, light theme (dark only; light is roadmap), real-time collaborative text editing, email notifications.

---

## 2. Architecture

### 2.1 Stack (pinned)

| Layer | Choice |
|---|---|
| Runtime | Node.js ≥ 22, TypeScript 5.x `strict`, pnpm workspaces |
| Backend | Fastify 5 — single service: REST API + WebSocket + webhooks + pipelines + cron |
| Database | Postgres 16 (docker compose), Drizzle ORM + drizzle-kit migrations, `pg_trgm` extension |
| Pub/sub | Postgres `LISTEN/NOTIFY` → WebSocket fanout. **No queue/broker.** |
| Frontend | React 18 + Vite + Tailwind CSS v4 + TanStack Query v5 + React Router v7 (SPA/library mode) + Radix UI primitives + `cmdk` |
| MCP server | `@modelcontextprotocol/sdk` (TypeScript), stdio + streamable HTTP transports, shares the DB layer |
| LLM | Anthropic API via adapter port. Default model `claude-sonnet-5` (env-overridable); all calls strict-JSON-schema, zod-validated; deterministic fixture provider when no API key |
| Desktop | Tauri 2 wrapper around the web build (final phase) |
| Testing | Vitest (unit/integration), Playwright (E2E + keyboard), fastify `inject` for webhook tests |

### 2.2 Monorepo layout

```
hack/                        # repo root
  apps/
    server/                  # Fastify app: routes, ws, webhooks, pipelines, cron
    web/                     # React SPA (the Linear clone)
    desktop/                 # Tauri 2 wrapper (last phase)
  packages/
    core/                    # PURE domain logic: event catalog, reducers, risk policy engine,
                             #   attention ranking, identifier/ordering utils. No I/O.
    db/                      # drizzle schema, migrations, event store (appendEvent), rebuild
    adapters/                # ports + implementations: github/{sim,real}, slack/{sim,real},
                             #   llm/{fixture,anthropic}, embeddings/{trgm,api}
    mcp/                     # MCP server: tool defs, auth, stdio bin, HTTP mount for server
    shared/                  # zod schemas: event payloads, API DTOs, MCP tool i/o; TS types
  fixtures/
    replays/                 # *.jsonl recorded-webhook scenarios (signed on send)
    llm/                     # canned LLM outputs keyed by call-site + input hash
    seed/                    # workspace seed data, monster-PR diff, slack threads, deploys
  policy/
    risk.yaml                # F3 risk policy (globs → buckets → verdicts), hot-reloaded
    teams.yaml               # team → owned paths → slack channel
  docs/                      # demo runbook, real-integration setup
  .hash/specs|plans/         # this spec + the implementation plan
```

### 2.3 The event-sourcing invariant (the product claim)

Every mutation flows through **one** function:

```ts
appendEvent(tx, {source, type, actorType, actorId, payload, dedupeKey?, via}) → {event, effects}
```

- Insert into `events` (append-only, `seq` bigserial) → run the registered **reducer** for `type` in the **same transaction** (updates derived tables + writes `activities`; the touched-entity list is persisted on the event row) → `pg_notify('relay_events', {seq})` on commit. The NOTIFY payload is **seq only** (Postgres caps payloads at 8000 bytes and an oversized payload fails the transaction); consumers fetch the event row by seq. The LISTEN connection is a **dedicated client** (never a pool checkout), with keepalive, auto-reconnect + re-LISTEN, and a catch-up scan on every reconnect.
- Nothing else writes derived tables. API handlers, MCP tools, webhook handlers, pipelines, and cron all call `appendEvent`. Code review rule for the builder: any `db.update/insert` on a derived table outside `packages/core` reducers is a defect.
- **Idempotency:** `dedupeKey` (webhook delivery id, slack event id, replay line id) has a unique index; duplicate appends are no-ops returning the original event.
- **Rebuild:** `pnpm rebuild` truncates all derived tables and replays the event log through the reducers. A test asserts byte-identical derived state after rebuild. This command is demoable ("delete the cache, the truth survives").
- Events carry `via: 'live' | 'replay'` so the demo panel can badge replayed traffic; reducers ignore `via`.

Pipelines (F2/F3/F6/F7/F8) are **async reactions dispatched from the server's `LISTEN relay_events` stream** (fetch event by `seq`), so appends from *any* process — the server, the stdio MCP binary, a script — trigger them. Pipeline outputs re-enter through `appendEvent` with `source='system'`, `actor_type='system'` (e.g. `pipeline.review.completed`). LLM latency therefore never blocks event ingestion.

Two hard boundaries (review-mandated):

- **Reducers are deterministic and DB-only.** Row IDs are pre-generated at append time and carried in the event payload (never `gen_random_uuid()` in a reducer); identifiers are allocated at append time into the payload; all reducer-written timestamps come from `event.created_at`, never wall clock; reducers never call adapters. Every adapter side-effect (GitHub comment/review, Slack post) lives in a pipeline keyed on the same event. `rebuild` replays **reducers only** (never pipelines), resets derived counters (`teams.next_issue_number`, `agents.trust_score/stats`) before replay, re-derives `next_issue_number = max(number)+1` per team after replay (allocation is emitter-side, so replay alone never advances it), and preserves `sim_state` (adapter-populated, not replayable). Seeded trust history is event-sourced through `seed.capability.recorded` so it, too, survives rebuild.
- **Pipelines fail loudly.** Every handler is wrapped: on throw → structured log + `pipeline.failed` event + kind-specific fallback (F3: comment becomes "analysis failed — routed to human review" + needs_human attention). On boot, a catch-up scan re-dispatches trigger events whose output events are missing (idempotent via dedupe keys); cron-emitted events carry dedupe keys (`standup:<team>:<date>`).

### 2.4 Event flow

```
GitHub / Slack / alert webhooks ─┐
MCP tool calls ──────────────────┼─▶ appendEvent → events + reducers (same tx) ─▶ NOTIFY
UI actions (REST) ───────────────┤                                                 │
Replay CLI (signed posts) ───────┘                                                 ├─▶ WS → UI live updates
Cron (standup) ──────────────────┘                                                 ├─▶ pipelines (F2/F3/F6/F7/F8)
                                                                                   └─▶ side-effects via adapters
                                                                                       (GH comment, Slack post)
```

---

## 3. Domain model

Linear semantics throughout. One deliberate deviation from the source doc (approved): **delegation instead of agent assignees** — `assignee` is always a human; `delegate` is an agent. This mirrors Linear's agent model: an agent cannot be held accountable; the human assignee owns the result.

### 3.1 Tables (Drizzle, Postgres)

```
events            id uuid pk · seq bigserial uq · source enum(github|slack|mcp|ui|cron|alert|system)
                  · type text · actor_type enum(human|agent|system) · actor_id text?
                  · payload jsonb · touched jsonb (entities the reducer touched — written post-reduce,
                  read by WS bridge/pipelines) · dedupe_key text uq? · via enum(live|replay) · created_at

users             id · handle uq · name · avatar_color · team_id? · is_oncall bool
teams             id · key uq (e.g. PAY) · name · color · icon · slack_channel · lead_user_id?
                  · next_issue_number int
workflow_states   id · team_id · name · category enum(triage|backlog|unstarted|started|completed|canceled)
                  · color · position
projects          id · name · description · lead_user_id? · status enum(backlog|planned|in_progress|
                  paused|completed|canceled) · target_date? · created_at
labels            id · name · color · team_id?          (null team = workspace label)

work_items        id · team_id · number int · identifier text uq (KEY-number) · type enum(issue|incident|dependency)
                  · title · description text (markdown) · state_id fk · priority smallint (0 none, 1 urgent,
                  2 high, 3 medium, 4 low — Linear order) · assignee_user_id? · delegate_agent_id?
                  · project_id? · parent_id? (sub-issues) · estimate smallint? · due_date date?
                  · created_by_type enum(human|agent|system) · created_by_id · source jsonb?
                  · sort_order double · blocked bool (derived) · created_at · updated_at · started_at?
                  · completed_at? · canceled_at?
work_item_labels  work_item_id · label_id
links             id · work_item_id · kind enum(pr|slack_thread|blocks|blocked_by|related|duplicate_of)
                  · target jsonb · created_at        (blocks/blocked_by written as symmetric pairs)

prs               id · repo · number · title · author_type · author_id · head_branch · base_branch
                  · state enum(open|merged|closed) · additions · deletions · files jsonb
                  · url · body · opened_at · merged_at?    (uq: repo+number)
review_units      id · pr_id · work_item_id? · name · files jsonb [{path,additions,deletions}]
                  · risk enum(low|medium|high) · verdict enum(auto_cleared|agent_review|needs_human)
                  · reasoning text · findings jsonb? · reviewer_user_id?
                  · status enum(pending|approved|changes_requested|cleared) · created_at
drafts            id · slack_channel · slack_thread_ts · proposed jsonb {title, description, priority,
                  team_id, assignee_user_id?, labels[]} · similar_item_id? · similarity numeric?
                  · clarifications jsonb? · status enum(pending|confirmed|discarded|linked) · created_at

agents            id · name uq (e.g. claude-payments) · display_name · api_key_hash · avatar_color
                  · scopes jsonb {teams[], repos[], tools[]} · trust_score numeric (0-100, default 50)
                  · stats jsonb {prs_merged, prs_reverted, reviews_accepted, handoffs, overrides}
                  · status enum(active|disabled) · created_at · last_seen_at?
agent_sessions    id · agent_id · work_item_id · state enum(active|blocked|handed_off|completed)
                  · started_at · last_activity_at · ended_at?
capability_events id · agent_id · category text (taxonomy below) · signal enum(merged|reverted|
                  accepted|override|handoff) · work_item_id? · review_unit_id? · notes? · created_at

activities        id · work_item_id · event_id fk · kind text · actor_type · actor_id · body jsonb · created_at
comments          id · work_item_id · author_type · author_id · body text (markdown) · created_at

attention_items   id · user_id · kind enum(review_unit|draft_confirm|agent_blocker|handoff|
                  dependency_request|incident_triage) · ref jsonb · title · context jsonb
                  · score numeric · score_components jsonb {risk, staleness, blast_radius}
                  · status enum(pending|resolved|dismissed) · created_at · resolved_at?

standups          id · team_id · date · body text (markdown) · posted_to_slack bool · created_at
deploys           id · service · sha · title · deployed_at · pr_ref jsonb?      (seeded fixture data)
sim_state         id · kind enum(slack_channel|github_pr) · key text uq-per-kind · state jsonb
                  · updated_at        (sim adapters persist here; survives restarts; wiped by demo reset)
```

`activities` and `comments` are derived (reducer-written) so the timeline rebuilds from the log. Sub-issues use `parent_id`; dependencies (F6) are `work_items` with `type='dependency'` plus `blocks/blocked_by` links — no separate table.

Default workflow states seeded per team (name · category · color):
`Triage · triage · #f2994a` → `Backlog · backlog · #bec2c8` → `Todo · unstarted · #e2e2e2` → `In Progress · started · #f2c94c` → `In Review · started · #26b5ce` → `Done · completed · #5e6ad2` → `Canceled · canceled · #95a2b3` → `Duplicate · canceled · #8a8f98`.

### 3.2 Event catalog

Payload schemas live in `packages/shared` (zod). Every type has exactly one reducer in `packages/core`.

| Type | Emitted by | Reducer effect (derived state) | Pipeline trigger |
|---|---|---|---|
| `github.pr.opened` | webhook/replay | upsert `prs`; resolve ticket refs from branch/title/body (`KEY-n` regex); create `pr` link; auto-transition linked items → In Review; activity | F3 |
| `github.pr.synchronize` | webhook | update `prs` (files/±); activity | F3 re-run (upsert comment) |
| `github.pr.merged` | webhook | pr state; linked items → Done (per-team config `autoCloseOnMerge`, default on); agent stats `prs_merged` if agent-authored; capability event | F9 recompute |
| `github.pr.closed` | webhook | pr state; activity | — |
| `github.pr.review_submitted` | webhook | update matching `review_units` status; resolve attention item; capability event (`accepted`/`override`) | — |
| `github.push` | webhook | activity on linked items | — |
| `slack.message` | webhook | store thread context (sim: `sim_state`) | F8 if `#incidents` keyword |
| `slack.reaction_added` (🎫) | webhook | — | F2 draft pipeline |
| `slack.interactive` | webhook (buttons) | route by `action_id`: draft confirm/edit/discard, dependency accept/decline | F2/F6 continuations |
| `mcp.session.started/ended` | MCP | upsert `agent_sessions`; `agents.last_seen_at`; activity | — |
| `mcp.ticket.created` | MCP `create_ticket` | create work_item (provenance agent); activity | — |
| `mcp.progress.updated` | MCP | activity (note, pct); touch session | — |
| `mcp.dependency.raised` | MCP | — (pipeline creates the item) | F6 |
| `mcp.blocker.flagged` | MCP | `blocked=true`; activity; attention item → assignee | — |
| `mcp.pr.linked` | MCP | pr link; activity | — |
| `mcp.handoff` | MCP | session → handed_off; structured handoff activity {attempted[], ruled_out[], hypothesis, resume_state}; attention item | — |
| `ui.item.created/updated/state_changed/commented/delegated/labeled/...` | REST | corresponding derived updates + activity | — |
| `ui.draft.confirmed/discarded/linked` | REST (demo panel or Slack sim) | draft status; on confirm create work_item + thread link | F1 tracking |
| `ui.review_unit.approved/changes_requested` | REST (attention card) | unit status; resolve attention (status-guarded) | pipeline submits the GH review via GitHubPort (claim-first) |
| `ui.attention.resolved/dismissed` | REST | attention status | — |
| `pipeline.review.completed` | F3 | insert `review_units`; attention items for needs_human; activity (incl. drift warnings) | — |
| `pipeline.draft.created` | F2 | insert `drafts`; attention item (draft_confirm) | — |
| `pipeline.dependency.created` | F6 | create dependency work_item + symmetric links + attention + activity both sides | — |
| `pipeline.standup.generated` | F7 | insert `standups` | — |
| `pipeline.failed` | bus wrapper | activity/log record of the failure | kind-specific fallback (F3 → needs_human) |
| `pipeline.completed` | side-effect pipelines | no-op marker (dedupeKey `<kind>:<triggerSeq>`) — claim-first: appended *before* the side-effect; duplicate ⇒ skip | — |
| `seed.capability.recorded` | seed script | write `capability_events` row + recompute agent stats (event-sourced trust history) | — |
| `alert.fired` | webhook `/webhooks/alerts` | — | F8 |
| `pipeline.incident.triaged` | F8 | create incident work_item + triage activity + attention (on-call) | — |

---

## 4. Feature specifications

Priorities: **P0** = demo-critical, **P1** = build after P0s, **P2** = seeded/roadmap.

### F1 · Self-maintaining work graph — P0

- All GitHub, Slack, and MCP events land in the single event log (§2.3); tickets auto-transition (PR opened → In Review, merged → Done, both per-team-configurable); `update_progress` renders live in the activity timeline.
- Provenance badge (👤 human / 🤖 agent-name) on every item and every activity entry.
- Project view shows **computed** progress: % items completed, active agents (open sessions), open blockers. There is no manual progress field anywhere in the product.
- **Acceptance:** replay `github.pr.opened` referencing `PAY-42` → within 5s the ticket shows In Review in the UI with zero human input (WS push, no refresh).

### F2 · Slack → ticket lifecycle — P0

- 🎫 reaction on any Slack message → pipeline: fetch full thread → LLM `draftTicket` (strict JSON: title, structured description with repro/impact, priority, team, suggested assignee) → duplicate check → bot posts draft **into the thread** with Confirm / Edit / Discard buttons → Confirm creates the ticket (state = Triage; source = thread link) and F1 tracking starts. Draft also appears in Relay's Triage view and as an attention item for the suggested team's lead.
- **Duplicate detection:** similarity of `title + description` vs open items via the embeddings port; default implementation Postgres `pg_trgm` (`similarity() ≥ 0.55` ≈ the doc's "80% embedding cosine" intent); if hit, the bot offers **Link to existing** instead of create.
- **Negotiating tickets (P1):** if the thread lacks repro or scope, the bot asks up to 2 clarifying questions in-thread before drafting (LLM decides via `needs_clarification` field; answers appended to `drafts.clarifications`).
- **Acceptance:** 🎫 on the seeded bug thread → confirmed ticket with correct team + thread link in < 30s, visible in Triage.

### F3 · Risk-tiered PR decomposition — P0 ⭐ primary differentiator

Pipeline on `github.pr.opened` / `synchronize` (upserts on re-run):

1. Fetch diff + resolve linked ticket (branch/title/body `KEY-n`).
2. **Heuristic bucketing** (deterministic, instant) from `policy/risk.yaml` globs: lockfiles, generated code, snapshots, migrations, auth paths, payment paths, tests, docs.
3. **One LLM call** (`decomposeDiff`): name logical units for remaining files, assign risk (low/medium/high) with reasoning. Strict JSON, temperature 0.
4. **Policy engine** (pure function over risk.yaml, versioned): `auto_cleared` = lockfiles/generated/snapshot-only; `needs_human` = auth, payments, migrations, incident-history paths, or high risk; `agent_review` = everything else. **Unknown/parse-failure → needs_human. Never auto-clear on error.**
5. Agent review of `agent_review` units (LLM `reviewUnit`) → findings embedded in the comment.
6. **Drift check** (LLM `driftCheck`): ticket intent vs unit summaries → scope-creep warnings ("PR also modifies webhook retry logic — not in PAY-42").
7. Emit: **one upserted GitHub comment** (units table: name, files, risk, verdict, reasoning + drift warnings), `review_units` rows, attention items for `needs_human` routed to reviewer (CODEOWNERS owner from teams.yaml, else team lead). Comment posts an "Analyzing…" placeholder immediately, then updates.

- Latency target < 20s live; instant in sim. `risk.yaml` is hot-reloaded so verdicts are demo-tunable.
- **Acceptance:** the seeded 2,000-line "monster PR" (1 real auth change + generated bulk) → ≥ 80% of changed lines auto-cleared, auth unit → needs_human in reviewer's queue, drift warning fires. Zero false blocks on the demo PR.

### F4 · Read/write MCP server — P0

Tools (zod-schema'd; names/shape are the API contract):

- **Read:** `search_work_items(query, team?, state?, assignee?, limit=20)` · `get_work_item(id|identifier)` → **context capsule** (item + state + links + PRs + thread summaries + recent activities + handoff resume-state + related items) · `get_project_status(project)` · `get_my_queue()` · `get_team_dependencies(team)`
- **Write:** `create_ticket(team, title, description, priority?, labels?, project?)` · `update_progress(item, note, pct?)` · `raise_dependency(from_item, team, reason)` · `flag_blocker(item, reason)` · `link_pr(item, repo, number)` · `handoff(item, attempted[], ruled_out[], hypothesis, resume_state?)`
- Transports: stdio binary (`packages/mcp/bin`) and streamable HTTP mounted on the Fastify server at `/mcp`.
- **Auth:** per-agent API keys (`rk_agent_…`; hash stored). stdio: `RELAY_AGENT_KEY` env; HTTP: bearer. Key → agent identity → provenance on every write + scope envelope (allowed teams/repos/tools). **No destructive tools exist** (no delete, no merge).
- First write in a session emits `mcp.session.started`; sessions render live in the UI (§5.8).
- **Acceptance:** Claude Code connects via stdio, picks up a ticket, calls `update_progress` twice and `raise_dependency` once — all visible live in the UI with 🤖 badges. A scripted demo agent (`fixtures/agent-script`) reproduces this deterministically.

### F5 · Attention Queue — P0

- One ranked queue per person = Relay's **Inbox**. Sources: needs_human review units (F3), ticket drafts (F2), agent blockers + handoffs (F4), dependency requests (F6), incident triage (F8).
- Each item is a **decision card**: full context inline (diff summary, thread, handoff state) + 1–2 actions (Approve / Request changes / Confirm / Edit / Discard / Unblock / Accept / Decline). Resolving updates all downstream state through events (e.g. Approve → GH review submitted via adapter + unit cleared + ticket advances).
- **Ranking:** `score = risk × staleness × blast_radius` where risk = kind weight (needs_human high 3.0, med 2.5 / blocker 2.5 / handoff 2.0 / incident 3.0 / dependency 1.5 / draft 1.0), staleness = `1 + min(hours_waiting/24, 2)`, blast_radius = `1 + min(affected_files/20 + affected_teams, 2)`. Pure function, unit-tested, tie-break newest-first.
- **Acceptance:** reviewer opens Relay → "3 decisions need you" → approves the auth unit from the card → GH review submitted (visible in sim GitHub panel) + ticket advances.

### F6 · Dependency inference — P1

- Config: `policy/teams.yaml` (team → owned path globs → slack channel), seeded from fixture CODEOWNERS.
- When a ticket/PR/agent task touches paths owned by another team (from PR files or `raise_dependency`), Relay creates a `type=dependency` work item in the owning team, links both sides (`blocks`/`blocked_by`), pings the owning team's Slack channel with context + Accept/Decline buttons, and adds an attention item for that team's lead.
- Project view renders dependency edges; blocked chains highlighted (§5.7).
- **Acceptance:** agent working a payments ticket edits an SDK file owned by Platform → dependency ticket in Platform's queue + Slack ping (sim panel) + source ticket shows `blocked_by` within 5s.

### F7 · Auto-standup & daily agent report — P1

- Cron (node-cron in server, default 09:30 IST) per team: window events since last standup → LLM `standupDigest` → markdown digest: shipped / moved / blocked, humans and agents in one standup ("🤖 claude-payments closed 4 tickets; blocked on staging creds") → post to team Slack channel + store.
- On-demand: "Generate my standup" from cmd+K → same pipeline scoped to the current user; result shown in a modal with "Post to Slack" action.
- **Acceptance:** after running the demo flow, the generated digest accurately narrates everything that just happened (the demo closer).

### F8 · On-call bot — P1 (thin)

- Ingest: `POST /webhooks/alerts` (generic alert JSON) or keyword match in the sim `#incidents` channel.
- Pipeline: create `type=incident` work item (state Triage, priority Urgent) → attach recent `deploys` for the affected service → `pg_trgm` search over past incidents → LLM `triageIncident` summary → assign on-call user → attention item + Slack triage post.
- Reuses F2 machinery (draft-like confirmation is skipped: incidents are created immediately).
- P2 (roadmap only): postmortem → generated review rules feeding F3's risk.yaml ("immune system").
- **Acceptance:** replay `incident.jsonl` → triaged incident ticket with deploy context + similar-incident links lands in on-call's queue.

### F9 · Agent trust & capability ledger — P2 (seeded stats page, live math)

- `capability_events` accumulate from real signals (merged/reverted/accepted/override/handoff); trust score = reducer: `50 + 35·(merged−reverted)/max(merged,1) + 15·(accepted−overrides)/max(accepted+overrides,1) − 5·handoff_rate`, clamped 0–100. Seeded history makes the page interesting on demo day.
- Capability taxonomy (fixed list): `codegen`, `refactor`, `test-writing`, `migration`, `review`, `triage`, `docs`. Every human override of an agent decision logs against a category → per-team "what AI can/can't do here" table.
- Roadmap (UI copy only): trust-gated auto-merge lane; shadow-mode onboarding.

---

## 5. UI specification — the Linear clone

The desktop UI is a **pixel-faithful clone of Linear's dark theme**. Where Linear's exact private values are unknowable, the values below are the spec (sourced from Linear's published redesign notes and token extractions). Dark only.

### 5.1 Design tokens (CSS custom properties, `apps/web/src/styles/tokens.css`)

```css
/* Surfaces */
--bg-app:        #08090a;   /* canvas — app background            */
--bg-sidebar:    #0f1011;   /* sidebar & panels                   */
--bg-raised:     #141516;   /* cards, popovers, modals            */
--bg-hover:      rgba(255,255,255,0.03);
--bg-active:     rgba(255,255,255,0.06);
--bg-selected:   rgba(94,106,210,0.12);
--bg-input:      #141516;
--bg-overlay:    rgba(0,0,0,0.5);

/* Borders */
--border-subtle: rgba(255,255,255,0.05);
--border-default:#23252a;
--border-strong: #34343a;
--focus-ring:    #5e6ad2;

/* Text ladder */
--text-primary:  #f7f8f8;
--text-secondary:#d0d6e0;
--text-muted:    #8a8f98;
--text-faint:    #62666d;

/* Accent & semantic */
--accent:        #5e6ad2;   --accent-hover: #6c78e0;  --accent-text: #828fff;
--red: #eb5757;  --orange: #f2994a;  --yellow: #f2c94c;  --green: #4cb782;
--teal: #26b5ce; --purple: #5e6ad2;  --gray: #8a8f98;

/* Priority icon colors: urgent #f2994a (filled square badge), high/med/low bars #8a8f98 */

/* Agent identity (Relay addition, AIG-compliant) */
--agent:         #7c5cff;   /* agent avatars/chips — distinct from accent */

/* Radii */ --radius-s: 4px; --radius-m: 6px; --radius-l: 8px; --radius-xl: 12px;
/* Shadows */
--shadow-popover: 0px 8px 24px rgba(0,0,0,0.45), 0 0 0 1px var(--border-default);
--shadow-modal:   0px 16px 48px rgba(0,0,0,0.55), 0 0 0 1px var(--border-default);
/* Motion: 100ms ease-out for hover/fade; 160ms cubic-bezier(0.25,0.1,0.25,1) for overlays.
   No spinners — skeletons only. */
```

### 5.2 Typography

- UI font: **Inter Variable** (self-hosted woff2) with `font-feature-settings: "cv01","ss03"`; fallback `-apple-system, "Segoe UI", sans-serif`; `-webkit-font-smoothing: antialiased`.
- Mono (issue IDs, shortcut keys, code): **JetBrains Mono** (stand-in for Linear's commercial Berkeley Mono), 12px.
- Scale: base UI **13px/1.4** · small 12px · micro 11px (uppercase section headers, `letter-spacing: 0.06em`) · issue title in detail 20px/600 · modal titles 15px/590 · letter-spacing −0.01em on 13–16px text.
- Weights: 400 body · 450 UI default · 510 emphasis (row titles, buttons) · 590 headings. (Variable-font fractional weights; round to 400/500/600 if rendering issues.)

### 5.3 App shell

```
┌──────────┬────────────────────────────────────────────┐
│ sidebar  │ view header (40px: breadcrumb · controls)  │
│ 244px    ├────────────────────────────────────────────┤
│          │ content (list / board / detail / queue)    │
└──────────┴────────────────────────────────────────────┘
```

- **Sidebar** (244px, `--bg-sidebar`, right hairline border): workspace header ("Razorpay · Relay" + user switcher dropdown — seeded users, no auth), search button and New issue button (`c`); nav: **Inbox** (= Attention Queue, unresolved-count badge), **My Issues**; `Workspace` section: Projects, Agents, Reports (standups), Triage; `Teams` section: each team (color dot + name) expands → Triage, Issues, Board. Bottom: Demo panel link (subtle), shortcut help (`?`). Collapse with `cmd+\`. Active row: `--bg-active` + `--text-primary`; inactive text `--text-muted`. Row height 30px, radius 6px, 13px/450.
- **View header**: breadcrumb (team icon + name › view), right: filter chip (`f`), display toggle list/board (`cmd+b`), display-options popover.

### 5.4 Issue list view

- Rows grouped by workflow state; group header 32px: state icon + name + count (muted) + inline `+` (new issue in state).
- Row (40px, full-bleed hover `--bg-hover`, selected `--bg-selected`): `[priority icon 16] [identifier — mono 12 --text-faint, 56px col] [state icon 14] [title 13/510 --text-primary, truncate] [drift/blocked badge] [labels — 11px pill, dot+name, border hairline] [project chip] [🤖 delegate chip --agent when delegated] [due date] [avatar 18px] [updated — 12 --text-faint, right]`.
- State icons exactly Linear's: Backlog dashed circle · Todo hollow circle · In Progress half-filled yellow circle · In Review half-filled teal · Done filled `#5e6ad2` circle with check · Canceled gray crossed. Priority icons: Urgent orange filled square with "!" · High/Medium/Low = 3/2/1 signal bars · None dashed.
- Selection: `x` toggles, `shift+↑/↓` and `shift+click` extend; selection summary bar appears bottom-center with bulk actions (status `s`, assignee `a`, priority `p`, label `l`).
- Context menu (right-click): status, assignee, delegate, priority, labels, project, "Copy ID `cmd+.`", "Open in GitHub" when PR-linked.
- **Triage view** = this list scoped to the triage category; pending F2 drafts render as rows with inline Confirm / Edit / Discard actions and a `draft` chip.

### 5.5 Board view

Columns per state (width 348px, gap 12px, column header = state icon + name + count). Cards: `--bg-raised`, radius 8, hairline border, padding 12px; line 1 identifier (mono 12 faint) + avatar 18px right; line 2 title 13/510 two-line clamp; line 3 priority icon + labels + delegate chip. Drag between columns → `ui.item.state_changed` (optimistic, fractional `sort_order`).

### 5.6 Issue detail & peek

- Routes: `/team/{KEY}/issue/{KEY-n}` full page; `space` on focused row opens **peek** (centered modal 720×~80vh, `--shadow-modal`); `enter`/`o` opens full.
- Layout: main column (breadcrumb + identifier · title 20px editable · description markdown editor · **Activity**: interleaved system entries (13px muted, icon per kind, relative time) / comments (cards, 8px radius) / **agent narration** entries (agent diamond avatar, `--agent` left rule, progress % chip) · comment composer `cmd+m`, submit `cmd+enter`).
- Right properties rail (280px, hairline left border): Status, Priority, Assignee (human), **Delegate** (agent picker — searches `agents`, rendered with diamond avatar + `Agent` chip), Labels, Project, Estimate, Due date, **Provenance** (read-only: "Created by 🤖 claude-payments via MCP" / "👤 Ridham via Slack"), Links (PRs with state chips, Slack thread, blocks/blocked-by with identifiers).
- Every property edit = keyboard-driven popover (same component as palette list) — `s`, `a`, `p`, `l`, `shift+e`, `cmd+d` per keymap.

### 5.7 Projects

Project list (name, status pill, lead avatar, target date, **computed** progress bar) → project page: header (name, health = on-track/at-risk from open blockers, target date) · progress: % done items, counts by state, **active agents row** (live sessions) · **Dependency graph**: SVG node-edge view — nodes = items (state-colored dot + identifier), edges = blocks (arrows), cross-team edges labeled with team key; blocked chains tinted `--red` at 40%. Click node → peek. (Simple dagre-style layered layout; no pan/zoom needed.)

### 5.8 Agents section (Relay-specific, Linear-styled)

- **Directory**: rows like issue rows — diamond avatar (squared-rotated 45°, `--agent` bg, initials), name, status dot (active = green if session open), trust score (mono, colored ≥70 green / 40–69 yellow / <40 red), stats chips (merged/reverted/overrides), last seen.
- **Agent profile**: header (avatar, name, trust score large, sparkline of score history) · scope envelope (teams/repos/tools as chips) · Sessions timeline (item, duration, outcome) · Capability table (taxonomy × accepted/overridden counts → "reliable / needs supervision / not yet" verdict per row) · Override log.
- AIG compliance: agents are **never** visually confusable with humans — diamond avatars vs circles, `Agent` chip beside every name mention, `--agent` color never used for humans.

### 5.9 Inbox — the Attention Queue

- Two-pane like Linear's Inbox: left list (kind icon, title, score-ordered, unread dot), right = selected **decision card**.
- Card anatomy: header (kind + source refs: PAY-87 · PR #412 · #payments-eng) · context body by kind: review_unit → unit name, risk chip, files list, diff stat, reasoning, agent findings; draft_confirm → proposed title/description/priority/team + thread excerpt + duplicate warning; handoff → attempted[] / ruled_out[] / hypothesis / resume-state; blocker → reason + item context; dependency_request → both sides + paths touched · footer action buttons (primary `--accent`, 1–2 max) + "why am I seeing this" score breakdown (risk × staleness × blast radius).
- Keyboard: `↑/↓` or `j/k` navigate, `enter` expand, `1`/`2` = primary/secondary action, `e` dismiss (archive), `u` undo (toast, bottom-left, 8s).
- Zero state: "All clear. Relay is watching." + muted activity feed.

### 5.10 Command palette & keymap

`cmd+k` opens cmdk palette (640px, top-aligned 120px offset, `--bg-raised`, `--shadow-modal`): context-aware first section (actions on focused/selected issue), then Navigation, Create, Agents, Demo scenarios (labeled `demo:`). Fuzzy match, recent-first. `>` prefix = actions-only, `?` = help.

Full keymap (Linear parity; scope-aware, disabled in inputs; sequences within 1s):

| Keys | Action | | Keys | Action |
|---|---|---|---|---|
| `cmd+k` | palette | | `c` | new issue |
| `g i` | Inbox | | `e` | edit issue (detail focus) |
| `g m` | My Issues | | `s` | set status |
| `g a` | active issues | | `a` | set assignee |
| `g b` | backlog | | `i` | assign to me |
| `g e` | all issues | | `p` | set priority |
| `g d` | board | | `l` | add label · `shift+l` remove |
| `g p` | projects | | `shift+e` | set estimate |
| `g s` | settings (stub) | | `cmd+d` | set due date |
| `/` | search | | `r` | rename |
| `?` | shortcuts overlay | | `#` | archive |
| `x` | select · `esc` clear | | `m b`/`m x`/`m r` | mark blocked / blocking / related |
| `↑↓`/`j k` | move focus | | `shift+p` | add to project |
| `space` | peek | | `cmd+m` | comment |
| `enter`/`o` | open | | `cmd+.` | copy ID · `cmd+shift+.` copy branch |
| `cmd+b` | toggle list/board | | `cmd+shift+o` | create sub-issue |
| `cmd+\` | toggle sidebar | | `f` | filter · `shift+f` clear last |
| `cmd+enter` | submit | | `d` | delegate to agent *(Relay addition)* |

Shortcut overlay (`?`): categorized grid, keys rendered as mono keycaps.

### 5.11 Live updates & perceived speed

- WS client (auto-reconnect, exponential backoff) receives `{seq, type, entities}` → TanStack Query targeted invalidation; lists animate row transitions ≤150ms.
- All mutations optimistic with rollback-on-error toast. Every interaction paints < 100ms (perceived); route transitions render skeletons, never spinners.
- View data preloaded on sidebar hover (Query prefetch).

### 5.12 Demo control panel — `/demo`

Deliberately **not** Linear-styled (it plays "the outside world"; light, recognizable Slack/GitHub aesthetics):

- Left rail: scenario picker (demo-flow · monster-pr · slack-bug · incident) + step list with "Fire" buttons and auto-play (with per-step delay) — each step goes through `POST /api/demo/emit {endpoint, body}`, a server-side signer/forwarder (the browser never holds signing secrets), with fresh delivery ids per run so acts can be re-fired.
- Right: tabs — **Slack simulator**: `#payments-eng` / `#incidents` channel UI (messages, 🎫 reaction button on each message, Relay bot posts render Block-Kit-ish with working Confirm/Edit/Discard buttons → post `slack.interactive` webhooks) · **GitHub simulator**: PR page (title, branch, ±stats, files list, Relay's analysis comment rendered as GitHub-flavored markdown, review status) — reflects sim-adapter side-effects live via WS.
- Reset button: wipe DB → reseed → ready in < 5s.

---

## 6. Adapters & simulation

Each port in `packages/adapters` has a `sim` and a `real` implementation selected by env (`GITHUB_MODE=sim|real` etc.). Sim is default; the app must run fully featured with **zero external credentials**.

| Port | Interface (outbound) | Sim | Real |
|---|---|---|---|
| `GitHubPort` | `getDiff(repo, pr)` · `upsertComment(repo, pr, marker, body)` · `submitReview(repo, pr, verdict, body)` | in-memory repo/PR store fed by fixtures + replay; side-effects visible in `/demo` GitHub tab | GitHub App: octokit, installation auth |
| `SlackPort` | `postMessage(channel, blocks, thread_ts?)` · `fetchThread(channel, ts)` · `addReaction` | in-memory channels + threads from fixtures; renders in `/demo` Slack tab | Slack Web API |
| `LLMPort` | `draftTicket` · `decomposeDiff` · `reviewUnit` · `driftCheck` · `standupDigest` · `triageIncident` · `clarify` | fixture provider: `fixtures/llm/{callsite}/{sha256(canonicalized input) | 'default'}.json` — inputs canonicalized before hashing (ids/seq/timestamps stripped) so keys survive reseeds; `RECORD_FIXTURES=1` writes the keyed file from a live run; falls back to callsite default so unseen inputs still work deterministically | Anthropic SDK, model from `RELAY_LLM_MODEL` (default `claude-sonnet-5`), strict JSON schema, zod-validated, 2 retries then **degrade to needs_human** |
| `EmbeddingsPort` | `similar(text, corpus) → [{id, score}]` | `pg_trgm` similarity SQL | optional vector API (roadmap; interface only) |

- **Inbound webhooks** are real Fastify routes with signature verification always on (`GITHUB_WEBHOOK_SECRET`, `SLACK_SIGNING_SECRET` — dev defaults in `.env.example`); the **replay CLI signs its posts** with the same secrets, so sim and real share one code path.
- Replay format `fixtures/replays/*.jsonl`: `{at_ms, endpoint, headers?, body}` per line; CLI `pnpm replay <scenario> [--speed=10] [--step]` (step mode = one line per keypress; the demo panel drives the same scenarios over HTTP).
- Real-integration setup guide (`docs/real-integrations.md`): GitHub App manifest, Slack app manifest, tunnel (cloudflared) instructions — written in the final phase.

---

## 7. Security & guardrails

- Per-agent API keys, hashed (sha256); scope envelope enforced per MCP call; agents cannot delete or merge anything (no such tools).
- All LLM outputs zod-validated; on failure → `needs_human`, never auto-clear. False-block > false-clear, always.
- Webhook HMAC verification on (GitHub `X-Hub-Signature-256`, Slack signing v2) even in sim mode.
- `risk.yaml` conservative defaults; changes to it are logged as events.
- No secrets in the repo; `.env.example` documents every variable.
- Demo endpoints (`/api/demo/*`) are destructive/privileged: guarded by `x-relay-demo-key` (dev default in `.env.example`; the demo panel sends it) and the server binds `127.0.0.1` by default.
- User/LLM-sourced markdown renders escaped: react-markdown without `rehype-raw`, no `dangerouslySetInnerHTML` for untrusted content — regression-tested with an injection fixture.

---

## 8. Seed data & demo scenario

Seed (`pnpm seed`, idempotent): workspace **Razorpay**; teams **PAY** (Payments, `#payments-eng`), **PLT** (Platform, `#platform-eng`), **CHK** (Checkout, `#checkout-eng`) each with a lead user and owned paths in `teams.yaml`; users Rishav, Ridham, Shikhar, Kousik + 4 more (one on-call); agents `claude-payments`, `claude-platform`, `oncall-bot` (+ seeded trust history for F9); 3 projects ("Webhook Reliability", "UPI Autopay", "Agent Rollout"); ~45 issues distributed across states/priorities/labels (`bug`, `feature`, `debt`, `ai-generated`); deploys fixtures; past-incident fixtures; the **monster PR** fixture (repo `razorpay/pg-router`: 1 real change in `internal/auth/token_validator.go` + ~1,900 generated/lockfile lines, branch `PAY-87-rotate-tokens`); Slack bug-thread fixture.

**Demo flow scenario** (`demo-flow.jsonl` — must reproduce the doc's 4-minute script):
1. Bug thread appears in sim `#payments-eng` → 🎫 → draft card → Confirm → ticket PAY-91 in Triage (F2).
2. Demo agent script (MCP stdio) picks PAY-91: session starts, `update_progress` ×2, touches Platform-owned SDK path → `raise_dependency` → PLT dependency ticket + sim-Slack ping (F4, F1, F6).
3. Monster PR opens against PAY-87 → decomposition comment in sim GitHub, ≥80% auto-cleared, drift warning, auth unit → Inbox (F3).
4. Reviewer approves auth unit from decision card → GH review submitted, PAY-87 → Done on merge event (F5, F1).
5. `demo: generate standup` from palette → digest narrates steps 1–4, posts to sim Slack (F7). Agents page shows trust ledger (F9).

A Playwright E2E drives exactly this and asserts each checkpoint.

---

## 9. Testing strategy

- **Unit (Vitest, `packages/core`):** every reducer (event in → derived rows out), policy engine table-driven cases, attention ranking, identifier allocation, fractional ordering, dedupe.
- **Integration (Vitest against the docker-compose Postgres, separate `relay_test` database):** webhook routes with signed fixtures (`fastify.inject`), MCP tools via SDK client against a test server (auth, scopes, provenance), pipelines end-to-end with sim adapters, **rebuild determinism** (replay scenario → snapshot derived state → `pnpm rebuild` → assert identical).
- **E2E (Playwright):** demo-flow scenario end-to-end; keyboard-only session (create → triage → status → approve, no mouse); palette; peek; board drag; WS live-update assertion (second browser context sees the change < 5s).
- **Visual regression (Playwright screenshots):** issue list, board, detail, Inbox, palette — pixel-diff against committed goldens (the "looks like Linear" regression net).
- CI: `pnpm verify` = typecheck + lint (eslint) + unit + integration; E2E in a separate job. All phases end green.

---

## 10. Build phases (overview — the implementation plan details each)

| # | Phase | Lands |
|---|---|---|
| 0 | Scaffold | monorepo, docker-compose PG, CI, tokens.css, fonts, app shell skeleton |
| 1 | Event core | events table, appendEvent, reducers for ui.*, seed, rebuild, identifier allocation |
| 2 | Linear UI core | sidebar, issue list, board, detail + peek, palette, full keymap, WS live updates |
| 3 | F1 + replay | GitHub sim adapter, webhook routes + signing, replay CLI, auto-transitions, provenance badges |
| 4 | F4 MCP | MCP server (stdio+HTTP), tools, agent auth/scopes, agent sessions UI, demo agent script |
| 5 | F2 Slack→ticket | Slack sim + demo-panel Slack tab, draft pipeline, dup detection, Triage view |
| 6 | F3 decomposition | heuristics, policy engine, LLM calls, drift, GH comment render, review-unit UI, monster PR |
| 7 | F5 Inbox | attention items + ranking, decision cards, action wiring, undo |
| 8 | F6 dependencies | teams.yaml ownership, inference, cross-team pings, project dependency graph |
| 9 | F7+F8 | standup cron + digest, alerts webhook, incident triage |
| 10 | F9 ledger | capability events, trust scores, Agents pages, seeded history |
| 11 | Ship | real adapters (octokit/Slack/Anthropic wiring), Tauri wrap, demo runbook, visual-regression goldens, docs |

Each phase: TDD (failing test first), ends with `pnpm verify` green + a demoable checkpoint.
