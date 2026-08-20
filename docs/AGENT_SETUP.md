# Pointing a real Claude Code session at Relay

Relay's primary API is MCP; the UI is the supervision layer. There are two ways a
Claude Code session works a Relay ticket, and both end in the same place — a real
PR that Relay's own pipelines decompose:

| | **Run it** (the headline path) | **Drive it yourself** |
|---|---|---|
| who spawns the session | Relay's server, headless | you, in your terminal |
| approvals | none — unattended, bounded by four guards | you approve every action |
| git + PR | Relay does it, behind the guards | you do it |
| where | the UI's **Run it** control, or `POST /api/items/:id/agent-run` | the command the UI prints |

**§6 is the autonomous path.** §§1-5 below are the interactive one, and the MCP
setup they describe is shared — the autonomous run attaches the *same*
`.mcp.json` to the session it spawns.

---

## 0. One-time setup

```bash
# Relay
cd ~/code/hack
pnpm install
pnpm db:up
pnpm --filter @relay/db migrate
pnpm --filter @relay/server reset          # wipe + reseed (creates the agent keys)

# Sandbox repo the agent will actually change
gh repo clone razorpayshikhar/relay-agent-sandbox ~/code/relay-agent-sandbox

# Prerequisites for real mode
claude --version        # must be logged in (no ANTHROPIC_API_KEY needed)
gh auth status          # must be logged in; needs the `repo` scope
```

`reset` seeds four agents with real (hashed) API keys — see `.env.example`:

| agent             | dev key                    |
| ----------------- | -------------------------- |
| `claude-code`     | `rk_agent_dev_claude_code` |
| `claude-payments` | `rk_agent_dev_payments`    |
| `claude-platform` | `rk_agent_dev_platform`    |
| `oncall-bot`      | `rk_agent_dev_oncall`      |

These unlock a localhost Postgres only. A deployment would mint per-agent keys
and store only the sha256 hash.

---

## 1. Register Relay's MCP server

Relay ships a committed **`.mcp.json`** at the repo root:

```json
{
  "mcpServers": {
    "relay": {
      "type": "stdio",
      "command": "${RELAY_HOME:-.}/packages/mcp/bin/relay-mcp",
      "args": [],
      "env": {
        "RELAY_AGENT_KEY": "${RELAY_AGENT_KEY:-rk_agent_dev_claude_code}",
        "DATABASE_URL": "${DATABASE_URL:-postgres://relay:relay@localhost:5433/relay}"
      }
    }
  }
}
```

`packages/mcp/bin/relay-mcp` is a POSIX shell launcher that finds the repo's
`tsx` and execs `relay-mcp.ts`, so an MCP client only ever needs one absolute
path and no build step.

An identical `.mcp.json` is committed in the **sandbox repo**, so a Claude Code
session started there picks Relay up automatically (project-scope MCP servers
need a one-time approval in the session). Both files expand `${RELAY_HOME}`, so
export it — or use the explicit form below, which needs no approval:

```bash
export RELAY_HOME=~/code/hack
```

Three equivalent ways to attach it:

```bash
# a) per-invocation, no approval prompt, ignores all other MCP config — this is
#    what the UI's "Delegate to Claude Code" button prints
claude --mcp-config "$RELAY_HOME/.mcp.json" --strict-mcp-config

# b) register once for your user (persists across projects)
claude mcp add relay \
  -s user \
  -e RELAY_AGENT_KEY=rk_agent_dev_claude_code \
  -e DATABASE_URL=postgres://relay:relay@localhost:5433/relay \
  -- "$RELAY_HOME/packages/mcp/bin/relay-mcp"

# c) rely on the sandbox repo's committed .mcp.json (approve when prompted)
cd ~/code/relay-agent-sandbox && RELAY_HOME=~/code/hack claude
```

Check it:

```bash
claude mcp list           # relay should health-check ✓
claude mcp get relay
```

If the server won't start it says why on stderr: a missing `RELAY_AGENT_KEY`, an
unreachable Postgres (`pnpm db:up`), or a key that matches no active agent
(`pnpm --filter @relay/server reset`).

---

## 2. Tools the session gets

| tool               | what it does                                                                              |
| ------------------ | ----------------------------------------------------------------------------------------- |
| `list_my_work`     | **Start here.** Items a human delegated to this agent, with team/state/assignee/linked PRs |
| `get_work_item`    | Full context capsule for one item: properties, links, recent activity, handoff resume-state |
| `search_work_items`| Search by title / team / state / assignee                                                  |
| `create_ticket`    | File a new ticket in a team (lands in Triage)                                              |
| `update_progress`  | Narrate progress — shows live in Relay's activity feed with 🤖 provenance                  |
| `link_pr`          | Link a GitHub PR to a work item                                                            |
| `raise_dependency` | Raise a cross-team dependency (creates a real dependency item and blocks the source)       |
| `flag_blocker`     | Mark blocked and notify the human assignee's inbox                                         |
| `handoff`          | Give up cleanly with structured resume-state (attempted / ruled out / hypothesis)          |

