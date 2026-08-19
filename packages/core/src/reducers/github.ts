import { sql } from 'drizzle-orm'
import type { DbTx } from '@relay/db'
import type { RelayEvent, Touched } from '@relay/shared'
import { registerReducer } from '../eventstore'
import { extractRefs } from '../identifier'
import { syncAgentTrustScore } from './trust-sync'

interface PrOpenedPayload {
  id: string // pre-generated pr row id
  repo: string
  number: number
  title: string
  body: string
  headBranch: string
  baseBranch: string
  authorType: 'human' | 'agent'
  authorId: string
  additions: number
  deletions: number
  files: { path: string; additions: number; deletions: number }[]
  url: string
}

async function findLinkedItemIds(tx: DbTx, refs: string[]): Promise<string[]> {
  if (refs.length === 0) return []
  const rows = await tx.execute(sql`select id from work_items where identifier = any(${sql.raw(`ARRAY[${refs.map((r) => `'${r.replace(/'/g, "''")}'`).join(',')}]`)})`)
  return rows.rows.map((r: any) => r.id as string)
}

async function findInReviewState(tx: DbTx, teamId: string): Promise<string | null> {
  const rows = await tx.execute(
    sql`select id from workflow_states where team_id = ${teamId} and category = 'started' and name = 'In Review' limit 1`,
  )
  return (rows.rows[0]?.id as string) ?? null
}

async function findDoneState(tx: DbTx, teamId: string): Promise<string | null> {
  const rows = await tx.execute(
    sql`select id from workflow_states where team_id = ${teamId} and category = 'completed' limit 1`,
  )
  return (rows.rows[0]?.id as string) ?? null
}

registerReducer('github.pr.opened', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as PrOpenedPayload
  await tx.execute(sql`
    insert into prs (id, repo, number, title, author_type, author_id, head_branch, base_branch,
      state, additions, deletions, files, url, body, opened_at)
    values (${p.id}, ${p.repo}, ${p.number}, ${p.title}, ${p.authorType}, ${p.authorId},
      ${p.headBranch}, ${p.baseBranch}, 'open', ${p.additions}, ${p.deletions},
      ${JSON.stringify(p.files)}::jsonb, ${p.url}, ${p.body}, ${event.createdAt})
    on conflict (repo, number) do update set
      title = excluded.title, additions = excluded.additions, deletions = excluded.deletions,
      files = excluded.files
  `)

  const refs = extractRefs(`${p.headBranch} ${p.title} ${p.body}`)
  const itemIds = await findLinkedItemIds(tx, refs)
  const touched: Touched[] = [{ kind: 'pr', id: p.id }]

  for (const itemId of itemIds) {
    await tx.execute(sql`
      insert into links (id, work_item_id, kind, target, created_at)
      values (${event.id}, ${itemId}, 'pr', ${JSON.stringify({ repo: p.repo, number: p.number })}::jsonb, ${event.createdAt})
      on conflict (id) do nothing
    `)
    const item = await tx.execute(sql`select team_id from work_items where id = ${itemId}`)
    const teamId = item.rows[0]?.team_id as string | undefined
    if (teamId) {
      const inReview = await findInReviewState(tx, teamId)
      if (inReview) {
        await tx.execute(sql`update work_items set state_id = ${inReview}, updated_at = ${event.createdAt} where id = ${itemId}`)
      }
    }
    await tx.execute(sql`
      insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
      values (${event.id}, ${itemId}, ${event.id}, 'pr_opened', ${event.actorType}, ${event.actorId},
        ${JSON.stringify({ repo: p.repo, number: p.number })}::jsonb, ${event.createdAt})
      on conflict (id) do nothing
    `)
    touched.push({ kind: 'work_item', id: itemId })
  }

  return touched
})

registerReducer('github.pr.synchronize', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as PrOpenedPayload
  await tx.execute(sql`
    update prs set additions = ${p.additions}, deletions = ${p.deletions}, files = ${JSON.stringify(p.files)}::jsonb
    where repo = ${p.repo} and number = ${p.number}
  `)
  const row = await tx.execute(sql`select id from prs where repo = ${p.repo} and number = ${p.number}`)
  return row.rows[0] ? [{ kind: 'pr', id: row.rows[0].id as string }] : []
})

registerReducer('github.pr.merged', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { repo: string; number: number; authorType: 'human' | 'agent'; authorId: string }
  await tx.execute(sql`
    update prs set state = 'merged', merged_at = ${event.createdAt} where repo = ${p.repo} and number = ${p.number}
  `)
  const pr = await tx.execute(sql`select id from prs where repo = ${p.repo} and number = ${p.number}`)
  const prId = pr.rows[0]?.id as string | undefined
  const touched: Touched[] = prId ? [{ kind: 'pr', id: prId }] : []

  const links = prId
    ? await tx.execute(sql`select work_item_id from links where kind = 'pr' and target->>'number' = ${String(p.number)} and target->>'repo' = ${p.repo}`)
    : { rows: [] }

  for (const row of links.rows as { work_item_id: string }[]) {
    const item = await tx.execute(sql`select team_id from work_items where id = ${row.work_item_id}`)
    const teamId = item.rows[0]?.team_id as string | undefined
    if (teamId) {
      const done = await findDoneState(tx, teamId)
      if (done) {
        await tx.execute(sql`update work_items set state_id = ${done}, updated_at = ${event.createdAt}, completed_at = ${event.createdAt} where id = ${row.work_item_id}`)
      }
    }
    await tx.execute(sql`
      insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
      values (${event.id}, ${row.work_item_id}, ${event.id}, 'pr_merged', ${event.actorType}, ${event.actorId}, '{}'::jsonb, ${event.createdAt})
      on conflict (id) do nothing
    `)
    touched.push({ kind: 'work_item', id: row.work_item_id })
  }

  if (p.authorType === 'agent') {
    const agentRow = await tx.execute(sql`
      update agents set stats = jsonb_set(stats, '{prs_merged}', (coalesce(stats->>'prs_merged','0')::int + 1)::text::jsonb)
      where name = ${p.authorId}
      returning id
    `)
    const agentId = (agentRow.rows[0] as any)?.id as string | undefined
    if (agentId) {
      await syncAgentTrustScore(tx, agentId)
      touched.push({ kind: 'agent', id: agentId })
    }
  }

  return touched
})

registerReducer('github.pr.closed', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { repo: string; number: number }
  await tx.execute(sql`update prs set state = 'closed' where repo = ${p.repo} and number = ${p.number}`)
  const row = await tx.execute(sql`select id from prs where repo = ${p.repo} and number = ${p.number}`)
  return row.rows[0] ? [{ kind: 'pr', id: row.rows[0].id as string }] : []
})

registerReducer('github.pr.review_submitted', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { reviewUnitId: string; verdict: 'approve' | 'request_changes' }
  const status = p.verdict === 'approve' ? 'approved' : 'changes_requested'
  await tx.execute(sql`update review_units set status = ${status} where id = ${p.reviewUnitId}`)
  await tx.execute(sql`
    update attention_items set status = 'resolved', resolved_at = ${event.createdAt}
    where ref->>'reviewUnitId' = ${p.reviewUnitId} and status = 'pending'
  `)
  return [{ kind: 'review_unit', id: p.reviewUnitId }]
})
