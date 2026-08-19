import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { createDb } from '../client'
import { newId } from '@relay/shared'
import { appendEvent } from '@relay/core'

/** Matches packages/mcp/src/auth.ts's `resolveAgent` hashing. */
function keyHash(key: string): string {
  return 'sha256:' + createHash('sha256').update(key).digest('hex')
}

const DEFAULT_STATES: { name: string; category: string; color: string }[] = [
  { name: 'Triage', category: 'triage', color: '#f2994a' },
  { name: 'Backlog', category: 'backlog', color: '#bec2c8' },
  { name: 'Todo', category: 'unstarted', color: '#e2e2e2' },
  { name: 'In Progress', category: 'started', color: '#f2c94c' },
  { name: 'In Review', category: 'started', color: '#26b5ce' },
  { name: 'Done', category: 'completed', color: '#5e6ad2' },
  { name: 'Canceled', category: 'canceled', color: '#95a2b3' },
  { name: 'Duplicate', category: 'canceled', color: '#8a8f98' },
]

const TEAMS = [
  { key: 'PAY', name: 'Payments', color: '#5e6ad2', channel: '#payments-eng' },
  { key: 'PLT', name: 'Platform', color: '#26b5ce', channel: '#platform-eng' },
  { key: 'CHK', name: 'Checkout', color: '#4cb782', channel: '#checkout-eng' },
]

const USERS = [
  { handle: 'rishav', name: 'Rishav', color: '#eb5757' },
  { handle: 'ridham', name: 'Ridham', color: '#f2994a' },
  { handle: 'shikhar', name: 'Shikhar', color: '#5e6ad2' },
  { handle: 'kousik', name: 'Kousik', color: '#4cb782' },
  { handle: 'ananya', name: 'Ananya', color: '#26b5ce' },
  { handle: 'dev', name: 'Dev', color: '#f2c94c' },
  { handle: 'priya', name: 'Priya', color: '#7c5cff' },
  { handle: 'oncall_arjun', name: 'Arjun', color: '#eb5757', isOncall: true },
]

/**
 * Local-dev agent API keys. These are *not* secrets: they only unlock a
 * localhost Postgres and are documented in `.env.example` so a real Claude Code
 * session can be pointed at Relay's MCP server without a provisioning step.
 * A deployment would mint per-agent keys and store only the hash.
 */
const AGENTS = [
  { name: 'claude-payments', display: 'claude-payments', color: '#7c5cff', teams: ['PAY'], key: 'rk_agent_dev_payments' },
  { name: 'claude-platform', display: 'claude-platform', color: '#7c5cff', teams: ['PLT'], key: 'rk_agent_dev_platform' },
  { name: 'oncall-bot', display: 'oncall-bot', color: '#7c5cff', teams: ['PLT', 'PAY', 'CHK'], key: 'rk_agent_dev_oncall' },
  // The agent a real interactive Claude Code session authenticates as.
  { name: 'claude-code', display: 'Claude Code', color: '#d97757', teams: ['PAY', 'PLT', 'CHK'], key: 'rk_agent_dev_claude_code' },
]

