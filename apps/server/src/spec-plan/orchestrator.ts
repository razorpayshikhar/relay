import { sql } from 'drizzle-orm'
import { appendEvent } from '@relay/core'
import { newId } from '@relay/shared'
import type { Db } from '@relay/db'
import type { AgentIdentity } from '@relay/mcp'
import type { Adapters, CodingAgentPort, GitPort, PullRequestPort } from '@relay/adapters'
import type { RelayConfig } from '../config'
import { startAgentRun, abortRun } from '../agent-run/runner'
import {
  buildDag,
  isSettled,
  readyTasks,
  resolveGate,
  runOutcome,
  strandedBy,
  summarise,
  taskSatisfied,
  topoLayers,
  PlanCycleError,
  type Dag,
  type PlanGate,
  type TaskState,
} from './scheduler'

/**
 * "Finish this story."
 *
 * The orchestrator **schedules**; it does not re-implement spawning. Every task
 * is its own `startAgentRun()` — its own branch, its own commit, its own small
 * pull request — behind the same four safety guards, which it inherits
 * unchanged. Tasks are never batched into one run: the whole point is
 * incremental PRs a human can actually read.
 *
 *   build the DAG from the children's blocks/blocked_by links
 *   → refuse a cycle, by name, rather than deadlocking on it
 *   → dispatch every independent task at once, up to the concurrency cap
 *   → a dependent starts only when its blockers are satisfied
 *   → a failed task strands its dependents *loudly*: blocked, with the reason,
 *     and a decision card for the accountable human
 *   → cancellable end to end
 *
 * Every transition goes through `appendEvent`, so a plan run replays.
 */

export interface PlanRunDeps {
  db: Db
  config: RelayConfig
  adapters: Adapters
  coding: CodingAgentPort
  git: GitPort
  pullRequests: PullRequestPort
}

export interface PlanTaskRow {
  id: string
  identifier: string
  title: string
  description: string | null
  type: string
  teamId: string
  category: string
  delegateAgentId: string | null
  assigneeUserId: string | null
}

export interface StartPlanRunInput {
  root: { id: string; identifier: string; title: string; type: string; teamId: string }
  tasks: PlanTaskRow[]
  /** id → ids that must be satisfied first (already restricted to `tasks`). */
  blockers: Map<string, string[]>
  agent: AgentIdentity
  requestedBy: string
  specPlanId?: string | null
}

export interface StartedPlanRun {
  runId: string
  concurrency: number
  gate: PlanGate
  layers: string[][]
  taskCount: number
  /** Resolves when every task has settled. Tests await it; the route does not. */
  done: Promise<void>
}

export class PlanRunError extends Error {
  constructor(
    message: string,
    readonly code: 'cycle' | 'no_tasks' | 'in_flight',
  ) {
    super(message)
    this.name = 'PlanRunError'
  }
}

/** Live plan runs owned by *this* process, so the UI can cancel them. */
interface LiveRun {
  cancelled: boolean
  agentRunIds: Set<string>
}
const live = new Map<string, LiveRun>()

export function isPlanRunLive(runId: string): boolean {
  return live.has(runId)
}

/** Cancels the plan run and every agent run it currently owns. */
export function cancelPlanRun(runId: string): boolean {
  const entry = live.get(runId)
  if (!entry) return false
  entry.cancelled = true
  for (const id of entry.agentRunIds) abortRun(id)
  return true
}

export function planConcurrency(config: RelayConfig): number {
  return config.plan.concurrency
}

export async function startPlanRun(deps: PlanRunDeps, input: StartPlanRunInput): Promise<StartedPlanRun> {
  const { db, config } = deps
  if (input.tasks.length === 0) {
    throw new PlanRunError(
      `${input.root.identifier} has no child tasks to run. Decompose it first, or run a task directly.`,
      'no_tasks',
    )
  }

  const { dag } = buildDag(
    input.tasks.map((t) => ({ id: t.id, identifier: t.identifier, blockers: input.blockers.get(t.id) ?? [] })),
  )

  // Cycle detection happens *before* anything is appended, so a looped plan
  // leaves no half-run behind and the operator gets the loop's actual member
  // names back in the 400.
  let layers: string[][]
  try {
    layers = topoLayers(dag)
  } catch (err) {
    if (err instanceof PlanCycleError) throw new PlanRunError(err.message, 'cycle')
    throw err
  }

  const concurrency = planConcurrency(config)
  const gate = resolveGate(config.plan.gate)
  const runId = newId()

  // The partial unique index `plan_runs_one_live_per_root` makes a second live
  // run on the same story fail inside the reducer's transaction.
  await appendEvent(db, {
    source: 'ui',
    type: 'plan.run.started',
    actorType: 'human',
    actorId: input.requestedBy,
    payload: {
      id: runId,
      rootItemId: input.root.id,
      specPlanId: input.specPlanId ?? null,
      concurrency,
      gate,
      requestedBy: input.requestedBy,
      tasks: input.tasks.map((t) => ({ workItemId: t.id, blockers: dag.tasks.get(t.id)?.blockers ?? [] })),
    },
  })

  const entry: LiveRun = { cancelled: false, agentRunIds: new Set() }
  live.set(runId, entry)

  const done = drive(deps, { runId, entry, dag, input, concurrency, gate }).finally(() => live.delete(runId))
  done.catch((err) => config.logger?.error?.({ err, runId }, 'plan run supervisor failed'))

  return { runId, concurrency, gate, layers, taskCount: input.tasks.length, done }
}

