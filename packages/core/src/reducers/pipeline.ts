import { sql } from 'drizzle-orm'
import type { Touched } from '@relay/shared'
import { registerReducer } from '../eventstore'
import { syncAgentTrustScore } from './trust-sync'

/** Recomputes agents.stats from a capability signal + writes the capability_events
 * row. Event-sourced so seeded trust history survives `rebuild`. Also recomputes
 * `agents.trust_score` (via `trustScore()`, packages/core/src/trust.ts) so the
 * Agents UI's headline number and sparkline are always derived from this same
 * ledger, not left at the schema default. */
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
  await syncAgentTrustScore(tx, p.agentId)
  return [{ kind: 'agent', id: p.agentId }]
})

interface ReviewUnitOut {
  id: string
  prId: string
  workItemId: string | null
  name: string
  files: { path: string; additions: number; deletions: number }[]
  risk: 'low' | 'medium' | 'high'
  verdict: 'auto_cleared' | 'agent_review' | 'needs_human'
  reasoning: string
  findings?: unknown
}

registerReducer('pipeline.review.completed', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { units: ReviewUnitOut[]; reviewerUserId?: string; driftWarnings?: string[] }
  const touched: Touched[] = []
  for (const u of p.units) {
    await tx.execute(sql`
      insert into review_units (id, pr_id, work_item_id, name, files, risk, verdict, reasoning, findings, status, created_at)
      values (${u.id}, ${u.prId}, ${u.workItemId}, ${u.name}, ${JSON.stringify(u.files)}::jsonb,
        ${u.risk}, ${u.verdict}, ${u.reasoning}, ${u.findings ? JSON.stringify(u.findings) : null}::jsonb,
        ${u.verdict === 'auto_cleared' ? 'cleared' : 'pending'}, ${event.createdAt})
      on conflict (id) do update set verdict = excluded.verdict, status = excluded.status
    `)
    touched.push({ kind: 'review_unit', id: u.id })

    if (u.verdict === 'needs_human' && p.reviewerUserId) {
      const attId = u.id // deterministic: one attention item per unit, keyed on the same id
      await tx.execute(sql`
        insert into attention_items (id, user_id, kind, ref, title, context, status, created_at)
        values (${attId}, ${p.reviewerUserId}, 'review_unit',
          ${JSON.stringify({ reviewUnitId: u.id, prId: u.prId })}::jsonb,
          ${`Review needed: ${u.name}`},
          ${JSON.stringify({ risk: u.risk, reasoning: u.reasoning, files: u.files })}::jsonb,
          'pending', ${event.createdAt})
        on conflict (id) do nothing
      `)
      touched.push({ kind: 'attention', id: attId })
    }

    if (u.workItemId) {
      await tx.execute(sql`
        insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
        values (${u.id}, ${u.workItemId}, ${event.id}, 'review_unit', 'system', 'pipeline',
          ${JSON.stringify({ name: u.name, verdict: u.verdict, driftWarnings: p.driftWarnings ?? [] })}::jsonb,
          ${event.createdAt})
        on conflict (id) do nothing
      `)
      touched.push({ kind: 'work_item', id: u.workItemId })
    }
  }
  return touched
})

/**
 * Where a submitted review actually went, in the ticket's Provenance feed.
 *
 * `mode` is carried in the payload, not read from config, on purpose: it is the
 * mode the submit *happened* in. A sim-mode review stays labelled as a
 * simulator write forever, including after the operator restarts in real mode,
 * and a replay reproduces the same line. Nothing outside the payload is
 * consulted, so this reducer stays deterministic.
 */
registerReducer('pipeline.review.submitted', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    reviewUnitId: string
    workItemId: string | null
    unitName: string
    repo: string
    number: number
    url: string | null
    verdict: 'approve' | 'request_changes'
    mode: 'sim' | 'real'
  }
  const touched: Touched[] = [{ kind: 'review_unit', id: p.reviewUnitId }]
  if (p.workItemId) {
    await tx.execute(sql`
      insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
      values (${event.id}, ${p.workItemId}, ${event.id}, 'review_submitted', ${event.actorType},
        ${event.actorId ?? 'pipeline'},
        ${JSON.stringify({
          unitName: p.unitName,
          verdict: p.verdict,
          repo: p.repo,
          number: p.number,
          url: p.url,
          mode: p.mode,
        })}::jsonb,
        ${event.createdAt})
      on conflict (id) do nothing
    `)
    touched.push({ kind: 'work_item', id: p.workItemId })
  }
  return touched
})

/** Where the F3 analysis comment went. Same shape and same reasoning as
 * `pipeline.review.submitted`: `mode` is carried, not inferred. */
registerReducer('pipeline.comment.posted', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    repo: string
    number: number
    marker: string
    url: string | null
    workItemId: string | null
    mode: 'sim' | 'real'
  }
  if (!p.workItemId) return []
  await tx.execute(sql`
    insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
    values (${event.id}, ${p.workItemId}, ${event.id}, 'analysis_posted', ${event.actorType},
      ${event.actorId ?? 'pipeline'},
      ${JSON.stringify({ repo: p.repo, number: p.number, marker: p.marker, url: p.url, mode: p.mode })}::jsonb,
      ${event.createdAt})
    on conflict (id) do nothing
  `)
  return [{ kind: 'work_item', id: p.workItemId }]
})

/**
 * A merge Relay performed. The ticket does **not** move here — the
 * `github.pr.merged` event the ingester emits owns that transition, and
 * duplicating it would be a second, divergent path to Done. This is the audit
 * line for the button press and the adapter call behind it.
 */
