import { sql } from 'drizzle-orm'
import type { DbTx } from '@relay/db'
import type { RelayEvent, Touched } from '@relay/shared'
import { registerReducer } from '../eventstore'

/**
 * Spec decomposition and plan orchestration, as derived state.
 *
 *   spec.ingested          the document, stored once
 *   spec.plan.proposed     a proposal — nothing in the work graph yet
 *   spec.plan.accepted     the whole Epic → Story → Task tree, one transaction
 *   spec.plan.discarded    the human said no
 *
 *   plan.run.started         the orchestrator admitted a run + its task DAG
 *   plan.run.task_dispatched an agent run was spawned for one task
 *   plan.run.task_settled    that task finished (done) or failed
 *   plan.run.task_blocked    a dependent was stranded by an upstream failure
 *   plan.run.finished        terminal
 *   plan.item.rolled_up      children all done → the parent transitions
 *
 * Determinism rules this file obeys, which the rest of the codebase depends on:
 * no `gen_random_uuid()`, no `now()` for anything an event can carry, no adapter
 * calls. Every id, identifier, issue number and workflow-state id arrives in the
 * payload — allocated emitter-side in `apps/server/src/spec-plan/` before the
 * append — so `pnpm rebuild` reproduces the tree exactly.
 */

/* ---------------------------------------------------------------- the team -- */

/**
 * A team created from the import screen.
 *
 * A decomposition frequently belongs to a team that does not exist yet (the
 * DCS registry work belongs to "Common Platform", which nobody had created), and
 * the alternative — filing forty tickets against whichever team happened to be
 * first alphabetically — is worse than useless. So the review screen can create
 * one, and it goes through an event like everything else: the seed script writes
 * teams directly because it *is* the bootstrap, but a team created while the app
 * is running has to replay.
 *
 * Both id sets are allocated emitter-side (`apps/server/src/spec-plan/teams.ts`)
 * so this reducer has no randomness and no clock, and the state list is carried
 * verbatim — a later change to the seed's default states must not retroactively
 * change what an already-created team's board looked like.
 */
registerReducer('ui.team.created', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    id: string
    key: string
    name: string
    color: string
    slackChannel?: string | null
    leadUserId?: string | null
    states: { id: string; name: string; category: string; color: string; position: number }[]
  }
  await tx.execute(sql`
    insert into teams (id, key, name, color, slack_channel, lead_user_id, next_issue_number)
    values (${p.id}, ${p.key}, ${p.name}, ${p.color}, ${p.slackChannel ?? ''}, ${p.leadUserId ?? null}, 1)
    on conflict (key) do nothing
  `)
  // If the key was already taken by a *different* team, the insert above was a
  // no-op and this id owns no row — writing its workflow states would leave
  // orphans that the state pickers would happily offer. Confirm first.
  const own = await tx.execute(sql`select 1 from teams where id = ${p.id}`)
  if (own.rows.length === 0) return []
  for (const s of p.states) {
    await tx.execute(sql`
      insert into workflow_states (id, team_id, name, category, color, position)
      values (${s.id}, ${p.id}, ${s.name}, ${s.category}, ${s.color}, ${s.position})
      on conflict (id) do nothing
    `)
  }
  return [{ kind: 'team', id: p.id }]
})

/* ------------------------------------------------------------ the document -- */

registerReducer('spec.ingested', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    id: string
    title: string
    kind: string
    ref?: string
    text: string
    hash: string
  }
  await tx.execute(sql`
    insert into source_documents (id, title, kind, ref, text, hash, created_at)
    values (${p.id}, ${p.title}, ${p.kind}, ${p.ref ?? ''}, ${p.text}, ${p.hash}, ${event.createdAt})
    on conflict (id) do nothing
  `)
  return [{ kind: 'source_document', id: p.id }]
})

/* ------------------------------------------------------------- the proposal -- */

