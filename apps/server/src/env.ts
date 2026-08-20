import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Loads the repo-root `.env` into `process.env`, if it exists.
 *
 * Relay had no `.env` loader before real Slack: every earlier real-mode
 * credential came from somewhere else (`gh auth token`, the logged-in `claude`
 * CLI), so `.env` was documentation and the runbooks passed variables inline.
 * Slack's tokens have nowhere else to live, and `.env` is where `.env.example`
 * and `docs/SLACK_SETUP.md` tell you to paste them — so the file has to actually
 * be read, or the smoke test would pass while the server saw nothing.
 *
 * Uses Node's built-in `process.loadEnvFile` (no `dotenv` dependency). Real
 * environment variables win: anything already set in the shell is left alone, so
 * `SLACK_MODE=real pnpm …` still overrides the file, and CI is unaffected.
 * A missing file is not an error — sim mode needs no `.env` at all.
 */

/** apps/server/src/env.ts → repo root is three directories up. */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

let loaded = false

export function loadDotEnv(path = join(REPO_ROOT, '.env')): { loaded: boolean; path: string } {
  if (loaded) return { loaded: true, path }
  try {
    process.loadEnvFile(path)
    loaded = true
  } catch {
    // ENOENT (no .env) or an unparseable file — neither is fatal. Every value
    // has a documented default or a clear "not set" error at the point of use.
  }
  return { loaded, path }
}
