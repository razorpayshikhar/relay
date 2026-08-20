import type { FastifyInstance, FastifyRequest } from 'fastify'
import { sql } from 'drizzle-orm'
import { appendEvent } from '@relay/core'
import type { AgentIdentity } from '@relay/mcp'
import type { PipelineCtx } from '../bus'
import { createAgentWorkAdapters } from '../adapters-factory'
import { AgentRunGuardError, resolveAutonomy } from '../agent-run/guards'
import { ingestSpec, isSpecSourceKind, SpecIngestError, type SpecSourceKind } from './ingest'
import { GithubSourceError, parseGithubRef, resolveGithubSource } from './github-source'
import { createTeam, suggestTeamKey, TeamCreateError } from './teams'
import { buildProposal, proposePlan, type ProposedPlan } from './plan'
import { acceptPlan } from './accept'
import {
  cancelPlanRun,
  isPlanRunLive,
  loadPlanGraph,
  planConcurrency,
  PlanRunError,
  startPlanRun,
} from './orchestrator'
import { resolveGate } from './scheduler'

/**
 * The spec → plan → run surface.
 *
 *   POST /api/spec/import          resolve a GitHub URL → the files it changed
 *   POST /api/teams                create a team (+ its workflow states)
 *   POST /api/specs/propose        ingest a spec and get a *proposed* tree back
 *   GET  /api/spec-plans           recent proposals
 *   GET  /api/spec-plans/:id       one proposal, with its source document
 *   POST /api/spec-plans/:id/accept   "Create these" — the only creation path
 *   POST /api/spec-plans/:id/discard
 *   POST /api/items/:id/plan-run   Run a story (or an epic, or a lone task)
 *   GET  /api/items/:id/hierarchy  the tree + dependency edges under an item
 *   GET  /api/plan-runs/:id        live per-task progress
 *   POST /api/plan-runs/:id/cancel
 *
 * Lives in its own file rather than in `routes/api.ts` so this feature owns its
 * own surface; registered from `app.ts`.
 */