registerReducer('spec.plan.proposed', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    id: string
    sourceDocumentId: string
    teamId: string
    plan: unknown
    counts: unknown
  }
  await tx.execute(sql`
    insert into spec_plans (id, source_document_id, team_id, plan, status, counts, created_at)
    values (${p.id}, ${p.sourceDocumentId}, ${p.teamId}, ${JSON.stringify(p.plan)}::jsonb,
            'proposed', ${JSON.stringify(p.counts ?? {})}::jsonb, ${event.createdAt})
    on conflict (id) do update set plan = excluded.plan, counts = excluded.counts
  `)
  return [{ kind: 'spec_plan', id: p.id }]
})

registerReducer('spec.plan.discarded', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { id: string }
  await tx.execute(sql`
    update spec_plans set status = 'discarded', decided_at = ${event.createdAt}
    where id = ${p.id} and status = 'proposed'
  `)
  return [{ kind: 'spec_plan', id: p.id }]
})

/* ------------------------------------------------------------ the acceptance -- */

/** One resolved node of the accepted tree. Everything volatile is pre-allocated. */
export interface AcceptedNode {
  id: string
  identifier: string
  number: number
  teamId: string
  stateId: string
  type: 'epic' | 'story' | 'task'
  title: string
  description: string
  parentId: string | null
  priority?: number
  estimate?: number | null
  assigneeUserId?: string | null
  projectId?: string | null
  sortOrder: number
  /** `work_items.source` — the pointer back to the spec, not a copy of it. */
  source: Record<string, unknown>
}

/** A blocks/blocked_by pair, both link-row ids pre-allocated. */
export interface AcceptedEdge {
  fromId: string
  toId: string
  blocksLinkId: string
  blockedByLinkId: string
}

/**
 * The whole tree, in one transaction.
 *
 * Deliberately **one** event rather than forty `ui.item.created` appends: each
 * `appendEvent` is its own transaction, so forty of them can fail halfway and
 * leave an orphaned half-tree with allocated identifiers and no epic — exactly
 * the unrecoverable state a bad decomposition must not be able to produce. One
 * event, one transaction, all-or-nothing; and the activity rows below give each
 * created ticket the same `created` entry a normal `ui.item.created` would.
 */
registerReducer('spec.plan.accepted', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    planId: string
    sourceDocumentId: string
    epicItemId: string
    nodes: AcceptedNode[]
    edges: AcceptedEdge[]
  }
  const touched: Touched[] = [{ kind: 'spec_plan', id: p.planId }]

  for (const n of p.nodes) {
    await tx.execute(sql`
      insert into work_items
        (id, team_id, number, identifier, type, title, description, state_id, priority,
         assignee_user_id, project_id, parent_id, estimate, created_by_type, created_by_id,
         source, sort_order, created_at, updated_at)
      values
        (${n.id}, ${n.teamId}, ${n.number}, ${n.identifier}, ${n.type}, ${n.title}, ${n.description},
         ${n.stateId}, ${n.priority ?? 0}, ${n.assigneeUserId ?? null}, ${n.projectId ?? null},
         ${n.parentId}, ${n.estimate ?? null}, ${event.actorType}, ${event.actorId ?? 'system'},
         ${JSON.stringify(n.source)}::jsonb, ${n.sortOrder}, ${event.createdAt}, ${event.createdAt})
      on conflict (id) do nothing
    `)
    // Activity id = the work item's own id: deterministic, distinct per node,
    // and one activity per created ticket (the event id can only be used once).
    await tx.execute(sql`
      insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
      values (${n.id}, ${n.id}, ${event.id}, 'created', ${event.actorType}, ${event.actorId},
        ${JSON.stringify({ title: n.title, from: 'spec', planId: p.planId, type: n.type })}::jsonb,
        ${event.createdAt})
      on conflict (id) do nothing
    `)
    touched.push({ kind: 'work_item', id: n.id })
  }

  for (const e of p.edges) {
    await tx.execute(sql`
      insert into links (id, work_item_id, kind, target, created_at) values
        (${e.blockedByLinkId}, ${e.toId}, 'blocked_by', ${JSON.stringify({ workItemId: e.fromId })}::jsonb, ${event.createdAt}),
        (${e.blocksLinkId}, ${e.fromId}, 'blocks', ${JSON.stringify({ workItemId: e.toId })}::jsonb, ${event.createdAt})
      on conflict (id) do nothing
    `)
  }

  await tx.execute(sql`
    update spec_plans set status = 'accepted', epic_item_id = ${p.epicItemId}, decided_at = ${event.createdAt}
    where id = ${p.planId}
  `)
  return touched
})

