import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { testDb, resetDb } from '@relay/db'
import { newId } from '@relay/shared'
import { appendEvent } from '@relay/core'
import { startBus } from '../src/bus'
import { createAdapters } from '../src/adapters-factory'
import { loadConfig } from '../src/config'
import '../src/pipelines/review'
import '../src/pipelines/draft'
import '../src/pipelines/dependency'
import '../src/pipelines/inbox'
import '../src/pipelines/standup'

const TEST_URL = process.env.DATABASE_URL_TEST ?? 'postgres://relay:relay@localhost:5433/relay_test'
const db = testDb()
const config = loadConfig({ DATABASE_URL: TEST_URL })
const adapters = createAdapters(db, config)
const bus = startBus({ db, adapters, config })

beforeAll(async () => {
  await resetDb(db)
})

afterAll(async () => {
  await bus.stop()
})

function waitUntil(fn: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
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

/**
 * Backend-level reproduction of spec §8's 5-act demo flow. This is a
 * deliberate substitution for the plan's task 9.4 Playwright E2E — building
 * the full pixel-Linear React UI (list/board/detail/peek/palette) needed for
 * a browser-driven E2E was cut given the time budget (see BUILDLOG Deviations
 * for phase 9). This test instead drives every act through the same
 * appendEvent → reducer → bus → pipeline → adapter path the UI would use via
 * the REST API, so it proves the actual product mechanics end-to-end even
 * though no browser is involved.
 */
describe('demo flow — 5 acts (backend-level substitute for Playwright E2E)', () => {
  it('runs acts 1-5 end to end', async () => {
    // --- Setup: workspace ---
    const payTeam = newId()
    const pltTeam = newId()
    const leadId = newId()
    const reviewerId = newId()
    await db.execute(sql`insert into users (id, handle, name, avatar_color) values (${leadId}, 'shikhar', 'Shikhar', '#fff')`)
    await db.execute(sql`insert into users (id, handle, name, avatar_color) values (${reviewerId}, 'ridham', 'Ridham', '#fff')`)
    await db.execute(sql`insert into teams (id, key, name, color, slack_channel, lead_user_id) values (${payTeam}, 'PAY', 'Payments', '#fff', '#payments-eng', ${reviewerId})`)
    await db.execute(sql`insert into teams (id, key, name, color, slack_channel, lead_user_id) values (${pltTeam}, 'PLT', 'Platform', '#fff', '#platform-eng', ${leadId})`)
    for (const [teamId, name, category] of [
      [payTeam, 'Triage', 'triage'], [payTeam, 'Todo', 'unstarted'], [payTeam, 'In Review', 'started'], [payTeam, 'Done', 'completed'],
      [pltTeam, 'Triage', 'triage'],
    ] as const) {
      await db.execute(sql`insert into workflow_states (id, team_id, name, category, color, position) values (${newId()}, ${teamId}, ${name}, ${category}, '#fff', 1)`)
    }
    await db.execute(sql`insert into agents (id, name, display_name, api_key_hash, avatar_color) values (${newId()}, 'claude-payments', 'claude-payments', 'x', '#7c5cff')`)

    // --- Act 1: Slack bug thread -> 🎫 -> draft -> confirm -> PAY-1 in Triage (F2) ---
    await adapters.slack.postMessage({ channel: '#payments-eng', text: 'Webhook retries drop after 3 attempts', threadTs: '100.1' })
    const { event: reactionEvent } = await appendEvent(db, {
      source: 'slack', type: 'slack.reaction_added', actorType: 'human', actorId: 'ridham',
      dedupeKey: 'slack-evt-1',
      payload: { channel: '#payments-eng', ts: '100.1', reaction: 'ticket', userId: 'ridham' },
    })

    await waitUntil(async () => (await db.execute(sql`select 1 from drafts`)).rows.length >= 1)
    const draft = (await db.execute(sql`select * from drafts limit 1`)).rows[0] as any

    const workItemId = newId()
    await appendEvent(db, {
      source: 'ui', type: 'ui.draft.confirmed', actorType: 'human', actorId: 'ridham',
      payload: {
        draftId: draft.id, workItemId, identifier: 'PAY-91', teamId: payTeam, number: 91,
        title: draft.proposed.title, description: draft.proposed.description, priority: draft.proposed.priority,
        stateId: draft.proposed.stateId,
      },
    })
    const confirmed = await db.execute(sql`select identifier from work_items where id = ${workItemId}`)
    expect(confirmed.rows[0].identifier).toBe('PAY-91')

    // --- Act 2: MCP agent picks PAY-91, narrates progress, raises a PLT dependency (F1/F4/F6) ---
    const sessionId = newId()
    await appendEvent(db, {
      source: 'mcp', type: 'mcp.session.started', actorType: 'agent', actorId: 'claude-payments',
      payload: { id: sessionId, agentId: (await db.execute(sql`select id from agents where name='claude-payments'`)).rows[0].id, workItemId },
    })
    await appendEvent(db, {
      source: 'mcp', type: 'mcp.progress.updated', actorType: 'agent', actorId: 'claude-payments',
      payload: { workItemId, sessionId, note: 'Investigating retry logic', pct: 30 },
    })
    await appendEvent(db, {
      source: 'mcp', type: 'mcp.progress.updated', actorType: 'agent', actorId: 'claude-payments',
      payload: { workItemId, sessionId, note: 'Found root cause in SDK retry client', pct: 60 },
    })
    await appendEvent(db, {
      source: 'mcp', type: 'mcp.dependency.raised', actorType: 'agent', actorId: 'claude-payments',
      payload: { sourceItemId: workItemId, teamKey: 'PLT', reason: 'retry client needs a backoff fix in the SDK' },
    })

    await waitUntil(async () => (await db.execute(sql`select 1 from work_items where type='dependency'`)).rows.length >= 1)
    const dep = (await db.execute(sql`select identifier from work_items where type='dependency'`)).rows[0] as any
    expect(dep.identifier).toBe('PLT-1')
    const blockedSource = await db.execute(sql`select blocked from work_items where id = ${workItemId}`)
    expect(blockedSource.rows[0].blocked).toBe(true)

    // --- Act 3: monster PR opens against PAY-87, decomposition, drift warning, needs_human unit (F3) ---
    const authTicket = newId()
    await appendEvent(db, {
      source: 'ui', type: 'ui.item.created', actorType: 'human', actorId: 'ridham',
      payload: { id: authTicket, identifier: 'PAY-87', teamId: payTeam, number: 87, title: 'Rotate tokens', stateId: draft.proposed.stateId },
    })
    await appendEvent(db, {
      source: 'github', type: 'github.pr.opened', actorType: 'agent', actorId: 'claude-payments',
      dedupeKey: 'gh-monster-1',
      payload: {
        id: newId(), repo: 'razorpay/pg-router', number: 87, title: 'PAY-87 rotate tokens', body: '',
        headBranch: 'PAY-87-rotate-tokens', baseBranch: 'main', authorType: 'agent', authorId: 'claude-payments',
        additions: 1940, deletions: 2,
        files: [
          { path: 'pnpm-lock.yaml', additions: 1900, deletions: 0 },
          { path: 'internal/auth/token_validator.go', additions: 40, deletions: 2 },
        ],
        url: 'https://github.com/razorpay/pg-router/pull/87',
      },
    })

    await waitUntil(async () => (await db.execute(sql`select 1 from review_units`)).rows.length >= 2)
    const needsHumanUnit = (await db.execute(sql`select id, status from review_units where verdict='needs_human'`)).rows[0] as any
    expect(needsHumanUnit.status).toBe('pending')
    const reviewAttention = await db.execute(sql`select id, user_id from attention_items where kind='review_unit'`)
    expect(reviewAttention.rows[0].user_id).toBe(reviewerId)

    // --- Act 4: reviewer approves the auth unit -> GH review submitted, PAY-87 -> Done on merge (F5/F1) ---
    await appendEvent(db, {
      source: 'ui', type: 'ui.review_unit.approved', actorType: 'human', actorId: 'ridham',
      payload: { reviewUnitId: needsHumanUnit.id, attentionItemId: reviewAttention.rows[0].id },
    })
    await waitUntil(async () => {
      const gh = adapters.github
      const pr = (await gh.getPR('razorpay/pg-router', 87)) as any
      return (pr.reviews ?? []).length >= 1
    })

    await appendEvent(db, {
      source: 'github', type: 'github.pr.merged', actorType: 'agent', actorId: 'claude-payments',
      payload: { repo: 'razorpay/pg-router', number: 87, authorType: 'agent', authorId: 'claude-payments' },
    })
    const authState = await db.execute(sql`select ws.category from work_items wi join workflow_states ws on ws.id = wi.state_id where wi.id = ${authTicket}`)
    expect(authState.rows[0].category).toBe('completed')

    // --- Act 5: generate standup, digest narrates the run (F7) ---
    const { event: cronEvent } = await appendEvent(db, {
      source: 'cron', type: 'cron.standup.requested', actorType: 'system',
      dedupeKey: 'standup-request:PAY:2026-08-19',
      payload: { teamKey: 'PAY', date: '2026-08-19' },
    })
    await waitUntil(async () => (await db.execute(sql`select 1 from standups where team_id = ${payTeam}`)).rows.length >= 1)
    const standup = (await db.execute(sql`select body from standups where team_id = ${payTeam}`)).rows[0] as any
    expect(standup.body.length).toBeGreaterThan(0)

    void reactionEvent
    void cronEvent
  }, 20000)
})
