import { describe, expect, it, beforeEach } from 'vitest'
import { sql } from 'drizzle-orm'
import { testDb, resetDb } from '@relay/db'
import { newId } from '@relay/shared'
import { appendEvent, rebuildDerived } from '../src/eventstore'
import './reducers-load'

const db = testDb()

beforeEach(async () => {
  await resetDb(db)
})

/** `seed.capability.recorded` previously updated `agents.stats` but never
 * wrote back `agents.trust_score` — every agent showed the schema default
 * (50) forever, which makes the Agents UI (spec §5.8) pointless. This
 * verifies the fix: trust_score tracks the accumulated signals via the pure
 * `trustScore()` formula, and survives rebuild. */
describe('agent trust_score sync', () => {
  async function makeAgent() {
    const id = newId()
    await db.execute(sql`
      insert into agents (id, name, display_name, api_key_hash, avatar_color)
      values (${id}, 'claude-test', 'claude-test', 'sha256:x', '#7c5cff')
    `)
    return id
  }

  it('rises with merged/accepted signals and falls with reverted/override signals', async () => {
    const agentId = await makeAgent()
    for (let i = 0; i < 10; i++) {
      await appendEvent(db, { source: 'system', type: 'seed.capability.recorded', actorType: 'system', payload: { agentId, category: 'codegen', signal: 'merged' } })
    }
    const afterMerges = await db.execute(sql`select trust_score from agents where id = ${agentId}`)
    expect(Number(afterMerges.rows[0].trust_score)).toBeGreaterThan(50)

    for (let i = 0; i < 10; i++) {
      await appendEvent(db, { source: 'system', type: 'seed.capability.recorded', actorType: 'system', payload: { agentId, category: 'codegen', signal: 'reverted' } })
    }
    const afterReverts = await db.execute(sql`select trust_score from agents where id = ${agentId}`)
    expect(Number(afterReverts.rows[0].trust_score)).toBeLessThan(Number(afterMerges.rows[0].trust_score))
  })

  it('survives rebuild byte-identical', async () => {
    const agentId = await makeAgent()
    for (const signal of ['merged', 'merged', 'accepted', 'override'] as const) {
      await appendEvent(db, { source: 'system', type: 'seed.capability.recorded', actorType: 'system', payload: { agentId, category: 'review', signal } })
    }
    const before = await db.execute(sql`select trust_score, stats from agents where id = ${agentId}`)
    await db.execute(sql`truncate table capability_events`)
    await db.execute(sql`update agents set trust_score = 50, stats = '{"prs_merged":0,"prs_reverted":0,"reviews_accepted":0,"handoffs":0,"overrides":0}'::jsonb where id = ${agentId}`)
    await rebuildDerived(db)
    const after = await db.execute(sql`select trust_score, stats from agents where id = ${agentId}`)
    expect(after.rows).toEqual(before.rows)
  })
})
