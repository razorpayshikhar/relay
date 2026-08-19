import { createDb } from '@relay/db'
import { buildApp } from './app'
import { loadConfig } from './config'
import { createAdapters } from './adapters-factory'
import { startBus } from './bus'
import { startCron } from './cron'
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

app
  .listen({ port: cfg.port, host: '127.0.0.1' })
  .then(() => app.log.info(`relay server listening on :${cfg.port}`))
  .catch((err) => {
    app.log.error(err)
    process.exit(1)
  })

process.on('SIGTERM', async () => {
  cronHandle.stop()
  await bus.stop()
  await app.close()
  process.exit(0)
})
