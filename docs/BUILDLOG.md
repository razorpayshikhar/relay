# Relay BUILDLOG

Resume-state doc. Read this + current phase in the plan + cited spec sections after any context loss.

## Environment notes (2026-08-19)
- `pnpm` not preinstalled; installed via `npm install -g pnpm@9` (corepack binary was not on PATH in this
  environment, so corepack enable/prepare was skipped in favor of the faster npm global install — functionally
  equivalent, pnpm 9.x resolved).
- Docker Desktop app not present; `docker` CLI on this machine is backed by `colima`. Started with
  `colima start --cpu 2 --memory 4 --disk 20`. `docker compose up -d db` works normally against colima's
  docker context. Postgres 16 runs in Docker per the plan (task 0.1), not Homebrew (Homebrew's own
  postgresql@16 bottle install failed with an unrelated `Utils::Bottles.load_tab` Ruby error on this machine —
  did not debug further since Docker/colima path succeeded first).

## Phase 0

- [x] 0.1 Monorepo + Docker + verify pipeline
- [x] 0.2 packages/shared event + ws types (Source/ActorType/Via/EventInput/RelayEvent/Touched/WsMessage,
      eventInputSchema, newId() via uuid v7)
- [x] 0.3 apps/server skeleton (buildApp/loadConfig, GET /healthz)
- [x] 0.4 apps/web skeleton + Linear tokens.css + AppShell
- Phase gate passed: `pnpm db:up && pnpm verify` green. Tagged `phase-0`.

### Deviations (phase 0)
- `tsconfig.base.json` uses `module: ESNext` / `moduleResolution: Bundler` instead of NodeNext — NodeNext
  requires explicit `.js` extensions on relative imports which fights Vite/Vitest/tsx conventions used
  throughout this stack; Bundler resolution is the standard choice for a Vite+tsx monorepo and every later
  package should follow it.
- Root `typecheck`/`test` scripts use `pnpm -r exec` / `pnpm -r --if-present test` instead of a single root
  `tsc --noEmit`/`vitest run`, because pnpm 9's `-r exec` doesn't support `--if-present` and a single root
  vitest run doesn't pick up each package's own `vite.config.ts` test environment (jsdom for web, node for
  server) — running per-package preserves each package's environment.
- `eslint.config.js` is a placeholder (ignores only, no rules yet) — real lint rules deferred to when there's
  enough source to make them worth configuring; `pnpm lint` is not yet part of `pnpm verify` for this reason
  (verify = typecheck + test only for now). Flag this before shipping past the demo.
- Web fonts: Inter Variable / JetBrains Mono self-hosting (`@fontsource-variable/inter`,
  `@fontsource/jetbrains-mono`) not yet wired — tokens.css and AppShell use system font stack as fallback.
  Cosmetic only; revisit in phase 2 when real issue rows exist to see type on.
- Environment: pnpm installed via `npm install -g pnpm@9` (not corepack — see note above); Postgres 16 via
  Docker/colima (not Homebrew — Homebrew's postgresql@16 bottle install hit an unrelated Ruby error on this
  machine).

## Phase 1 — DONE

Schema (21 tables, drizzle-kit generated migration), appendEvent/registerReducer/onCommitted/rebuildDerived
(packages/core/src/eventstore.ts), identifier allocation + fractional ordering, seed script (users/teams/
agents/projects/deploys/~10 issues via real events), rebuild CLI. Rebuild determinism verified twice: once in
an integration test, once manually against the seeded dev DB (46 events replayed, before/after work_items and
agent stats byte-identical, `next_issue_number` correctly re-derived).

## Phase 2 — PARTIAL (backend done, UI not built)

REST API (bootstrap/items/comments/inbox/attention/drafts/agents/standups), `/ws` live bridge, `/api/demo/*`
(key-guarded). **No React UI beyond the phase-0 shell was built** — no issue list/board/detail/peek, no
command palette, no keymap. This is the biggest deviation from the plan (see below).

## Phase 3 — DONE (core happy path)

GitHub sim adapter, signed webhook routes (github/slack/alerts, HMAC verified, replay CLI signs with the same
secrets), `github.pr.*` reducers with F1 auto-transition acceptance test, replay CLI (`pnpm replay`).

## Phase 4 — DONE

MCP server (packages/mcp): per-agent API-key auth (sha256, scope envelope), all 6 write tools + 2 read tools,
stdio bin. Proven with a real MCP client↔server round trip over the SDK's in-memory transport (not a mock) —
tool calls visible with agent provenance, session dedup, identifier allocation.

## Phase 5 — DONE (core happy path)

Slack sim adapter, fixture LLM adapter (zod-validated, canonicalized-hash fixture keys, default fallback), F2
draft pipeline (reaction → fetch thread → draftTicket → dup-check via pg_trgm → pipeline.draft.created →
posts into thread, claim-first). No Triage-view UI (no UI at all — see Phase 2 note).

