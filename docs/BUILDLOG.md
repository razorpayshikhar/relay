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

## Phase 11 — PARTIAL (Tauri desktop wrap done, real adapters + visual-regression goldens not attempted)

Real adapters and visual-regression goldens remain out of scope for the sim-first demo per the plan and the
task instructions. The Tauri desktop wrap (task 11.3, scoped down — see "Desktop (Tauri)" section below) was
built in a later session, ahead of that cut order, specifically so the demo can run as a native macOS app
instead of a browser tab.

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

## Phase 2 UI — DONE (this session, 2026-08-19 continued)

Built the minimum Linear-styled UI against the real running server (`apps/server` on :4000), closing the
biggest gap flagged above. No new frontend dependencies added (no react-router, no state library) — a ~30-line
hash router (`apps/web/src/lib/router.tsx`) and plain `fetch`/`useState`/`useEffect` polling, in keeping with
"move fast, don't gold-plate" for a hackathon demo.

**Built, in priority order:**

1. **`/demo` control panel** (`apps/web/src/routes/DemoPanel.tsx`) — Slack simulator (post message, react 🎫)
   and GitHub simulator (open/merge/close PR) columns side by side, both calling the real `/api/demo/emit`
   (which re-signs and forwards to `/webhooks/*`). A "quick-create ticket" control (`POST /api/items`) was
   added inside the GitHub column — see deviation below, it's load-bearing for the demo to actually work.
   A live feed at the bottom polls `GET /api/events` (new route, see below) every 2s and narrates event
   type/actor/payload — the practical fallback flagged in the phase-2 note, since `/ws` only fans out
   same-process commits and REST/webhook writes into a *different* server process (there is only one process
   here, so `/ws` would technically work same-process, but polling is simpler for a control panel that also
   needs to show sim_state, which isn't event-shaped anyway).
2. **Issue list** (`IssueList.tsx`) — grouped by workflow state (ordered by category: triage → unstarted →
   started → completed → canceled), polls `/api/items` every 4s. Linear-style row: identifier, title,
   priority pill, assignee/delegate avatar (delegate takes visual precedence — square badge vs. round).
3. **Issue detail** (`IssueDetail.tsx`) — description, links, review units (name/risk/verdict/status), a merged
   activity+comment feed sorted by time, and a working comment form (`POST /api/items/:id/comments`).
4. **Inbox** (`Inbox.tsx`) — polls `/api/inbox` and renders attention_items with
   kind-specific actions: `draft_confirm` → confirm/discard against the existing `/api/drafts/:id/*` routes;
   `review_unit` → approve/request-changes against a **new** route (see below); everything else → generic
   resolve/dismiss against the existing `/api/attention/:id/*` routes.
5. Board view and cmd+k palette — cut, per the task's explicit "cut first if squeezed" instruction and time
   budget; not attempted.

**Backend additions (small, required to make the UI's actions do something real):**

- `GET /api/events?since=<seq>` (`apps/server/src/routes/api.ts`) — tails the raw `events` log. Didn't exist;
  needed for the demo panel's live feed and is generally useful for any future UI polling need.
- `POST /api/review-units/:id/approve` and `/request-changes` (same file) — didn't exist. The only pre-existing
  route for attention items, `POST /api/attention/:id/resolve`, just flips `attention_items.status`; it does
  *not* emit `ui.review_unit.approved`, so it never reaches the `inbox.ts` pipeline that actually submits the
  GitHub review. Without this route, the Inbox's "Approve" button would be a no-op fake button. Verified this
  now drives the real side effect: approving in the browser produced a real `submitReview` call visible in
  `sim_state` (`{"verdict":"approve","body":"Unit \"auth\": ..."}`).
- `POST /api/demo/slack/message` (`apps/server/src/routes/demo.ts`) — didn't exist. There is no webhook path
  that seeds a Slack message into `sim_state` (the `slack.message` webhook event is recorded but no
  reducer/pipeline writes it into `sim_state`); only `adapters.slack.postMessage` does, and only pipelines call
  that directly (e.g. posting Relay's own draft reply). The demo-flow integration test gets away with this by
  calling `adapters.slack.postMessage` directly in test code, bypassing the API entirely — a UI can't do that.
  This route exposes the same direct adapter call over HTTP, guarded by the same demo key, purely so the demo
  panel's "post message" button has something for a subsequent 🎫 reaction to `fetchThread()` against.

**Deviations / gotchas found while wiring the UI to the real server (all fixed, noted for whoever demos next):**

- **`POST /api/demo/reset` truncates `work_items` too** (it truncates almost everything, `cascade`). Clicking
  "Reset demo" in the panel wipes the seeded PAY-1..4/PLT-1..3/CHK-1..3 tickets along with sim state — it does
  *not* reseed them. If the monster-PR / decomposition step (Act 3) needs to reference an existing ticket by
  identifier (the F3 pipeline in `apps/server/src/pipelines/review.ts` only creates a reviewer attention item
  if it can resolve a `TEAM-N` ref in the PR title/branch/body to a real `work_items` row — a non-existent ref
  silently skips that step with no error), there won't be one after a panel reset. Fixed by adding the
  "quick-create ticket" control described above rather than relying on pre-seeded data staying around. For a
  full clean slate before tomorrow's demo, prefer `pnpm --filter @relay/server reset` (drops + reseeds fixtures)
  over the panel's "Reset demo" button (truncates to empty) unless you specifically want an empty workspace.
- **Postgres timestamps don't parse with a naive `+'Z'` suffix.** `timestamptz` comes back over the wire as
  `2026-08-19 16:53:47.551+00` (space-separated, two-digit UTC offset, no colon) — appending `Z` blindly
  produces `...+00Z`, which both V8's and most engines' `Date` parsers reject silently as `Invalid Date`.
  Fixed with a small `parseTimestamp()` helper (`apps/web/src/lib/bootstrap.ts`) that normalizes the offset
  instead of guessing.
- **React 18 StrictMode double-invokes effects in dev**, which double-fires an initial polling request; two
  in-flight responses can then interleave into duplicate list entries (`React key not unique` warnings) and,
  worse, into a race where a *stale* response's `setState` lands after a fresher one — the demo panel's live
  feed appeared stuck several events behind reality until this was fixed. `DemoPanel.tsx`'s `pollEvents` now
  merges incoming events into existing state by `seq` (a `Map`, not a blind append) and derives the next
  poll's `since` from the merged result rather than trusting any single response — dedupes and stays monotonic
  regardless of response ordering.
- Manually verified every view (list, detail with a real posted comment, inbox with a real approve →
  GitHub-review side effect, demo panel through a full Act 1 → Act 4 slice: Slack message → 🎫 react → draft
  posted into thread → ticket created → PR opened → decomposed into 2 review units → approved → merged → ticket
  auto-transitioned to Done) against the actual running dev server, not mocked.

**Not attempted:** board view, cmd+k command palette, agent trust ledger UI, pixel-perfect Linear fidelity,
full keymap — all explicitly out of scope per the task's cut order.

## Desktop (Tauri) — DONE (this session, 2026-08-19, in an isolated worktree)

Built `apps/desktop`, a Tauri 2 native macOS shell wrapping the existing `apps/web` frontend, so the demo can
run as a real windowed app instead of a browser tab. Scoped down from plan task 11.3 per this task's explicit
instructions: no `titleBarStyle: Overlay`/traffic-light inset, no first-run API-base config screen, no
Windows/Linux packaging, no code signing, no auto-update, no embedding the Postgres+Fastify backend in the
binary — the desktop app is a plain native window pointed at the same REST/WS API `apps/web` already talks to
(`http://localhost:4000`), which still runs as a separate dev process.

**Environment setup required first:** Rust/Cargo were not preinstalled on this machine. Installed via
`curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain stable`, then
`rustup default stable` (rustc/cargo 1.97.1). Xcode Command Line Tools were already present
(`xcode-select -p` → `/Library/Developer/CommandLineTools`, `clang` 21) — no full Xcode.app needed for a
CLI/Tauri build. Note: this shell's per-command environment doesn't source `~/.zshenv`'s
`. "$HOME/.cargo/env"` automatically in every invocation in this environment; prefix commands with
`export PATH="$HOME/.cargo/bin:$PATH"` (or call `$HOME/.cargo/bin/{rustc,cargo}` directly) if `cargo`/`rustc`
appear as "command not found" — a normal interactive terminal won't have this issue.

**What was built:**

- `apps/desktop/package.json` (`@relay/desktop`) — `dev` → `tauri dev`, `build` → `pnpm --filter @relay/web
  build && tauri build`. Picked up automatically by the existing `apps/*` wildcard in
  `pnpm-workspace.yaml` — no workspace file change needed.
- `apps/desktop/src-tauri/` — manually hand-scaffolded (faster/more reliable non-interactively than
  `pnpm create tauri-app`'s prompts): `Cargo.toml` (`tauri` + `tauri-build` v2, plain `serde`/`serde_json`),
  `build.rs` (`tauri_build::build()`), `src/main.rs` (bare `tauri::Builder::default().run(...)`, no custom
  IPC commands — the web app talks to `:4000` exactly as it does in a browser), `tauri.conf.json`:
  - `identifier`: `com.relay.dev`, `productName`/window `title`: `"Relay"`
  - window: 1440×900, min 1024×640
  - `build.devUrl`: `http://localhost:5173` (dev mode loads the live Vite server)
  - `build.frontendDist`: `../../web/dist` (build mode loads `apps/web`'s built output)
  - `build.beforeBuildCommand`: `pnpm --filter @relay/web build` (so `tauri build` always rebuilds the web
    bundle first — the task's requirement that build mode not rely on a stale `dist/`)
  - `bundle.targets`: `["app"]` only — see DMG deviation below
- Placeholder icon: no ImageMagick/PIL available, so a ~90-line dependency-free Python script
  (constructs a raw PNG via `struct`+`zlib`, not committed — was a scratchpad one-off) drew a solid-dark-bg
  flat "R" mark at 1024×1024, verified valid via `sips`. Ran `tauri icon <that.png> --output src-tauri/icons`
  to derive the full macOS icon set (`icon.icns`, `32x32.png`, `128x128.png`, `128x128@2x.png`, plus
  `icon.ico`/`icon.png` kept for convention); pruned the iOS/Android/Windows-Store icon variants `tauri icon`
  also generates by default since only macOS is targeted.
- Root `package.json`: added `"desktop:dev"` / `"desktop:build"` aliases (matching the existing
  `seed`/`rebuild`/`replay`/`reset` convention of thin `pnpm --filter @relay/desktop <script>` wrappers).
  **Also changed the existing root `"dev"` script** from `pnpm -r --parallel --filter './apps/*' dev` to add
  `--filter '!./apps/desktop'` — without this, adding a `dev` script to a new `apps/*` package means the
  *existing* `pnpm dev` (server+web) would silently also try to compile and launch the Tauri shell in
  parallel, breaking that command for anyone without Rust installed. Verified the exclusion resolves to just
  `@relay/server`+`@relay/web` via `pnpm -r --filter './apps/*' --filter '!./apps/desktop' list --depth -1`.
- Root `.gitignore`: added `dist/` and `target/` (Rust build output; also has its own more specific
  `apps/desktop/src-tauri/.gitignore` with `target/`+`gen/`).

**Verified (both modes), against a real running `apps/server` (`:4000`) + `apps/web` Vite dev server
(`:5173`), not mocked:**

- `cargo check` in `src-tauri/` — compiles clean (228 crates, first pull).
- **Dev mode**: `pnpm --filter @relay/desktop dev` (`tauri dev`) — compiled (`cargo run`, ~28s incremental)
  and launched `target/debug/relay-desktop`. This sandboxed agent environment has no Screen Recording/
  Accessibility TCC grant (`screencapture`/`osascript` both refused), so the window couldn't be literally
  screenshotted from here — verified instead via `lsof`: a `com.apple.WebKit.Networking.xpc` child process
  spawned by the app had an **established TCP connection to `localhost:5173`**, matching the Vite dev
  server's other socket end, and the Tauri process log had zero error/fail lines. Process ran 3+ minutes
  with no crash before being stopped.
- **Build mode**: `pnpm --filter @relay/web build` (produces `apps/web/dist/`) then
  `pnpm --filter @relay/desktop build` (`tauri build`) — release `cargo build` (~1m the first time,
  ~15s incremental) then bundles `target/release/bundle/macos/Relay.app`. `Info.plist` confirmed
  (`CFBundleIdentifier: com.relay.dev`, `CFBundleName`/`CFBundleDisplayName: Relay`, `CFBundleIconFile:
  icon.icns`). Then launched the bundled binary directly
  (`Relay.app/Contents/MacOS/relay-desktop`) and confirmed via the unified log (`log show --predicate
  'process == "relay-desktop"'`) a real successful page load — `WebPageProxy::didGeneratePageLoadTiming:
  firstVisualLayout=0.007 firstMeaningfulPaint=0.109 domContentLoaded=0.074 loadEvent=0.004
  subresourcesFinished=0.004` — with every `WebURLSchemeTaskProxy` resource load reporting `didComplete`,
  never `didFail`. `strings` on the compiled binary also shows the exact built asset filename
  (`assets/index-IOuwW2lI.js`, matching that build's `vite build` output hash) embedded in the executable,
  confirming `frontendDist` was picked up correctly. No crash report in
  `~/Library/Logs/DiagnosticReports/`.

**Deviations / caveats:**

- **DMG bundling removed from `bundle.targets`** (left as `["app"]` only, was `["app", "dmg"]` initially).
  `tauri build`'s DMG step (`bundle_dmg.sh`, from `create-dmg`) drives Finder via AppleScript to lay out the
  DMG window/icon positions, which failed in this sandboxed shell with the same "not allowed assistive
  access" class of error `osascript` hit directly — i.e. an environment permission gap, not a config bug.
  The task only asked for a bundled `.app`, so this was cut rather than debugged; a normal interactive
  Terminal session (which is how the user will actually run `pnpm --filter @relay/desktop build`) most likely
  has the Finder-automation access this sandboxed agent shell doesn't, and `dmg` can be added back to
  `bundle.targets` if a `.dmg` is wanted for distribution — not needed for an in-place demo `.app`.
- **No custom Tauri IPC commands.** The desktop shell is a plain native window; all app logic still talks to
  `apps/server` over the same HTTP/WS API the browser build uses. `@tauri-apps/api` is installed as a
  dependency for `apps/desktop` but unused by `apps/web` — left available for later (e.g. native menu/tray)
  rather than wiring anything now, since the task scope is "wrap the existing frontend," not add native
  features.
- **Backend is not bundled.** Per the task's explicit constraint, `apps/server` (Fastify+Postgres) still must
  be started separately (`pnpm db:up && pnpm --filter @relay/server dev` or equivalent) before the desktop
  app — in both dev and built-`.app` modes — has anything to talk to. This mirrors how `apps/web` already
  works in a browser; the desktop app changes nothing about the backend story.
- **Icon is a placeholder.** A flat, hand-drawn "R" mark on a dark background — fine for a hackathon demo,
  not a designed mark. Regeneratable any time via `tauri icon <source.png> --output src-tauri/icons` from a
  real 1024×1024 source if a proper icon shows up before the demo.

**How to run it:**

```bash
# one-time, if Rust isn't installed:
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
# then open a new terminal (or `source "$HOME/.cargo/env"`) so `cargo`/`rustc` are on PATH

pnpm install   # picks up @tauri-apps/cli for apps/desktop

# dev mode — assumes `pnpm db:up` and the server+web dev servers are already running
# (per the Environment notes / Phase-2-UI instructions above: `pnpm --filter @relay/server dev` on :4000,
# `pnpm --filter @relay/web dev` on :5173, or the root `pnpm dev` which now excludes apps/desktop)
pnpm --filter @relay/desktop dev        # or: pnpm desktop:dev
# opens a native "Relay" window (1440x900) loading http://localhost:5173

# build mode — produces a real .app; also rebuilds the web bundle first via beforeBuildCommand
pnpm --filter @relay/desktop build      # or: pnpm desktop:build
open apps/desktop/src-tauri/target/release/bundle/macos/Relay.app
# (still needs the server running separately at :4000 for the app to have data to show)
```
