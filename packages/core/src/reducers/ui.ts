import { sql } from 'drizzle-orm'
import type { DbTx } from '@relay/db'
import type { RelayEvent, Touched } from '@relay/shared'
import { registerReducer } from '../eventstore'

interface ItemCreatedPayload {
  id: string
  identifier: string
  teamId: string
  number: number
  title: string
  description?: string
  stateId: string
  priority?: number
  assigneeUserId?: string | null
  projectId?: string | null
  type?: 'issue' | 'incident' | 'dependency'
  sortOrder?: number
}

async function insertActivity(
  tx: DbTx,
  event: RelayEvent,
  workItemId: string,
  kind: string,
  body: Record<string, unknown>,
) {
  // Activity id = event.id: each of these reducers writes exactly one activity per
  // event, so the event's own (payload-independent, already-deterministic) id is
  // reused rather than calling gen_random_uuid() here — reducers must never
  // generate fresh randomness, or rebuild would produce different ids each replay.
  await tx.execute(sql`
    insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
    values (${event.id}, ${workItemId}, ${event.id}, ${kind}, ${event.actorType},
            ${event.actorId}, ${JSON.stringify(body)}::jsonb, ${event.createdAt})
    on conflict (id) do nothing
  `)
}

registerReducer('ui.item.created', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as ItemCreatedPayload
  await tx.execute(sql`
    insert into work_items
      (id, team_id, number, identifier, type, title, description, state_id, priority,
       assignee_user_id, project_id, created_by_type, created_by_id, sort_order, created_at, updated_at)
    values
      (${p.id}, ${p.teamId}, ${p.number}, ${p.identifier}, ${p.type ?? 'issue'}, ${p.title},
       ${p.description ?? ''}, ${p.stateId}, ${p.priority ?? 0}, ${p.assigneeUserId ?? null},
       ${p.projectId ?? null}, ${event.actorType}, ${event.actorId ?? 'system'},
       ${p.sortOrder ?? 0}, ${event.createdAt}, ${event.createdAt})
    on conflict (id) do nothing
  `)
  await insertActivity(tx, event, p.id, 'created', { title: p.title })
  return [{ kind: 'work_item', id: p.id }]
})

registerReducer('ui.item.state_changed', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { workItemId: string; stateId: string; category?: string }
  const completedAt = p.category === 'completed' ? event.createdAt : null
  const canceledAt = p.category === 'canceled' ? event.createdAt : null
  const startedAt = p.category === 'started' ? event.createdAt : null
  await tx.execute(sql`
    update work_items set state_id = ${p.stateId}, updated_at = ${event.createdAt},
      completed_at = coalesce(${completedAt}, completed_at),
      canceled_at = coalesce(${canceledAt}, canceled_at),
      started_at = coalesce(${startedAt}, started_at)
    where id = ${p.workItemId}
  `)
  await insertActivity(tx, event, p.workItemId, 'state_changed', { stateId: p.stateId })
  return [{ kind: 'work_item', id: p.workItemId }]
})

registerReducer('ui.item.commented', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { id: string; workItemId: string; body: string }
  await tx.execute(sql`
    insert into comments (id, work_item_id, author_type, author_id, body, created_at)
    values (${p.id}, ${p.workItemId}, ${event.actorType}, ${event.actorId ?? 'system'}, ${p.body}, ${event.createdAt})
  `)
  await insertActivity(tx, event, p.workItemId, 'commented', { commentId: p.id })
  return [{ kind: 'work_item', id: p.workItemId }]
})

registerReducer('ui.draft.confirmed', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    draftId: string; workItemId: string; identifier: string; teamId: string; number: number
    title: string; description: string; priority: number; stateId: string; attentionItemId?: string
  }
  await tx.execute(sql`update drafts set status = 'confirmed' where id = ${p.draftId}`)
  await tx.execute(sql`
    insert into work_items (id, team_id, number, identifier, title, description, state_id, priority,
      created_by_type, created_by_id, created_at, updated_at, source)
    values (${p.workItemId}, ${p.teamId}, ${p.number}, ${p.identifier}, ${p.title}, ${p.description},
      ${p.stateId}, ${p.priority}, 'system', 'slack-draft', ${event.createdAt}, ${event.createdAt},
      ${JSON.stringify({ draftId: p.draftId })}::jsonb)
    on conflict (id) do nothing
  `)
  await tx.execute(sql`
    insert into links (id, work_item_id, kind, target, created_at)
    select ${event.id}, ${p.workItemId}, 'slack_thread',
      jsonb_build_object('channel', slack_channel, 'threadTs', slack_thread_ts), ${event.createdAt}
    from drafts where id = ${p.draftId}
    on conflict (id) do nothing
  `)
  if (p.attentionItemId) {
    await tx.execute(sql`update attention_items set status = 'resolved', resolved_at = ${event.createdAt} where id = ${p.attentionItemId}`)
  }
  return [{ kind: 'draft', id: p.draftId }, { kind: 'work_item', id: p.workItemId }]
})

registerReducer('ui.draft.discarded', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { draftId: string; attentionItemId?: string }
  await tx.execute(sql`update drafts set status = 'discarded' where id = ${p.draftId}`)
  if (p.attentionItemId) {
    await tx.execute(sql`update attention_items set status = 'dismissed', resolved_at = ${event.createdAt} where id = ${p.attentionItemId}`)
  }
  return [{ kind: 'draft', id: p.draftId }]
})

registerReducer('ui.review_unit.approved', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { reviewUnitId: string; attentionItemId?: string }
  await tx.execute(sql`update review_units set status = 'approved' where id = ${p.reviewUnitId}`)
  if (p.attentionItemId) {
    await tx.execute(sql`
      update attention_items set status = 'resolved', resolved_at = ${event.createdAt}
      where id = ${p.attentionItemId} and status = 'pending'
    `)
  }
  return [{ kind: 'review_unit', id: p.reviewUnitId }]
})

registerReducer('ui.review_unit.changes_requested', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { reviewUnitId: string; attentionItemId?: string }
  await tx.execute(sql`update review_units set status = 'changes_requested' where id = ${p.reviewUnitId}`)
  if (p.attentionItemId) {
    await tx.execute(sql`
      update attention_items set status = 'resolved', resolved_at = ${event.createdAt}
      where id = ${p.attentionItemId} and status = 'pending'
    `)
  }
  return [{ kind: 'review_unit', id: p.reviewUnitId }]
})

registerReducer('ui.attention.resolved', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { attentionItemId: string }
  await tx.execute(sql`update attention_items set status = 'resolved', resolved_at = ${event.createdAt} where id = ${p.attentionItemId}`)
  return [{ kind: 'attention', id: p.attentionItemId }]
})

registerReducer('ui.attention.dismissed', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { attentionItemId: string }
  await tx.execute(sql`update attention_items set status = 'dismissed', resolved_at = ${event.createdAt} where id = ${p.attentionItemId}`)
  return [{ kind: 'attention', id: p.attentionItemId }]
})

registerReducer('ui.item.delegated', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { workItemId: string; agentId: string | null }
  await tx.execute(sql`
    update work_items set delegate_agent_id = ${p.agentId}, updated_at = ${event.createdAt}
    where id = ${p.workItemId}
  `)
  await insertActivity(tx, event, p.workItemId, 'delegated', { agentId: p.agentId })
  return [{ kind: 'work_item', id: p.workItemId }]
})