export async function seed(databaseUrl: string) {
  const db = createDb(databaseUrl)

  const teamIds: Record<string, string> = {}
  const stateIds: Record<string, Record<string, string>> = {}
  const userIds: Record<string, string> = {}
  const agentIds: Record<string, string> = {}

  for (const u of USERS) {
    const id = newId()
    userIds[u.handle] = id
    await db.execute(sql`
      insert into users (id, handle, name, avatar_color, is_oncall)
      values (${id}, ${u.handle}, ${u.name}, ${u.color}, ${!!u.isOncall})
      on conflict (handle) do nothing
    `)
  }

  for (const t of TEAMS) {
    const id = newId()
    teamIds[t.key] = id
    await db.execute(sql`
      insert into teams (id, key, name, color, slack_channel, lead_user_id, next_issue_number)
      values (${id}, ${t.key}, ${t.name}, ${t.color}, ${t.channel}, ${userIds.shikhar}, 1)
      on conflict (key) do nothing
    `)
    stateIds[t.key] = {}
    for (let i = 0; i < DEFAULT_STATES.length; i++) {
      const s = DEFAULT_STATES[i]
      const sid = newId()
      stateIds[t.key][s.category === 'started' && s.name === 'In Review' ? 'in_review' : s.category] = sid
      await db.execute(sql`
        insert into workflow_states (id, team_id, name, category, color, position)
        values (${sid}, ${id}, ${s.name}, ${s.category}, ${s.color}, ${i})
      `)
    }
  }

  const sandboxRepo = process.env.GITHUB_REPO ?? 'razorpayshikhar/relay-agent-sandbox'
  for (const a of AGENTS) {
    const id = newId()
    agentIds[a.name] = id
    // `on conflict … do update` (not `do nothing`) so re-seeding an existing DB
    // repairs the api_key_hash instead of leaving the old placeholder in place.
    await db.execute(sql`
      insert into agents (id, name, display_name, api_key_hash, avatar_color, scopes, status)
      values (${id}, ${a.name}, ${a.display}, ${keyHash(a.key)}, ${a.color},
        ${JSON.stringify({ teams: a.teams, repos: ['razorpay/pg-router', sandboxRepo], tools: ['*'] })}::jsonb, 'active')
      on conflict (name) do update set
        api_key_hash = excluded.api_key_hash,
        display_name = excluded.display_name,
        scopes = excluded.scopes,
        status = 'active'
    `)
    const actual = await db.execute(sql`select id from agents where name = ${a.name}`)
    agentIds[a.name] = (actual.rows[0] as { id: string }).id
  }

  const projectDefs = ['Webhook Reliability', 'UPI Autopay', 'Agent Rollout']
  for (const name of projectDefs) {
    await db.execute(sql`
      insert into projects (id, name, description, lead_user_id, status)
      values (${newId()}, ${name}, '', ${userIds.shikhar}, 'in_progress')
    `)
  }

  await db.execute(sql`
    insert into deploys (id, service, sha, title, deployed_at)
    values
      (${newId()}, 'pg-router', 'a1b2c3d', 'Deploy: retry backoff tuning', now() - interval '2 days'),
      (${newId()}, 'pg-router', 'e4f5a6b', 'Deploy: token rotation prep', now() - interval '6 hours')
  `)

  // ~18 seeded issues via real events (F1: derived, never inserted directly).
  const titles: [string, string][] = [
    ['PAY', 'Webhook retries drop after 3 attempts'],
    ['PAY', 'UPI autopay mandate renewal fails silently'],
    ['PAY', 'Refund ledger mismatch on partial capture'],
    ['PAY', 'Token rotation job needs backoff'],
    ['PLT', 'SDK v3 breaking change in auth client'],
    ['PLT', 'Rate limiter misconfigured for burst traffic'],
    ['PLT', 'CI flakiness in integration suite'],
    ['CHK', 'Checkout drop-off on 3DS redirect'],
    ['CHK', 'Coupon stacking bug on cart page'],
    ['CHK', 'Address autofill breaks on Safari'],
  ]
  let n = 0
  for (const [key, title] of titles) {
    n++
    const { number, identifier, id } = await allocate(db, teamIds[key])
    await appendEvent(db, {
      source: 'system',
      type: 'ui.item.created',
      actorType: n % 3 === 0 ? 'agent' : 'human',
      actorId: n % 3 === 0 ? 'claude-payments' : userIds.shikhar,
      via: 'replay',
      payload: {
        id,
        identifier,
        teamId: teamIds[key],
        number,
        title,
        stateId: stateIds[key][n % 4 === 0 ? 'completed' : 'unstarted'] ?? stateIds[key].backlog,
        priority: (n % 4) + 1,
      },
    })
  }

  // Seeded trust history (event-sourced so it survives rebuild — seed.capability.recorded).
  for (const [agentName, category, signal, count] of [
    ['claude-payments', 'codegen', 'merged', 14],
    ['claude-payments', 'review', 'accepted', 9],
    ['claude-platform', 'refactor', 'merged', 6],
    ['claude-platform', 'review', 'override', 2],
    ['oncall-bot', 'triage', 'accepted', 5],
  ] as const) {
    for (let i = 0; i < count; i++) {
      await appendEvent(db, {
        source: 'system',
        type: 'seed.capability.recorded',
        actorType: 'system',
        via: 'replay',
        payload: { agentId: agentIds[agentName], category, signal },
      })
    }
  }

  console.log('seed complete:', {
    teams: Object.keys(teamIds).length,
    users: Object.keys(userIds).length,
    agents: Object.keys(agentIds).length,
    issues: titles.length,
  })
}

async function allocate(db: ReturnType<typeof createDb>, teamId: string) {
  const rows = await db.execute(sql`
    update teams set next_issue_number = next_issue_number + 1
    where id = ${teamId}
    returning key, next_issue_number - 1 as number
  `)
  const row = rows.rows[0] as { key: string; number: number }
  return { number: row.number, identifier: `${row.key}-${row.number}`, id: newId() }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const url = process.env.DATABASE_URL ?? 'postgres://relay:relay@localhost:5433/relay'
  seed(url)
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err)
      process.exit(1)
    })
}
