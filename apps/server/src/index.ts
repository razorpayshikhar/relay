import { createDb } from '@relay/db'
import { buildApp } from './app'
import { loadDotEnv } from './env'
import { loadConfig } from './config'
import { createAdapters } from './adapters-factory'
import { startBus, type PipelineCtx } from './bus'
import { startCron } from './cron'
import { startGithubIngester } from './ingest/github-poll'
import { startSlackIngester } from './ingest/slack-socket'
import { reapOrphanRuns } from './agent-run/runner'
import { reapOrphanPlanRuns } from './spec-plan/routes'
import { registerRollupPipeline } from './spec-plan/rollup'
import './pipelines/review'
import './pipelines/draft'
import './pipelines/dependency'
import './pipelines/inbox'
import './pipelines/standup'
import './pipelines/incident'

// Reads the repo-root .env if present; anything already set in the shell wins.
loadDotEnv()

const cfg = loadConfig(process.env)
const db = createDb(cfg.databaseUrl)
const adapters = createAdapters(db, cfg)
const ctx: PipelineCtx = { db, adapters, config: cfg }

// Task Done → story Done → epic Done. Registered before the bus starts so the
// boot-time catch-up scan sees it.
registerRollupPipeline()

const bus = startBus(ctx)
const cronHandle = startCron(ctx)
const app = buildApp(cfg, ctx)

// Real mode has no public webhook URL, so PRs arrive by polling instead. Sim
// mode keeps its signed webhooks and never starts this.
cfg.logger = { info: (o, m) => app.log.info(o as object, m), error: (o, m) => app.log.error(o as object, m) }
const ingester =
  cfg.modes.github === 'real' ? startGithubIngester({ db, config: cfg }) : { stop: () => {}, tick: undefined }

// A merge Relay performs is a change to the repo Relay is already polling, so it
// closes its own loop through the ingester rather than through a second code
// path — this just means it doesn't have to wait for the next tick.
ctx.ingesterTick = ingester.tick

/**
 * Real Slack's inbound half. Socket Mode is the default (and only automatic)
 * inbound path: it dials out over WSS, so it needs no public URL and no tunnel
 * — the right shape for a laptop demo. The signed `/webhooks/slack` route stays
 * registered either way for anyone who'd rather tunnel; both transports feed the
 * same translator (`slack-events.ts`) and the same dedupe keys, so running both
 * is safe.
 */
const slackIngester =
  cfg.modes.slack === 'real' && cfg.slack.appToken
    ? startSlackIngester({ db, config: cfg })
    : { stop: async () => {} }

if (cfg.modes.slack === 'real' && !cfg.slack.appToken) {
  app.log.warn(
    'SLACK_MODE=real but SLACK_APP_TOKEN is unset — outbound Slack works, but no events will arrive. ' +
      'Generate an app-level token with connections:write (see docs/SLACK_SETUP.md), or tunnel /webhooks/slack instead.',
  )
}

// A spawned session is owned by this process. Anything still marked `running`
// after a restart is orphaned — close it out with a real `agent.run.failed`
// event so the row is honest and the one-live-run-per-issue guard unblocks.
reapOrphanRuns(db)
  .then((n) => n > 0 && app.log.warn(`reaped ${n} orphaned agent run(s) from a previous process`))
  .catch((err) => app.log.error({ err }, 'failed to reap orphaned agent runs'))

// Same for a plan run: its scheduler lived in the dead process, so a `running`
// row is a ghost holding the one-live-per-story guard.
reapOrphanPlanRuns(ctx)
  .then((n) => n > 0 && app.log.warn(`reaped ${n} orphaned plan run(s) from a previous process`))
  .catch((err) => app.log.error({ err }, 'failed to reap orphaned plan runs'))

app
  .listen({ port: cfg.port, host: '127.0.0.1' })
  .then(() =>
    app.log.info(
      `relay server listening on :${cfg.port} — modes github=${cfg.modes.github} llm=${cfg.modes.llm} slack=${cfg.modes.slack}` +
        (cfg.modes.github === 'real' ? ` · polling ${cfg.githubRepo} every ${cfg.githubPollMs}ms` : '') +
        (cfg.modes.slack === 'real' && cfg.slack.appToken ? ' · slack socket mode connecting' : ''),
    ),
  )
  .catch((err) => {
    app.log.error(err)
    process.exit(1)
  })

process.on('SIGTERM', async () => {
  cronHandle.stop()
  ingester.stop()
  await slackIngester.stop()
  await bus.stop()
  await app.close()
  process.exit(0)
})
