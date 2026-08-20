import type { FastifyInstance, FastifyRequest } from 'fastify'
import { MergeRefusedError } from '../agent-run/guards'
import { describeMode, findPrById, findPrForItem, loadPrReadiness } from '../pr-status/load'
import { MergeUnconfirmedError, PrNotFoundError, mergePullRequest, type MergeMethod } from '../pipelines/merge'
import type { PipelineCtx } from '../bus'

/**
 * The pull request, its readiness, and the merge — the end of the loop.
 *
 * A separate module from `routes/api.ts` on purpose: that file is large and
 * heavily contended, and this is a self-contained surface with its own guard.
 *
 * Read routes are cheap projections plus one cached live read through the GitHub
 * port. The merge route validates nothing itself — it hands off to
 * `pipelines/merge.ts`, which re-runs `canMerge()` against a fresh status. A
 * route that decided this for itself would be a second, weaker gate.
 */
export function registerPrRoutes(app: FastifyInstance, ctx: PipelineCtx) {
  /**
   * Which modes are live, and what it takes to change that.
   *
   * Deliberately read-only. Relay does **not** expose a runtime mode switch:
   * `GITHUB_MODE` decides whether a click can reach the network, and a control
   * in the browser that could flip it would be exactly the escalation path the
   * autonomy guards exist to prevent. So the UI states the mode and prints the
   * one command that starts a real-mode server; the operator runs it.
   */
  app.get('/api/modes', async () => ({ mode: describeMode(ctx.config) }))

  /** The PR/readiness block for a ticket. `null` when nothing is linked yet —
   * which is itself worth saying in the UI. */
  app.get('/api/items/:id/pr', async (req, reply) => {
    const { id } = req.params as { id: string }
    const q = req.query as { fresh?: string }
    const pr = await findPrForItem(ctx.db, id)
    if (!pr) return reply.send({ pr: null, mode: describeMode(ctx.config) })
    const readiness = await loadPrReadiness(
      { db: ctx.db, github: ctx.adapters.github, config: ctx.config },
      pr,
      { fresh: q.fresh === '1' },
    )
    return reply.send(readiness)
  })

  /** The same block addressed by PR row id, for surfaces that hold a `prId`
   * (an inbox decision card holds `ref.prId`, not an identifier). */
  app.get('/api/prs/:prId/readiness', async (req, reply) => {
    const { prId } = req.params as { prId: string }
    const q = req.query as { fresh?: string }
    const pr = await findPrById(ctx.db, prId)
    if (!pr) return reply.code(404).send({ error: 'not found' })
    return reply.send(
      await loadPrReadiness({ db: ctx.db, github: ctx.adapters.github, config: ctx.config }, pr, {
        fresh: q.fresh === '1',
      }),
    )
  })

  /**
   * Merge. Requires `{ confirm: true }` in the body — the UI's two-step confirm
   * is the human-facing half of that, and this is the half a script cannot skip
   * by accident.
   *
   * Refusals come back as 409 with every reason listed, because "you can't"
   * with one of three causes named is how people end up in a terminal.
   */
  app.post('/api/items/:id/pr/merge', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as { confirm?: unknown; method?: unknown }
    const method = readMethod(body.method)
    if (method === null) {
      return reply.code(400).send({ error: '`method` must be "merge", "squash" or "rebase"', code: 'bad_method' })
    }
    try {
      return reply.send(
        await mergePullRequest(ctx, {
          item: id,
          actor: currentUser(req),
          method,
          confirm: body.confirm === true,
        }),
      )
    } catch (err) {
      if (err instanceof MergeRefusedError) {
        return reply.code(409).send({ error: err.message, code: err.code, refusals: err.refusals })
      }
      if (err instanceof MergeUnconfirmedError) {
        return reply.code(400).send({ error: err.message, code: err.code })
      }
      if (err instanceof PrNotFoundError) {
        return reply.code(404).send({ error: err.message, code: err.code })
      }
      ctx.config.logger?.error?.({ err }, 'merge failed')
      return reply.code(502).send({
        error: `the merge call failed: ${err instanceof Error ? err.message : String(err)}`,
        code: 'merge_failed',
      })
    }
  })
}

/** `undefined` = the default (squash); `null` = malformed. */
function readMethod(raw: unknown): MergeMethod | undefined | null {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (raw === 'merge' || raw === 'squash' || raw === 'rebase') return raw
  return null
}

/** Same header the rest of the API reads (see routes/api.ts). */
function currentUser(req: FastifyRequest): string {
  return (req.headers['x-relay-user'] as string) ?? 'ridham'
}
