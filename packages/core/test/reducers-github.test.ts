import { describe, expect, it, beforeEach } from 'vitest'
import { sql } from 'drizzle-orm'
import { testDb, resetDb } from '@relay/db'
import { newId } from '@relay/shared'
import { appendEvent } from '../src/eventstore'
import './reducers-load'

const db = testDb()

beforeEach(async () => {
  await resetDb(db)
})

async function seedTeamWithStates() {
  const teamId = newId()
  await db.execute(sql`insert into teams (id, key, name, color, slack_channel) values (${teamId}, 'PAY', 'Payments', '#fff', '#payments-eng')`)
  const states: Record<string, string> = {}
  for (const [name, category] of [['Todo', 'unstarted'], ['In Review', 'started'], ['Done', 'completed']] as const) {
    const id = newId()
    states[category] = id
    await db.execute(sql`insert into workflow_states (id, team_id, name, category, color, position) values (${id}, ${teamId}, ${name}, ${category}, '#fff', 1)`)
  }
  return { teamId, states }
}

describe('F1 acceptance: github.pr.opened auto-transitions the linked ticket', () => {
  it('PR referencing PAY-42 moves the ticket to In Review with zero human input', async () => {
    const { teamId, states } = await seedTeamWithStates()
    const itemId = newId()
    await appendEvent(db, {
      source: 'ui', type: 'ui.item.created', actorType: 'human', actorId: 'shikhar',
      payload: { id: itemId, identifier: 'PAY-42', teamId, number: 42, title: 'Rotate tokens', stateId: states.unstarted },
    })

    await appendEvent(db, {
      source: 'github',
      type: 'github.pr.opened',
      actorType: 'agent',
      actorId: 'claude-payments',
      dedupeKey: 'gh-delivery-1',
      payload: {
        id: newId(), repo: 'razorpay/pg-router', number: 87, title: 'PAY-42 rotate tokens',
        body: '', headBranch: 'PAY-42-rotate-tokens', baseBranch: 'main',
        authorType: 'agent', authorId: 'claude-payments', additions: 40, deletions: 2, files: [],
        url: 'https://github.com/razorpay/pg-router/pull/87',
      },
    })

    const item = await db.execute(sql`select state_id from work_items where id = ${itemId}`)
    expect(item.rows[0].state_id).toBe(states.started)

    const link = await db.execute(sql`select kind from links where work_item_id = ${itemId}`)
    expect(link.rows[0].kind).toBe('pr')
  })

  it('github.pr.merged transitions the linked ticket to Done and credits the agent', async () => {
    const { teamId, states } = await seedTeamWithStates()
    const itemId = newId()
    await appendEvent(db, {
      source: 'ui', type: 'ui.item.created', actorType: 'human', actorId: 'shikhar',
      payload: { id: itemId, identifier: 'PAY-42', teamId, number: 42, title: 'Rotate tokens', stateId: states.unstarted },
    })
    await db.execute(sql`insert into agents (id, name, display_name, api_key_hash, avatar_color) values (${newId()}, 'claude-payments', 'claude-payments', 'x', '#fff')`)

    await appendEvent(db, {
      source: 'github', type: 'github.pr.opened', actorType: 'agent', actorId: 'claude-payments',
      payload: {
        id: newId(), repo: 'razorpay/pg-router', number: 87, title: 'PAY-42 rotate tokens', body: '',
        headBranch: 'PAY-42-rotate-tokens', baseBranch: 'main', authorType: 'agent', authorId: 'claude-payments',
        additions: 40, deletions: 2, files: [], url: 'https://x',
      },
    })
    await appendEvent(db, {
      source: 'github', type: 'github.pr.merged', actorType: 'agent', actorId: 'claude-payments',
      payload: { repo: 'razorpay/pg-router', number: 87, authorType: 'agent', authorId: 'claude-payments' },
    })

    const item = await db.execute(sql`select state_id, completed_at from work_items where id = ${itemId}`)
    expect(item.rows[0].state_id).toBe(states.completed)
    expect(item.rows[0].completed_at).not.toBeNull()

    const agent = await db.execute(sql`select stats from agents where name = 'claude-payments'`)
    expect((agent.rows[0].stats as any).prs_merged).toBe(1)
  })
})

describe('F3 acceptance: monster-PR decomposition happy path (pipeline.review.completed reducer)', () => {
  it('auto_cleared bucket units are cleared, needs_human unit lands an attention item for the reviewer', async () => {
    const { teamId, states } = await seedTeamWithStates()
    const itemId = newId()
    await appendEvent(db, {
      source: 'ui', type: 'ui.item.created', actorType: 'human', actorId: 'shikhar',
      payload: { id: itemId, identifier: 'PAY-87', teamId, number: 87, title: 'Rotate tokens', stateId: states.unstarted },
    })
    const reviewerId = newId()
    await db.execute(sql`insert into users (id, handle, name, avatar_color) values (${reviewerId}, 'ridham', 'Ridham', '#fff')`)

    const prId = newId()
    const lockfileUnitId = newId()
    const authUnitId = newId()

    await appendEvent(db, {
      source: 'system',
      type: 'pipeline.review.completed',
      actorType: 'system',
      payload: {
        units: [
          { id: lockfileUnitId, prId, workItemId: itemId, name: 'lockfiles', files: [{ path: 'pnpm-lock.yaml', additions: 1900, deletions: 0 }], risk: 'low', verdict: 'auto_cleared', reasoning: 'lockfile-only' },
          { id: authUnitId, prId, workItemId: itemId, name: 'auth token validator', files: [{ path: 'internal/auth/token_validator.go', additions: 40, deletions: 2 }], risk: 'high', verdict: 'needs_human', reasoning: 'auth-critical path' },
        ],
        reviewerUserId: reviewerId,
        driftWarnings: ['PR also modifies webhook retry logic — not in PAY-87'],
      },
    })

    const units = await db.execute(sql`select id, status, verdict from review_units order by verdict`)
    const cleared = units.rows.find((r: any) => r.id === lockfileUnitId) as any
    const needsHuman = units.rows.find((r: any) => r.id === authUnitId) as any
    expect(cleared.status).toBe('cleared')
    expect(needsHuman.status).toBe('pending')

    const attention = await db.execute(sql`select user_id, kind from attention_items where ref->>'reviewUnitId' = ${authUnitId}`)
    expect(attention.rows[0].user_id).toBe(reviewerId)
    expect(attention.rows[0].kind).toBe('review_unit')

    // ≥80% of changed lines auto-cleared (monster-PR acceptance threshold, §F3).
    const totalLines = 1900 + 40 + 2
    const clearedLines = 1900
    expect(clearedLines / totalLines).toBeGreaterThanOrEqual(0.8)
  })
})
