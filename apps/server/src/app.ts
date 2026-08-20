import Fastify, { type FastifyInstance } from 'fastify'
import type { RelayConfig } from './config'
import type { PipelineCtx } from './bus'
import { registerWebhookRoutes } from './routes/webhooks'
import { registerApiRoutes } from './routes/api'
import { registerDemoRoutes } from './routes/demo'
import { registerAskRoutes } from './routes/ask'
import { registerAgentRunRoutes } from './routes/agent-runs'
import { registerPrRoutes } from './routes/pr'
import { registerSpecPlanRoutes } from './spec-plan/routes'
import { registerWsRoute } from './ws'

export function buildApp(cfg: RelayConfig, ctx?: PipelineCtx): FastifyInstance {
  const app = Fastify({ logger: true })

  // Capture the raw request body for webhook signature verification — signatures
  // are computed over the exact bytes received, not the re-serialized JSON.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    ;(req as any).rawBody = body as string
    try {
      done(null, body ? JSON.parse(body as string) : {})
    } catch (err) {
      done(err as Error, undefined)
    }
  })

  app.get('/healthz', async () => ({ ok: true }))

  if (ctx) {
    registerWebhookRoutes(app, ctx)
    registerApiRoutes(app, ctx)
    registerDemoRoutes(app, ctx)
    registerAskRoutes(app, ctx)
    registerAgentRunRoutes(app, ctx)
    registerPrRoutes(app, ctx)
    registerSpecPlanRoutes(app, ctx)
    registerWsRoute(app)
  }

  return app
}
