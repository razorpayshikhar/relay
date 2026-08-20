#!/usr/bin/env node
/** `pnpm reset`: wipe the dev DB and reseed — the demo panel's Reset button
 * calls the same logic via POST /api/demo/reset for wipe, then this script's
 * seed step for reseed (kept as a CLI too for local dev without the server running). */
import { sql } from 'drizzle-orm'
import { createDb, seed } from '@relay/db'

async function main() {
  const url = process.env.DATABASE_URL ?? 'postgres://relay:relay@localhost:5433/relay'
  const db = createDb(url)
  await db.execute(sql`truncate table
    events, work_items, work_item_labels, links, prs, review_units, drafts,
    agent_sessions, agent_runs, capability_events, activities, comments,
    attention_items, standups, sim_state, users, teams, workflow_states,
    projects, labels, agents, deploys,
    source_documents, spec_plans, plan_runs, plan_run_tasks cascade`)
  await seed(url)
  console.log('reset + reseed complete')
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
