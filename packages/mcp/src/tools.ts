import { sql } from 'drizzle-orm'
import type { Db } from '@relay/db'
import { appendEvent, allocateIdentifier } from '@relay/core'
import { newId } from '@relay/shared'
import type { AgentIdentity } from './auth'

/** First write in a session emits mcp.session.started (idempotent per
 * work item — dedupeKey keyed on agent+item so re-picking the same ticket
 * doesn't spawn duplicate sessions). Returns the session id to use for
 * subsequent progress/handoff calls. */
export async function ensureSession(db: Db, agent: AgentIdentity, workItemId: string): Promise<string> {
  const existing = await db.execute(
    sql`select id from agent_sessions where agent_id = ${agent.id} and work_item_id = ${workItemId} and state = 'active' limit 1`,
  )
  if (existing.rows[0]) return existing.rows[0].id as string

  const id = newId()
  await appendEvent(db, {
    source: 'mcp',
    type: 'mcp.session.started',
    actorType: 'agent',
    actorId: agent.name,
    dedupeKey: `mcp-session:${agent.id}:${workItemId}`,
    payload: { id, agentId: agent.id, workItemId },
  })
  return id
}

export async function createTicket(
  db: Db,
  agent: AgentIdentity,
  input: { team: string; title: string; description?: string; priority?: number },
): Promise<{ identifier: string; workItemId: string }> {
  const team = await db.execute(sql`select id from teams where key = ${input.team}`)
  const teamId = (team.rows[0] as any)?.id
  if (!teamId) throw new Error(`unknown team ${input.team}`)
  const triage = await db.execute(sql`select id from workflow_states where team_id = ${teamId} and category = 'triage' limit 1`)
  const stateId = (triage.rows[0] as any)?.id
  if (!stateId) throw new Error(`team ${input.team} has no Triage workflow state configured`)

  const { number, identifier } = await db.transaction((tx) => allocateIdentifier(tx, teamId))
  const id = newId()
  await appendEvent(db, {
    source: 'mcp',
    type: 'mcp.ticket.created',
    actorType: 'agent',
    actorId: agent.name,
    payload: { id, identifier, teamId, number, title: input.title, description: input.description, stateId, priority: input.priority },
  })
  return { identifier, workItemId: id }
}

export async function updateProgress(
  db: Db,
  agent: AgentIdentity,
  input: { item: string; note: string; pct?: number },
): Promise<{ ok: true }> {
  const item = await resolveItem(db, input.item)
  const sessionId = await ensureSession(db, agent, item.id)
  await appendEvent(db, {
    source: 'mcp',
    type: 'mcp.progress.updated',
    actorType: 'agent',
    actorId: agent.name,
    payload: { workItemId: item.id, sessionId, note: input.note, pct: input.pct },
  })
  return { ok: true }
}

export async function raiseDependency(
  db: Db,
  agent: AgentIdentity,
  input: { fromItem: string; team: string; reason: string },
): Promise<{ ok: true }> {
  const item = await resolveItem(db, input.fromItem)
  await ensureSession(db, agent, item.id)
  await appendEvent(db, {
    source: 'mcp',
    type: 'mcp.dependency.raised',
    actorType: 'agent',
    actorId: agent.name,
    payload: { sourceItemId: item.id, teamKey: input.team, reason: input.reason },
  })
  return { ok: true }
}

export async function flagBlocker(
  db: Db,
  agent: AgentIdentity,
  input: { item: string; reason: string },
): Promise<{ ok: true }> {
  const item = await resolveItem(db, input.item)
  const assignee = await db.execute(sql`select assignee_user_id from work_items where id = ${item.id}`)
  const assigneeUserId = (assignee.rows[0] as any)?.assignee_user_id
  if (!assigneeUserId) throw new Error(`item ${input.item} has no assignee to notify`)
  await appendEvent(db, {
    source: 'mcp',
    type: 'mcp.blocker.flagged',
    actorType: 'agent',
    actorId: agent.name,
    payload: { workItemId: item.id, attentionItemId: newId(), assigneeUserId, reason: input.reason, title: `Blocked: ${item.identifier}` },
  })
  return { ok: true }
}

export async function linkPr(
  db: Db,
  agent: AgentIdentity,
  input: { item: string; repo: string; number: number },
): Promise<{ ok: true }> {
  const item = await resolveItem(db, input.item)
  await appendEvent(db, {
    source: 'mcp',
    type: 'mcp.pr.linked',
    actorType: 'agent',
    actorId: agent.name,
    payload: { workItemId: item.id, repo: input.repo, number: input.number },
  })
  return { ok: true }
}

