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

## Phase 1 — NOT STARTED

Task 1.1 (Drizzle schema, 21 tables + migrations + test harness) is next. This is the highest-leverage
remaining task — appendEvent/reducers/identifier allocation/seed/rebuild all depend on it. Read spec §3.1 for
the exact table/column list before starting; the plan's task 1.1 test asserts all 21 tables + the named
indexes exist post-migration.
