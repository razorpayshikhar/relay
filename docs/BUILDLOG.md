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

## Phase 2 UI — round 2: palette, keymap, board, property menus, projects, agents, reports, peek (this session, 2026-08-19 continued further)

Took the phase-2 UI from "minimum viable" (list/detail/inbox/demo panel only) to substantially spec-complete,
in the task's stated priority order. Built and manually verified against the real running dev server
(`apps/server` :4000, `apps/web` :5173) — every item below was exercised live in a browser, not just typechecked.

**1. Command palette** (`components/CommandPalette.tsx`) — `cmd+k`, built on `cmdk` (new dependency). Sections:
Create, Navigation, Teams (issues+board per team), Agents, Issues (live-fetched, fuzzy-matched by cmdk's own
scorer), Demo (`demo:` prefix — "open control panel", "generate <TEAM> standup" which calls the real
`/api/standups/generate` and navigates to Reports). Verified: typed "webhook" narrows to PAY-1, Enter navigates
to its detail page.

**2. Full keymap** (`lib/keymap.ts`) — a small scope-stacked engine (global < view < overlay) driven by one
`KEYMAP` data table (spec §5.10) shared with the `?` shortcut overlay (`components/ShortcutOverlay.tsx`), so
the two can never drift. Prefix-key chords (`g i`, `m b`) are resolved via a 1s buffer; prefix keys are
*derived* from the table (any first word of a two-word entry), not hardcoded, so `g`/`m` never fire alone while
`d`/`s`/`a`/`p`/`l` (which are both standalone bindings and a chord's second key) still fire immediately when
no prefix is pending. 16 unit tests (`lib/keymap.test.tsx`) cover this plus input-guarding and
overlay-swallows-lower-scope behavior. **Real bug caught by manual verification, not the unit tests**: browsers
report `key="?"` (or `"#"`) *with* `shiftKey: true` simultaneously — the shift is already baked into the
character. The original `normalizeKey` re-added a `"shift+"` prefix on top, producing `"shift+?"`, which could
never match the table's bare `"?"` entry, so **the shortcuts overlay never opened**. Fixed by only prepending
`"shift+"` for letters/named keys, where it's a genuine independent modifier; added regression tests for both
the unit and the end-to-end match.

**3. Board view** (`routes/Board.tsx`) — per-team columns by workflow state, native HTML5 drag-and-drop (no
`@dnd-kit` dependency added — plain `draggable`/`onDragOver`/`onDrop`). Drop sends the drop point's neighbor
`sort_order`s to the server, which computes the actual fractional value via the *existing*
`orderBetween()` (`packages/core/src/ordering.ts`) — reused, not reimplemented client-side, per the task's
explicit instruction. Verified with a real drag (synthetic `DragEvent` dispatch, since this environment's
mouse-based drag simulation doesn't trigger native HTML5 DnD — see Deviations) moving PAY-2 from Todo to In
Progress; reloaded the page and confirmed it persisted.

**4. Property menus** (`components/PropertyMenu.tsx` + `PropertyMenus.tsx`) — one generic Radix-popover
searchable list behind Status/Priority/Assignee/Delegate/Label pickers, used from list rows
(`components/IssueRow.tsx`), board cards, and the detail rail (`components/PropertiesRail.tsx`). Assignee only
ever lists humans, Delegate only ever lists agents (diamond glyph + "Agent" chip), enforcing Linear's 2026
delegation split at the picker level, not just in the result. Verified live: opened each menu on a real issue,
changed priority to Urgent, delegated to `claude-payments`, added it to a project — each produced a real
granular activity-feed entry ("Shikhar changed priority", "Shikhar delegated this to an agent").

**5. Projects** (`routes/Projects.tsx`, `ProjectDetail.tsx`) — list with computed progress bars (no manual
progress field anywhere — always `completed / (total - canceled)` from a live query), health
(on-track/at-risk from open blockers), an indented ASCII-simple dependency-chain list
(blocked-by/blocks arrows, resolving cross-team link targets). Verified: assigned PAY-3 to "Webhook
Reliability" via its detail page's Project picker, watched the project card's progress bar update from 0/0 to
0/1 live.

**6. Agents** (`routes/Agents.tsx`, `AgentProfile.tsx`) — directory (diamond avatars, status dot from open
sessions, mono trust score colored by band, stat chips), profile (inline-SVG trust-history sparkline replayed
cumulatively from `capability_events` through the existing pure `trustScore()`, scope chips, capability table
with reliable/needs-supervision/not-yet verdicts, sessions timeline, override log). **Real bug found and
fixed**: `agents.trust_score` was written by the schema default only — `seed.capability.recorded`'s reducer
updated `agents.stats` but never recomputed `trust_score`, so every agent showed the same flat 50 regardless of
signal history. Added `packages/core/src/reducers/trust-sync.ts` (`syncAgentTrustScore`, wired into
`seed.capability.recorded` and `github.pr.merged`); after reseeding, claude-payments/claude-platform/oncall-bot
now show real, differentiated scores (100/70/65) driven by their actual merge/accept/override counts. **Second
real bug found and fixed**: `GET /api/agents/:id` 500'd for any non-uuid `:id` (`invalid input syntax for type
uuid`) because `id = ${id} or name = ${id}` tries to parse the literal as uuid before the `or` branch is even
considered — Postgres doesn't short-circuit per-branch type coercion. This broke *every* agent-profile link in
the UI, since the command palette and directory both link by `agent.name`. Fixed with `id::text = ${id}`.

**7. Reports** (`routes/Reports.tsx`) — standup list, on-demand "Generate" (calls the real F7 pipeline via new
`POST /api/standups/generate`, factored out of the cron pipeline in `apps/server/src/pipelines/standup.ts`
without touching the existing cron handler), a reader pane with a separate "Post to Slack" action (`POST
/api/standups/:id/post`) so a human reviews before it goes out. Verified fully live: generated a CHK digest via
the UI, read it in the pane, clicked "Post to Slack", and confirmed the exact digest text landed in
`sim_state`'s `#checkout-eng` channel as `relay-bot`.

**8. Peek** (`components/PeekModal.tsx`) — `space` on a focused list row opens a centered modal sharing the
same `IssueDetailContent`/`useIssueDetail` hook as the full-page route (same identifier, same data, spec
§5.6), `Open full ↗` navigates to the real route. Verified: `j`/`j` to focus PLT-3, `space` opened its peek with
full properties rail and activity, `Escape` closed back to the list with focus retained.

**9. Polish**: self-hosted Inter Variable + JetBrains Mono (`@fontsource-variable/inter`,
`@fontsource/jetbrains-mono`, imported in `AppShell.tsx` — closes the phase-0 BUILDLOG deviation); loading
skeletons (`components/primitives.tsx`'s `ListSkeleton`) instead of blank-flash or "Loading…" text on every
view; empty states on every view (Issues/Triage/Projects/Agents/Inbox — Inbox's now reads "All clear. Relay is
watching." per spec §5.9's exact zero-state copy); focus-visible rings site-wide; safe-by-default markdown
renderer (`components/Markdown.tsx` — bold/code only, every token a React text node, no
`dangerouslySetInnerHTML`/`rehype-raw`, used for descriptions/comments/standup digests); a small
`lib/safeStorage.ts` wrapping `localStorage` with an in-memory fallback (hit a real environment where
`window.localStorage` was unavailable in a jsdom test run — this degrades instead of crashing the app, and
would also protect a real browser's private-mode/storage-blocked case).

**10. Hardening**: WS client (`lib/ws.ts`) with exponential-backoff reconnect; every view subscribes via
`useLiveRefresh` (WS push + a 15s fallback poll) instead of blind `setInterval`. **Manually verified WS
resilience**, not just read the code: restarted the live `apps/server` process (`tsx watch` picked up a file
touch) while the browser tab stayed open on the issue list — the header's live-status dot went to
disconnected/reconnecting and back to green "live" on its own, no page reload, and the list kept working
throughout (via the fallback poll while the socket was down). Multi-select (`lib/selection.ts`,
`useSelection` — 4 unit tests) + `BulkBar` for shift-range/cmd-click selections with bulk status/priority/label
actions, verified live: selected 2 issues from different teams, confirmed the Status bulk action was correctly
disabled (workflow states are per-team) while Priority/Label weren't, applied a bulk priority change, watched
both rows update.

### Deviations / gotchas found while manually verifying in a browser (all fixed or noted)

- **Binding a bare JS array as a drizzle `sql` template parameter** produces `"malformed array literal"`
  against node-postgres (same class of issue already worked around once in `reducers/github.ts`'s
  `findLinkedItemIds`) — hit this building the new label/link/session batch queries in `api.ts`; fixed with a
  `uuidArray()` helper building an explicit `ARRAY[...]::uuid[]` literal.
- **The "?" shortcuts-overlay bug, the agent-by-name 500, and the flat trust-score bug** (all described above)
  were only caught by actually clicking through the running app in a browser — none of them would have shown
  up from `pnpm verify` alone, since the affected code paths were individually type-correct and the existing
  unit tests didn't exercise the specific input shapes (a shifted-punctuation keydown, a non-uuid route param,
  a fresh agent with capability history) that triggered them. All three now have regression tests.
- **This browser-automation environment's coordinate space is inconsistent with screenshot dimensions** for
  raw `(x,y)` clicks (screenshots came back scaled ~1.6x smaller than the actual viewport in several cases),
  making blind coordinate clicks unreliable; `ref`-based clicks (from `read_page`) were reliable for most
  elements. A handful of plain `<div onClick>` targets (project-list cards, standup cards) still didn't
  register via the tool's synthetic click even by ref, confirmed as a tool-level quirk (not an app bug) by
  dispatching a real `element.click()` via the JS console tool and watching the exact same handler fire
  correctly — used that as the fallback verification method throughout. Also: **screenshots taken immediately
  after a hash-navigation intermittently race the paint** — `read_page`/`location.hash` reflected the new
  route correctly while the screenshot still showed the previous view; a ~1s wait before screenshotting made
  this reliable. Native HTML5 drag-and-drop (Board) also doesn't fire from this tool's mouse-drag simulation
  (a browser-level limitation of most CDP-based automation for real `dragstart`/`dragover`/`drop` gesture
  recognition) — verified board DnD instead by dispatching real `DragEvent`s with a shared `DataTransfer` via
  the JS console tool, which exercises the exact same React handlers a real drag would.
- **Stray state changes from mid-session tool-click confusion**: while debugging the coordinate-space issue
  above, a few misdirected clicks landed on live state-icon triggers on the seeded issues and changed their
  workflow state before the fix was found. Not a product bug — cleaned up with a final `pnpm --filter
  @relay/server reset` (documented in the command list below) rather than chased individually.
- **Not fixed (flagged as a follow-up, out of this session's UI-focused scope)**: `attention_items.score` is
  always `0` — the pure, unit-tested `attentionScore()` (`packages/core/src/ranking.ts`, spec §F5) is never
  actually called from the pipeline reducers that insert `attention_items` rows
  (`pipeline.review.completed`/`pipeline.draft.created`/`pipeline.dependency.created`/
  `pipeline.incident.triaged`, `mcp.blocker.flagged`/`mcp.handoff`). The Inbox correctly *reads and displays*
  score/score_components (including a "why am I seeing this" tooltip), but every card currently ties at 0
  since nothing ever writes a non-zero value. Confirmed live: approved a real review_unit decision card end to
  end (F3 monster-PR → decomposition → Inbox → Approve → real GitHub review submitted, 98% auto-cleared, drift
  warning shown) with `score: "0"` throughout. Wiring this in touches ~5-6 reducer call sites and a decision
  about store-at-creation vs. compute-at-read (staleness grows with age, so a stored score goes stale) —
  correctly scoped as its own task rather than squeezed in here.

**Not attempted / cut**: per-team nested Triage/Board sidebar sub-navigation (spec §5.3's fuller tree —
simplified to flat team links + a separate board-icon button per team); estimate/due-date property pickers
(item #4's brief scoped this to status/assignee-or-delegate/priority/label only); `m x`/`m r` (mark
blocking/related) keymap bindings are registered in the table (so they render correctly in the `?` overlay)
but have no wired handler yet — `m b` (mark blocked) is the one that's real; `cmd+shift+.` (copy branch name)
is registered but its real-world keyboard combo is ambiguous on a US layout (shift+period physically produces
`>`, not `.`) and wasn't chased further; visual-regression goldens (still not attempted, per Phase 11).

**Commands to know for next time:**

```bash
pnpm --filter @relay/db migrate         # apply schema migrations
pnpm --filter @relay/server reset       # wipe + reseed dev DB (fixtures) — clean slate for a demo
pnpm --filter @relay/server dev         # server on :4000 (tsx watch)
pnpm --filter @relay/web dev            # web on :5173 (vite)
pnpm verify                             # typecheck + every package's tests (92 tests as of this session)
```

## Real adapters + agent-native MCP — DONE (this session, 2026-08-20)

Closed the "everything is sim" gap from Phase 11. Three deliverables, all walked end-to-end against live
services once, not just unit-tested. **Sim is still the default for every port** and the 5-act
`demo-flow.test.ts` still passes unchanged.

Runbook for all of this: **`docs/AGENT_SETUP.md`** (registration, tool table, demo script, caveats).

### 1. Real LLM adapter — `LLM_MODE=real` via the authenticated `claude` CLI

`packages/adapters/src/llm/real.ts` (+ `llm/prompts.ts`). No `ANTHROPIC_API_KEY` exists on this machine, so
the real `LLMPort` shells out to the already-logged-in Claude Code CLI in headless mode instead of the
Anthropic SDK. Flags were verified empirically first (`claude --help`, then a live
`claude -p 'say hi' --output-format json`) — not guessed:

```
claude -p --output-format json --model <RELAY_LLM_MODEL> --tools '' \
       --strict-mcp-config --disable-slash-commands --setting-sources '' \
       --no-session-persistence --system-prompt <SYSTEM_PROMPT>
```

- **Prompt over stdin, not argv.** PR diffs routinely exceed `ARG_MAX`; `-p` with no positional reads the
  prompt from stdin. Verified via a real `spawn()` probe.
- **`--tools ''` = zero tools**, no MCP servers, no settings files, no session persistence. Permission
  settings are never touched — these are plain prompt-completion calls, one turn each.
- Envelope parsing (`parseEnvelope`) reads `.result` off the `{"type":"result",…}` JSON envelope and rejects
  `is_error`, empty text, and non-JSON stdout. `extractJson` tolerates ```json fences and surrounding prose.
- **Failure semantics match the fixture adapter exactly: throw.** Timeout (default 60s,
  `RELAY_LLM_TIMEOUT_MS`), non-zero exit, unparseable reply, or zod mismatch all throw, and the existing
  pipeline fallbacks take over unchanged — F3 pushes one `unclassified (LLM error)` unit at `needs_human`
  (which renders in the PR comment, i.e. the comment does note the degradation), drift check falls back to no
  warnings. Nothing new was invented.
- All 7 zod output schemas validate against real output. `pnpm --filter @relay/server llm:smoke` (new,
  `scripts/llm-smoke.ts`) exercises every callsite live and prints the result.

**Live proof** (`llm:smoke`, `claude-sonnet-5`, ~4s and ~$0.005 per call):

- `decomposeDiff` → `{"units":[{"name":"retry backoff jitter policy","files":["src/retry.ts"],"risk":"medium",
  "reasoning":"Changes default retry attempts and introduces randomized jitter into backoff timing…"}]}`
- `reviewUnit` on a diff that swapped `timingSafeEqual` for `===` → a **`blocker`** finding: "reintroduces a
  timing side-channel, letting an attacker infer the correct signature byte-by-byte…"
- `driftCheck` → `inScope: false`, warning "signature verification unit replaces timingSafeEqual with ===
  (weakening security), unrelated to the retry backoff/jitter scope of PAY-3"
- `draftTicket`, `clarify`, `standupDigest`, `triageIncident` all returned schema-valid, on-topic output.

### 2. Real GitHub adapter — `GITHUB_MODE=real` via the `gh` CLI's token

`packages/adapters/src/github/rest.ts` (thin `fetch` client, no octokit) + `github/real.ts` (the port).
Token resolution: `GITHUB_TOKEN`/`GH_TOKEN`, else `gh auth token` at runtime, cached in memory only — never
written to a file.

- `getPR` joins `GET /pulls/:n` with paginated `/files` (patches included).
- `upsertComment` finds its own comment by an `<!-- relay:<marker> -->` tag and PATCHes it, else POSTs — so a
  re-run edits in place instead of spamming. Verified live: still exactly 1 comment after a re-decomposition.
- `submitReview` maps approve/request_changes → `APPROVE`/`REQUEST_CHANGES`.
- **`mergePR` added to `GitHubPort`** (it wasn't on the port before) and implemented in *both* sim and real, so
  the two stay interface-identical — there's a test asserting `Object.keys(real) === Object.keys(sim)`.

**Polling ingester** (`apps/server/src/ingest/github-poll.ts`, CLI `pnpm --filter @relay/server ingest:github
[--once]`, auto-started in-process when `GITHUB_MODE=real`): nothing public can reach localhost, so real mode
polls instead of receiving webhooks. It does **not** fork a code path — `apps/server/src/github-events.ts` is
now the single `github.pr.*` payload builder, and `routes/webhooks.ts` was refactored to use it too. Reducers,
bus and pipelines are untouched and unaware of the trigger.

Idempotency with **no cursor table**: every emitted event carries a deterministic dedupe key
(`github:poll:<repo>#<n>:opened|merged|closed`, `…:sync:<headSha>`), so the event log *is* the cursor and a
server restart re-emits nothing. The dedupe-key check runs *before* the expensive PR+files fetch, so an
unchanged PR costs one list call per tick (asserted in a test).

**Test target**: a fresh private personal repo, `razorpayshikhar/relay-agent-sandbox`, seeded with a real small
TypeScript service (retry/backoff policy, webhook delivery loop, HMAC signature helpers, capture validation,
13 vitest tests). Path layout is deliberate so `policy/risk.yaml` produces a mixed verdict set:
`src/auth/**` → `needs_human`, `**/*.test.ts` → `agent_review`, `*.md`/lockfiles → `auto_cleared`, the rest →
LLM-classified. Configured via `GITHUB_REPO`. **No `razorpay/*` org repo was touched.**

### 3. Relay as a first-class MCP surface for a real Claude Code session

- **The stdio bin was verified against a real MCP client, and needed fixes.** `packages/mcp/bin/relay-mcp.ts`
  had a `#!/usr/bin/env node` shebang on a TypeScript file, so no client could launch it. Added
  `packages/mcp/bin/relay-mcp`, a POSIX shell launcher that resolves the repo from its own location and execs
  the repo's `tsx` (checks the package's own `node_modules/.bin` first — that's where pnpm hoists it — then the
  root). `package.json`'s `bin` now points at the launcher. The `.ts` entry also got real diagnostics, all on
  **stderr** (stdout is the JSON-RPC channel): missing `RELAY_AGENT_KEY`, unreachable Postgres (with a
  `pnpm db:up` hint), and a key that matches no active agent (with a `reset` hint).
- **Seeded agents had `api_key_hash = 'sha256:dev'`** — a literal placeholder that no key could ever hash to,
  so *no* agent key worked. The seed now hashes real dev keys (`rk_agent_dev_*`, documented in `.env.example`)
  and uses `on conflict … do update` so re-seeding an existing DB repairs the hash instead of leaving the
  placeholder. Added a **`claude-code`** agent (the identity a real interactive session authenticates as) with
  the sandbox repo in its scopes.
- **New `list_my_work` tool** — "what did a human hand me?", i.e. items whose `delegate_agent_id` is this
  agent, with team/state/human-assignee/linked-PRs. There was no way for an agent to find its own queue
  before. Also **fixed `search_work_items`**, which accepted `state` and `assignee` params and silently
  ignored both.
- **Committed `.mcp.json`** at the Relay repo root and an identical one in the sandbox repo, both using
  `${RELAY_HOME}`/`${RELAY_AGENT_KEY:-…}` expansion so no secret is committed. Verified with a **real
  `claude` session**: all 9 tools listed and callable.
- **"Delegate to Claude Code"** — `POST /api/items/:id/delegate-to-claude-code` sets `delegate` to the
  claude-code agent (assignee stays the accountable human), appends the real `ui.item.delegated` event, and
  returns the exact command + prompt for a human to run. Idempotent (a second call re-shows the command
  without a duplicate event). UI: `apps/web/src/components/DelegateToClaudeCode.tsx`, wired into the issue
  detail rail ("Agent handoff") and a card in `/demo`. **It deliberately spawns nothing** — tests assert the
  generated command contains no `--dangerously-*`/`--permission-mode`/`-p`.
- The generated prompt pins the branch/PR naming convention (`TEAM-N-<slug>`, title `TEAM-N: …`) because
  Relay links PRs to tickets via `extractRefs()` over head branch + title + body; a PR that never mentions
  `TEAM-N` silently never reaches the ticket.

### The full loop, walked live (real PR, real LLM, real review)

Server booted with `GITHUB_MODE=real LLM_MODE=real GITHUB_REPO=razorpayshikhar/relay-agent-sandbox`.

| # | step | manual or automatic |
|---|------|---------------------|
| 1 | `POST /api/items/PAY-1/delegate-to-claude-code` → `delegate = claude-code`, `ui.item.delegated` | manual (this is the UI button's endpoint) |
| 2 | A **real headless `claude` session** in the sandbox, launched with the printed command's `--mcp-config`, called `list_my_work` → `get_work_item` → edited `src/retry.ts`/`src/webhook.ts`/`test/retry.test.ts` → `update_progress` ×2 | manual launch, agent did the work |
| 3 | `git commit` / `push` / `gh pr create` → **https://github.com/razorpayshikhar/relay-agent-sandbox/pull/1** | **manual** (by hand with `gh`, per the task's allowance — nothing auto-pushes) |
| 4 | Polling ingester appended `github.pr.opened` (seq 603) | **automatic** |
| 5 | Reducer linked PR→PAY-1 and moved PAY-1 to In Review | automatic |
| 6 | F3 decomposition with the **real LLM** → 5 units + real drift warnings + one real PR comment | automatic |
| 7 | `needs_human` auth unit → Inbox decision card for the PAY lead | automatic |
| 8 | Approve in the Inbox → **real GitHub review submitted** | manual click, automatic side effect |
| 9 | Pushed a follow-up commit → ingester emitted `github.pr.synchronize` (seq 609) → re-decomposition, PR comment **upserted in place** (still 1 comment) | automatic |
| 10 | `gh pr merge --squash` → ingester emitted `github.pr.merged` (seq 612) → **PAY-1 → Done (completed)** | manual merge, automatic transition |

Real agent progress in PAY-1's activity feed, with 🤖 provenance:

```
21:06:22 human shikhar     delegated  {"agentId":"…"}
21:08:46 agent claude-code progress   {"pct":20,"note":"Picked up PAY-1. Plan: add jitterRatio to RetryPolicy…"}
21:15:21 agent claude-code progress   {"pct":80,"note":"Implemented the fix: src/retry.ts now has a `jitterRatio`…"}
```

Real PR comment posted by the real adapter (excerpt of the second, upserted revision):

```
93% of changed lines auto-cleared.

| lockfiles                        | package-lock.json     | low    | auto_cleared |
| auth                             | src/auth/signature.ts | low    | needs_human  |
| tests                            | test/retry.test.ts    | low    | agent_review |
| retry jitter + attempt budget    | src/retry.ts          | medium | agent_review |
| webhook dead-letter hook         | src/webhook.ts        | medium | agent_review |

**Drift warnings**
- Auth-related changes are unrelated to the webhook retry ticket (PAY-1)
- Lockfile updates are unrelated to the webhook retry fix and should be a separate change
```

Real review submitted on merge-approval:

```
razorpayshikhar | COMMENTED | **Relay verdict: approve** _(posted as a comment review — GitHub does not
                              allow APPROVE on your own pull request)_
                              Unit "auth": matched policy bucket "auth"
```

Notably the real LLM's drift check caught a genuine mistake nobody planted: a stray `tmp/slit_logs.jsonl`
that a `git add -A` had swept into the commit ("Committed agent tooling log file appears unrelated to the
retry/webhook change and should likely be removed before merge"). Removing it is what produced step 9.

### Deviations / real-mode caveats

- **`--json-schema` was deliberately not used.** The CLI supports it and it populates a `structured_output`
  field, but it works by handing the model an internal structured-output tool (`stop_reason: "tool_use"`).
  The brief asked for plain prompt-completion with no tools, so the adapter steers with `--system-prompt` +
  an explicit shape in the prompt and parses tolerantly instead. It's a drop-in upgrade if that constraint
  ever relaxes.
- **"Reuse the prompt templates the fixture adapter keys off" — there were none.** The fixture adapter keys
  off a sha256 of the *canonicalized input*, not a prompt. Closest honest reading: `canonicalize()` was moved
  verbatim from `llm/fixture.ts` into the new `llm/prompts.ts` and is now imported by both, so the fixture's
  cache key and the real adapter's prompt body derive from one definition of "this call's input" (fixture
  hashes are unchanged — there's a test pinning that). The 7 prompt templates themselves are new, hand-
  mirrored from the zod schemas in `packages/shared/src/llm.ts`; if a schema changes, change the matching
  `shape` string (the zod parse is the backstop either way).
- **`LLM_MODE=sim` and `LLM_MODE=fixture` resolve to the same adapter.** In this codebase there is no separate
  "sim LLM" — sim mode always *was* `createFixtureLLM()`. `fixture` is accepted as the explicit spelling
  rather than inventing a third behaviour.
- **`SLACK_MODE=real` still throws** (no Slack credential here). A hard error, not a silent downgrade.
- **GitHub refuses a self-approval** (422 "Can not approve your own pull request"). The demo's PR author and
  reviewer are the same account, so `submitReview` falls back to a `COMMENT` review with a
  `**Relay verdict: approve** _(posted as a comment review — …)_` prefix. Visible on the PR, not hidden. A
  non-self-review 422 still throws. With two GitHub accounts you'd get a real green approval.
- **`prEventPayload` gained a `headSha` field.** Reducers ignore it; the ingester needs it to tell "already
  ingested this exact head" from "pushed again". Found by a test: without it, a PR first seen at sha X kept
  re-emitting `synchronize` for X on every subsequent tick, because the suppressed sync's dedupe key was never
  recorded.
- **Two real bugs the tests/live client caught, both the same shape as ones already in this BUILDLOG:**
  `list_my_work`'s `coalesce(ws.category, '')` fails at *plan* time on a Postgres enum column (`invalid input
  value for enum workflow_category: ""`) regardless of data — fixed with `::text`; and
  `/api/items/:id/delegate-to-claude-code`'s `where id = ${id} or identifier = ${id}` 500s on any non-uuid
  param because PG coerces the literal before considering the `or` — fixed with `id::text`, exactly as
  `/api/agents/:id` was.
- **Known gap (pre-existing, now visible): review units accumulate across re-decompositions.**
  `pipeline.review.completed` inserts a fresh set of `review_units` on every `github.pr.opened|synchronize`
  and never supersedes the previous run's, so PAY-1 ended with 11 units (two generations). Sim mode never
  exposed this because nothing ever pushed twice. The PR *comment* is fine (upserted). Fix would be a
  supersede/replace-by-pr_id step in the reducer — scoped as its own task, not squeezed in here.
- **Transient poll failures are swallowed and retried.** One tick died with
  `TypeError: fetch failed … SocketError: other side closed`; `startGithubIngester` logs it and the next tick
  recovered. Intentional — a flaky network shouldn't kill the loop.
- **Real LLM costs real money.** ~$0.005/call at `claude-sonnet-5`; an F3 run on a small PR is 3-5 calls. The
  agent session that implemented PAY-1 cost ~$1.13 on its own. Sim mode is free — keep it as the default.
- **`RELAY_SANDBOX_DIR` defaults to `$HOME/code/relay-agent-sandbox`**, which is where `docs/AGENT_SETUP.md`
  tells you to clone it. Set it explicitly if you clone elsewhere or the printed command will `cd` nowhere.
- **`pnpm verify` is green: 153 tests** across 8 packages (was 92). New: 36 adapters tests (real LLM + real
  GitHub, mocking the CLI/HTTP boundary), 6 ingester tests, 9 delegation tests, 6 MCP `list_my_work` /
  `search_work_items` tests. `demo-flow.test.ts` (the 5-act sim demo) still passes untouched.

**Commands to know (real mode):**

```bash
# real mode, both ports
GITHUB_MODE=real LLM_MODE=real GITHUB_REPO=razorpayshikhar/relay-agent-sandbox \
RELAY_SANDBOX_DIR=~/code/relay-agent-sandbox pnpm --filter @relay/server dev

pnpm --filter @relay/server llm:smoke                # real LLM, all 7 callsites, prints output
pnpm --filter @relay/server llm:smoke decomposeDiff  # just one
pnpm --filter @relay/server ingest:github --once     # one poll tick, prints what it emitted
RELAY_AGENT_KEY=rk_agent_dev_claude_code ./packages/mcp/bin/relay-mcp   # stdio MCP server by hand
claude mcp list                                      # health-check the registered relay server
```

---

## Atelier reskin (2026-08-20)

The user supplied a design mockup (`Relay Luxury.html`) and required it as the
look and feel of both the web and desktop app. It arrived as a saved
single-file page — the real document was a JSON-escaped HTML string on line 389
of a 520KB archive, with the framework bundle gzipped into line 377. Decoded
and committed:

- `docs/design/relay-atelier-reference.html` — the readable mockup, **source of truth**
- `docs/design/relay-atelier-original.html` — the untouched archive
- `docs/design/ATELIER.md` — extracted tokens, type scale, layout grammar, vocabulary

This **replaced** the Linear-clone skin wholesale rather than layering over it.
The old palette (`#08090a` / `#5e6ad2` / 4–12px radii) is gone.

**What changed:** warm paper-and-ink dual theme (dark default, working light
toggle persisted via `lib/theme.ts`); Instrument Serif display numerals against
`10.5px`/`0.14em` tracked uppercase micro-labels in Inter Tight; hairline rules
instead of cards and shadows; `border-radius: 2px` as the *only* radius. Gold
`--flag` = wants a human, sage `--good` = cleared, indigo `--accent` =
interactive/delegate-authored.

The design also renames the surface, and that copy is treated as part of it:
**Wants you · The ledger · The board · Delegates · Reports**, "Delegates" never
"agents" in user-facing text, "Provenance" for the activity feed, "Delegate
confidence" for trust-in-context, counted declarative headlines ("Four
delegates."). The mockup's honest-about-limits notes were kept in-product.

**Deliberate deviations:**

- **`--ink-faint` in light mode darkened** from the reference `#9A9791` to
  `#84817B`. The reference value is ~2.8:1 on `--paper`, and that tier carries
  every micro-label at 10.5px — unreadable as specified. Dark mode uses the
  reference value unchanged.
- **Fonts via `@fontsource`** (npm, bundled by Vite) rather than hand-downloaded
  woff2 into `public/`. Same outcome — self-hosted, no runtime network, works
  offline in the desktop shell — with less vendored binary in the repo.
- **Identifiers use tabular-nums Inter Tight, not monospace.** The design has no
  monospace UI; `--font-mono` survives only for literal code blocks.
- **`--radius` is a token** so a stray rounded corner reads as a mistake rather
  than a plausible choice.
- **Projects, the `/demo` control panel, and the peek modal are not in the
  mockup** (it covers 7 screens). The same grammar was extended to them rather
  than leaving a third of the app on the old skin.

**Desktop chrome:** window canvas moved to `--paper` (`#121214`), matching what
`AppShell` paints so the transparent title bar reads as one surface. The
pre-paint init script now reads the persisted `relay:theme` key instead of
hardcoding dark, so a window reopened in light mode no longer flashes dark
before React mounts. Native menu bar, window-state persistence, and the event
bridge were left alone.

**Verified** by rendering the running app in a browser — the ledger, Delegates,
and both themes were checked visually, not just compiled. `pnpm verify` green:
**153 tests, 0 type errors**, across all packages.

**Known gaps at time of writing:** the attention queue reads 0 ("nothing wants
you") because `attention_items.score` is never populated — tracked separately;
until then the "Wants you" screen is empty on a fresh seed. Delegates show
"Never seen"/0 sessions until a demo flow or a real agent session runs.

---

## Ask Relay — the in-app AI surface (2026-08-20)

The gap this closes, in the user's words: *"I do not think there is anything AI
in built that I can use. Like ye we have the UI, but what are we even
achieving."* They were right. Relay had six real LLM callsites and **every one
fired from a webhook or a cron**; the only AI a human could trigger by hand was
"Generate" on Reports. There was no way to point AI at a question.

**`POST /api/ask` + `#/ask`.** Deliberately dull, because it has to work on
stage:

```
question → assemble a bounded slice of Postgres → ONE zod-validated LLM call
         → drop every citation/action the graph does not support → return
```

No tool calling, no agent loop, no writes on the answer path.

### Context assembly — `apps/server/src/ask/context.ts`

Selection, not truncation. Issues are scored against the question (named
identifier ≫ focused project ≫ focused team ≫ blocked ≫ wants-a-human ≫ open ≫
priority ≫ recency), the top slice is taken, and then the far end of every
dependency link is pulled in so "blocked by PLT-4" always resolves to a real
row. Comments are attached only to the issues the question is actually about.
Focus is derived from the question: `PAY-3`-shaped refs (only if they exist),
team keys and names, project names (all significant words present counts —
"the payments launch" → Payments Launch), agent names, people, and a
today/recent timeframe switch that changes the event window.

Three rules worth keeping if this is ever extended:

1. **No uuids in the prompt.** Everything is referred to by the handle a human
   would use: `PAY-3`, `ridham`, `claude-platform`, and `A1`/`A2` for pending
   decisions. Smaller prompt, and — more importantly — a proposed action can
   only ever name something the server already resolved. The `AskIndex` (name →
   row id) is built alongside the context and never leaves the server.
2. **Say what was left out.** `context.notes` carries the honest limits *into
   the prompt* ("28 of 41 issues included", "attention scores read 0 because the
   ranking function is not yet wired into the reducers", "Relay has no
   CODEOWNERS, git-blame or calendar ingestion"). `included` counts come back in
   the response, are logged on every request, and are rendered under the answer.
3. **Bounded.** Caps on issues (28), events (70 today / 30 recent), decisions
   (15), review units (12), comments (3 per issue on 8 issues), description and
   comment lengths. A full seeded workspace assembles to ~13.5KB of JSON.

### The trust boundary — `apps/server/src/ask/actions.ts`

**Relay executes; the model only proposes.** `actions[]` renders as buttons a
human clicks, each mapping to an *existing* endpoint (`POST /api/items`,
`PATCH /api/items/:id`, `POST /api/attention/:id/resolve`, or a route change).
Before any of it reaches the browser the server re-validates every payload
against the graph: an unknown issue, handle, agent, team, workflow state or
attention ref is **dropped, not repaired**. `navigate` is restricted to nine
known routes so it can't become an arbitrary-URL primitive. Citations are
sanitised the same way — they render as links, so a citation to a
non-existent issue would be a dead link. Drop counts are logged.

The consequence, which is the honest part of the demo: clicking a proposed
action appends a normal `ui.item.*` event **attributed to the human**, exactly
as if they had used the property menu. Verified live — clicking "Ask
claude-payments for a first pass" produced
`ui.item.delegated · actor_id=shikhar` and nothing else.

### `LLMPort.ask` in both adapters

Follows the established pattern: `Callsite` + `TEMPLATES` entry in
`llm/prompts.ts`, an `askOutputSchema` in `packages/shared/src/llm.ts`, one line
each in `llm/fixture.ts` and `llm/real.ts`. `pnpm --filter @relay/server
llm:smoke ask` exercises it live and assembles its context from the real
`DATABASE_URL` rather than a stub, so the smoke run sends the actual prompt.

**Deviation — ask fixtures are keyed off the question, not the input hash.**
The other seven callsites key on `sha256(canonicalize(input))`, which is exactly
right for them: a fixture recorded from a real run matches byte-for-byte on
replay. `ask` cannot work that way — its input *embeds a live slice of
Postgres*, so the hash changes the moment anything in the workspace changes and
a recorded key would never be hit twice. Ask fixtures are therefore readable
slug files (`fixtures/llm/ask/blocking-payments-launch.json`) selected by token
overlap against the question — ≥60% of the *fixture's* tokens must appear, so a
narrow fixture (`review-pay-3`) never answers about a different issue, and ties
break deterministically. The hash lookup still runs **first**, so
`RECORD_FIXTURES=1` behaves identically to every other callsite, and the seven
existing callsites' keys are untouched (there is still a test pinning
`canonicalize`).

**`default.json` states the limit instead of guessing.** An unanswered question
in sim mode gets "I don't have a recorded answer for that one… sim mode answers
from `fixtures/llm/ask/`; start the server with `LLM_MODE=real` and the same
context goes to the authenticated `claude` CLI." That is the mockup's register —
state the limit plainly, in the product — and it beats a canned non-answer
dressed up as insight.

### Seed enrichment (required, not gold-plating)

The five demo questions could not have *specific, true* answers against the old
seed: ten unowned Todos, no projects with members, no blockers, no links, no
decisions. Enriched entirely through **existing event types**, so nothing is
inserted directly and `pnpm rebuild` still reproduces it:

- per-team leads (PAY→ridham, PLT→kousik, CHK→ananya) and per-project leads
- 10 issues with real descriptions, assignees, priorities, project membership and
  a Backlog→current transition each (so the ledger has actual history)
- 4 delegations, 3 agent sessions with progress notes, 4 comments
- `mcp.handoff` on PLT-2 — claude-platform gives it back with a hypothesis
- `pipeline.dependency.created` — claude-payments raises PLT-4 against Platform,
  which blocks PAY-2 (the F6 path, so the cross-team dependency is real, with
  both link directions and the decision it raised)
- a capability ledger tuned so the four agents land on visibly *explainable*
  scores: claude-payments **100**, claude-platform **65**, claude-code **50**
  (the default — no signal at all), oncall-bot **45**

Side effect worth knowing: the "Wants you" queue is no longer empty on a fresh
seed (two decisions, both Kousik's) and delegates no longer read "Never seen".
`attention_items.score` is still 0 — that gap is unchanged and still tracked
separately; the context says so out loud rather than implying the ranking works.

**Deliberately no PR in the seed.** A `github.pr.opened` event is a live trigger
for the F3 decomposition pipeline, so seeding one makes the workspace look
different depending on whether the server happened to be running during
`pnpm reset` — and stacks a hand-written unit set on top of the pipeline's own.
PRs enter through the `/demo` panel or the real ingester, which is the authentic
path and the one the demo drives. (Found the hard way: the first version of the
enriched seed produced 8 review units and 3 decisions on PAY-3, two generations
deep, because the dev server was up.)

### UI — `apps/web/src/routes/Ask.tsx`

Atelier grammar throughout: tracked eyebrow, serif question line (the input is
the display serif, so it reads as a sentence being composed), hairline bands,
2px radius, `--flag` gold for the actions that write and quiet outline for the
ones that only navigate — gold means a human is authorising something. Answer
markdown goes through the existing `Markdown` component (escape by default, only
`**bold**` and `` `code` ``, every token a React text node, no
`dangerouslySetInnerHTML`, no `rehype-raw`). Citations are clickable
identifiers in `--accent`. Loading, empty (with the five suggested questions),
and error states all present. Relay's own vocabulary — "issues" and "agents",
never "threads"/"delegates".

Nav entry above Inbox, `g q` in the keymap, and ⌘K carries both a jump-to entry
and the five suggested questions, which deep-link through `#/ask?q=…` and
auto-ask on arrival (guarded on the question string, not a mount flag, so
StrictMode's double-invoked effect can't fire two requests — same class of bug
as the demo panel's double-poll).

### Verified by using it

All five questions asked in the running app (`:4000` + `:5173`), dark and light,
plus ⌘K → question → answer, the `?q=` deep link, the unknown-question default
path, and the error state. Two proposed actions clicked through to real events:
"Ask claude-payments for a first pass" → `ui.item.delegated` on PAY-3 attributed
to shikhar; "File it for Checkout anyway" → CHK-4 created in Triage and
navigated to. Real mode smoked live (`llm:smoke ask`, ~11-15s, claude-sonnet-5)
on both a scripted and an unscripted question — the model answered from the
assembled context, cited only real identifiers, and proposed a valid
`resolve_attention` action using the `A1` ref.

**Gotchas found in the browser, not in the tests:**

- `Markdown` only renders `**bold**` and `` `code` ``. Single-asterisk italics
  in an authored fixture showed the literal asterisks on screen. Fixed in all
  five fixtures and now guarded by a test that strips `**` and asserts no `*`
  survives (plus no headings, no HTML, no markdown links).
- `(ms/1000).toFixed(1)` renders a 33ms sim answer as "0.0s". Now shows `33ms`
  under a second.
- The first draft of the low-trust answer opened with "three of the four sit
  below the 50 baseline or on it" — claude-platform is at 65. Caught by reading
  the rendered answer against the real numbers. Rewritten.

`pnpm verify` green — 0 type errors, 63 new tests (27 adapters: the zod schema,
fixture slug matching, every authored fixture, the real adapter's ask path; 36
server: the pure helpers, context assembly against a real DB, the action/citation
sanitizers, and the route including "asking a question appends no event" and "the
proposed action maps onto an endpoint that really exists").

---

## Real Slack — `SLACK_MODE=real`, both directions (2026-08-20)

Slack was the last sim-only port (`slack/real.ts` didn't exist;
`createAdapters` threw for `SLACK_MODE=real`). Both directions are now built.
**Sim is still the default and unchanged** — `demo-flow.test.ts` passes
untouched, and nothing in sim mode reads a Slack env var.

Runbook: **`docs/SLACK_SETUP.md`** (scopes, Socket Mode toggles, event
subscriptions, channel id, env vars, troubleshooting). One-command check:
`pnpm --filter @relay/server slack:smoke`.

### Outbound — Web API, plain `fetch`, no SDK

- `packages/adapters/src/slack/web.ts` — the Slack twin of `github/rest.ts`.
  Form-encoded POSTs to `https://slack.com/api/*`, bearer token, cursor
  pagination, and the two Slack-specific hazards handled explicitly:
  - **HTTP 200 is not success.** Every response is checked for `ok:false`, and
    the thrown `SlackApiError` carries Slack's own error string
    (`channel_not_found`, `missing_scope`, `not_in_channel`, …) — those strings
    *are* the diagnosis. `missing_scope` additionally reports Slack's `needed`
    vs `provided` and says "reinstall".
  - **Rate limits honour `Retry-After`**, whether they arrive as HTTP 429 or as
    `ok:false, error:"ratelimited"` on a 200. Bounded retries (default 2), with
    a `sleep` injection seam so the tests don't actually wait.
  - A non-JSON body (5xx HTML, proxy) becomes `http_<status>`, not a parse crash.
- `packages/adapters/src/slack/real.ts` — the port. `@slack/web-api` was
  deliberately not added: the SDK's value is retry/pagination/typing, and the
  five methods Relay needs are ~120 lines against `fetch`.
- **`SlackPort` grew from 2 methods to 5**: `addReaction`, `resolveChannel`,
  `lookupUser` alongside `postMessage`/`fetchThread`. Sim implements all five, and
  a test asserts `Object.keys(real) === Object.keys(sim)` (same pattern as the
  GitHub adapters). `postMessage` covers both a top-level post and a threaded
  reply via `threadTs` — one method, as the port always was.
- **Channel references are normalised to ids inside the adapter.** Relay's
  `teams.slack_channel` holds `#payments-eng`-style names, `chat.postMessage`'s
  name support is deprecated and `conversations.replies` never accepted names.
  So a name is resolved through `conversations.list` (asking for
  `public_channel,private_channel`) and memoised per process; an id short-circuits
  with no round trip at all. Existing seed data therefore works in real mode with
  no pipeline changes.
- **`addReaction` treats `already_reacted` as success.** Side effects are
  claim-first, but a crash between the claim append and the API call means a
  retry can re-add — making that a no-op keeps the retry honest. Sim has the
  same contract.

### Inbound — Socket Mode is the default path

`packages/adapters/src/slack/socket.ts`. Socket Mode, not the Events API,
because **it needs no public URL and no tunnel** — the right shape for a laptop
demo, exactly the same reasoning that made real-mode GitHub a poller.

`apps.connections.open` (app-level token) → `wss://` → `hello` → envelopes.
**Every envelope is acked before any work happens** (Slack redelivers anything
unacked after 3s, and an `appendEvent` + pipeline dispatch can outlive that
budget); a handler that throws is logged and swallowed so one bad event can't
kill the connection. `disconnect` envelopes and unexpected closes both reconnect
with exponential backoff + **full jitter**, capped at 30s and reset on `hello`.
No `ws` dependency — Node 22+ has a global `WebSocket`, injected via a
`MinimalSocket` seam so tests use a double.

`apps/server/src/ingest/slack-socket.ts` is the ingester (envelope →
`appendEvent`), started from `index.ts` when `SLACK_MODE=real` **and**
`SLACK_APP_TOKEN` is set; if the mode is real but the token is absent the server
logs a specific warning at boot (outbound works, nothing inbound arrives) rather
than looking healthy.

**One translator for both transports.** `apps/server/src/slack-events.ts` is the
single `slack.*` payload builder — the same relationship `github-events.ts` has
with the webhook + poller. `routes/webhooks.ts` was refactored onto it (its
inline translation is gone), so Socket Mode is a *transport*, not a second code
path. Both derive `dedupeKey` from Slack's own `event_id`, so running Socket Mode
and a tunnelled webhook simultaneously processes each event **once**. Translated:
`reaction_added` (the 🎫 → F2), `message`, `app_mention` (new type), `block_actions`.
Anything else returns `null` → the route 200s `{skipped:true}` and the socket acks.

- **Echo filter, and why it matters.** Relay posts drafts into threads. A bot
  message ingested as a new `slack.message` is an unbounded, *silent* feedback
  loop, so messages with a `bot_id` — or authored by `SLACK_BOT_USER_ID` — are
  dropped, as are `channel_join`/`message_changed`/`message_deleted` subtypes.

### HTTP Events API kept as the documented alternative

`POST /webhooks/slack` still works, and gained the two things it was missing:

- the **`url_verification` challenge** handshake (echoes `challenge` verbatim),
  which is what makes pasting a Request URL into the app config go green;
- a **replay window**. `verifySlackSignature` was signature-only, and a valid
  HMAC never expires, so a captured delivery could be replayed at will. Added
  `slackTimestampFresh()` (±300s, symmetric — a future-dated timestamp is just as
  suspicious) as a *separate* function rather than folding it into the verifier,
  so "authentic bytes" and "fresh delivery" stay independently testable and the
  existing `webhook-sig.test.ts` needed no change. The replay CLI and `/demo`
  panel already sign with live timestamps, so sim mode is unaffected.

### Architecture invariants held

- Every state change still goes through `appendEvent()`. The ingester only
  appends; it never calls a `SlackPort` method.
- **No adapter call was added to any reducer.** Outbound Slack stays in pipelines
  behind `claimOnce`, so `pnpm rebuild` replays the whole log without firing a
  single message at a live workspace. This is the constraint the whole design
  bends around.
- One pipeline, two implementations behind one port, selected by `SLACK_MODE`.
  No `if (mode === 'real')` anywhere outside the factory and the two startup
  guards.

### `.env` is now actually read (`apps/server/src/env.ts`)

Relay had **no `.env` loader**: every earlier real-mode credential came from
somewhere else (`gh auth token`, the logged-in `claude` CLI), so `.env` was
documentation and the runbooks passed variables inline. Slack's tokens have
nowhere else to live and `.env` is where the docs say to paste them — without a
loader `slack:smoke` would have worked (inline vars) while the *server* saw
nothing, which is the worst possible split. `loadDotEnv()` uses Node's built-in
`process.loadEnvFile` (no `dotenv` dependency), is called from `index.ts` and the
smoke script, treats a missing file as fine, and **lets real shell env win** — so
`SLACK_MODE=real pnpm …` still overrides the file and CI is untouched.
Caveat: `SLACK_API_URL` (a test-only override) is read at module load, before the
loader runs, so it must come from the shell.

### Verified

- `pnpm verify` green: **338 tests, 0 type errors** across 7 test-bearing
  packages (web 30 · shared 2 · core 38 · db 2 · adapters 131 · mcp 10 ·
  server 125). The total keeps moving as the other agents land work — it was 337
  an hour earlier. Slack contributed **64 new tests** — 43 in adapters (31 web
  client + real port, 12 Socket Mode client) and 21 in server (translator,
  webhook route incl. the replay-window rejection, freshness helper, ingester).
  The rest of the growth from 153 is other agents' work landing in the same
  window.
- **`slack:smoke` refuses gracefully with no credentials** — names each missing
  variable, says where in the Slack UI to get it, points at the runbook, exits 2,
  and never touches the network. Confirmed by running it with the vars unset.
- **The whole outbound smoke path walked green against a local stub** of
  `slack.com/api` (`SLACK_API_URL` override): `auth.test` → channel resolve →
  post → threaded reply → reaction → thread read-back → `apps.connections.open`.
- **The inbound path walked green with a real WebSocket handshake** against a
  local `ws` server: `apps.connections.open` → global `WebSocket` connect →
  `hello` → `events_api` envelope → **ack observed on the server side** →
  `slack.reaction_added` row in Postgres with `dedupe_key = slack:EvLive1`. This
  exercised the real client and the real ingester, not a mock.
- `demo-flow.test.ts` (5-act sim demo) passes **untouched**.

### Not verified — needs the user's credentials

**Nothing was posted to a live Slack workspace.** No token, signing secret or
app token was requested, guessed, read from a secret store, or hardcoded — every
credential is read from env at call time. So these remain unproven until the user
runs `slack:smoke` with their own values:

- that the specific scope set is sufficient in a real workspace (in particular
  `groups:history`/`groups:read` against the private `#relay-hack`);
- real Slack's exact `ok:false` strings and `Retry-After` behaviour under a
  genuine rate limit;
- a real `apps.connections.open` → `wss://slack.com` connection and real event
  delivery latency;
- whether the workspace's existing "Common Platform Agent" app is one the user
  can retrieve a bot token for at all — if it's managed by an internal agent
  platform, its token lives in that platform's secret store and the fix is a
  dedicated Relay app. `docs/SLACK_SETUP.md` §6 covers both cases, and
  `slack:smoke` prints that exact diagnosis when `auth.test` returns
  `invalid_auth`/`not_authed`.

### Deviations / notes

- **`SlackPort` is a breaking interface widening** (2 → 5 methods). Only the two
  factories construct it, both updated; no pipeline signature changed.
- **`groups:read` was added to the scope list** in the brief. Without it a
  *private* channel can't be found by name and `is_member` can't be read — and
  the failure mode is a silent empty list, not an error.
- **`SLACK_BOT_USER_ID` is a new, optional env var** not in the brief's list. It
  is not a credential (it's public), and it's how the echo filter works when a
  message arrives with a `user` rather than a `bot_id`. `slack:smoke` prints the
  value to paste.
- **Three other agents were working this repo concurrently, so five shared files
  carry their in-flight edits into the Slack commit**: `packages/adapters/src/
  types.ts` (`LLMPort.ask`), `packages/adapters/src/index.ts` +
  `apps/server/src/adapters-factory.ts` + `apps/server/src/config.ts` +
  `apps/server/src/index.ts` (the agent-run/agentwork feature) and
  `apps/server/package.json` (`@relay/mcp` dep). Their hunks interleave with the
  Slack hunks in the same import lists and object literals, so splitting them
  would have meant rewriting their code. Nothing was reverted and nothing was
  lost — but **that commit's snapshot does not build on its own**, because those
  files import modules (`./agent-run/*`, `./agentwork/*`) that were still
  untracked and belong to the agents who own them. It reconciles as soon as they
  commit. The *working tree* was green throughout: `pnpm verify` 337 tests.
- **Nothing was added to `apps/web`.** The `/demo` panel's Slack column still
  drives sim mode through `/api/demo/*`; a real-mode control surface wasn't in
  scope. `sim`'s `addReaction` does persist reactions into `sim_state` so a panel
  could render them.
- **Slash commands and interactive acks are translated but not handled.**
  `slack.interactive` is appended (as it always was); nothing consumes it yet,
  and Socket Mode's `accepts_response_payload` path is not used.

---

## Autonomous agent runs — one click in the UI produces a real PR (2026-08-20)

The gap this closes, in the user's words: *"I do not think there is anything AI
in built that I can use. Like ye we have the UI, but what are we even
achieving."* They were right about one thing specifically —
`DelegateToClaudeCode.tsx` set a delegate and then **handed the human a command
to paste into a terminal**. Its own comment said "Relay never spawns a coding
agent itself." From inside the app, no AI ever did anything.

Now clicking **Run it** on an issue makes Relay's *server* spawn a real headless
Claude Code session with Relay's own MCP server attached, let it work in the
sandbox checkout, then commit, push and open a pull request on its behalf — and
Relay's existing ingester picks up its own PR, F3 decomposes it, and a decision
card lands in the Inbox. The loop closes on itself.

Almost every piece already existed. What was missing was the spawn plus the
git/PR automation, so that is what was built; nothing was reimplemented.

### The flow

| # | step | who |
|---|------|-----|
| 1 | `POST /api/items/:id/agent-run` — delegates (delegate = agent, assignee stays the human) and admits the run | the UI's Run control |
| 2 | guards run, `agent.run.spawned` appended, response returns immediately | runner |
| 3 | `git checkout -B relay/<TEAM-N>-<slug> origin/<default>` | `GitPort` |
| 4 | **a real `claude -p` session** with `--mcp-config … --strict-mcp-config`; it calls `get_work_item`, edits files, runs tests, and narrates back through `update_progress` | `CodingAgentPort` |
| 5 | commit the enumerated changed paths (never `git add -A`) → `agent.run.committed` | `GitPort` |
| 6 | **autonomy gate** — stop here and report what it *would* have pushed, or continue | guards |
| 7 | push → `agent.run.pushed`; open the PR → `agent.run.pr_opened` | `GitPort` / `PullRequestPort` |
| 8 | append `github.pr.opened` under the **poller's own dedupe key** → the existing F3 pipeline → review units + Inbox card | runner, then untouched existing code |

### One runner, adapters behind it

`apps/server/src/agent-run/runner.ts` is the only state machine. Sim and real
differ only in three ports (`packages/adapters/src/agentwork/`), switched by the
same `GITHUB_MODE` that already switches the review surface:

| port | sim | real |
|---|---|---|
| `CodingAgentPort` | a scripted session that narrates through the *real* MCP `update_progress` tool and hands over a deterministic diff | `claude -p --output-format stream-json` with Relay's MCP attached |
| `GitPort` | no working tree; sha is a hash of the diff; `push` is a no-op | the `git` CLI in the sandbox checkout |
| `PullRequestPort` | writes a `github_pr` row into `sim_state`, which is exactly where the existing sim `GitHubPort.getPR` reads from | `POST /repos/:repo/pulls` |

Consequences worth stating:

- **`GITHUB_MODE=sim` (the default, zero credentials) runs the whole thing.** It
  emits the same event sequence, the same live Provenance narration, and ends at
  a simulated PR the existing sim GitHub path decomposes. The demo is runnable on
  a plane.
- **Relay ingesting its own PR is not a second ingest path.** The runner appends
  the event `prEventInput()` builds for the webhook route and the poller, under
  `pollDedupeKey(repo, n, 'opened')`. Verified live: after the real run the poller
  ticked for minutes and emitted nothing — exactly one `github.pr.opened` for
  PR #2, and no spurious `synchronize` (the poller compares
  `payload->>'headSha'`). The event log stays the only cursor.
- **The three ports are deliberately *not* on `GitHubPort`.** That port is the
  inbound review surface pipelines use, with a test pinning its sim/real method
  parity. Opening a PR is a different capability with a different blast radius and
  its own gate.
- The sim session's diff mirrors what the first real agent run in this repo
  actually did, including one out-of-scope touch under `src/auth/**` — so a sim
  run still produces a mixed verdict set and a real Inbox card, rather than
  pretending an agent is tidier than it is.

### The four safety guards (`apps/server/src/agent-run/guards.ts`)

Pure functions, individually tested, and called **twice** — once before the
session, once immediately before the push, because a session can run for fifteen
minutes and config can change underneath it.

1. **Sandbox repo only.** The target is what `git remote get-url origin` says,
   not what config claims. Hard-fails if the owner is `razorpay` (case- and
   form-insensitive: URL, ssh, `.git`), if the target isn't the configured
   `RELAY_SANDBOX_REPO`, or if the repo is malformed. In real mode `GITHUB_REPO`
   is checked too — a PR opened in one repo and ingested from another is a
   misconfiguration, and that is exactly when a silent fallback is most
   dangerous. `resolveSandboxRepo()` additionally **refuses to inherit a
   razorpay-owned `GITHUB_REPO`**, whose dev default is `razorpay/pg-router`.
2. **Never push a default branch.** The branch is *computed*
   (`relay/<TEAM-N>-<slug>`), never supplied. Refused if it resolves to
   main/master/trunk/develop/production/…, to the repo's actual default branch,
   or to a malformed ref (`-x`, `a..b`, `relay/main`, whitespace). The identifier
   stays in the name because `extractRefs()` reads the head branch to link the PR
   back to the ticket.
3. **The push+PR autonomy gate.** `pr` requires **both** `GITHUB_MODE=real` and
   `RELAY_AGENT_AUTONOMY=pr`, spelled exactly. Real mode without the flag →
   `local`: spawn, work, commit locally, then stop and report `wouldPush`
   (`{repo, branch, base}`) in the event and in the panel. Sim mode →
   `simulated`, **flag or no flag**, so a stray click during a sim-mode demo
   cannot reach GitHub — the adapters behind the runner write to `sim_state`, not
   the network.
4. **Everything is event-sourced.** Six new types
   (`agent.run.spawned|progress|committed|pushed|pr_opened|failed`), added to the
   catalog in `packages/shared/src/events.ts` (`agentRunStageValues`,
   `agentRunEventTypes`, plus an `agent_run` touched kind). The `agent_runs` table
   is written *only* by `packages/core/src/reducers/agent-run.ts`; the runner
   never touches derived state and the reducer never calls an adapter. There is a
   test that truncates `agent_runs`, replays the log, and asserts the run's final
   status/PR/sha/files/progress come back byte-identical.

Tests: `apps/server/test/agent-run-guards.test.ts` (18, the guards as pure
functions) and `apps/server/test/agent-run.test.ts` (20, the guards again at
runner level against a real Postgres — a hostile `origin` remote, a mismatched
sandbox, a razorpay `GITHUB_REPO`, a default-branch collision *discovered only
after the session*, the gate in all three states, and the replay).

### Timeouts, cancellation, concurrency

- **Hard wall-clock cap in the runner**, not only in the adapter, so it holds
  whatever is behind the port and also covers the git and PR steps —
  `RELAY_AGENT_TIMEOUT_MS`, default 15 min. The real adapter additionally
  SIGTERMs then SIGKILLs the child, because a process that ignores an abort still
  has to die. A test proves the cap fires against a session that ignores the
  abort entirely, and that the reason reads `timed out after …`, not `cancelled`.
- **Killable from the UI.** `POST /api/agent-runs/:id/cancel` aborts the child;
  the runner's catch turns that into `agent.run.failed` with reason `cancelled`.
  If this process no longer owns the run (server restarted), the route emits the
  event itself, so a row never sticks on `running`.
- **One live run per issue**, enforced by a *partial unique index*
  (`agent_runs_one_live_per_item … where status = 'running'`) rather than a racy
  pre-check: the second `spawned` append fails inside the reducer's transaction
  and the route answers 409.
- **Orphan reaping at boot** (`reapOrphanRuns`): a run still `running` after a
  restart is closed out with a real `failed` event — otherwise it would also block
  the concurrency guard forever.

### Verified by doing it

**Sim mode, in a browser** (`:4000` + `:5173`, screenshots taken at each step):
clicked **Run it** on PAY-3 → the rail switched to `Running… / Cancel`, `WORKING
75%` with the hairline meter, and the Provenance feed filled in **live over WS**
with `run.spawned`, then `progress.posted · Picked up PAY-3 · 10%` → `30%` →
`55%` → `75%` → `88%`, every line attributed to *Claude Code* with the indigo
delegate edge. Then `PULL REQUEST OPEN 100%`, the issue auto-transitioned to **In
Review** with the gold **NEEDS A HUMAN** flag, **4 review units** rendered on the
thread (docs → auto cleared, tests → agent review, auth ×2 → needs human), and
switching the user to `ridham` (the PAY lead) showed **2 decision cards in the
Inbox**. Cancel was verified separately on PLT-1: `STOPPED · cancelled`, Run
control restored, `run.failed · cancelled` in the feed.

**Real mode, end to end — a real pull request:**
**https://github.com/razorpayshikhar/relay-agent-sandbox/pull/2**

Server booted with `GITHUB_MODE=real LLM_MODE=real RELAY_AGENT_AUTONOMY=pr`. One
`POST /api/items/PAY-5/agent-run` produced, unattended: a real `claude` session
that called `mcp__relay__get_work_item` and `mcp__relay__update_progress`, read
and grepped the repo, edited `src/payments/capture.ts`, wrote
`test/capture.test.ts` (39 lines), ran the suite, and reported back — then Relay
committed `8407a803`, pushed `relay/PAY-5-capture-validation-lets-a-partia`, and
opened PR #2 titled `PAY-5: Capture validation lets a partial capture exceed the
authorized amount` against `main`. The ingest event then drove F3 → `payments`
(needs_human) + `tests` (agent_review) review units → an Inbox card for the PAY
lead. The real session's own words are in PAY-5's Provenance feed:

```
run.spawned · relay/PAY-5-capture-validation-lets-a-partia · pr
progress.posted · Read ticket context. Plan: inspect src/payments/capture.ts, add a
  guard rejecting captures where amount exceeds (authorized - already captured)…
progress.posted · Fixed: validateCapture now checks amount against (authorized -
  alreadyCaptured) instead of just authorized. Added test/capture.test.ts covering
  partial-capture overflow, exact-exhaustion, and existing edge cases. · 100%
run.committed · 8407a803 · src/payments/capture.ts, test/capture.test.ts
run.pr_opened · razorpayshikhar/relay-agent-sandbox#2
```

### Two fixes the verification forced

- **The WS bridge could not see cross-process writes.** `onCommitted`
  (packages/core) only fires for in-process appends, and a spawned session's
  `update_progress` calls go through the **stdio MCP server, a different
  process**. So the headline claim — an agent's progress landing live in the
  Provenance feed — would in real mode have waited on the UI's 15s fallback poll.
  Fixed by adding `onBusEvent()` to `bus.ts` (the LISTEN/NOTIFY path already
  fetches the full row) and subscribing `ws.ts` to both, deduped by `seq`. This
  closes the gap flagged in the Phase 2 deviations above.
- **`apps/server/scripts/reset.ts` did not truncate `agent_runs`.** A reset would
  have left stale `running` rows that block the concurrency guard forever. Added
  there and in `rebuild.ts`, `testing.ts` and `/api/demo/reset`.

### Deviations / notes

- **`--setting-sources ''` on the spawned session, established empirically.** A
  probe run without it loaded five of this machine's plugins and fired
  `SessionStart` hooks before touching the ticket — a cost hazard and a
  correctness one (an installed "mandatory skill" can redirect the session away
  from the work). The real LLM adapter already does this for the same reason.
  `--bare` was rejected: it forces `ANTHROPIC_API_KEY`-only auth, and this
  machine authenticates via the CLI's own OAuth.
- **`--permission-mode acceptEdits` + an explicit `--allowedTools` allowlist**
  (`Read,Edit,Write,MultiEdit,Glob,Grep,TodoWrite,Bash,mcp__relay`), both
  env-overridable. `--dangerously-skip-permissions` is *not* used and there is a
  test asserting the argv never contains it. Verified live that MCP tool calls are
  auto-approved under this combination (`permission_denials: []`). The session is
  told, in the prompt and by the allowlist, **not to run git** — Relay does the
  branching/committing/pushing itself, behind guards 1-3, so a session cannot
  route around them.
- **`git add -A` is not used.** Paths are enumerated from `git status --porcelain`
  and filtered through `EXCLUDED_FROM_COMMIT` (`tmp/`, `node_modules/`, `.env*`,
  `*.log`, `.claude/`, `dist/`, `coverage/`), and what was left out is recorded in
  the `committed` event. This is the lesson from the first real agent run in this
  repo, which swept a stray `tmp/slit_logs.jsonl` into its commit — the LLM drift
  check is what caught it. There is a test using that exact filename.
- **`push --force-with-lease` on a re-run**, and `createPR` reuses the open PR on
  GitHub's 422 "already exists". Safe by construction: guard 2 has already refused
  anything resolving to a default/protected branch, so a force here can only touch
  a `relay/*` branch.
- **The old copy-the-command path is kept**, behind a quiet `Or drive it yourself`
  affordance, and `POST /api/items/:id/delegate-to-claude-code` is unchanged (its
  9 tests still pass, including the one asserting the printed command contains no
  `--dangerously-*`/`-p`). It is no longer the primary path.
- **`DelegateToClaudeCode.tsx` was still on the retired Linear skin** —
  `var(--border-default)`, `borderRadius: 6`, `var(--red)`. Rebuilt in Atelier:
  `--rule`/`--ink`/`--flag`, `var(--radius)`, `btn btn-primary btn-small` and
  `btn-quiet`, tracked micro-labels, a 2px hairline meter instead of a rounded
  progress bar, delegate-authored narration carrying the indigo edge.
- **`RELAY_SANDBOX_DIR` is now `~`-expanded** (`expandHome` in `config.ts`).
  `.env.example` documents it with a `~`, which a shell expands but `spawn`'s
  `cwd` does not — an unexpanded value would fail every run with an opaque ENOENT.
- **`apps/server` now depends on `@relay/mcp`**, so the runner narrates by calling
  the *same* `updateProgress` tool function a real session calls over stdio,
  rather than hand-rolling a second `mcp.progress.updated` emitter. That is what
  makes the sim run's Provenance feed indistinguishable from a real one.
- **`agent.run.pr_opened` deliberately inserts no `links` row.** The
  `github.pr.opened` reducer owns PR→ticket linking for every trigger; doing it in
  both showed the ticket the same PR twice (caught live, fixed).
- **What could not be verified.** The **real PR comment** F3 posts was claimed by
  a *second* Relay server running against the same database in this session (a
  colleague agent's sim-mode dev server on `:4000`, while the real-mode one ran on
  `:4010`). `claimOnce` correctly let exactly one process perform the side effect —
  and the sim one won, so the analysis comment landed in `sim_state` rather than on
  PR #2. That is an artifact of two buses on one database, not a code path: the
  real `upsertComment` is untouched and was verified live in the previous session.
  Same cause for the duplicated review units / Inbox cards on PAY-3 and PAY-5 —
  both servers dispatched the one ingest event. With a single server, don't expect
  either.
- **`pnpm verify` is green: 338 tests** across 8 packages, 0 type errors (was 153
  before this and the concurrent Ask/Slack work). This feature adds 58:
  18 guard, 20 runner/route, 20 agentwork adapter.

**Commands to know:**

```bash
# sim (default, no credentials) — Run it works out of the box
pnpm --filter @relay/server dev

# real, autonomous, opens a real PR
GITHUB_MODE=real LLM_MODE=real RELAY_AGENT_AUTONOMY=pr \
GITHUB_REPO=razorpayshikhar/relay-agent-sandbox \
RELAY_SANDBOX_REPO=razorpayshikhar/relay-agent-sandbox \
RELAY_SANDBOX_DIR=~/code/relay-agent-sandbox \
  pnpm --filter @relay/server dev

# real, but hold at a local commit and report what it would have pushed
GITHUB_MODE=real LLM_MODE=real GITHUB_REPO=… pnpm --filter @relay/server dev
```
