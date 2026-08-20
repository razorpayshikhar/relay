import type { FastifyInstance, FastifyRequest } from 'fastify'
import { sql } from 'drizzle-orm'
import { appendEvent } from '@relay/core'
import type { AgentIdentity } from '@relay/mcp'
import type { PipelineCtx } from '../bus'
import { createAgentWorkAdapters } from '../adapters-factory'
import {
  AgentRunGuardError,
  ModeUnavailableError,
  REASONING_LABEL,
  describeModes,
  resolveAutonomy,
  resolveReasoning,
  resolveRunMode,
  type RequestedMode,
} from '../agent-run/guards'
import { abortRun, isRunLive, startAgentRun } from '../agent-run/runner'

/**
 * `POST /api/items/:id/agent-run` — the endpoint behind the UI's Run control.
 *
 * This is the part that was missing: Relay used to set a delegate and hand the
 * human a command to paste. Now it delegates *and* spawns a real headless Claude
 * Code session with its own MCP server attached, then commits/pushes/opens the
 * PR behind the guards in `../agent-run/guards.ts`.
 *
 * The route returns as soon as the run is admitted (a session runs for minutes);
 * everything after that is observable through `GET /api/agent-runs/:id`, the
 * ticket's Provenance feed, and the WS push.
 */
export function registerAgentRunRoutes(app: FastifyInstance, ctx: PipelineCtx) {
  app.post('/api/items/:id/agent-run', async (req, reply) => {
    const { id } = req.params as { id: string }
    const requested = readRequestedMode(req)
    if (requested === null) {
      return reply.code(400).send({ error: '`mode` must be "simulated" or "real"', code: 'bad_mode' })
    }

    /**
     * The per-run mode, resolved before anything else happens. Two properties
     * matter and both are tested:
     *
     *  - a requested `real` on a server that is not configured for it is
     *    **refused** with the variables to set — never quietly simulated;
     *  - a requested `simulated` narrows the adapters for this run only, so a
     *    demo given on a real-mode server physically cannot reach GitHub.
     */
    let mode
    try {
      mode = resolveRunMode(
        {
          githubMode: ctx.config.modes.github,
          autonomy: ctx.config.agentRun.autonomy,
          llmMode: ctx.config.modes.llm,
        },
        requested,
      )
    } catch (err) {
      if (err instanceof ModeUnavailableError) {
        return reply.code(400).send({ error: err.message, code: err.code, blockedBy: err.blockedBy })
      }
      throw err
    }
    // Built per run, because an opt-down swaps the ports. Construction is
    // cheap — no connections, no credentials read until a call is made.
    const agentWork = createAgentWorkAdapters(ctx.db, ctx.config, mode.githubMode)
    // `id::text = …` on purpose: Postgres coerces the bound literal to uuid
    // before it considers the `or` branch, so a bare `id = ${id}` 500s on a
    // TEAM-N param (the same bug already fixed in /api/agents/:id).
    const items = await ctx.db.execute(
      sql`select id, identifier, title, description, delegate_agent_id
          from work_items where id::text = ${id} or identifier = ${id}`,
    )
    const item = items.rows[0] as
      | { id: string; identifier: string; title: string; description: string | null; delegate_agent_id: string | null }
      | undefined
    if (!item) return reply.code(404).send({ error: 'not found' })

    const agent = await resolveClaudeCodeAgent(ctx)
    if (!agent) {
      return reply.code(409).send({
        error: `no active agent named "${ctx.config.claudeCode.agentName}" — run \`pnpm --filter @relay/server reset\` to seed it`,
      })
    }

    // Clicking Run *is* delegating: the delegate field is the agent, the
    // assignee stays the accountable human. Idempotent — a re-run on an already
    // delegated item doesn't duplicate the event.
    if (item.delegate_agent_id !== agent.id) {
      await appendEvent(ctx.db, {
        source: 'ui',
        type: 'ui.item.delegated',
        actorType: 'human',
        actorId: currentUser(req),
        payload: { workItemId: item.id, agentId: agent.id },
      })
    }

    try {
      const run = await startAgentRun(
        { db: ctx.db, config: ctx.config, adapters: ctx.adapters, ...agentWork },
        { item, agent, requestedBy: currentUser(req), mode },
      )
      return {
        ok: true,
        runId: run.runId,
        repo: run.repo,
        branch: run.branch,
        baseBranch: run.baseBranch,
        cwd: run.cwd,
        autonomy: run.autonomy,
        mode: mode.githubMode,
        reasoning: run.reasoning,
        reasoningLabel: REASONING_LABEL[run.reasoning],
        optedDown: mode.optedDown,
        agent: { id: agent.id, name: agent.name },
      }
    } catch (err) {
      // A guard refusing is a 400 with the reason, not a 500 — the operator
      // needs to read what stopped it.
      if (err instanceof AgentRunGuardError) {
        return reply.code(400).send({ error: err.message, code: err.code })
      }
      const message = err instanceof Error ? err.message : String(err)
      // The partial unique index on agent_runs is the concurrency guard.
      if (/agent_runs_one_live_per_item|duplicate key/i.test(message)) {
        return reply.code(409).send({
          error: 'a session is already running on this issue — cancel it before starting another',
          code: 'run_in_flight',
        })
      }
      ctx.config.logger?.error?.({ err }, 'agent-run start failed')
      return reply.code(400).send({ error: message })
    }
  })

  app.get('/api/items/:id/agent-runs', async (req, reply) => {
    const { id } = req.params as { id: string }
    const rows = await ctx.db.execute(sql`
      select r.* from agent_runs r
      join work_items w on w.id = r.work_item_id
      where w.id::text = ${id} or w.identifier = ${id}
      order by r.started_at desc limit 10
    `)
    return reply.send({ runs: rows.rows.map(withLive), autonomy: currentAutonomy(ctx) })
  })

  app.get('/api/agent-runs/:runId', async (req, reply) => {
    const { runId } = req.params as { runId: string }
    const rows = await ctx.db.execute(sql`
      select r.*, w.identifier, a.name as agent_name, a.display_name as agent_display_name
      from agent_runs r
      join work_items w on w.id = r.work_item_id
      join agents a on a.id = r.agent_id
      where r.id::text = ${runId}
    `)
    if (!rows.rows[0]) return reply.code(404).send({ error: 'not found' })
    return reply.send({ run: withLive(rows.rows[0]), autonomy: currentAutonomy(ctx) })
  })

  /** Killable from the UI. Aborting the child makes the runner emit
   * `agent.run.failed` with reason `cancelled`; if this process no longer owns
   * the run (server restarted) the event is emitted here instead, so the row
   * never sticks on `running` and never blocks the concurrency guard. */
  app.post('/api/agent-runs/:runId/cancel', async (req, reply) => {
    const { runId } = req.params as { runId: string }
    const rows = await ctx.db.execute(sql`
      select r.id, r.work_item_id, r.status, a.name as agent_name
      from agent_runs r join agents a on a.id = r.agent_id
      where r.id::text = ${runId}
    `)
    const run = rows.rows[0] as
      | { id: string; work_item_id: string; status: string; agent_name: string }
      | undefined
    if (!run) return reply.code(404).send({ error: 'not found' })
    if (run.status !== 'running') return reply.send({ ok: true, alreadyFinished: true, status: run.status })

    const aborted = abortRun(run.id)
    if (!aborted) {
      await appendEvent(ctx.db, {
        source: 'ui',
        type: 'agent.run.failed',
        actorType: 'agent',
        actorId: run.agent_name,
        payload: {
          id: run.id,
          workItemId: run.work_item_id,
          reason: `cancelled by ${currentUser(req)} (session was not owned by this server process)`,
          stage: 'cancel',
        },
      })
    }
    return reply.send({ ok: true, aborted })
  })
}

