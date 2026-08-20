import type { FastifyInstance } from 'fastify'
import { appendEvent } from '@relay/core'
import { newId } from '@relay/shared'
import type { PipelineCtx } from '../bus'
import { verifyGithubSignature, verifySlackSignature, slackTimestampFresh } from '../webhook-sig'
import { prEventInput, type PrEventKind } from '../github-events'
import { slackEventInput } from '../slack-events'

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

      const kindMap: Record<string, PrEventKind> = {
        opened: 'opened',
        synchronize: 'synchronize',
        closed: pr?.merged ? 'merged' : 'closed',
      }
      const kind = kindMap[action]
      if (!kind) return reply.send({ ok: true, skipped: true })

      // Same payload builder the real-mode polling ingester uses — one shape.
      const { event } = await appendEvent(
        ctx.db,
        prEventInput(
          kind,
          {
            repo: body.repository.full_name,
            number: pr.number,
            title: pr.title ?? '',
            body: pr.body ?? '',
            headBranch: pr.head?.ref ?? '',
            baseBranch: pr.base?.ref ?? '',
            headSha: pr.head?.sha,
            authorType: 'human',
            authorId: pr.user?.login ?? 'unknown',
            additions: pr.additions ?? 0,
            deletions: pr.deletions ?? 0,
            files: body.files ?? [],
            url: pr.html_url ?? '',
          },
          { dedupeKey: `github:${deliveryId}`, via: body.via === 'replay' ? 'replay' : 'live' },
        ),
      )
      return reply.send({ ok: true, seq: event.seq })
    },
  })

  /**
   * Slack **HTTP Events API** — the documented *alternative* to Socket Mode.
   * Socket Mode (`ingest/slack-socket.ts`) is the default inbound path because
   * it needs no public URL; this route stays because someone running a tunnel
   * (ngrok/cloudflared) may prefer it, and because sim mode's demo panel and
   * replay CLI drive Relay through exactly this door.
   *
   * Both paths hand the identical body to `slackEventInput()`, so there is one
   * translator and the two transports cannot drift.
   */
  app.post('/webhooks/slack', {
    config: { rawBody: true },
    handler: async (req, reply) => {
      const raw = (req as any).rawBody ?? JSON.stringify(req.body)
      const sig = req.headers['x-slack-signature'] as string | undefined
      const ts = req.headers['x-slack-request-timestamp'] as string | undefined
      if (!verifySlackSignature(ctx.config.secrets.slackSigning, raw, ts, sig)) {
        return reply.code(401).send({ error: 'invalid signature' })
      }
      // A valid signature never expires, so freshness is a separate check: past
      // the replay window a captured delivery is refused even though its HMAC
      // still verifies.
      if (!slackTimestampFresh(ts)) {
        return reply.code(401).send({ error: 'stale timestamp (replay window)' })
      }
      const body = req.body as any

      // Slack's one-time URL ownership handshake, performed when you paste the
      // Request URL into the app config. Must echo `challenge` verbatim.
      if (body.type === 'url_verification') {
        return reply.send({ challenge: body.challenge })
      }

      const input = slackEventInput(body, {
        dedupeKey: `slack:${body.event_id ?? newId()}`,
        via: body.via === 'replay' ? 'replay' : 'live',
        botUserId: ctx.config.slack.botUserId,
      })
      if (!input) return reply.send({ ok: true, skipped: true })

      const { event } = await appendEvent(ctx.db, input)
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