interface DriveCtx {
  runId: string
  entry: LiveRun
  dag: Dag
  input: StartPlanRunInput
  concurrency: number
  gate: PlanGate
}

async function drive(deps: PlanRunDeps, ctx: DriveCtx): Promise<void> {
  const { db, config } = deps
  const states = new Map<string, TaskState>()
  const inflight = new Map<string, Promise<void>>()
  const taskById = new Map(ctx.input.tasks.map((t) => [t.id, t]))
  for (const id of ctx.dag.order) states.set(id, 'pending')

  // Tasks already finished before the run started (a re-run of a partially
  // completed story) are satisfied, not re-dispatched. This is what makes
  // pressing Run twice safe.
  for (const t of ctx.input.tasks) {
    if (await alreadySatisfied(db, t.id, ctx.gate)) states.set(t.id, 'done')
  }

  try {
    while (!isSettled(ctx.dag, states) && !ctx.entry.cancelled) {
      for (const id of readyTasks(ctx.dag, states, { concurrency: ctx.concurrency })) {
        const task = taskById.get(id)
        if (!task) continue
        states.set(id, 'running')
        inflight.set(
          id,
          runOne(deps, ctx, task)
            .then(async (outcome) => {
              states.set(id, outcome.state)
              await appendEvent(db, {
                source: 'system',
                type: 'plan.run.task_settled',
                actorType: 'agent',
                actorId: ctx.input.agent.name,
                payload: {
                  id: ctx.runId,
                  workItemId: id,
                  outcome: outcome.state === 'done' ? 'done' : 'failed',
                  reason: outcome.reason ?? null,
                },
              })
              if (outcome.state === 'failed') await strand(deps, ctx, states, id, outcome.reason)
            })
            .catch((err) => {
              states.set(id, 'failed')
              config.logger?.error?.({ err, runId: ctx.runId, taskId: id }, 'plan task supervisor failed')
            })
            .finally(() => inflight.delete(id)),
        )
      }

      if (inflight.size === 0) break
      // Wake as soon as *any* task settles, then re-evaluate readiness — that is
      // what lets a dependent start the instant its last blocker lands rather
      // than at the end of a layer.
      await Promise.race([...inflight.values()])
    }

    // Drain unconditionally before summarising. `states` is written
    // synchronously at the top of each task's `.then`, while its
    // `plan.run.task_settled` append is still awaiting — so the loop's
    // `isSettled` check can see every task terminal with two appends still in
    // flight, and `plan.run.finished` would be appended *before* them. Anything
    // reacting to `finished` (the roll-up, for one) would then read a run that
    // is missing its last task.
    if (inflight.size > 0) {
      await Promise.allSettled([...inflight.values()])
      if (ctx.entry.cancelled) {
        for (const [id, state] of states) if (state === 'running') states.set(id, 'failed')
      }
    }
  } finally {
    const summary = summarise(ctx.dag, states)
    const status = runOutcome(summary, ctx.entry.cancelled)
    await appendEvent(db, {
      source: 'system',
      type: 'plan.run.finished',
      actorType: 'agent',
      actorId: ctx.input.agent.name,
      payload: {
        id: ctx.runId,
        rootItemId: ctx.input.root.id,
        status,
        reason: ctx.entry.cancelled ? 'cancelled' : null,
        summary,
      },
    }).catch(() => {
      /* the terminal event must never crash the process */
    })
  }
}

