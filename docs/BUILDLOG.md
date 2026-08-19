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
