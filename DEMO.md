# Relay — demo guide

An event-sourced, agent-native work tracker. Built for a hackathon.

The thesis: a tracker that updates itself. Agents do real work through it, every
change is an event, and the only thing a human is asked for is a decision that
actually needs one.

---

## Run it

Needs Node ≥22, pnpm 9, Docker (or colima), and Postgres via compose.

```bash
pnpm install
colima start                            # or Docker Desktop
pnpm db:up                              # Postgres 16 on :5433
pnpm --filter @relay/db migrate
pnpm --filter @relay/server reset       # seed the workspace
pnpm --filter @relay/server dev         # API on :4000
pnpm --filter @relay/web dev            # UI on :5173
```

Open <http://localhost:5173>. Default persona is **Ridham** (no auth — the
workspace is seeded; switch users in the sidebar footer).

**Desktop app** (native macOS shell around the same UI):

```bash
pnpm --filter @relay/desktop dev        # dev, hot-reloads
pnpm --filter @relay/desktop build      # → src-tauri/target/release/bundle/macos/Relay.app
```

Unsigned, so first launch needs right-click → Open. The backend still runs
separately by design.

**Everything above runs with zero external credentials.** Sim adapters stand in
for GitHub, Slack and the LLM. That is the default and the safe demo path.

---

## What to show, in order

1. **Inbox** — the attention queue, ranked by `risk × staleness × blast radius`.
   Scores are computed per request, so a decision climbs while it waits. Expand
   a card to read the actual diff before approving it.
2. **An issue** (`PAY-5`) — Provenance is the event log rendered as narrative:
   who did what, human or agent, with a 🤖 marker on agent writes.
3. **Board** — drag between columns; Columns configures which statuses appear,
   Filter narrows the cards.
4. **Agents** — trust per capability, not per agent, derived from an
   event-sourced ledger. Survives `pnpm rebuild` identically.
5. **Ask Relay** — natural language over the real work graph. Try *"what's
   blocking the payments launch?"* It traverses dependencies and quotes real
   comments. It **proposes** actions; Relay executes only what you click.
6. **`/demo`** — a control panel with fake Slack and fake GitHub side by side.
   React 🎫 to a Slack message and watch a ticket get drafted, confirmed, worked,
   and closed.

---

## What is real, and what is simulated

Honesty matters more than the demo here, so:

| Integration | State | Evidence |
|---|---|---|
| **GitHub** | Real | Merged PR #1, and **agent-authored [PR #2](https://github.com/razorpayshikhar/relay-agent-sandbox/pull/2)** — a genuine capture-validation fix with 5 tests, written by a Relay-spawned session |
| **LLM** | Real | Anthropic's `claude` CLI, headless. Risk verdicts caught a planted timing side-channel |
| **MCP** | Real | A live `claude` session listed all 9 Relay tools and called them; progress streamed into the UI |
| **Agent runner** | Real | spawn → commit → push → PR → Relay re-ingests its own PR → risk-decomposes → inbox |
| **Slack** | Built, **unproven** | Web API + Socket Mode, walked green against a local stub and a real WebSocket handshake. **Has never authenticated against a live workspace** |

Switch a port to real with `GITHUB_MODE=real`, `LLM_MODE=real`,
`SLACK_MODE=real`. See `docs/AGENT_SETUP.md` and `docs/SLACK_SETUP.md`.

A useful middle setting: **`LLM_MODE=real` + `GITHUB_MODE=sim`** — genuine
per-ticket reasoning with no writes to GitHub.

### Slack needs two tokens you must supply

```bash
pnpm --filter @relay/server slack:smoke
```

Refuses to run and names what's missing if `SLACK_BOT_TOKEN` /
`SLACK_APP_TOKEN` aren't set. Full runbook in `docs/SLACK_SETUP.md`.

---

## Safety rails on autonomous agents

A spawned agent can write files, commit, push and open PRs unattended, so the
bounds are code with tests, not intentions (`apps/server/src/agent-run/guards.ts`):

- **Sandbox repo only.** Any `razorpay/*` target is refused — including
  *inheriting* one from `GITHUB_REPO`, whose dev default is `razorpay/pg-router`.
- **Default branches are never a push target**, at any autonomy level.
- **Autonomy ladder** — `simulated` → `local` (commit, no push) → `branch`
  (push, no PR) → `pr`. `razorpay/dcs` is a single-repo opt-in **capped at
  `branch`**: agents may push `relay/*` branches, Relay will not file a PR
  against production config infrastructure on its own.
- **Every stage is an event**, so a run is auditable and replays.

---

## Architecture in one screen

- **Event-sourced core.** `appendEvent()` is the only door. Reducers are
  deterministic and DB-only — no clocks, no UUID generation, no adapter calls —
  so `pnpm rebuild` replays the log to byte-identical derived state.
- **Postgres `LISTEN/NOTIFY`** as the bus, no broker. Payload is `{seq}` only
  (there's an ~8KB cap) and LISTEN uses a dedicated client, because a pooled
  checkout silently drops notifications.
- **Pipelines** own all side effects, with claim-first delivery so a restart
  can't double-post.
- **Ports** for GitHub / Slack / LLM / embeddings, each with `sim` and `real`
  implementations chosen by env.
- **MCP server** (`packages/mcp`) is the agent-facing API — 9 tools.

```
pnpm verify     # typecheck + tests across all 8 packages
pnpm rebuild    # replay every event, rebuild derived state
```

---

## Known gaps

Stated plainly rather than discovered on stage:

- **Slack has never run against a live workspace.** Needs your tokens.
- `packages/adapters/test/agentwork.test.ts` has one failing test (a
  constructor missing its new `llm` port).
- The **Slash-agent bridge** is blocked by an internal production flag
  (`AGENT_CREDENTIAL_DISPATCH__ENABLED=false`), so attaching Relay's MCP server
  to an existing Slash agent silently grants zero tools. The workaround that
  needs no platform change: have the agent `curl` Relay's API instead.
- Trust-gated auto-merge and shadow-mode agent onboarding are **not built**. Every
  agent write lands as a proposal a human clears — the UI says so.
- No auth. The persona switcher is seeded data.

---

## Design

The UI follows a supplied design comp — warm paper-and-ink, Instrument Serif
display numerals against tracked micro-labels, hairline rules, 2px radius only.
Tokens and the reasoning are in `docs/design/ATELIER.md`; the comp itself is
`docs/design/relay-atelier-reference.html`.

Longer history, every deviation, and why: **`docs/BUILDLOG.md`**.
