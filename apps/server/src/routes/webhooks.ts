import type { FastifyInstance } from 'fastify'
import { appendEvent } from '@relay/core'
import { newId } from '@relay/shared'
import type { PipelineCtx } from '../bus'
import { verifyGithubSignature, verifySlackSignature } from '../webhook-sig'

/**
 * Inbound webhooks. Signature verification is always on (even in sim mode —
 * the replay CLI/demo panel sign with the same secrets, so sim and real share
 * one code path). Each handler's only job is to translate the wire payload
 * into an `appendEvent` call with a `dedupeKey` from the delivery id — the
 * reducer + pipeline layers do everything else.
 */
export function registerWebhookRoutes(app: FastifyInstance, ctx: PipelineCtx) {
  app.post('/webhooks/github', {
    config: { rawBody: true },
    handler: async (req, reply) => {
      const raw = (req as any).rawBody ?? JSON.stringify(req.body)
      const sig = req.headers['x-hub-signature-256'] as string | undefined
      if (!verifyGithubSignature(ctx.config.secrets.githubWebhook, raw, sig)) {
        return reply.code(401).send({ error: 'invalid signature' })
      }
      const deliveryId = (req.headers['x-github-delivery'] as string) ?? newId()
      const body = req.body as any
      const action = body.action as string
      const pr = body.pull_request

      const typeMap: Record<string, string> = {
        opened: 'github.pr.opened',
        synchronize: 'github.pr.synchronize',
        closed: pr?.merged ? 'github.pr.merged' : 'github.pr.closed',
      }
      const type = typeMap[action]
      if (!type) return reply.send({ ok: true, skipped: true })

      const payload =
        type === 'github.pr.merged' || type === 'github.pr.closed'
          ? { repo: body.repository.full_name, number: pr.number, authorType: 'human', authorId: pr.user?.login ?? 'unknown' }
          : {
              id: newId(),
              repo: body.repository.full_name,
              number: pr.number,
              title: pr.title,
              body: pr.body ?? '',
              headBranch: pr.head.ref,
              baseBranch: pr.base.ref,
              authorType: 'human',
              authorId: pr.user?.login ?? 'unknown',
              additions: pr.additions ?? 0,
              deletions: pr.deletions ?? 0,
              files: body.files ?? [],
              url: pr.html_url,
            }

      const { event } = await appendEvent(ctx.db, {
        source: 'github',
        type,
        actorType: 'human',
        actorId: pr.user?.login ?? 'unknown',
        dedupeKey: `github:${deliveryId}`,
        via: body.via === 'replay' ? 'replay' : 'live',
        payload,
      })
      return reply.send({ ok: true, seq: event.seq })
    },
  })

  app.post('/webhooks/slack', {
    config: { rawBody: true },
    handler: async (req, reply) => {
      const raw = (req as any).rawBody ?? JSON.stringify(req.body)
      const sig = req.headers['x-slack-signature'] as string | undefined
      const ts = req.headers['x-slack-request-timestamp'] as string | undefined
      if (!verifySlackSignature(ctx.config.secrets.slackSigning, raw, ts, sig)) {
        return reply.code(401).send({ error: 'invalid signature' })
      }
      const body = req.body as any
      const eventId = body.event_id ?? newId()

      let type: string
      let payload: unknown
      if (body.type === 'reaction_added' || body.event?.type === 'reaction_added') {
        const e = body.event ?? body
        type = 'slack.reaction_added'
        payload = { channel: e.item.channel, ts: e.item.ts, reaction: e.reaction, userId: e.user }
      } else if (body.type === 'block_actions' || body.actions) {
        type = 'slack.interactive'
        payload = body
      } else {
        type = 'slack.message'
        const e = body.event ?? body
        payload = { channel: e.channel, ts: e.ts, threadTs: e.thread_ts, userId: e.user, text: e.text }
      }

      const { event } = await appendEvent(ctx.db, {
        source: 'slack',
        type,
        actorType: 'human',
        actorId: (payload as any).userId ?? 'unknown',
        dedupeKey: `slack:${eventId}`,
        via: body.via === 'replay' ? 'replay' : 'live',
        payload,
      })
      return reply.send({ ok: true, seq: event.seq })
    },
  })

  app.post('/webhooks/alerts', async (req, reply) => {
    const body = req.body as any
    const dedupeKey = body.id ? `alert:${body.id}` : undefined
    const { event } = await appendEvent(ctx.db, {
      source: 'alert',
      type: 'alert.fired',
      actorType: 'system',
      dedupeKey,
      via: body.via === 'replay' ? 'replay' : 'live',
      payload: body,
    })
    return reply.send({ ok: true, seq: event.seq })
  })
}
