import { describe, expect, it, beforeEach, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { testDb, resetDb } from '@relay/db'
import { newId } from '@relay/shared'
import { appendEvent } from '@relay/core'
import { createSimGitHub } from '@relay/adapters'
import { startBus } from '../src/bus'
import { createAdapters } from '../src/adapters-factory'
import { loadConfig } from '../src/config'
import '../src/pipelines/review'

const TEST_URL = process.env.DATABASE_URL_TEST ?? 'postgres://relay:relay@localhost:5433/relay_test'
const db = testDb()
const config = loadConfig({ ...process.env, DATABASE_URL: TEST_URL })
const adapters = createAdapters(db, config)
const bus = startBus({ db, adapters, config })

beforeEach(async () => {
  await resetDb(db)
})

afterAll(async () => {
  await bus.stop()
})

function waitUntil(fn: () => Promise<boolean>, timeoutMs = 4000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tick = async () => {
      if (await fn()) return resolve()
      if (Date.now() - start > timeoutMs) return reject(new Error('waitUntil timed out'))
      setTimeout(tick, 50)
    }
    tick()
  })
}

describe('F3 decomposition pipeline (bus-dispatched, monster-PR happy path)', () => {
  it('bucket-matched files auto-clear, LLM-classified auth unit needs_human, GH comment posted', async () => {
    const teamId = newId()
    const stateId = newId()
    const leadId = newId()
    await db.execute(sql`insert into users (id, handle, name, avatar_color) values (${leadId}, 'ridham', 'Ridham', '#fff')`)
    await db.execute(sql`insert into teams (id, key, name, color, slack_channel, lead_user_id) values (${teamId}, 'PAY', 'Payments', '#fff', '#payments-eng', ${leadId})`)
    await db.execute(sql`insert into workflow_states (id, team_id, name, category, color, position) values (${stateId}, ${teamId}, 'Todo', 'unstarted', '#fff', 1)`)

    const itemId = newId()
    await appendEvent(db, {
      source: 'ui', type: 'ui.item.created', actorType: 'human', actorId: 'shikhar',
      payload: { id: itemId, identifier: 'PAY-87', teamId, number: 87, title: 'Rotate tokens', stateId },
    })

    const files = [
      { path: 'pnpm-lock.yaml', additions: 1900, deletions: 0 },
      { path: 'internal/auth/token_validator.go', additions: 40, deletions: 2 },
    ]

    const { event } = await appendEvent(db, {
      source: 'github',
      type: 'github.pr.opened',
      actorType: 'agent',
      actorId: 'claude-payments',
      dedupeKey: 'gh-delivery-monster-1',
      payload: {
        id: newId(), repo: 'razorpay/pg-router', number: 87, title: 'PAY-87 rotate tokens',
        body: '', headBranch: 'PAY-87-rotate-tokens', baseBranch: 'main',
        authorType: 'agent', authorId: 'claude-payments', additions: 1940, deletions: 2, files,
        url: 'https://github.com/razorpay/pg-router/pull/87',
      },
    })

    await waitUntil(async () => {
      const rows = await db.execute(sql`select 1 from review_units where pr_id = (select id from prs where repo='razorpay/pg-router' and number=87)`)
      return rows.rows.length >= 2
    })

    const units = await db.execute(sql`
      select name, verdict, status from review_units
      where pr_id = (select id from prs where repo='razorpay/pg-router' and number=87)
    `)
    const lockfile = units.rows.find((r: any) => r.name === 'lockfiles') as any
    const auth = units.rows.find((r: any) => (r.name as string).includes('auth')) as any
    expect(lockfile.verdict).toBe('auto_cleared')
    expect(lockfile.status).toBe('cleared')
    expect(auth.verdict).toBe('needs_human')

    const attention = await db.execute(sql`select user_id from attention_items where kind = 'review_unit'`)
    expect(attention.rows[0].user_id).toBe(leadId)

    const gh = createSimGitHub(db)
    const pr = (await gh.getPR('razorpay/pg-router', 87)) as any
    expect(pr.comments['relay-analysis']).toContain('Relay analysis')
    expect(pr.comments['relay-analysis']).toContain('auto-cleared')
  }, 10000)
})