/** One task: one agent run, one branch, one PR. Never a batch. */
async function runOne(
  deps: PlanRunDeps,
  ctx: DriveCtx,
  task: PlanTaskRow,
): Promise<{ state: 'done' | 'failed'; reason?: string }> {
  const { db } = deps
  if (ctx.entry.cancelled) return { state: 'failed', reason: 'cancelled before the task started' }

  // Running a task *is* delegating it: the delegate holds the agent, the
  // assignee stays the accountable human — same contract as the Run control.
  if (task.delegateAgentId !== ctx.input.agent.id) {
    await appendEvent(db, {
      source: 'ui',
      type: 'ui.item.delegated',
      actorType: 'human',
      actorId: ctx.input.requestedBy,
      payload: { workItemId: task.id, agentId: ctx.input.agent.id },
    })
  }

  let runId: string
  try {
    const started = await startAgentRun(
      {
        db,
        config: deps.config,
        adapters: deps.adapters,
        coding: deps.coding,
        git: deps.git,
        pullRequests: deps.pullRequests,
      },
      {
        item: { id: task.id, identifier: task.identifier, title: task.title, description: task.description },
        agent: ctx.input.agent,
        requestedBy: ctx.input.requestedBy,
      },
    )
    runId = started.runId
    ctx.entry.agentRunIds.add(runId)
    await appendEvent(db, {
      source: 'system',
      type: 'plan.run.task_dispatched',
      actorType: 'agent',
      actorId: ctx.input.agent.name,
      payload: { id: ctx.runId, workItemId: task.id, agentRunId: runId, branch: started.branch },
    })
    if (ctx.entry.cancelled) abortRun(runId)
    await started.done
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { state: 'failed', reason: message }
  } finally {
    /* the agent run's own events are the audit trail; nothing else to undo */
  }
  ctx.entry.agentRunIds.delete(runId)

  // The agent run's *own* reducer is the source of truth for how it ended —
  // read it back rather than inferring from the promise resolving.
  const rows = await db.execute(sql`
    select r.status, r.held, r.reason, ws.category::text as category
    from agent_runs r
    join work_items w on w.id = r.work_item_id
    join workflow_states ws on ws.id = w.state_id
    where r.id = ${runId}
  `)
  const row = rows.rows[0] as
    | { status: 'running' | 'committed' | 'pushed' | 'pr_opened' | 'failed'; held: boolean; reason: string | null; category: string }
    | undefined
  if (!row) return { state: 'failed', reason: 'the agent run left no record' }

  const satisfied = taskSatisfied(
    { category: row.category, agentRunStatus: row.status, agentRunHeld: row.held },
    ctx.gate,
  )
  if (satisfied) return { state: 'done' }
  return {
    state: 'failed',
    reason:
      row.reason ??
      (row.status === 'pr_opened'
        ? `the pull request is open but ${ctx.gate === 'merged' ? 'not merged yet' : 'the task is not done'}`
        : `the session ended at "${row.status}"`),
  }
}

/**
 * A failed task must not silently strand its dependents. Each transitive
 * dependent is marked blocked with the reason and gets a decision card, so the
 * queue shows a human why nothing else moved.
 */
async function strand(
  deps: PlanRunDeps,
  ctx: DriveCtx,
  states: Map<string, TaskState>,
  failedId: string,
  reason: string | undefined,
): Promise<void> {
  const stranded = strandedBy(ctx.dag, [failedId], states)
  if (stranded.length === 0) return
  const failed = ctx.input.tasks.find((t) => t.id === failedId)
  const owner = await resolveOwner(deps.db, ctx.input, failedId)

  for (const id of stranded) {
    states.set(id, 'blocked')
    const task = ctx.input.tasks.find((t) => t.id === id)
    await appendEvent(deps.db, {
      source: 'system',
      type: 'plan.run.task_blocked',
      actorType: 'agent',
      actorId: ctx.input.agent.name,
      payload: {
        id: ctx.runId,
        workItemId: id,
        reason:
          `blocked by ${failed?.identifier ?? failedId}, which did not finish` +
          (reason ? `: ${reason}` : ''),
        blockedBy: [failed?.identifier ?? failedId],
        attentionItemId: newId(),
        userId: owner,
        title: `Blocked: ${task?.title ?? id}`,
      },
    })
  }
}

/** Who hears about a stranded task: the failed task's assignee, else the
 * story's, else the team lead. Resolved emitter-side so the reducer stays a
 * pure write. */
async function resolveOwner(db: Db, input: StartPlanRunInput, failedId: string): Promise<string | null> {
  const rows = await db.execute(sql`
    select coalesce(
      (select assignee_user_id from work_items where id = ${failedId}),
      (select assignee_user_id from work_items where id = ${input.root.id}),
      (select lead_user_id from teams where id = ${input.root.teamId}),
      (select id from users order by handle limit 1)
    ) as user_id
  `)
  return ((rows.rows[0] as { user_id: string | null } | undefined)?.user_id) ?? null
}

