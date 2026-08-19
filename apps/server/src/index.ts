import { buildApp } from './app'
import { loadConfig } from './config'

const cfg = loadConfig(process.env)
const app = buildApp(cfg)

app
  .listen({ port: cfg.port, host: '127.0.0.1' })
  .then(() => app.log.info(`relay server listening on :${cfg.port}`))
  .catch((err) => {
    app.log.error(err)
    process.exit(1)
  })
