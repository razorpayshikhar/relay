import type { FastifyInstance } from 'fastify'
import type { PipelineCtx } from '../bus'
import { assembleAskContext } from '../ask/context'
import { sanitizeActions, sanitizeCitations } from '../ask/actions'

const MAX_QUESTION_CHARS = 500

/**
 * `POST /api/ask` — "Ask Relay". The one place a human can point the model at a
 * question instead of waiting for a webhook to fire one of the six pipeline
 * callsites.
 *
 * The shape is deliberately dull, because it has to work on stage:
 *
 *   question → assemble a bounded slice of Postgres → ONE zod-validated LLM
 *   call → drop every citation and action the graph doesn't actually support →
 *   return.
 *
 * No tool calling, no loop, no writes. The `actions` in the response are
 * proposals rendered as buttons; the browser calls the *existing* REST routes
 * when a human clicks one. Relay executes, the model only suggests.
 */
export function registerAskRoutes(app: FastifyInstance, ctx: PipelineCtx) {
  app.post('/api/ask', async (req, reply) => {
    const body = (req.body ?? {}) as { question?: unknown }
    const question = typeof body.question === 'string' ? body.question.trim() : ''
    if (!question) return reply.code(400).send({ error: 'question is required' })
    if (question.length > MAX_QUESTION_CHARS) {
      return reply.code(400).send({ error: `question is too long (max ${MAX_QUESTION_CHARS} characters)` })
    }

    const mode = ctx.config.modes.llm
    const started = Date.now()
    const { context, index, included } = await assembleAskContext(ctx.db, question)
    // Log what went in, every time — an answer nobody can trace is not evidence.
    app.log.info({ ask: { question, mode, included } }, 'ask: context assembled')

    let raw
    try {
      raw = await ctx.adapters.llm.ask({ question, context })
    } catch (err) {
      app.log.error({ err, ask: { question, mode } }, 'ask: llm call failed')
      return reply.code(502).send({
        error:
          mode === 'real'
            ? `The model call failed: ${err instanceof Error ? err.message : String(err)}`
            : `No sim answer for that question yet, and the fallback fixture is missing: ${
                err instanceof Error ? err.message : String(err)
              }`,
        mode,
      })
    }

    const { citations, dropped: droppedCitations } = sanitizeCitations(raw.citations, index)
    const { actions, dropped: droppedActions } = sanitizeActions(raw.actions, index)
    if (droppedCitations > 0 || droppedActions > 0) {
      app.log.warn(
        { ask: { question, droppedCitations, droppedActions } },
        'ask: dropped model output that the graph does not support',
      )
    }

    return {
      question,
      answer: raw.answer,
      citations,
      actions,
      mode,
      included,
      ms: Date.now() - started,
    }
  })
}
