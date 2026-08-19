import { sql } from 'drizzle-orm'
import type { Touched } from '@relay/shared'
import { registerReducer } from '../eventstore'

/** Recomputes agents.stats from a capability signal + writes the capability_events
 * row. Event-sourced so seeded trust history survives `rebuild`. */
registerReducer('seed.capability.recorded', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    agentId: string
    category: string
    signal: 'merged' | 'reverted' | 'accepted' | 'override' | 'handoff'
  }
  await tx.execute(sql`
    insert into capability_events (id, agent_id, category, signal, created_at)
    values (${event.id}, ${p.agentId}, ${p.category}, ${p.signal}, ${event.createdAt})
    on conflict (id) do nothing
  `)
  const statKey =
    p.signal === 'merged'
      ? 'prs_merged'
      : p.signal === 'reverted'
        ? 'prs_reverted'
        : p.signal === 'accepted'
          ? 'reviews_accepted'
          : p.signal === 'override'
            ? 'overrides'
            : 'handoffs'
  await tx.execute(
    sql`update agents set stats = jsonb_set(stats, ${sql.raw(`'{${statKey}}'`)},
        (coalesce(stats->>${statKey}, '0')::int + 1)::text::jsonb)
        where id = ${p.agentId}`,
  )
  return [{ kind: 'agent', id: p.agentId }]
})

registerReducer('pipeline.failed', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { triggerEventId?: string; kind: string; reason: string }
  // Structured failure record — surfaced in activity feeds when tied to a work item.
  if (p.triggerEventId) {
    await tx.execute(sql`
      insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
      select ${event.id}, work_item_id, ${event.id}, 'pipeline_failed', 'system', 'pipeline',
        ${JSON.stringify({ kind: p.kind, reason: p.reason })}::jsonb, ${event.createdAt}
      from activities where event_id = ${p.triggerEventId} limit 1
      on conflict (id) do nothing
    `)
  }
  return []
})
