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

  /**
   * Seeds a Slack message directly into sim_state via the adapter (bypassing
   * appendEvent), the same way the backend demo-flow test seeds Act 1's bug
   * thread (`adapters.slack.postMessage(...)` before the reaction webhook).
   * There is no webhook path that does this — `slack.message` webhook events
   * are recorded but no reducer/pipeline writes them into sim_state, so
   * without this the demo panel's "post a message" button would have nothing
   * for a subsequent 🎫 reaction to fetchThread() against. Added for the UI;
   * flagged in BUILDLOG.
   */
  app.post('/api/demo/slack/message', async (req) => {
    const body = req.body as { channel: string; text: string; threadTs?: string; userId?: string }
    const res = await ctx.adapters.slack.postMessage({ channel: body.channel, text: body.text, threadTs: body.threadTs })
    return { ts: res.ts }
  })

  app.post('/api/demo/reset', async () => {
    await ctx.db.execute(sql`truncate table
      events, work_items, work_item_labels, links, prs, review_units, drafts,
      agent_sessions, agent_runs, capability_events, activities, comments,
      attention_items, standups, sim_state,
      source_documents, spec_plans, plan_runs, plan_run_tasks cascade`)
    return { ok: true }
  })
}
