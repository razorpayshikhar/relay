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

describe('PATCH /api/items/:id — granular per-field events', () => {
  it('emits one event per changed field and reflects them in GET detail', async () => {
    const { teamId, stateId } = await seedTeamAndState()
    const userId = newId()
    await db.execute(sql`insert into users (id, handle, name, avatar_color) values (${userId}, 'ridham', 'Ridham', '#fff')`)
    const labelId = newId()
    await db.execute(sql`insert into labels (id, name, color) values (${labelId}, 'bug', '#eb5757')`)

    const create = await app.inject({ method: 'POST', url: '/api/items', payload: { teamId, title: 'Patchable', stateId } })
    const { id: itemId } = create.json()

    const patch = await app.inject({
      method: 'PATCH', url: `/api/items/${itemId}`,
      payload: { priority: 2, assigneeUserId: userId, labelIds: [labelId], title: 'Patched title' },
    })
    expect(patch.statusCode).toBe(200)
    expect(patch.json().emitted.sort()).toEqual(['assigned', 'labels_set', 'priority_changed', 'retitled'])

    const detail = await app.inject({ method: 'GET', url: `/api/items/PAY-1` })
    const body = detail.json()
    expect(body.item.priority).toBe(2)
    expect(body.item.assignee_user_id).toBe(userId)
    expect(body.item.title).toBe('Patched title')
    expect(body.labels).toHaveLength(1)
    expect(body.labels[0].name).toBe('bug')
  })

  it('a no-op patch (same values) emits nothing', async () => {
    const { teamId, stateId } = await seedTeamAndState()
    const create = await app.inject({ method: 'POST', url: '/api/items', payload: { teamId, title: 'X', stateId, priority: 1 } })
    const { id: itemId } = create.json()
    const patch = await app.inject({ method: 'PATCH', url: `/api/items/${itemId}`, payload: { priority: 1 } })
    expect(patch.json().emitted).toEqual([])
  })
})

describe('GET /api/projects — computed progress', () => {
  it('counts total/completed/canceled from linked work_items', async () => {
    const { teamId, stateId } = await seedTeamAndState()
    const doneId = newId()
    await db.execute(sql`insert into workflow_states (id, team_id, name, category, color, position) values (${doneId}, ${teamId}, 'Done', 'completed', '#fff', 6)`)
    const projectId = newId()
    await db.execute(sql`insert into projects (id, name, status) values (${projectId}, 'Test Project', 'in_progress')`)

    const a = await app.inject({ method: 'POST', url: '/api/items', payload: { teamId, title: 'A', stateId, projectId } })
    await app.inject({ method: 'POST', url: '/api/items', payload: { teamId, title: 'B', stateId, projectId } })
    await app.inject({ method: 'PATCH', url: `/api/items/${a.json().id}`, payload: { stateId: doneId } })

    const list = await app.inject({ method: 'GET', url: '/api/projects' })
    const proj = list.json().projects.find((p: any) => p.id === projectId)
    expect(proj.total).toBe(2)
    expect(proj.completed).toBe(1)

    const detail = await app.inject({ method: 'GET', url: `/api/projects/${projectId}` })
    expect(detail.json().items).toHaveLength(2)
  })
})

describe('GET /api/agents/:id — trust history replay', () => {
  it('computes a cumulative score history from capability_events', async () => {
    const { appendEvent } = await import('@relay/core')
    const agentId = newId()
    await db.execute(sql`insert into agents (id, name, display_name, api_key_hash, avatar_color) values (${agentId}, 'claude-x', 'claude-x', 'sha256:x', '#7c5cff')`)
    for (const signal of ['merged', 'merged', 'accepted'] as const) {
      await appendEvent(db, { source: 'system', type: 'seed.capability.recorded', actorType: 'system', payload: { agentId, category: 'codegen', signal } })
    }
    const res = await app.inject({ method: 'GET', url: `/api/agents/${agentId}` })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.history).toHaveLength(3)
    expect(body.history[2].score).toBe(Number(body.agent.trust_score))
  })

  it('resolves by agent name too, not just uuid (regression: name lookup 500\'d on the uuid cast)', async () => {
    const agentId = newId()
    await db.execute(sql`insert into agents (id, name, display_name, api_key_hash, avatar_color) values (${agentId}, 'claude-y', 'claude-y', 'sha256:x', '#7c5cff')`)
    const res = await app.inject({ method: 'GET', url: '/api/agents/claude-y' })
    expect(res.statusCode).toBe(200)
    expect(res.json().agent.id).toBe(agentId)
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