/**
 * Two things the DB row cannot say for itself:
 *
 *  - `live` — whether *this* process is still running it;
 *  - `reasoning` / `reasoningLabel` — how honestly to present it. Derived from
 *    the run's own recorded `mode` and `llm_mode`, so a historical run is
 *    labelled by what it actually did rather than by how the server is
 *    configured right now.
 */
function withLive(row: unknown): Record<string, unknown> {
  const r = row as Record<string, unknown>
  const reasoning = resolveReasoning({
    githubMode: r.mode === 'real' ? 'real' : 'sim',
    llmMode: typeof r.llm_mode === 'string' ? r.llm_mode : 'sim',
  })
  return {
    ...r,
    live: r.status === 'running' && isRunLive(String(r.id)),
    reasoning,
    reasoningLabel: REASONING_LABEL[reasoning],
  }
}

/**
 * What this server would allow, so the UI can state it *before* you click —
 * including, when a real run is unavailable, exactly which variables to set.
 * The alternative (a Run button that silently simulates) is the thing this
 * whole change exists to remove.
 */
function currentAutonomy(ctx: PipelineCtx) {
  const level = resolveAutonomy({ githubMode: ctx.config.modes.github, autonomy: ctx.config.agentRun.autonomy })
  const modes = describeModes({
    githubMode: ctx.config.modes.github,
    autonomy: ctx.config.agentRun.autonomy,
    llmMode: ctx.config.modes.llm,
  })
  return {
    level,
    mode: ctx.config.modes.github,
    llmMode: ctx.config.modes.llm,
    repo: ctx.config.agentRun.sandboxRepo,
    cwd: ctx.config.agentRun.sandboxDir,
    timeoutMs: ctx.config.agentRun.timeoutMs,
    // Mode availability — see `describeModes`.
    defaultMode: modes.default,
    realAvailable: modes.realAvailable,
    realBlockedBy: modes.realBlockedBy,
    reasoning: modes.reasoning,
    reasoningLabel: REASONING_LABEL[modes.reasoning],
    /** The label a deliberately simulated run would get on this server. */
    simulatedReasoning: resolveReasoning({ githubMode: 'sim', llmMode: ctx.config.modes.llm }),
  }
}

/** `undefined` = no preference (use the server default); `null` = malformed. */
function readRequestedMode(req: FastifyRequest): RequestedMode | undefined | null {
  const body = req.body as { mode?: unknown } | undefined | null
  const raw = body?.mode
  if (raw === undefined || raw === null || raw === '') return undefined
  if (raw === 'simulated' || raw === 'real') return raw
  return null
}

async function resolveClaudeCodeAgent(ctx: PipelineCtx): Promise<AgentIdentity | null> {
  const rows = await ctx.db.execute(
    sql`select id, name, scopes from agents where name = ${ctx.config.claudeCode.agentName} and status = 'active'`,
  )
  const row = rows.rows[0] as { id: string; name: string; scopes: unknown } | undefined
  if (!row) return null
  return { id: row.id, name: row.name, scopes: row.scopes as AgentIdentity['scopes'] }
}

/** Same header the rest of the API reads (see routes/api.ts). */
function currentUser(req: FastifyRequest): string {
  return (req.headers['x-relay-user'] as string) ?? 'shikhar'
}