/* -------------------------------------------------------- the orchestrator -- */

registerReducer('plan.run.started', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    id: string
    rootItemId: string
    specPlanId?: string | null
    concurrency: number
    gate: string
    requestedBy: string
    tasks: { workItemId: string; blockers: string[] }[]
  }
  // The partial unique index `plan_runs_one_live_per_root` makes a second live
  // run on the same story fail here, inside this transaction — the same
  // concurrency guard shape `agent_runs` uses, enforced by Postgres.
  await tx.execute(sql`
    insert into plan_runs (id, root_item_id, spec_plan_id, status, concurrency, gate, requested_by, started_at, updated_at)
    values (${p.id}, ${p.rootItemId}, ${p.specPlanId ?? null}, 'running', ${p.concurrency}, ${p.gate},
            ${p.requestedBy}, ${event.createdAt}, ${event.createdAt})
    on conflict (id) do nothing
  `)
  for (const t of p.tasks) {
    await tx.execute(sql`
      insert into plan_run_tasks (plan_run_id, work_item_id, status, blockers, updated_at)
      values (${p.id}, ${t.workItemId}, 'pending', ${JSON.stringify(t.blockers)}::jsonb, ${event.createdAt})
      on conflict (plan_run_id, work_item_id) do nothing
    `)
  }
  await tx.execute(sql`
    insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
    values (${event.id}, ${p.rootItemId}, ${event.id}, 'plan_run', ${event.actorType}, ${event.actorId},
      ${JSON.stringify({ stage: 'started', tasks: p.tasks.length, concurrency: p.concurrency, gate: p.gate })}::jsonb,
      ${event.createdAt})
    on conflict (id) do nothing
  `)
  return [
    { kind: 'plan_run', id: p.id },
    { kind: 'work_item', id: p.rootItemId },
  ]
})

registerReducer('plan.run.task_dispatched', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { id: string; workItemId: string; agentRunId: string }
  await tx.execute(sql`
    update plan_run_tasks set status = 'running', agent_run_id = ${p.agentRunId}, reason = null,
      updated_at = ${event.createdAt}
    where plan_run_id = ${p.id} and work_item_id = ${p.workItemId}
  `)
  await tx.execute(sql`update plan_runs set updated_at = ${event.createdAt} where id = ${p.id}`)
  return [
    { kind: 'plan_run', id: p.id },
    { kind: 'work_item', id: p.workItemId },
  ]
})

registerReducer('plan.run.task_settled', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    id: string
    workItemId: string
    outcome: 'done' | 'failed'
    reason?: string | null
  }
  await tx.execute(sql`
    update plan_run_tasks set status = ${p.outcome}, reason = ${p.reason ?? null}, updated_at = ${event.createdAt}
    where plan_run_id = ${p.id} and work_item_id = ${p.workItemId}
  `)
  await tx.execute(sql`update plan_runs set updated_at = ${event.createdAt} where id = ${p.id}`)
  return [
    { kind: 'plan_run', id: p.id },
    { kind: 'work_item', id: p.workItemId },
  ]
})

/**
 * A failed task must not silently strand its dependents. This marks each
 * transitive dependent blocked *with the reason*, flips `work_items.blocked`
 * (the same flag `ui.item.blocked_changed` writes, so the ledger's blocked
 * treatment is unchanged), and files a decision card for the accountable human.
 * `userId` is resolved emitter-side so this reducer stays a pure DB write.
 */