registerReducer('pipeline.merge.submitted', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    repo: string
    number: number
    prId: string | null
    workItemId: string | null
    method: string
    mode: 'sim' | 'real'
  }
  const touched: Touched[] = p.prId ? [{ kind: 'pr', id: p.prId }] : []
  if (p.workItemId) {
    await tx.execute(sql`
      insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
      values (${event.id}, ${p.workItemId}, ${event.id}, 'merge_submitted', ${event.actorType},
        ${event.actorId ?? 'pipeline'},
        ${JSON.stringify({ repo: p.repo, number: p.number, method: p.method, mode: p.mode })}::jsonb,
        ${event.createdAt})
      on conflict (id) do nothing
    `)
    touched.push({ kind: 'work_item', id: p.workItemId })
  }
  return touched
})

registerReducer('pipeline.draft.created', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    id: string; slackChannel: string; slackThreadTs: string
    proposed: { title: string; description: string; priority: number; teamId: string; assigneeUserId?: string; labels?: string[] }
    similarItemId?: string; similarity?: number; attentionItemId: string; leadUserId: string
  }
  await tx.execute(sql`
    insert into drafts (id, slack_channel, slack_thread_ts, proposed, similar_item_id, similarity, status, created_at)
    values (${p.id}, ${p.slackChannel}, ${p.slackThreadTs}, ${JSON.stringify(p.proposed)}::jsonb,
      ${p.similarItemId ?? null}, ${p.similarity ?? null}, 'pending', ${event.createdAt})
    on conflict (id) do nothing
  `)
  await tx.execute(sql`
    insert into attention_items (id, user_id, kind, ref, title, context, status, created_at)
    values (${p.attentionItemId}, ${p.leadUserId}, 'draft_confirm', ${JSON.stringify({ draftId: p.id })}::jsonb,
      ${`Draft: ${p.proposed.title}`}, ${JSON.stringify(p.proposed)}::jsonb, 'pending', ${event.createdAt})
    on conflict (id) do nothing
  `)
  return [{ kind: 'draft', id: p.id }, { kind: 'attention', id: p.attentionItemId }]
})

registerReducer('pipeline.dependency.created', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    id: string; identifier: string; teamId: string; number: number; title: string; description: string
    stateId: string; sourceItemId: string; attentionItemId: string; leadUserId: string
    linkIdA: string; linkIdB: string
  }
  await tx.execute(sql`
    insert into work_items (id, team_id, number, identifier, type, title, description, state_id,
      created_by_type, created_by_id, created_at, updated_at)
    values (${p.id}, ${p.teamId}, ${p.number}, ${p.identifier}, 'dependency', ${p.title}, ${p.description},
      ${p.stateId}, 'system', 'pipeline', ${event.createdAt}, ${event.createdAt})
    on conflict (id) do nothing
  `)
  await tx.execute(sql`
    insert into links (id, work_item_id, kind, target, created_at) values
      (${p.linkIdA}, ${p.sourceItemId}, 'blocked_by', ${JSON.stringify({ workItemId: p.id })}::jsonb, ${event.createdAt}),
      (${p.linkIdB}, ${p.id}, 'blocks', ${JSON.stringify({ workItemId: p.sourceItemId })}::jsonb, ${event.createdAt})
    on conflict (id) do nothing
  `)
  await tx.execute(sql`update work_items set blocked = true, updated_at = ${event.createdAt} where id = ${p.sourceItemId}`)
  await tx.execute(sql`
    insert into attention_items (id, user_id, kind, ref, title, context, status, created_at)
    values (${p.attentionItemId}, ${p.leadUserId}, 'dependency_request',
      ${JSON.stringify({ workItemId: p.id, sourceItemId: p.sourceItemId })}::jsonb, ${`Dependency: ${p.title}`},
      '{}'::jsonb, 'pending', ${event.createdAt})
    on conflict (id) do nothing
  `)
  return [
    { kind: 'work_item', id: p.id },
    { kind: 'work_item', id: p.sourceItemId },
    { kind: 'attention', id: p.attentionItemId },
  ]
})

registerReducer('pipeline.standup.generated', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { id: string; teamId: string; date: string; body: string; postedToSlack: boolean }
  await tx.execute(sql`
    insert into standups (id, team_id, date, body, posted_to_slack, created_at)
    values (${p.id}, ${p.teamId}, ${p.date}, ${p.body}, ${p.postedToSlack}, ${event.createdAt})
    on conflict (id) do nothing
  `)
  return [{ kind: 'standup', id: p.id }]
})

registerReducer('pipeline.incident.triaged', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    id: string; identifier: string; teamId: string; number: number; title: string; description: string
    stateId: string; attentionItemId: string; onCallUserId: string
  }
  await tx.execute(sql`
    insert into work_items (id, team_id, number, identifier, type, title, description, state_id, priority,
      created_by_type, created_by_id, created_at, updated_at)
    values (${p.id}, ${p.teamId}, ${p.number}, ${p.identifier}, 'incident', ${p.title}, ${p.description},
      ${p.stateId}, 1, 'system', 'pipeline', ${event.createdAt}, ${event.createdAt})
    on conflict (id) do nothing
  `)
  await tx.execute(sql`
    insert into attention_items (id, user_id, kind, ref, title, context, status, created_at)
    values (${p.attentionItemId}, ${p.onCallUserId}, 'incident_triage', ${JSON.stringify({ workItemId: p.id })}::jsonb,
      ${`Incident: ${p.title}`}, '{}'::jsonb, 'pending', ${event.createdAt})
    on conflict (id) do nothing
  `)
  return [{ kind: 'work_item', id: p.id }, { kind: 'attention', id: p.attentionItemId }]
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
