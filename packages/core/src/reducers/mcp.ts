import { sql } from 'drizzle-orm'
import type { Touched } from '@relay/shared'
import { registerReducer } from '../eventstore'

registerReducer('mcp.session.started', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { id: string; agentId: string; workItemId: string }
  await tx.execute(sql`
    insert into agent_sessions (id, agent_id, work_item_id, state, started_at, last_activity_at)
    values (${p.id}, ${p.agentId}, ${p.workItemId}, 'active', ${event.createdAt}, ${event.createdAt})
    on conflict (id) do nothing
  `)
  await tx.execute(sql`update agents set last_seen_at = ${event.createdAt} where id = ${p.agentId}`)
  return [{ kind: 'agent', id: p.agentId }]
})

registerReducer('mcp.session.ended', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { sessionId: string }
  await tx.execute(sql`update agent_sessions set state = 'completed', ended_at = ${event.createdAt} where id = ${p.sessionId}`)
  return [{ kind: 'agent', id: p.sessionId }]
})

registerReducer('mcp.ticket.created', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    id: string; identifier: string; teamId: string; number: number; title: string
    description?: string; stateId: string; priority?: number
  }
  await tx.execute(sql`
    insert into work_items (id, team_id, number, identifier, title, description, state_id, priority,
      created_by_type, created_by_id, created_at, updated_at)
    values (${p.id}, ${p.teamId}, ${p.number}, ${p.identifier}, ${p.title}, ${p.description ?? ''},
      ${p.stateId}, ${p.priority ?? 0}, 'agent', ${event.actorId ?? 'agent'}, ${event.createdAt}, ${event.createdAt})
    on conflict (id) do nothing
  `)
  await tx.execute(sql`
    insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
    values (${event.id}, ${p.id}, ${event.id}, 'created', 'agent', ${event.actorId}, '{}'::jsonb, ${event.createdAt})
    on conflict (id) do nothing
  `)
  return [{ kind: 'work_item', id: p.id }]
})

registerReducer('mcp.progress.updated', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { workItemId: string; sessionId?: string; note: string; pct?: number }
  await tx.execute(sql`
    insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
    values (${event.id}, ${p.workItemId}, ${event.id}, 'progress', 'agent', ${event.actorId},
      ${JSON.stringify({ note: p.note, pct: p.pct })}::jsonb, ${event.createdAt})
    on conflict (id) do nothing
  `)
  if (p.sessionId) {
    await tx.execute(sql`update agent_sessions set last_activity_at = ${event.createdAt} where id = ${p.sessionId}`)
  }
  return [{ kind: 'work_item', id: p.workItemId }]
})

registerReducer('mcp.blocker.flagged', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { workItemId: string; attentionItemId: string; assigneeUserId: string; reason: string; title: string }
  await tx.execute(sql`update work_items set blocked = true, updated_at = ${event.createdAt} where id = ${p.workItemId}`)
  await tx.execute(sql`
    insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
    values (${event.id}, ${p.workItemId}, ${event.id}, 'blocked', 'agent', ${event.actorId},
      ${JSON.stringify({ reason: p.reason })}::jsonb, ${event.createdAt})
    on conflict (id) do nothing
  `)
  await tx.execute(sql`
    insert into attention_items (id, user_id, kind, ref, title, context, status, created_at)
    values (${p.attentionItemId}, ${p.assigneeUserId}, 'agent_blocker',
      ${JSON.stringify({ workItemId: p.workItemId })}::jsonb, ${p.title},
      ${JSON.stringify({ reason: p.reason })}::jsonb, 'pending', ${event.createdAt})
    on conflict (id) do nothing
  `)
  return [{ kind: 'work_item', id: p.workItemId }, { kind: 'attention', id: p.attentionItemId }]
})

registerReducer('mcp.pr.linked', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { workItemId: string; repo: string; number: number }
  await tx.execute(sql`
    insert into links (id, work_item_id, kind, target, created_at)
    values (${event.id}, ${p.workItemId}, 'pr', ${JSON.stringify({ repo: p.repo, number: p.number })}::jsonb, ${event.createdAt})
    on conflict (id) do nothing
  `)
  return [{ kind: 'work_item', id: p.workItemId }]
})

registerReducer('mcp.handoff', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    workItemId: string; sessionId: string; attentionItemId: string; assigneeUserId: string
    attempted: string[]; ruledOut: string[]; hypothesis: string; resumeState?: unknown; title: string
  }
  await tx.execute(sql`update agent_sessions set state = 'handed_off' where id = ${p.sessionId}`)
  await tx.execute(sql`
    insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
    values (${event.id}, ${p.workItemId}, ${event.id}, 'handoff', 'agent', ${event.actorId},
      ${JSON.stringify({ attempted: p.attempted, ruledOut: p.ruledOut, hypothesis: p.hypothesis, resumeState: p.resumeState ?? null })}::jsonb,
      ${event.createdAt})
    on conflict (id) do nothing
  `)
  await tx.execute(sql`
    insert into attention_items (id, user_id, kind, ref, title, context, status, created_at)
    values (${p.attentionItemId}, ${p.assigneeUserId}, 'handoff',
      ${JSON.stringify({ workItemId: p.workItemId, sessionId: p.sessionId })}::jsonb, ${p.title},
      ${JSON.stringify({ attempted: p.attempted, ruledOut: p.ruledOut, hypothesis: p.hypothesis })}::jsonb,
      'pending', ${event.createdAt})
    on conflict (id) do nothing
  `)
  return [{ kind: 'work_item', id: p.workItemId }, { kind: 'attention', id: p.attentionItemId }]
})
