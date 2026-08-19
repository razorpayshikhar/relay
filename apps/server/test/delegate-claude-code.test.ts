import { describe, expect, it, beforeEach } from 'vitest'
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { testDb, resetDb } from '@relay/db'
import { newId } from '@relay/shared'
import { buildApp } from '../src/app'
import { loadConfig } from '../src/config'
import { createAdapters } from '../src/adapters-factory'
import { buildClaudeCodeHandoff } from '../src/routes/api'
import '@relay/core'

const TEST_URL = process.env.DATABASE_URL_TEST ?? 'postgres://relay:relay@localhost:5433/relay_test'
const db = testDb()
const config = loadConfig({
  DATABASE_URL: TEST_URL,
  GITHUB_REPO: 'razorpayshikhar/relay-agent-sandbox',
  RELAY_HOME: '/repo/relay',
  RELAY_SANDBOX_DIR: '/repo/sandbox',
})
const adapters = createAdapters(db, config)
const app = buildApp(config, { db, adapters, config })

beforeEach(async () => {
  await resetDb(db)
})

async function seedItem(): Promise<{ itemId: string; agentId: string; userId: string }> {
  const teamId = newId()
  const stateId = newId()
  const userId = newId()
  const itemId = newId()
  const agentId = newId()
  await db.execute(sql`insert into users (id, handle, name, avatar_color) values (${userId}, 'shikhar', 'Shikhar', '#fff')`)
  await db.execute(sql`insert into teams (id, key, name, color, slack_channel) values (${teamId}, 'PAY', 'Payments', '#fff', '#payments-eng')`)
  await db.execute(sql`insert into workflow_states (id, team_id, name, category, color, position) values (${stateId}, ${teamId}, 'Todo', 'unstarted', '#fff', 1)`)
  await db.execute(sql`
    insert into agents (id, name, display_name, api_key_hash, avatar_color, scopes, status)
    values (${agentId}, 'claude-code', 'Claude Code', ${'sha256:' + createHash('sha256').update('rk_agent_dev_claude_code').digest('hex')},
      '#d97757', ${JSON.stringify({ teams: ['PAY'], repos: [], tools: ['*'] })}::jsonb, 'active')
  `)
  await db.execute(sql`
    insert into work_items (id, team_id, number, identifier, title, state_id, assignee_user_id, created_by_type, created_by_id)
    values (${itemId}, ${teamId}, 3, 'PAY-3', 'Webhook retries give up after 3 attempts', ${stateId}, ${userId}, 'human', ${userId})
  `)
  return { itemId, agentId, userId }
}

describe('buildClaudeCodeHandoff (pure)', () => {
  const cc = {
    agentName: 'claude-code',
    agentKey: 'rk_agent_dev_claude_code',
    relayHome: '/repo/relay',
    sandboxDir: '/repo/sandbox',
  }

  it('produces a single runnable command pointed at the sandbox repo and Relay\'s MCP config', () => {
    const h = buildClaudeCodeHandoff(cc, 'razorpayshikhar/relay-agent-sandbox', {
      identifier: 'PAY-3',
      title: 'Webhook retries give up after 3 attempts',
    })
    expect(h.command).toContain('cd /repo/sandbox &&')
    expect(h.command).toContain('RELAY_HOME=/repo/relay')
    expect(h.command).toContain('RELAY_AGENT_KEY=rk_agent_dev_claude_code')
    expect(h.command).toContain('claude --mcp-config /repo/relay/.mcp.json --strict-mcp-config')
    expect(h.mcpConfig).toBe('/repo/relay/.mcp.json')
    expect(h.cwd).toBe('/repo/sandbox')
  })

  it('never asks the agent to skip permissions or run unattended', () => {
    const h = buildClaudeCodeHandoff(cc, 'r/s', { identifier: 'PAY-3', title: 't' })
    expect(h.command).not.toMatch(/dangerously|bypassPermissions|--permission-mode/)
    expect(h.command).not.toContain(' -p ')
    expect(h.prompt).toContain('Ask me to approve your edits as normal')
  })

  it('pins the branch/PR naming convention so extractRefs can link the PR back', () => {
    const h = buildClaudeCodeHandoff(cc, 'r/s', { identifier: 'PAY-3', title: 't' })
    expect(h.prompt).toContain('`PAY-3-<short-slug>`')
    expect(h.prompt).toContain('"PAY-3: "')
    expect(h.prompt).toContain('list_my_work')
    expect(h.prompt).toContain('link_pr')
  })

  it('shell-escapes a title containing a single quote', () => {
    const h = buildClaudeCodeHandoff(cc, 'r/s', { identifier: 'PAY-4', title: "don't drop retries" })
    // The prompt is wrapped in '…' so an embedded quote must be escaped as '\''
    expect(h.command).toContain(`'\\''`)
    expect(h.command.startsWith('cd /repo/sandbox &&')).toBe(true)
  })
})

