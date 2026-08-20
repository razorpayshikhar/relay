import { sql } from 'drizzle-orm'
import { createDb } from './client'
import { rebuildDerived } from '@relay/core'

/**
 * `pnpm rebuild`: truncates all derived tables (never `events`, never `sim_state` —
 * sim_state is adapter-populated and not replayable), resets agents.trust_score/
 * stats and teams.next_issue_number to defaults, replays every event through its
 * reducer, then re-derives next_issue_number = max(number)+1 per team (allocation
 * is emitter-side/payload-carried, so replay alone never advances it).
 */
export async function rebuild(databaseUrl: string): Promise<{ replayed: number }> {
  const db = createDb(databaseUrl)

  await db.execute(sql`
    truncate table
      work_items, work_item_labels, links, prs, review_units, drafts,
      agent_sessions, agent_runs, capability_events, activities, comments,
      attention_items, standups,
      source_documents, spec_plans, plan_runs, plan_run_tasks
    cascade
  `)
  // users/teams/workflow_states/projects/labels/agents/deploys are reference
  // data (seeded directly, not event-derived) — preserved, but their
  // event-derived *counters* are reset before replay:
  await db.execute(sql`update teams set next_issue_number = 1`)
  await db.execute(
    sql`update agents set trust_score = 50,
        stats = '{"prs_merged":0,"prs_reverted":0,"reviews_accepted":0,"handoffs":0,"overrides":0}'::jsonb`,
  )

  const result = await rebuildDerived(db)

  await db.execute(sql`
    update teams t set next_issue_number = coalesce(
      (select max(number) + 1 from work_items w where w.team_id = t.id), 1
    )
  `)

  return result
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const url = process.env.DATABASE_URL ?? 'postgres://relay:relay@localhost:5433/relay'
  rebuild(url)
    .then((r) => {
      console.log('rebuild complete:', r)
      process.exit(0)
    })
    .catch((err) => {
      console.error(err)
      process.exit(1)
    })
}
