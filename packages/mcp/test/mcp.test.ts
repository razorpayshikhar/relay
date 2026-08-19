import { describe, expect, it, beforeEach } from 'vitest'
import { sql } from 'drizzle-orm'
import { createHash } from 'node:crypto'
import { testDb, resetDb } from '@relay/db'
import { newId } from '@relay/shared'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { resolveAgent } from '../src/auth'
import { createRelayMcpServer } from '../src/server'

const db = testDb()

beforeEach(async () => {
  await resetDb(db)
})

async function seedAgentAndTicket() {
  const teamId = newId()
  const stateId = newId()
  const userId = newId()
  await db.execute(sql`insert into users (id, handle, name, avatar_color) values (${userId}, 'shikhar', 'Shikhar', '#fff')`)
  await db.execute(sql`insert into teams (id, key, name, color, slack_channel) values (${teamId}, 'PAY', 'Payments', '#fff', '#payments-eng')`)
  await db.execute(sql`insert into workflow_states (id, team_id, name, category, color, position) values (${stateId}, ${teamId}, 'Todo', 'unstarted', '#fff', 1)`)
  await db.execute(sql`insert into workflow_states (id, team_id, name, category, color, position) values (${newId()}, ${teamId}, 'Triage', 'triage', '#fff', 0)`)

  const apiKey = 'rk_agent_test_key'
  const hash = 'sha256:' + createHash('sha256').update(apiKey).digest('hex')
  await db.execute(sql`
    insert into agents (id, name, display_name, api_key_hash, avatar_color, scopes)
    values (${newId()}, 'claude-payments', 'claude-payments', ${hash}, '#7c5cff', ${JSON.stringify({ teams: ['PAY'], repos: [], tools: ['*'] })}::jsonb)
  `)

  const itemId = newId()
  await db.execute(sql`
    insert into work_items (id, team_id, number, identifier, title, state_id, assignee_user_id, created_by_type, created_by_id)
    values (${itemId}, ${teamId}, 1, 'PAY-1', 'Rotate tokens', ${stateId}, ${userId}, 'human', ${userId})
  `)
  // Direct insert bypassed allocateIdentifier — reflect that PAY-1 is taken.
  await db.execute(sql`update teams set next_issue_number = 2 where id = ${teamId}`)
  return { apiKey, itemId, teamId }
}

async function connectedClient(apiKey: string) {
  const agent = await resolveAgent(db, apiKey)
  if (!agent) throw new Error('agent not found')
  const server = createRelayMcpServer(db, agent)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test-client', version: '0.0.1' })
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)])
  return client
}

describe('F4 acceptance: MCP agent connects, narrates progress, raises a dependency', () => {
  it('resolveAgent rejects an unknown key', async () => {
    const agent = await resolveAgent(db, 'not-a-real-key')
    expect(agent).toBeNull()
  })

  it('tool calls are visible live with 🤖 (agent) provenance', async () => {
    const { apiKey, itemId } = await seedAgentAndTicket()
    const client = await connectedClient(apiKey)

    const tools = await client.listTools()
    expect(tools.tools.map((t) => t.name)).toContain('update_progress')
    expect(tools.tools.map((t) => t.name)).toContain('raise_dependency')

    await client.callTool({ name: 'update_progress', arguments: { item: 'PAY-1', note: 'Investigating', pct: 20 } })
    await client.callTool({ name: 'update_progress', arguments: { item: 'PAY-1', note: 'Found root cause', pct: 60 } })

    const activities = await db.execute(sql`select actor_type, actor_id, body from activities where work_item_id = ${itemId} order by created_at`)
    expect(activities.rows).toHaveLength(2)
    expect(activities.rows[0].actor_type).toBe('agent')
    expect(activities.rows[0].actor_id).toBe('claude-payments')
    expect((activities.rows[1].body as any).note).toBe('Found root cause')

    const session = await db.execute(sql`select state from agent_sessions where work_item_id = ${itemId}`)
    expect(session.rows).toHaveLength(1) // one session, not two — ensureSession dedupes
    expect(session.rows[0].state).toBe('active')
  })

  it('raise_dependency call creates a trigger event with agent provenance (F6 pipeline picks it up separately)', async () => {
    const { apiKey } = await seedAgentAndTicket()
    const client = await connectedClient(apiKey)

    const result = await client.callTool({
      name: 'raise_dependency',
      arguments: { fromItem: 'PAY-1', team: 'PLT', reason: 'SDK retry client needs a backoff fix' },
    })
    expect((result.content as any)[0].text).toContain('"ok":true')

    const evt = await db.execute(sql`select actor_type, actor_id, type from events where type = 'mcp.dependency.raised'`)
    expect(evt.rows[0].actor_type).toBe('agent')
    expect(evt.rows[0].actor_id).toBe('claude-payments')
  })

  it('create_ticket allocates a real identifier via the shared identifier allocator', async () => {
    const { apiKey } = await seedAgentAndTicket()
    const client = await connectedClient(apiKey)
    const result = await client.callTool({ name: 'create_ticket', arguments: { team: 'PAY', title: 'Agent-authored ticket' } })
    const parsed = JSON.parse((result.content as any)[0].text)
    expect(parsed.identifier).toBe('PAY-2')
  })
})
