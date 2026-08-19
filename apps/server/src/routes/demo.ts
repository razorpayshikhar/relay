import type { FastifyInstance } from 'fastify'
import { sql } from 'drizzle-orm'
import type { PipelineCtx } from '../bus'
import { signGithubPayload, signSlackPayload } from '../webhook-sig'
import { newId } from '@relay/shared'

/**
 * `/api/demo/*` — guarded by `x-relay-demo-key` (dev default). The browser
 * demo panel never signs anything itself: `POST /api/demo/emit` is the
 * server-side signer/forwarder that re-signs each replay line with fresh
 * delivery ids so scenarios can be re-fired idempotently.
 */
export function registerDemoRoutes(app: FastifyInstance, ctx: PipelineCtx) {
  app.addHook('preHandler', async (req, reply) => {
    if (!req.url.startsWith('/api/demo/')) return
    const key = req.headers['x-relay-demo-key'] as string | undefined
    if (key !== ctx.config.secrets.demoKey) {
      reply.code(401).send({ error: 'invalid demo key' })
    }
  })

  app.get('/api/demo/state', async () => {
    const rows = await ctx.db.execute(sql`select kind, key, state, updated_at from sim_state order by updated_at desc`)
    return { simState: rows.rows }
  })

  app.post('/api/demo/emit', async (req, reply) => {
    const { endpoint, body } = req.body as { endpoint: string; body: Record<string, unknown> }
    const deliveryId = newId()
    const raw = JSON.stringify({ ...body, via: 'replay' })

    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (endpoint === '/webhooks/github') {
      headers['x-hub-signature-256'] = signGithubPayload(ctx.config.secrets.githubWebhook, raw)
      headers['x-github-delivery'] = deliveryId
    } else if (endpoint === '/webhooks/slack') {
      const ts = String(Math.floor(Date.now() / 1000))
      headers['x-slack-request-timestamp'] = ts
      headers['x-slack-signature'] = signSlackPayload(ctx.config.secrets.slackSigning, raw, ts)
    }

    const res = await app.inject({ method: 'POST', url: endpoint, headers, payload: raw })
    return reply.code(res.statusCode).send(JSON.parse(res.body))
  })

  app.post('/api/demo/reset', async () => {
    await ctx.db.execute(sql`truncate table
      events, work_items, work_item_labels, links, prs, review_units, drafts,
      agent_sessions, capability_events, activities, comments,
      attention_items, standups, sim_state cascade`)
    return { ok: true }
  })
}
