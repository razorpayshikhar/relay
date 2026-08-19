import { describe, expect, it, beforeEach } from 'vitest'
import { sql } from 'drizzle-orm'
import { testDb, resetDb } from '@relay/db'
import { newId } from '@relay/shared'
import { buildApp } from '../src/app'
import { loadConfig } from '../src/config'
import { createAdapters } from '../src/adapters-factory'
import '@relay/core'

const TEST_URL = process.env.DATABASE_URL_TEST ?? 'postgres://relay:relay@localhost:5433/relay_test'
const db = testDb()
const config = loadConfig({ DATABASE_URL: TEST_URL })
const adapters = createAdapters(db, config)
const app = buildApp(config, { db, adapters, config })

beforeEach(async () => {
  await resetDb(db)
})

async function seedTeamAndState() {
  const teamId = newId()
  const stateId = newId()
  await db.execute(sql`insert into teams (id, key, name, color, slack_channel) values (${teamId}, 'PAY', 'Payments', '#fff', '#payments-eng')`)
  await db.execute(sql`insert into workflow_states (id, team_id, name, category, color, position) values (${stateId}, ${teamId}, 'Todo', 'unstarted', '#fff', 1)`)
  return { teamId, stateId }
}

describe('REST API', () => {
  it('POST /api/items creates a ticket via appendEvent, visible in GET /api/items and /api/items/:identifier', async () => {
    const { teamId, stateId } = await seedTeamAndState()
    const create = await app.inject({
      method: 'POST', url: '/api/items',
      payload: { teamId, title: 'New bug', stateId },
    })
    expect(create.statusCode).toBe(200)
    const { identifier } = create.json()
    expect(identifier).toBe('PAY-1')

    const list = await app.inject({ method: 'GET', url: '/api/items' })
    expect(list.json().items).toHaveLength(1)

    const detail = await app.inject({ method: 'GET', url: `/api/items/${identifier}` })
    expect(detail.json().item.title).toBe('New bug')
  })

  it('POST /api/items/:id/comments appends a comment visible in the activity feed', async () => {
    const { teamId, stateId } = await seedTeamAndState()
    const create = await app.inject({ method: 'POST', url: '/api/items', payload: { teamId, title: 'X', stateId } })
    const { id: identifier } = create.json()
    const detail = await app.inject({ method: 'GET', url: `/api/items/${create.json().identifier}` })
    const itemId = detail.json().item.id

    await app.inject({ method: 'POST', url: `/api/items/${itemId}/comments`, payload: { body: 'hello' } })
    const after = await app.inject({ method: 'GET', url: `/api/items/${create.json().identifier}` })
    expect(after.json().comments).toHaveLength(1)
    expect(after.json().comments[0].body).toBe('hello')
  })
})

describe('/api/demo/* guard', () => {
  it('rejects without x-relay-demo-key', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/demo/state' })
    expect(res.statusCode).toBe(401)
  })

  it('accepts with the correct demo key', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/demo/state', headers: { 'x-relay-demo-key': config.secrets.demoKey } })
    expect(res.statusCode).toBe(200)
  })

  it('POST /api/demo/emit signs and forwards to the target webhook route', async () => {
    const { teamId, stateId } = await seedTeamAndState()
    const itemId = newId()
    const { appendEvent } = await import('@relay/core')
    await appendEvent(db, {
      source: 'ui', type: 'ui.item.created', actorType: 'human', actorId: 'shikhar',
      payload: { id: itemId, identifier: 'PAY-1', teamId, number: 1, title: 'x', stateId },
    })

    const res = await app.inject({
      method: 'POST', url: '/api/demo/emit',
      headers: { 'x-relay-demo-key': config.secrets.demoKey },
      payload: {
        endpoint: '/webhooks/github',
        body: {
          action: 'opened',
          repository: { full_name: 'razorpay/pg-router' },
          pull_request: { number: 1, title: 'PAY-1 fix', body: '', head: { ref: 'PAY-1-fix' }, base: { ref: 'main' }, user: { login: 'shikhar' }, html_url: 'https://x', additions: 1, deletions: 0 },
        },
      },
    })
    expect(res.statusCode).toBe(200)
    const pr = await db.execute(sql`select 1 from prs where repo = 'razorpay/pg-router' and number = 1`)
    expect(pr.rows).toHaveLength(1)
  })
})
