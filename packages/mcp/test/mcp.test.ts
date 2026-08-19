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
  const agentId = (await db.execute(sql`select id from agents where name = 'claude-payments'`)).rows[0]!.id as string
  return { apiKey, itemId, teamId, stateId, userId, agentId }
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

/** The entry point for a real interactive Claude Code session: "what did a human
 * hand me?" Relay's delegation split means that's `delegate_agent_id = me`. */
describe('list_my_work — an agent\'s delegated queue', () => {
  async function call(apiKey: string, name: string, args: Record<string, unknown> = {}) {
    const client = await connectedClient(apiKey)
    const res = await client.callTool({ name, arguments: args })
    return JSON.parse((res.content as never as { text: string }[])[0]!.text)
  }

  it('is empty until a human delegates something', async () => {
    const { apiKey } = await seedAgentAndTicket()
    expect(await call(apiKey, 'list_my_work')).toEqual([])
  })

  it('returns items delegated to this agent, with the human assignee still attached', async () => {
    const { apiKey, itemId, agentId } = await seedAgentAndTicket()
    await db.execute(sql`update work_items set delegate_agent_id = ${agentId} where id = ${itemId}`)
    const rows = await call(apiKey, 'list_my_work')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      identifier: 'PAY-1',
      title: 'Rotate tokens',
      team: 'PAY',
      state: 'Todo',
      state_category: 'unstarted',
      assignee: 'shikhar', // assignee is always the accountable human
      prs: [],
    })
  })

  it('never leaks another agent\'s queue', async () => {
    const { apiKey, itemId } = await seedAgentAndTicket()
    const otherId = newId()
    await db.execute(sql`
      insert into agents (id, name, display_name, api_key_hash, avatar_color, scopes)
      values (${otherId}, 'other-agent', 'other', 'sha256:nope', '#000', ${JSON.stringify({ teams: [], repos: [], tools: ['*'] })}::jsonb)
    `)
    await db.execute(sql`update work_items set delegate_agent_id = ${otherId} where id = ${itemId}`)
    expect(await call(apiKey, 'list_my_work')).toEqual([])
  })

  /**
   * Regression for a real bug caught by a live Claude Code session, not by
   * typecheck: `coalesce(ws.category, '')` on a Postgres *enum* column fails at
   * plan time ("invalid input value for enum workflow_category") on every
   * invocation, whatever the data — the '' literal has to be coerced into the
   * enum. Fixed with `ws.category::text`. Any assertion in this describe block
   * fails against the old SQL; this one names it.
   */
  it('hides completed work unless asked (regression: enum coalesce)', async () => {
    const { apiKey, itemId, teamId, agentId } = await seedAgentAndTicket()
    const doneId = newId()
    await db.execute(sql`insert into workflow_states (id, team_id, name, category, color, position) values (${doneId}, ${teamId}, 'Done', 'completed', '#fff', 5)`)
    await db.execute(sql`update work_items set delegate_agent_id = ${agentId}, state_id = ${doneId} where id = ${itemId}`)
    expect(await call(apiKey, 'list_my_work')).toEqual([])
    expect(await call(apiKey, 'list_my_work', { includeCompleted: true })).toHaveLength(1)
  })

  it('surfaces linked PRs so the agent can pick up where it left off', async () => {
    const { apiKey, itemId, agentId } = await seedAgentAndTicket()
    await db.execute(sql`update work_items set delegate_agent_id = ${agentId} where id = ${itemId}`)
    await db.execute(sql`
      insert into links (id, work_item_id, kind, target, created_at)
      values (${newId()}, ${itemId}, 'pr', ${JSON.stringify({ repo: 'razorpayshikhar/relay-agent-sandbox', number: 1 })}::jsonb, now())
    `)
    const rows = await call(apiKey, 'list_my_work')
    expect(rows[0].prs).toEqual([{ repo: 'razorpayshikhar/relay-agent-sandbox', number: 1 }])
  })
})

describe('search_work_items filters', () => {
  it('honours state and assignee (both were accepted but ignored before)', async () => {
    const { apiKey, teamId, stateId, userId } = await seedAgentAndTicket()
    const otherUser = newId()
    const doneId = newId()
    await db.execute(sql`insert into users (id, handle, name, avatar_color) values (${otherUser}, 'ridham', 'Ridham', '#fff')`)
    await db.execute(sql`insert into workflow_states (id, team_id, name, category, color, position) values (${doneId}, ${teamId}, 'Done', 'completed', '#fff', 5)`)
    await db.execute(sql`
      insert into work_items (id, team_id, number, identifier, title, state_id, assignee_user_id, created_by_type, created_by_id)
      values (${newId()}, ${teamId}, 2, 'PAY-2', 'Shipped thing', ${doneId}, ${otherUser}, 'human', ${otherUser})
    `)
    void stateId

    const client = await connectedClient(apiKey)
    const search = async (args: Record<string, unknown>) =>
      JSON.parse(((await client.callTool({ name: 'search_work_items', arguments: args })).content as never as { text: string }[])[0]!.text)

    expect((await search({})).map((r: { identifier: string }) => r.identifier).sort()).toEqual(['PAY-1', 'PAY-2'])
    expect((await search({ state: 'Todo' })).map((r: { identifier: string }) => r.identifier)).toEqual(['PAY-1'])
    expect((await search({ state: 'completed' })).map((r: { identifier: string }) => r.identifier)).toEqual(['PAY-2'])
    expect((await search({ assignee: 'ridham' })).map((r: { identifier: string }) => r.identifier)).toEqual(['PAY-2'])
    expect(await search({ assignee: 'nobody' })).toEqual([])
  })
})