describe('POST /api/items/:id/delegate-to-claude-code', () => {
  it('sets the delegate, emits ui.item.delegated, and returns the handoff command', async () => {
    const { itemId, agentId, userId } = await seedItem()
    const res = await app.inject({ method: 'POST', url: `/api/items/${itemId}/delegate-to-claude-code` })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.alreadyDelegated).toBe(false)
    expect(body.agent.name).toBe('claude-code')
    expect(body.item.identifier).toBe('PAY-3')
    expect(body.handoff.command).toContain('PAY-3')

    const item = await db.execute(sql`select delegate_agent_id, assignee_user_id from work_items where id = ${itemId}`)
    // delegate = the agent; assignee stays the accountable human.
    expect(item.rows[0]!.delegate_agent_id).toBe(agentId)
    expect(item.rows[0]!.assignee_user_id).toBe(userId)

    const ev = await db.execute(sql`select type, actor_type, payload from events where type = 'ui.item.delegated'`)
    expect(ev.rows).toHaveLength(1)
    expect(ev.rows[0]!.actor_type).toBe('human')
    expect((ev.rows[0]!.payload as { agentId: string }).agentId).toBe(agentId)
  })

  it('resolves the item by TEAM-N identifier too', async () => {
    await seedItem()
    const res = await app.inject({ method: 'POST', url: '/api/items/PAY-3/delegate-to-claude-code' })
    expect(res.statusCode).toBe(200)
    expect(res.json().item.identifier).toBe('PAY-3')
  })

  it('is idempotent — a second call re-shows the command without a duplicate event', async () => {
    const { itemId } = await seedItem()
    await app.inject({ method: 'POST', url: `/api/items/${itemId}/delegate-to-claude-code` })
    const second = await app.inject({ method: 'POST', url: `/api/items/${itemId}/delegate-to-claude-code` })
    expect(second.json().alreadyDelegated).toBe(true)
    const ev = await db.execute(sql`select 1 from events where type = 'ui.item.delegated'`)
    expect(ev.rows).toHaveLength(1)
  })

  it('404s on an unknown item', async () => {
    await seedItem()
    const res = await app.inject({ method: 'POST', url: '/api/items/PAY-999/delegate-to-claude-code' })
    expect(res.statusCode).toBe(404)
  })

  it('409s with a fix-it message when the claude-code agent is not seeded', async () => {
    const teamId = newId()
    const stateId = newId()
    const userId = newId()
    await db.execute(sql`insert into users (id, handle, name, avatar_color) values (${userId}, 'shikhar', 'S', '#fff')`)
    await db.execute(sql`insert into teams (id, key, name, color, slack_channel) values (${teamId}, 'PAY', 'P', '#fff', '#c')`)
    await db.execute(sql`insert into workflow_states (id, team_id, name, category, color, position) values (${stateId}, ${teamId}, 'Todo', 'unstarted', '#fff', 1)`)
    await db.execute(sql`
      insert into work_items (id, team_id, number, identifier, title, state_id, created_by_type, created_by_id)
      values (${newId()}, ${teamId}, 1, 'PAY-1', 't', ${stateId}, 'human', ${userId})
    `)
    const res = await app.inject({ method: 'POST', url: '/api/items/PAY-1/delegate-to-claude-code' })
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toContain('reset')
  })
})