/** Was this task already finished before the run started? */
async function alreadySatisfied(db: Db, workItemId: string, gate: PlanGate): Promise<boolean> {
  const rows = await db.execute(sql`
    select ws.category::text as category,
      (select status from agent_runs r where r.work_item_id = w.id order by r.started_at desc limit 1) as run_status,
      (select held from agent_runs r where r.work_item_id = w.id order by r.started_at desc limit 1) as run_held
    from work_items w join workflow_states ws on ws.id = w.state_id
    where w.id = ${workItemId}
  `)
  const row = rows.rows[0] as { category: string; run_status: string | null; run_held: boolean | null } | undefined
  if (!row) return false
  // A still-running previous session is not "satisfied", but it is also not
  // re-dispatchable — the concurrency index would refuse it. Let the loop try
  // and record the refusal, which is more honest than skipping silently.
  if (row.run_status === 'running') return false
  return taskSatisfied(
    {
      category: row.category,
      agentRunStatus: (row.run_status as never) ?? null,
      agentRunHeld: row.run_held ?? false,
    },
    gate,
  )
}

/* ------------------------------------------------------------ graph loading -- */

/**
 * The tasks a Run on `rootId` covers, and the DAG among them.
 *
 * A story's tasks are its children. An epic's are its grandchildren — Run on an
 * epic is the same scheduler over a wider set. A task runs alone. Blockers come
 * from the `links` table's `blocks`/`blocked_by` rows, read in *both*
 * directions, so an edge recorded from either end counts.
 */
export async function loadPlanGraph(
  db: Db,
  rootId: string,
): Promise<{ root: StartPlanRunInput['root']; tasks: PlanTaskRow[]; blockers: Map<string, string[]> } | null> {
  const rootRows = await db.execute(sql`
    select id, identifier, title, type::text as type, team_id from work_items where id = ${rootId}
  `)
  const rootRow = rootRows.rows[0] as
    | { id: string; identifier: string; title: string; type: string; team_id: string }
    | undefined
  if (!rootRow) return null
  const root = {
    id: rootRow.id,
    identifier: rootRow.identifier,
    title: rootRow.title,
    type: rootRow.type,
    teamId: rootRow.team_id,
  }

  const taskRows = await db.execute(sql`
    with recursive descendants as (
      select w.id, 1 as depth from work_items w where w.parent_id = ${rootId}
      union all
      select w.id, d.depth + 1 from work_items w join descendants d on w.parent_id = d.id where d.depth < 3
    )
    select w.id, w.identifier, w.title, w.description, w.type::text as type, w.team_id,
           ws.category::text as category, w.delegate_agent_id, w.assignee_user_id, w.sort_order
    from work_items w
    join workflow_states ws on ws.id = w.state_id
    where (w.id in (select id from descendants) or w.id = ${rootId})
      and w.type::text in ('task', 'issue')
      and (w.id <> ${rootId} or w.type::text = 'task')
    order by w.sort_order asc, w.number asc
  `)
  const tasks: PlanTaskRow[] = (taskRows.rows as never as Record<string, unknown>[]).map((r) => ({
    id: r.id as string,
    identifier: r.identifier as string,
    title: r.title as string,
    description: (r.description as string | null) ?? null,
    type: r.type as string,
    teamId: r.team_id as string,
    category: r.category as string,
    delegateAgentId: (r.delegate_agent_id as string | null) ?? null,
    assigneeUserId: (r.assignee_user_id as string | null) ?? null,
  }))

  const blockers = new Map<string, string[]>()
  if (tasks.length > 0) {
    const ids = tasks.map((t) => t.id)
    const linkRows = await db.execute(sql`
      select work_item_id, kind::text as kind, target->>'workItemId' as other
      from links
      where kind in ('blocks', 'blocked_by')
        and work_item_id = any(${uuidArray(ids)})
    `)
    const known = new Set(ids)
    for (const raw of linkRows.rows as never as { work_item_id: string; kind: string; other: string | null }[]) {
      if (!raw.other || !known.has(raw.other)) continue
      const [waiter, blocker] =
        raw.kind === 'blocked_by' ? [raw.work_item_id, raw.other] : [raw.other, raw.work_item_id]
      if (!known.has(waiter) || waiter === blocker) continue
      const list = blockers.get(waiter) ?? []
      if (!list.includes(blocker)) list.push(blocker)
      blockers.set(waiter, list)
    }
  }

  return { root, tasks, blockers }
}

/** Bare JS arrays bind as "malformed array literal" against node-postgres in
 * this codebase (same workaround as routes/api.ts's `uuidArray`). */
function uuidArray(ids: string[]) {
  if (ids.length === 0) return sql.raw(`ARRAY[]::uuid[]`)
  return sql.raw(`ARRAY[${ids.map((id) => `'${id.replace(/'/g, "''")}'`).join(',')}]::uuid[]`)
}
