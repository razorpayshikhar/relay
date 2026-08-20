import { sql } from 'drizzle-orm'
import { createDb, type Db } from './client'

const TEST_URL =
  process.env.DATABASE_URL_TEST ?? 'postgres://relay:relay@localhost:5433/relay_test'

let db: Db | undefined

export function testDb(): Db {
  if (!db) db = createDb(TEST_URL)
  return db
}

/** Truncates every derived + event table. Used between tests and by rebuild. */
export async function resetDb(target: Db = testDb()): Promise<void> {
  await target.execute(sql`
    TRUNCATE TABLE
      events, users, teams, workflow_states, projects, labels,
      work_items, work_item_labels, links, prs, review_units, drafts,
      agents, agent_sessions, agent_runs, capability_events, activities, comments,
      attention_items, standups, deploys, sim_state,
      source_documents, spec_plans, plan_runs, plan_run_tasks
    RESTART IDENTITY CASCADE
  `)
}