registerReducer('plan.run.task_blocked', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    id: string
    workItemId: string
    reason: string
    blockedBy: string[]
    attentionItemId?: string
    userId?: string | null
    title?: string
  }
  await tx.execute(sql`
    update plan_run_tasks set status = 'blocked', reason = ${p.reason}, updated_at = ${event.createdAt}
    where plan_run_id = ${p.id} and work_item_id = ${p.workItemId}
  `)
  await tx.execute(sql`
    update work_items set blocked = true, updated_at = ${event.createdAt} where id = ${p.workItemId}
  `)
  await tx.execute(sql`
    insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
    values (${event.id}, ${p.workItemId}, ${event.id}, 'blocked', ${event.actorType}, ${event.actorId},
      ${JSON.stringify({ reason: p.reason, blockedBy: p.blockedBy, planRunId: p.id })}::jsonb, ${event.createdAt})
    on conflict (id) do nothing
  `)
  const touched: Touched[] = [
    { kind: 'plan_run', id: p.id },
    { kind: 'work_item', id: p.workItemId },
  ]
  if (p.attentionItemId && p.userId) {
    await tx.execute(sql`
      insert into attention_items (id, user_id, kind, ref, title, context, status, created_at)
      values (${p.attentionItemId}, ${p.userId}, 'agent_blocker',
        ${JSON.stringify({ workItemId: p.workItemId, planRunId: p.id })}::jsonb,
        ${p.title ?? 'Blocked by an upstream task'},
        ${JSON.stringify({ reason: p.reason, blockedBy: p.blockedBy })}::jsonb,
        'pending', ${event.createdAt})
      on conflict (id) do nothing
    `)
    touched.push({ kind: 'attention', id: p.attentionItemId })
  }
  return touched
})

registerReducer('plan.run.finished', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    id: string
    rootItemId: string
    status: 'completed' | 'partial' | 'cancelled' | 'failed'
    reason?: string | null
    summary?: Record<string, number>
  }
  await tx.execute(sql`
    update plan_runs set status = ${p.status}, reason = ${p.reason ?? null},
      ended_at = ${event.createdAt}, updated_at = ${event.createdAt}
    where id = ${p.id} and status = 'running'
  `)
  await tx.execute(sql`
    insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
    values (${event.id}, ${p.rootItemId}, ${event.id}, 'plan_run', ${event.actorType}, ${event.actorId},
      ${JSON.stringify({ stage: 'finished', status: p.status, reason: p.reason ?? null, ...(p.summary ?? {}) })}::jsonb,
      ${event.createdAt})
    on conflict (id) do nothing
  `)
  return [
    { kind: 'plan_run', id: p.id },
    { kind: 'work_item', id: p.rootItemId },
  ]
})

/**
 * Roll-up. Every child task Done → the story transitions; every story Done →
 * the epic does. The target workflow state is resolved emitter-side (a team's
 * completed state) and carried in the payload, so this stays deterministic.
 */
registerReducer('plan.item.rolled_up', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    workItemId: string
    stateId: string
    category: string
    reason: string
    childCount?: number
  }
  const completedAt = p.category === 'completed' ? event.createdAt : null
  const canceledAt = p.category === 'canceled' ? event.createdAt : null
  await tx.execute(sql`
    update work_items set state_id = ${p.stateId}, updated_at = ${event.createdAt},
      completed_at = coalesce(${completedAt}, completed_at),
      canceled_at = coalesce(${canceledAt}, canceled_at)
    where id = ${p.workItemId}
  `)
  await tx.execute(sql`
    insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
    values (${event.id}, ${p.workItemId}, ${event.id}, 'rolled_up', ${event.actorType}, ${event.actorId},
      ${JSON.stringify({ stateId: p.stateId, reason: p.reason, childCount: p.childCount ?? null })}::jsonb,
      ${event.createdAt})
    on conflict (id) do nothing
  `)
  return [{ kind: 'work_item', id: p.workItemId }]
})

/* --------------------------------------------------------------- read model -- */

/** Immediate children of a work item, with their workflow category. Shared by
 * the roll-up pipeline and the hierarchy API so "is this story finished?" has
 * exactly one definition. */
export async function loadChildren(
  tx: DbTx,
  parentId: string,
): Promise<{ id: string; identifier: string; title: string; type: string; category: string; blocked: boolean }[]> {
  const rows = await tx.execute(sql`
    select w.id, w.identifier, w.title, w.type::text as type, ws.category::text as category, w.blocked
    from work_items w
    join workflow_states ws on ws.id = w.state_id
    where w.parent_id = ${parentId}
    order by w.sort_order asc, w.number asc
  `)
  return rows.rows as never
}
