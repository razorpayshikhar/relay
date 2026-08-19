import { describe, expect, it, beforeAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { testDb } from '../src/testing'

const EXPECTED_TABLES = [
  'events', 'users', 'teams', 'workflow_states', 'projects', 'labels',
  'work_items', 'work_item_labels', 'links', 'prs', 'review_units', 'drafts',
  'agents', 'agent_sessions', 'capability_events', 'activities', 'comments',
  'attention_items', 'standups', 'deploys', 'sim_state',
]

describe('schema migrations', () => {
  const db = testDb()

  it('creates all 21 tables', async () => {
    const res = await db.execute(
      sql`select table_name from information_schema.tables where table_schema='public'`,
    )
    const names = res.rows.map((r: any) => r.table_name)
    for (const t of EXPECTED_TABLES) {
      expect(names).toContain(t)
    }
  })

  it('has the named unique/composite indexes', async () => {
    const res = await db.execute(
      sql`select indexname from pg_indexes where schemaname='public'`,
    )
    const names = res.rows.map((r: any) => r.indexname)
    expect(names).toContain('events_dedupe_key_uq')
    expect(names).toContain('work_items_identifier_uq')
    expect(names).toContain('prs_repo_number_uq')
    expect(names).toContain('work_items_team_state_idx')
    expect(names).toContain('events_type_seq_idx')
    expect(names).toContain('attention_items_user_status_idx')
    expect(names).toContain('activities_work_item_created_idx')
  })
})