Relay's model, which the tool set enforces: **the assignee is always the
accountable human; `delegate` holds the agent.** `list_my_work` is exactly
"items whose delegate is me". There are no destructive tools — no delete, no
merge. Scopes (`agents.scopes.tools`) gate which of the above are callable.

---

## 3. Demo script

Run Relay in real mode:

```bash
cd ~/code/hack
pnpm db:up
GITHUB_MODE=real LLM_MODE=real \
GITHUB_REPO=razorpayshikhar/relay-agent-sandbox \
RELAY_SANDBOX_DIR=~/code/relay-agent-sandbox \
  pnpm --filter @relay/server dev          # :4000, starts the GitHub poller
pnpm --filter @relay/web dev               # :5173
```

Then:

1. **Delegate.** Open a ticket in Relay → right rail → **Hand to a session** →
   *Or drive it yourself*. (Or the `/demo` panel's card, which takes a `TEAM-N`
   identifier.)
   Relay sets `delegate = claude-code`, appends `ui.item.delegated`, and shows a
   copyable command. The assignee is untouched — still the human.

2. **Run it.** Paste the command into your own terminal. It is:

   ```bash
   cd <sandbox> && RELAY_HOME=<relay> RELAY_AGENT_KEY=<key> \
     claude --mcp-config <relay>/.mcp.json --strict-mcp-config '<prompt>'
   ```

   The prompt tells the session to call `list_my_work`, then `get_work_item`,
   implement the change, `update_progress` as it goes, and open a PR on a branch
   named `TEAM-N-<slug>` with a title starting `TEAM-N: `. That naming is
   load-bearing: Relay links PRs to tickets with `extractRefs()` over the head
   branch + PR title + body, so a PR that never mentions `TEAM-N` never reaches
   the ticket.

3. **Approve as normal.** You accept or reject each edit. Progress notes appear
   live in Relay's activity feed with 🤖 provenance while you work.

4. **Watch Relay close the loop, automatically.** Once the PR is open:
   - the polling ingester (≤ `GITHUB_POLL_MS`) appends `github.pr.opened` — the
     same event shape the signed webhook produces;
   - the reducer links it to the ticket and moves the ticket to **In Review**;
   - the F3 pipeline buckets files by `policy/risk.yaml`, sends the rest to the
     **real** LLM for decomposition, reviews `agent_review` units, drift-checks
     against the ticket, and posts one real PR comment;
   - `needs_human` units become **Inbox** decision cards.

5. **Approve a unit in the Inbox.** That emits `ui.review_unit.approved`, and the
   inbox pipeline submits a **real GitHub review** through the real adapter
   (claim-first, so a retry never double-submits).

6. **Merge**, and the ingester's `github.pr.merged` event drives the ticket to
   **Done** and bumps the agent's trust score.

---

## 4. Real-mode caveats

- **No webhooks.** Nothing public can reach localhost, so real mode polls
  (`GITHUB_POLL_MS`, default 15s) instead. Idempotency comes from deterministic
  dedupe keys (`github:poll:<repo>#<n>:<kind>`), so the event log is the only
  cursor — there is no extra bookkeeping table, and restarting the server
  re-emits nothing. Sim mode keeps its signed webhooks unchanged.
- **Self-review.** GitHub refuses `APPROVE`/`REQUEST_CHANGES` on your own PR
  (422). The demo's PR author and reviewer are the same GitHub account, so the
  real adapter falls back to a `COMMENT` review whose body is prefixed
  `**Relay verdict: approve** _(posted as a comment review — …)_`. Visible, not
  hidden. With two accounts you'd get a real approval.
- **Real LLM costs money and takes seconds.** ~4-5s and roughly $0.005 per call
  at `claude-sonnet-5`; an F3 run on a small PR is 2-3 calls. On timeout,
  non-zero exit, unparseable reply or schema mismatch the adapter throws and the
  pipelines degrade exactly as they do for a missing fixture: the remaining files
  become one `needs_human` unit named `unclassified (LLM error)`, which shows up
  in the PR comment. False-block beats false-clear.
- **Never point `GITHUB_REPO` at a `razorpay/*` org repo.** The real adapter
  writes comments and reviews.
- **`SLACK_MODE=real` is implemented** — live Web API outbound, Socket Mode
  inbound, no tunnel needed. It needs four `SLACK_*` env vars; see
  **`docs/SLACK_SETUP.md`** and verify them in one command with
  `pnpm --filter @relay/server slack:smoke`. Sim stays the default.

## 5. Handy commands

```bash
pnpm --filter @relay/server llm:smoke                 # real LLM, all 7 callsites
pnpm --filter @relay/server llm:smoke decomposeDiff   # just one
pnpm --filter @relay/server slack:smoke               # real Slack, both directions
pnpm --filter @relay/server ingest:github --once      # one poll tick, print what it emitted
pnpm --filter @relay/server reset                     # wipe + reseed (fixtures + agent keys)
pnpm verify                                           # typecheck + all tests (CLI/HTTP mocked)
```
