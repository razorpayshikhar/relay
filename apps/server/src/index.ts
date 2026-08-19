import { createDb } from '@relay/db'
import { buildApp } from './app'
import { loadConfig } from './config'
import { createAdapters } from './adapters-factory'
import { startBus } from './bus'
import { startCron } from './cron'
import { startGithubIngester } from './ingest/github-poll'
import './pipelines/review'
import './pipelines/draft'
import './pipelines/dependency'
import './pipelines/inbox'
import './pipelines/standup'
import './pipelines/incident'

const cfg = loadConfig(process.env)
const db = createDb(cfg.databaseUrl)
const adapters = createAdapters(db, cfg)
const ctx = { db, adapters, config: cfg }

const bus = startBus(ctx)
const cronHandle = startCron(ctx)
const app = buildApp(cfg, ctx)

// Real mode has no public webhook URL, so PRs arrive by polling instead. Sim
// mode keeps its signed webhooks and never starts this.
cfg.logger = { info: (o, m) => app.log.info(o as object, m), error: (o, m) => app.log.error(o as object, m) }
const ingester =
  cfg.modes.github === 'real' ? startGithubIngester({ db, config: cfg }) : { stop: () => {} }

app
  .listen({ port: cfg.port, host: '127.0.0.1' })
  .then(() =>
    app.log.info(
      `relay server listening on :${cfg.port} — modes github=${cfg.modes.github} llm=${cfg.modes.llm} slack=${cfg.modes.slack}` +
        (cfg.modes.github === 'real' ? ` · polling ${cfg.githubRepo} every ${cfg.githubPollMs}ms` : ''),
    ),
  )
  .catch((err) => {
    app.log.error(err)
    process.exit(1)
  })

process.on('SIGTERM', async () => {
  cronHandle.stop()
  ingester.stop()
  await bus.stop()
  await app.close()
  process.exit(0)
})