export function registerSpecPlanRoutes(app: FastifyInstance, ctx: PipelineCtx) {
  const agentWork = createAgentWorkAdapters(ctx.db, ctx.config)

  /* -------------------------------------------------------------- import -- */

  /**
   * Phase one of a GitHub import: what does this URL actually point at?
   *
   * Kept separate from `/propose` because a compare or a pull request usually
   * changes several files and only a human can say which of them is the spec —
   * and because pasting a link should answer in one round trip, before any file
   * content or any LLM call. Read-only: `github-source.ts` can only issue GETs.
   */
  app.post('/api/spec/import', async (req, reply) => {
    const body = (req.body ?? {}) as { ref?: string }
    const ref = (body.ref ?? '').trim()
    if (!ref) return reply.code(400).send({ error: 'paste a GitHub URL', code: 'bad_ref' })

    const target = parseGithubRef(ref)
    if (!target) {
      return reply.code(400).send({
        error:
          `"${ref}" is not a GitHub reference Relay recognises. Paste a compare URL, a pull-request URL, ` +
          `a file URL (…/blob/<ref>/<path>), or the terse form owner/repo@ref:path.`,
        code: 'bad_ref',
      })
    }

    try {
      const resolved = await resolveGithubSource(target)
      return reply.send({
        ...resolved,
        // The import screen shows this verbatim: the feature's whole claim is
        // that Relay fetched the document itself, so say from where.
        autoPick: resolved.candidates.filter((c) => c.likelySpec).map((c) => c.path),
      })
    } catch (err) {
      if (err instanceof GithubSourceError) return reply.code(400).send({ error: err.message, code: err.code })
      ctx.config.logger?.error?.({ err }, 'spec import failed')
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err), code: 'api_failed' })
    }
  })

  /* --------------------------------------------------------------- teams -- */

  /**
   * A team, created without leaving the import flow. `spec.plan.accepted`
   * resolves every node's team by key, so a decomposition that belongs to a team
   * nobody has made yet would otherwise have to be filed against the wrong one.
   */
  app.post('/api/teams', async (req, reply) => {
    const body = (req.body ?? {}) as {
      name?: string
      key?: string
      color?: string
      slackChannel?: string
      lead?: string
    }
    if (!body.name?.trim()) return reply.code(400).send({ error: 'a team needs a name', code: 'bad_name' })
    try {
      const team = await createTeam(
        ctx.db,
        {
          name: body.name,
          key: body.key,
          color: body.color,
          slackChannel: body.slackChannel,
          lead: body.lead ?? currentUser(req),
        },
        { actorId: currentUser(req) },
      )
      return reply.send({ team })
    } catch (err) {
      if (err instanceof TeamCreateError) return reply.code(400).send({ error: err.message, code: err.code })
      throw err
    }
  })

  /** What key a name would get, so the form can show it while you type. */
  app.get('/api/teams/suggest-key', async (req) => {
    const name = String((req.query as { name?: string }).name ?? '')
    const key = suggestTeamKey(name)
    const taken = key
      ? (await ctx.db.execute(sql`select key from teams where key = ${key}`)).rows.length > 0
      : false
    return { key, taken }
  })

  /* ------------------------------------------------------------- propose -- */

  app.post('/api/specs/propose', async (req, reply) => {
    const body = req.body as {
      kind?: SpecSourceKind
      text?: string
      ref?: string
      paths?: string[]
      title?: string
      teamKey?: string
    }
    const kind: SpecSourceKind = isSpecSourceKind(body.kind) ? body.kind : 'paste'

    const teams = (await ctx.db.execute(sql`select id, key, name from teams order by key`)).rows as {
      id: string
      key: string
      name: string
    }[]
    if (teams.length === 0) return reply.code(409).send({ error: 'no teams exist — seed the workspace first' })
    const team = teams.find((t) => t.key === body.teamKey) ?? teams[0]!

    let ingested
    try {
      ingested = await ingestSpec(
        {
          kind,
          text: body.text,
          ref: body.ref,
          paths: Array.isArray(body.paths) ? body.paths.map(String) : undefined,
          title: body.title,
        },
        { cwd: ctx.config.claudeCode.relayHome },
      )
    } catch (err) {
      if (err instanceof SpecIngestError) return reply.code(400).send({ error: err.message, code: err.code })
      throw err
    }

    try {
      const startedAt = Date.now()
      const result = await proposePlan(ctx.db, ctx.adapters, ingested, {
        actorId: currentUser(req),
        teamId: team.id,
        teams: teams.map((t) => ({ key: t.key, name: t.name })),
      })
      return reply.send({
        ...result,
        spec: { ...result.spec, sourceUrl: ingested.sourceUrl ?? null },
        team: { id: team.id, key: team.key, name: team.name },
        teams: teams.map((t) => ({ id: t.id, key: t.key, name: t.name })),
        // The review screen says which of these it was, out loud: a fixture
        // replay and a live model call produce the same shape and would
        // otherwise be indistinguishable on screen.
        llmMode: ctx.config.modes.llm,
        ms: Date.now() - startedAt,
      })
    } catch (err) {
      // A missing fixture / schema mismatch / CLI failure is a 502 with the
      // reason, not a 500 stack trace: in sim mode it means "no recorded
      // decomposition", which the import screen tells the user verbatim.
      const message = err instanceof Error ? err.message : String(err)
      ctx.config.logger?.error?.({ err }, 'spec decomposition failed')
      return reply.code(502).send({ error: message, code: 'decompose_failed' })
    }
  })

  /* -------------------------------------------------------------- review -- */

  app.get('/api/spec-plans', async () => {
    const rows = await ctx.db.execute(sql`
      select p.id, p.status, p.counts, p.created_at, p.decided_at, p.epic_item_id,
             d.title as spec_title, d.kind as spec_kind, d.ref as spec_ref,
             t.key as team_key,
             e.identifier as epic_identifier
      from spec_plans p
      join source_documents d on d.id = p.source_document_id
      join teams t on t.id = p.team_id
      left join work_items e on e.id = p.epic_item_id
      order by p.created_at desc
      limit 40
    `)
    return { plans: rows.rows }
  })

  app.get('/api/spec-plans/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const rows = await ctx.db.execute(sql`
      select p.*, d.title as spec_title, d.kind as spec_kind, d.ref as spec_ref, d.text as spec_text,
             t.key as team_key, e.identifier as epic_identifier
      from spec_plans p
      join source_documents d on d.id = p.source_document_id
      join teams t on t.id = p.team_id
      left join work_items e on e.id = p.epic_item_id
      where p.id::text = ${id}
    `)
    if (!rows.rows[0]) return reply.code(404).send({ error: 'not found' })
    const row = rows.rows[0] as Record<string, unknown>
    // The document text is big and the review UI only needs its length.
    const text = String(row.spec_text ?? '')
    return reply.send({ plan: { ...row, spec_text: undefined, spec_chars: text.length } })
  })

  /* -------------------------------------------------------------- accept -- */

  app.post('/api/spec-plans/:id/accept', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as {
      /** The reviewed tree, if the human edited or pruned it in the UI. */
      plan?: unknown
      teamKey?: string
      projectId?: string | null
      assignee?: string | null
    }

    const rows = await ctx.db.execute(sql`
      select p.id, p.status, p.team_id, p.plan, p.source_document_id,
             d.title as spec_title, d.kind as spec_kind, d.ref as spec_ref, d.text as spec_text
      from spec_plans p join source_documents d on d.id = p.source_document_id
      where p.id::text = ${id}
    `)
    const row = rows.rows[0] as
      | {
          id: string
          status: string
          team_id: string
          plan: ProposedPlan
          source_document_id: string
          spec_title: string
          spec_kind: string
          spec_ref: string
          spec_text: string
        }
      | undefined
    if (!row) return reply.code(404).send({ error: 'not found' })
    if (row.status !== 'proposed') {
      return reply.code(409).send({ error: `this plan is already ${row.status}`, code: 'already_decided' })
    }

    const teams = (await ctx.db.execute(sql`select id, key, name from teams`)).rows as {
      id: string
      key: string
      name: string
    }[]

    // A plan posted back from the review UI is re-validated from scratch: zod,
    // key dedupe, excerpt verification against the stored document, edge
    // normalisation and cycle detection. The browser cannot smuggle in an
    // unverified excerpt or an edge to a node that does not exist.
    let proposal: ProposedPlan
    try {
      proposal = body.plan
        ? buildProposal(body.plan, { text: row.spec_text }, teams.map((t) => ({ key: t.key, name: t.name })))
        : row.plan
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err), code: 'invalid_plan' })
    }
    if (proposal.counts.tasks === 0 && proposal.counts.stories === 0) {
      return reply.code(400).send({ error: 'nothing left to create — every story and task was removed' })
    }

    const teamId = teams.find((t) => t.key === body.teamKey)?.id ?? row.team_id
    const assignee = body.assignee
      ? ((
          await ctx.db.execute(sql`select id from users where handle = ${body.assignee}`)
        ).rows[0] as { id: string } | undefined)?.id ?? null
      : ((await ctx.db.execute(sql`select id from users where handle = ${currentUser(req)}`)).rows[0] as
          | { id: string }
          | undefined)?.id ?? null

    const result = await acceptPlan(
      ctx.db,
      {
        planId: row.id,
        proposal,
        spec: {
          id: row.source_document_id,
          title: row.spec_title,
          kind: row.spec_kind,
          ref: row.spec_ref,
          text: row.spec_text,
        },
      },
      {
        actorId: currentUser(req),
        defaultTeamId: teamId,
        projectId: body.projectId ?? null,
        assigneeUserId: assignee,
      },
    )
    return reply.send(result)
  })

  app.post('/api/spec-plans/:id/discard', async (req, reply) => {
    const { id } = req.params as { id: string }
    const rows = await ctx.db.execute(sql`select id, status from spec_plans where id::text = ${id}`)
    const row = rows.rows[0] as { id: string; status: string } | undefined
    if (!row) return reply.code(404).send({ error: 'not found' })
    if (row.status !== 'proposed') return reply.send({ ok: true, alreadyDecided: row.status })
    await appendEvent(ctx.db, {
      source: 'ui',
      type: 'spec.plan.discarded',
      actorType: 'human',
      actorId: currentUser(req),
      payload: { id: row.id },
    })
    return reply.send({ ok: true })
  })

  /* ----------------------------------------------------------- hierarchy -- */

  /** The tree under an item, with dependency edges and each child's live run.
   * Drives the hierarchy panel on an epic/story and the per-task run status. */
  app.get('/api/items/:id/hierarchy', async (req, reply) => {
    const { id } = req.params as { id: string }
    const rootRows = await ctx.db.execute(sql`
      select id, identifier, title, type::text as type, parent_id
      from work_items where id::text = ${id} or identifier = ${id}
    `)
    const root = rootRows.rows[0] as
      | { id: string; identifier: string; title: string; type: string; parent_id: string | null }
      | undefined
    if (!root) return reply.code(404).send({ error: 'not found' })

    const rows = await ctx.db.execute(sql`
      with recursive tree as (
        select w.id, w.parent_id, 0 as depth from work_items w where w.id = ${root.id}
        union all
        select w.id, w.parent_id, tree.depth + 1
        from work_items w join tree on w.parent_id = tree.id
        where tree.depth < 3
      )
      select w.id, w.identifier, w.title, w.type::text as type, w.parent_id, w.blocked,
             w.priority, w.sort_order, w.assignee_user_id, w.delegate_agent_id,
             ws.name as state_name, ws.category::text as category, tree.depth,
             (select r.status from agent_runs r where r.work_item_id = w.id order by r.started_at desc limit 1) as run_status,
             (select r.pr_url from agent_runs r where r.work_item_id = w.id order by r.started_at desc limit 1) as run_pr_url,
             (select r.pr_number from agent_runs r where r.work_item_id = w.id order by r.started_at desc limit 1) as run_pr_number,
             (select t.status from plan_run_tasks t where t.work_item_id = w.id order by t.updated_at desc limit 1) as plan_task_status,
             (select t.reason from plan_run_tasks t where t.work_item_id = w.id order by t.updated_at desc limit 1) as plan_task_reason
      from tree
      join work_items w on w.id = tree.id
      join workflow_states ws on ws.id = w.state_id
      order by tree.depth asc, w.sort_order asc, w.number asc
    `)
    const nodes = rows.rows as never as Record<string, unknown>[]
    const ids = nodes.map((n) => String(n.id))

    const linkRows = ids.length
      ? await ctx.db.execute(sql`
          select l.work_item_id, l.kind::text as kind, l.target->>'workItemId' as other,
                 o.identifier as other_identifier
          from links l
          left join work_items o on o.id::text = l.target->>'workItemId'
          where l.kind in ('blocks','blocked_by') and l.work_item_id = any(${uuidArray(ids)})
        `)
      : { rows: [] as never[] }

    const runRows = await ctx.db.execute(sql`
      select * from plan_runs where root_item_id = ${root.id} order by started_at desc limit 5
    `)

    return reply.send({
      root,
      nodes,
      links: linkRows.rows,
      planRuns: (runRows.rows as never as Record<string, unknown>[]).map(withPlanLive),
      autonomy: {
        level: resolveAutonomy({ githubMode: ctx.config.modes.github, autonomy: ctx.config.agentRun.autonomy }),
        concurrency: planConcurrency(ctx.config),
        gate: resolveGate(ctx.config.plan.gate),
        repo: ctx.config.agentRun.sandboxRepo,
      },
    })
  })

  /* ------------------------------------------------------------- the run -- */

  app.post('/api/items/:id/plan-run', async (req, reply) => {
    const { id } = req.params as { id: string }
    const idRows = await ctx.db.execute(
      sql`select id from work_items where id::text = ${id} or identifier = ${id}`,
    )
    const rootId = (idRows.rows[0] as { id: string } | undefined)?.id
    if (!rootId) return reply.code(404).send({ error: 'not found' })

    const graph = await loadPlanGraph(ctx.db, rootId)
    if (!graph) return reply.code(404).send({ error: 'not found' })

    const agent = await resolveClaudeCodeAgent(ctx)
    if (!agent) {
      return reply.code(409).send({
        error: `no active agent named "${ctx.config.claudeCode.agentName}" — run \`pnpm --filter @relay/server reset\` to seed it`,
      })
    }

    try {
      const run = await startPlanRun(
        { db: ctx.db, config: ctx.config, adapters: ctx.adapters, ...agentWork },
        { ...graph, agent, requestedBy: currentUser(req) },
      )
      return reply.send({
        ok: true,
        runId: run.runId,
        concurrency: run.concurrency,
        gate: run.gate,
        taskCount: run.taskCount,
        // The topological layers, by identifier: what runs now, what waits.
        layers: run.layers.map((layer) =>
          layer.map((taskId) => graph.tasks.find((t) => t.id === taskId)?.identifier ?? taskId),
        ),
      })
    } catch (err) {
      if (err instanceof PlanRunError) return reply.code(400).send({ error: err.message, code: err.code })
      if (err instanceof AgentRunGuardError) return reply.code(400).send({ error: err.message, code: err.code })
      const message = err instanceof Error ? err.message : String(err)
      if (/plan_runs_one_live_per_root|duplicate key/i.test(message)) {
        return reply.code(409).send({
          error: 'a plan run is already in flight on this item — cancel it before starting another',
          code: 'run_in_flight',
        })
      }
      ctx.config.logger?.error?.({ err }, 'plan run start failed')
      return reply.code(400).send({ error: message })
    }
  })

  app.get('/api/plan-runs/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const rows = await ctx.db.execute(sql`
      select r.*, w.identifier as root_identifier, w.title as root_title
      from plan_runs r join work_items w on w.id = r.root_item_id
      where r.id::text = ${id}
    `)
    if (!rows.rows[0]) return reply.code(404).send({ error: 'not found' })
    const tasks = await ctx.db.execute(sql`
      select t.work_item_id, t.status, t.blockers, t.reason, t.agent_run_id, t.updated_at,
             w.identifier, w.title, ws.category::text as category,
             ar.status as run_status, ar.stage as run_stage, ar.pr_url, ar.pr_number, ar.branch,
             ar.progress, ar.reason as run_reason
      from plan_run_tasks t
      join work_items w on w.id = t.work_item_id
      join workflow_states ws on ws.id = w.state_id
      left join agent_runs ar on ar.id = t.agent_run_id
      where t.plan_run_id::text = ${id}
      order by w.sort_order asc, w.number asc
    `)
    return reply.send({ run: withPlanLive(rows.rows[0] as never), tasks: tasks.rows })
  })

  app.post('/api/plan-runs/:id/cancel', async (req, reply) => {
    const { id } = req.params as { id: string }
    const rows = await ctx.db.execute(sql`select id, root_item_id, status from plan_runs where id::text = ${id}`)
    const run = rows.rows[0] as { id: string; root_item_id: string; status: string } | undefined
    if (!run) return reply.code(404).send({ error: 'not found' })
    if (run.status !== 'running') return reply.send({ ok: true, alreadyFinished: true, status: run.status })

    const cancelled = cancelPlanRun(run.id)
    if (!cancelled) {
      // This process no longer owns the run (the server restarted). Close it out
      // here so the row never sticks on `running` and never blocks the
      // one-live-per-root guard forever.
      await appendEvent(ctx.db, {
        source: 'ui',
        type: 'plan.run.finished',
        actorType: 'human',
        actorId: currentUser(req),
        payload: {
          id: run.id,
          rootItemId: run.root_item_id,
          status: 'cancelled',
          reason: `cancelled by ${currentUser(req)} (this run was not owned by this server process)`,
        },
      })
    }
    return reply.send({ ok: true, cancelled })
  })
}

function withPlanLive(row: Record<string, unknown>): Record<string, unknown> {
  return { ...row, live: row.status === 'running' && isPlanRunLive(String(row.id)) }
}

/**
 * A plan run still `running` after a restart is orphaned — its scheduler is
 * gone. Closed out with a real event at boot, same as `reapOrphanRuns` does for
 * agent runs, so the concurrency guard is never held by a ghost.
 */
export async function reapOrphanPlanRuns(ctx: PipelineCtx): Promise<number> {
  const rows = await ctx.db.execute(sql`select id, root_item_id from plan_runs where status = 'running'`)
  for (const row of rows.rows as { id: string; root_item_id: string }[]) {
    await appendEvent(ctx.db, {
      source: 'system',
      type: 'plan.run.finished',
      actorType: 'system',
      actorId: 'relay',
      payload: {
        id: row.id,
        rootItemId: row.root_item_id,
        status: 'cancelled',
        reason: 'the Relay server restarted while this plan run was scheduling',
      },
    })
  }
  return rows.rows.length
}

async function resolveClaudeCodeAgent(ctx: PipelineCtx): Promise<AgentIdentity | null> {
  const rows = await ctx.db.execute(
    sql`select id, name, scopes from agents where name = ${ctx.config.claudeCode.agentName} and status = 'active'`,
  )
  const row = rows.rows[0] as { id: string; name: string; scopes: unknown } | undefined
  return row ? { id: row.id, name: row.name, scopes: row.scopes as AgentIdentity['scopes'] } : null
}

function uuidArray(ids: string[]) {
  if (ids.length === 0) return sql.raw(`ARRAY[]::uuid[]`)
  return sql.raw(`ARRAY[${ids.map((id) => `'${id.replace(/'/g, "''")}'`).join(',')}]::uuid[]`)
}

/** Same header the rest of the API reads (see routes/api.ts). */
function currentUser(req: FastifyRequest): string {
  return (req.headers['x-relay-user'] as string) ?? 'ridham'
}
