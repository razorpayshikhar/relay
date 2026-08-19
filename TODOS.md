# TODOS

Deferred work, decided during plan reviews. Format: what / why / context / effort / priority / dependencies.

## P3 — Post-hackathon

### 1. Real-adapter resilience policy
- **What:** Retry/backoff for GitHub/Slack/Anthropic real adapters (p-retry, 2× exponential on 429/timeout), terminal failures emit a visible `system.delivery.failed` event instead of silent drops.
- **Why:** Real mode currently has no retry story; rate limits would silently swallow side-effects (comments, pings).
- **Context:** Sim mode (the demo path) can't fail this way; only matters once `GITHUB_MODE=real`/`SLACK_MODE=real` are used post-hackathon. Adapters live in `packages/adapters/src/*/real.ts` (plan tasks 11.1–11.2).
- **Effort:** S (CC: S) · **Priority:** P3 · **Depends on:** phase 11 real adapters existing.
- _Source: plan-ceo-review 2026-08-19, Section 2 (error map)._

### 2. List virtualization + pagination
- **What:** Virtualize issue lists/boards and paginate item queries for large workspaces (10k+ items).
- **Why:** Current list renders all rows; fine at demo scale (~45 items), degrades on real data.
- **Context:** `apps/web/src/components/IssueList.tsx` renders full groups; `GET /api/items` has no cursor. Deliberately out of demo scope (spec non-goal by scale).
- **Effort:** M (CC: S) · **Priority:** P3 · **Depends on:** nothing.
- _Source: plan-ceo-review 2026-08-19, Section 4 (edge cases)._

### 3. DevRev write-back bridge (design)
- **What:** Design (then build) a bridge that mirrors Relay work items into DevRev via its API/MCP — status, links, provenance — so Relay coexists with the system of record.
- **Why:** The adoption path inside Razorpay after the hackathon; currently a pitch slide with zero code.
- **Context:** Relay's event log makes this a projection: a pipeline subscribing to item events and calling DevRev. The MCP server (F4, plan phase 4) is the pattern reference. Positioning line: "Relay writes back to DevRev via its MCP."
- **Effort:** L design + M build (CC: M) · **Priority:** P3 · **Depends on:** F4 (exists in plan), DevRev API access.
- _Source: plan-ceo-review 2026-08-19, Section 10 (trajectory) + spec §Non-goals._