export async function handoff(
  db: Db,
  agent: AgentIdentity,
  input: { item: string; attempted: string[]; ruledOut: string[]; hypothesis: string; resumeState?: unknown },
): Promise<{ ok: true }> {
  const item = await resolveItem(db, input.item)
  const sessionId = await ensureSession(db, agent, item.id)
  const assignee = await db.execute(sql`select assignee_user_id from work_items where id = ${item.id}`)
  const assigneeUserId = (assignee.rows[0] as any)?.assignee_user_id
  if (!assigneeUserId) throw new Error(`item ${input.item} has no assignee to hand off to`)
  await appendEvent(db, {
    source: 'mcp',
    type: 'mcp.handoff',
    actorType: 'agent',
    actorId: agent.name,
    payload: {
      workItemId: item.id, sessionId, attentionItemId: newId(), assigneeUserId,
      attempted: input.attempted, ruledOut: input.ruledOut, hypothesis: input.hypothesis,
      resumeState: input.resumeState, title: `Handoff: ${item.identifier}`,
    },
  })
  return { ok: true }
}

export async function searchWorkItems(
  db: Db,
  input: { query?: string; team?: string; state?: string; assignee?: string; limit?: number },
): Promise<unknown[]> {
  const limit = Math.min(input.limit ?? 20, 100)
  const rows = await db.execute(sql`
    select wi.identifier, wi.title, wi.priority, ws.name as state, ws.category as state_category,
           u.handle as assignee, a.name as delegate
    from work_items wi
    left join workflow_states ws on ws.id = wi.state_id
    left join users u on u.id = wi.assignee_user_id
    left join agents a on a.id = wi.delegate_agent_id
    where (${input.query ?? null}::text is null or wi.title ilike '%' || ${input.query ?? ''} || '%')
      and (${input.team ?? null}::text is null or wi.team_id = (select id from teams where key = ${input.team ?? null}))
      and (${input.state ?? null}::text is null or ws.name ilike ${input.state ?? null} or ws.category::text = ${input.state ?? null})
      and (${input.assignee ?? null}::text is null or u.handle = ${input.assignee ?? null})
    order by wi.updated_at desc limit ${limit}
  `)
  return rows.rows
}

/**
 * "What has a human handed to me?" — the first call an interactive agent session
 * should make. Relay's model is that `assignee` is always the accountable human
 * and `delegate` holds the agent, so an agent's queue is exactly the set of items
 * whose `delegate_agent_id` is itself.
 */
export async function listMyWork(
  db: Db,
  agent: AgentIdentity,
  input: { includeCompleted?: boolean } = {},
): Promise<unknown[]> {
  const rows = await db.execute(sql`
    select wi.identifier, wi.title, wi.description, wi.priority, wi.blocked,
           ws.name as state, ws.category as state_category,
           t.key as team, u.handle as assignee,
           coalesce(
             (select jsonb_agg(l.target) from links l where l.work_item_id = wi.id and l.kind = 'pr'),
             '[]'::jsonb
           ) as prs
    from work_items wi
    left join workflow_states ws on ws.id = wi.state_id
    left join teams t on t.id = wi.team_id
    left join users u on u.id = wi.assignee_user_id
    where wi.delegate_agent_id = ${agent.id}
      -- ws.category is a Postgres enum: coalesce it as text, or PG tries to cast
      -- '' into workflow_category and errors out.
      and (${input.includeCompleted ?? false}::boolean or coalesce(ws.category::text, '') not in ('completed', 'canceled'))
    order by wi.priority asc nulls last, wi.updated_at desc
    limit 50
  `)
  return rows.rows
}

/** The context capsule per §F4: item + state + links + PRs + recent activities
 * + handoff resume-state + related items — everything an agent needs to start
 * work without asking a human. */
export async function getWorkItem(db: Db, identifierOrId: string): Promise<unknown> {
  const item = await resolveItem(db, identifierOrId)
  const [links, activities, session] = await Promise.all([
    db.execute(sql`select kind, target from links where work_item_id = ${item.id}`),
    db.execute(sql`select kind, body, created_at from activities where work_item_id = ${item.id} order by created_at desc limit 10`),
    db.execute(sql`select state, id from agent_sessions where work_item_id = ${item.id} order by started_at desc limit 1`),
  ])
  return { item, links: links.rows, recentActivities: activities.rows, session: session.rows[0] ?? null }
}

async function resolveItem(db: Db, identifierOrId: string): Promise<{ id: string; identifier: string; title: string }> {
  const rows = await db.execute(sql`select id, identifier, title from work_items where identifier = ${identifierOrId} or id::text = ${identifierOrId}`)
  const row = rows.rows[0] as { id: string; identifier: string; title: string } | undefined
  if (!row) throw new Error(`work item not found: ${identifierOrId}`)
  return row
}
