/**
 * Standalone real-mode GitHub ingester.
 *
 *   pnpm --filter @relay/server ingest:github          # loop forever
 *   pnpm --filter @relay/server ingest:github --once    # one tick, then exit
 *
 * The server auto-starts this same loop in-process when GITHUB_MODE=real; this
 * CLI exists for a one-shot catch-up or for running the ingester separately from
 * the API process.
 */
import { createDb } from '@relay/db'
import { loadConfig } from '../src/config'
import { pollOnce, startGithubIngester } from '../src/ingest/github-poll'

const config = loadConfig(process.env)
const logger = {
  info: (o: unknown, m?: string) => console.log(m ?? '', JSON.stringify(o)),
  error: (o: unknown, m?: string) => console.error(m ?? '', JSON.stringify(o)),
}
const cfg = { ...config, logger }

if (cfg.modes.github !== 'real') {
  console.error(`GITHUB_MODE is "${cfg.modes.github}" — the ingester only runs in real mode (sim mode uses signed webhooks).`)
  process.exit(1)
}

const db = createDb(cfg.databaseUrl)
const once = process.argv.includes('--once')

async function main() {
  console.log(`ingesting ${cfg.githubRepo} (${once ? 'one tick' : `every ${cfg.githubPollMs}ms`})`)
  if (once) {
    const res = await pollOnce({ db, config: cfg })
    console.log(JSON.stringify(res, null, 2))
    process.exit(0)
  }
  const handle = startGithubIngester({ db, config: cfg })
  process.on('SIGINT', () => {
    handle.stop()
    process.exit(0)
  })
  // Keep the process alive.
  await new Promise(() => {})
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