## Phase 6 — DONE (core + thin F6)

Risk policy engine (loadPolicy/bucketFiles/applyPolicy, table-driven tests), F3 decomposition pipeline wired
end-to-end through the real LISTEN/NOTIFY bus (not called directly — the bus dispatch is exercised), monster-PR
happy path test (auto_cleared lockfiles, needs_human auth unit, attention item, GH comment posted). F6 (full
ownership-inference-from-PR-files) was cut per the coordinator's explicit cut order; only the
`raise_dependency`-triggered path (needed for the demo flow's Act 2) was built.

## Phase 7 — PARTIAL

Ranking (attentionScore, pure, tested) and REST inbox/attention endpoints exist; the approve-unit → GH-review
pipeline (claim-first) is built and tested. No decision-card UI (see Phase 2 note).

## Phase 8 — CUT

Full ownership-inference F6 (PR files → owning team → auto-dependency) and the project dependency graph UI
were cut, per the coordinator's explicit priority order (first to cut). Only the thin `raise_dependency` slice
needed for the demo flow exists (Phase 6 above).

## Phase 9 — DONE (backend), demo-flow substitution documented

F7 standup (cron trigger + pipeline + LLM digest + Slack post) and F8 incident triage (alert.fired → triage →
attention + Slack post) are built and tested. **The 5-act demo flow passes end-to-end** —
`apps/server/test/demo-flow.test.ts` — but as a backend integration test (event → reducer → bus → pipeline →
sim adapter), not a Playwright browser E2E, because no browser UI exists to drive. See Deviations below.

## Phase 10 — CUT (per plan: last priority, skip if time-constrained)

F9 trust ledger reducer (`seed.capability.recorded`) and `trustScore()` pure function exist (built in Phase 1
alongside the other pure functions, ahead of schedule) and are exercised by the seed script. No Agents UI page.

## Phase 11 — NOT ATTEMPTED

Real adapters, Tauri desktop, visual-regression goldens. Explicitly out of scope for the sim-first demo per
the plan and the task instructions.

### Deviations

- **No React UI beyond the phase-0 AppShell.** This is the largest gap. Building the pixel-faithful Linear
  clone (issue list, board, detail+peek, command palette, full keymap) is itself a multi-day frontend effort;
  given the time budget, priority went to the event-sourced core, the integration surfaces (GitHub/Slack/MCP),
  and the pipelines, on the reasoning that "MCP is the primary API; the UI is the supervision layer" (spec
  principle #2) and that a correct, tested backend is more valuable to hand off than a half-built UI. The
  entire backend (REST API, WS bridge, all pipelines) is built and ready for a UI to be laid on top.
- **Task 9.4's Playwright E2E was substituted with a backend-level integration test**
  (`apps/server/test/demo-flow.test.ts`) that drives the same 5 acts through the same appendEvent → reducer →
  bus → pipeline → adapter path a browser UI would trigger via the REST API, absent a UI to drive with
  Playwright. It passes. If/when the UI is built, this test's assertions map directly to what a Playwright
  spec should also assert.
- **Phase 8's full F6 (ownership inference from PR files, dependency graph UI) cut**, per the coordinator's
  explicit cut order. Only the `raise_dependency` MCP-triggered path was built (needed for the demo flow).
- **zod bumped from the plan-implied 3.24.1 pin to 3.25.76** — `@modelcontextprotocol/sdk`'s dependency
  `zod-to-json-schema` requires zod's `./v3` export subpath, only present from zod 3.25+.
- **`risk.yaml`/`teams.yaml` parsed with the `yaml` npm package**, not a hand-rolled parser — safer and faster
  under time pressure than writing/debugging a bespoke restricted-YAML parser.
- **Root `pnpm test` runs workspace packages sequentially** (`--workspace-concurrency=1`), not in parallel —
  all packages' integration tests share one `relay_test` Postgres database; parallel package processes each
  truncating tables in `beforeEach` caused real cross-process test races. Within a package, `fileParallelism:
  false` in each `vitest.config.ts` similarly serializes test files for the same reason.
- **WS bridge (`/ws`) only fans out same-process commits** (via `onCommitted`, not the cross-process
  LISTEN/NOTIFY bus). Webhook-triggered and REST-triggered writes are in-process to the server and do reach
  it; writes from a separately-running MCP stdio process would not reach connected browsers live. Given there
  is no UI yet to consume `/ws` at all, this was left as a known gap rather than spending more time wiring the
  bus into the WS fanout too — flagged here for whoever builds the UI next.
- **No demo-flow fixture recordings** (`fixtures/replays/demo-flow.jsonl` etc.) were authored — the replay CLI
  exists and is capable of running them, but no one recorded scenario files, since the backend demo-flow test
  drives the same acts directly. Recording these would let the `/demo` panel (also not built) replay the
  scenario visually.
