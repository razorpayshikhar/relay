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
  { key: 'PAY', name: 'Payments', color: '#5e6ad2', channel: '#payments-eng', lead: 'ridham' },
  { key: 'PLT', name: 'Platform', color: '#26b5ce', channel: '#platform-eng', lead: 'kousik' },
  { key: 'CHK', name: 'Checkout', color: '#4cb782', channel: '#checkout-eng', lead: 'ananya' },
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

const PROJECTS = [
  { name: 'Payments Launch', description: 'Ship UPI autopay + webhook reliability for the September merchant launch.', target: '2026-09-15', lead: 'ridham' },
  { name: 'Checkout Conversion', description: 'Recover drop-off on the hosted checkout.', target: '2026-10-01', lead: 'ananya' },
  { name: 'Platform Hardening', description: 'SDK, rate limiting and CI reliability.', target: null, lead: 'kousik' },
]

/**
 * The seeded work graph.
 *
 * Every field here becomes a real event (see below) — nothing is inserted into
 * `work_items` directly. It is deliberately *specific*: assignees, delegates,
 * projects and states are what makes "what's blocking the payments launch?"
 * answerable by anything (Ask Relay, a standup digest, a human reading the
 * ledger) rather than a workspace of ten unowned Todos.
 */
const ITEMS: {
  team: string
  title: string
  description: string
  /** Key into stateIds — 'in_review' for In Review, otherwise the category. */
  state: string
  priority: number
  assignee?: string
  delegate?: string
  project?: string
}[] = [
  {
    team: 'PAY',
    title: 'Webhook retries drop after 3 attempts',
    description:
      'Merchants on flaky networks miss capture confirmations. Retries give up after 3 attempts with no jitter, so every retry thunders at the same time and the event is then lost — there is no dead-letter path.',
    state: 'started',
    priority: 2,
    assignee: 'ridham',
    delegate: 'claude-payments',
    project: 'Payments Launch',
  },
  {
    team: 'PAY',
    title: 'UPI autopay mandate renewal fails silently',
    description:
      'Mandate renewal returns 200 with an empty body when the auth client rejects the token, so the renewal is recorded as successful and the next debit fails. Blocks the September launch.',
    state: 'started',
    priority: 1,
    assignee: 'priya',
    project: 'Payments Launch',
  },
  {
    team: 'PAY',
    title: 'Refund ledger mismatch on partial capture',
    description:
      'A partial capture followed by a full refund leaves the ledger short by the uncaptured amount. Reconciliation has to net the capture and the refund in one entry. Touches money movement, so it wants a second pair of eyes before it lands.',
    state: 'started',
    priority: 2,
    assignee: 'rishav',
    project: 'Payments Launch',
  },
  {
    team: 'PAY',
    title: 'Token rotation job needs backoff',
    description: 'The nightly rotation job retries immediately on 429 and gets itself rate-limited.',
    state: 'completed',
    priority: 3,
    assignee: 'dev',
    project: 'Payments Launch',
  },
  {
    team: 'PLT',
    title: 'SDK v3 breaking change in auth client',
    description:
      'v3 of the auth client changed its error contract from an exception to a typed result. Every caller that relied on the throw now silently continues — Payments is the biggest consumer.',
    state: 'started',
    priority: 2,
    assignee: 'kousik',
    delegate: 'claude-platform',
    project: 'Platform Hardening',
  },
  {
    team: 'PLT',
    title: 'Rate limiter misconfigured for burst traffic',
    description:
      'The burst bucket is sized for steady state, so a checkout spike trips the limiter before the sustained ceiling is reached.',
    state: 'unstarted',
    priority: 3,
    delegate: 'claude-platform',
    project: 'Platform Hardening',
  },
  {
    team: 'PLT',
    title: 'CI flakiness in integration suite',
    description: 'The integration suite shares one Postgres, so parallel runs race on truncate.',
    state: 'unstarted',
    priority: 4,
    assignee: 'dev',
    project: 'Platform Hardening',
  },
  {
    team: 'CHK',
    title: 'Checkout drop-off on 3DS redirect',
    description:
      '3DS redirect loses the session on return for ~18% of card payments — the callback lands without the checkout cookie on Safari and in-app webviews.',
    state: 'started',
    priority: 1,
    assignee: 'ananya',
    project: 'Checkout Conversion',
  },
  {
    team: 'CHK',
    title: 'Coupon stacking bug on cart page',
    description: 'Two percentage coupons can be applied together and compound instead of taking the larger.',
    state: 'unstarted',
    priority: 2,
    delegate: 'claude-code',
    project: 'Checkout Conversion',
  },
  {
    team: 'CHK',
    title: 'Address autofill breaks on Safari',
    description: 'Safari autofills the address line into the postcode field.',
    state: 'completed',
    priority: 4,
    assignee: 'ananya',
    project: 'Checkout Conversion',
  },
]

/**
 * Capability ledger. Drives `agents.trust_score` through the pure
 * `trustScore()` formula (§F9) — these counts are chosen so the four agents
 * land on visibly different, explainable scores:
 *
 *   claude-payments 100  · 14 merged / 0 reverted, 9 review calls accepted
 *   claude-platform  65  ·  7 merged / 2 reverted, 4 of 6 review calls overridden, both sessions handed off
 *   oncall-bot       45  ·  twice as many overrides as accepted triage calls
 *   claude-code      50  ·  no recorded signal at all — the schema default
 */
const CAPABILITY_SIGNALS: [string, string, 'merged' | 'reverted' | 'accepted' | 'override' | 'handoff', number][] = [
  ['claude-payments', 'codegen', 'merged', 14],
  ['claude-payments', 'review', 'accepted', 9],
  ['claude-platform', 'refactor', 'merged', 7],
  ['claude-platform', 'refactor', 'reverted', 2],
  ['claude-platform', 'review', 'accepted', 2],
  ['claude-platform', 'review', 'override', 4],
  ['claude-platform', 'codegen', 'handoff', 2],
  ['oncall-bot', 'triage', 'accepted', 3],
  ['oncall-bot', 'triage', 'override', 6],
]

export async function seed(databaseUrl: string) {
  const db = createDb(databaseUrl)

  const teamIds: Record<string, string> = {}
  const stateIds: Record<string, Record<string, string>> = {}
  const userIds: Record<string, string> = {}
  const agentIds: Record<string, string> = {}
  const projectIds: Record<string, string> = {}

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
      values (${id}, ${t.key}, ${t.name}, ${t.color}, ${t.channel}, ${userIds[t.lead]}, 1)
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

  for (const p of PROJECTS) {
    const id = newId()
    projectIds[p.name] = id
    await db.execute(sql`
      insert into projects (id, name, description, lead_user_id, status, target_date)
      values (${id}, ${p.name}, ${p.description}, ${userIds[p.lead]}, 'in_progress', ${p.target})
    `)
  }

  await db.execute(sql`
    insert into deploys (id, service, sha, title, deployed_at)
    values
      (${newId()}, 'pg-router', 'a1b2c3d', 'Deploy: retry backoff tuning', now() - interval '2 days'),
      (${newId()}, 'pg-router', 'e4f5a6b', 'Deploy: token rotation prep', now() - interval '6 hours')
  `)

  // --- The work graph, entirely through real events (F1: derived, never inserted) ---

  const itemIds: Record<string, string> = {}
  let n = 0
  for (const it of ITEMS) {
    n++
    const { number, identifier, id } = await allocate(db, teamIds[it.team])
    itemIds[identifier] = id
    await appendEvent(db, {
      source: 'system',
      type: 'ui.item.created',
      actorType: 'human',
      actorId: userIds.shikhar,
      via: 'replay',
      payload: {
        id,
        identifier,
        teamId: teamIds[it.team],
        number,
        title: it.title,
        description: it.description,
        // Created in the backlog, then moved — so the ledger has real
        // transitions in its activity feed instead of springing into being
        // half-done.
        stateId: stateIds[it.team].backlog,
        priority: it.priority,
        projectId: projectIds[it.project ?? ''] ?? null,
        sortOrder: n * 100,
      },
    })
    if (it.assignee) {
      await appendEvent(db, {
        source: 'system',
        type: 'ui.item.assigned',
        actorType: 'human',
        actorId: userIds.shikhar,
        via: 'replay',
        payload: { workItemId: id, assigneeUserId: userIds[it.assignee] },
      })
    }
    if (it.delegate) {
      await appendEvent(db, {
        source: 'system',
        type: 'ui.item.delegated',
        actorType: 'human',
        actorId: userIds[it.assignee ?? 'shikhar'],
        via: 'replay',
        payload: { workItemId: id, agentId: agentIds[it.delegate] },
      })
    }
    const category = it.state === 'in_review' ? 'started' : it.state
    await appendEvent(db, {
      source: 'system',
      type: 'ui.item.state_changed',
      actorType: 'human',
      actorId: userIds[it.assignee ?? 'shikhar'],
      via: 'replay',
      payload: { workItemId: id, stateId: stateIds[it.team][it.state], category },
    })
  }

  // A few real comments — the thread content a digest or an answer can quote.
  for (const [identifier, author, body] of [
    ['PAY-2', 'priya', 'Reproduced on staging: renewal returns 200 with an empty body, so we book it as success. The auth client stopped throwing in v3.'],
    ['PAY-2', 'kousik', 'That is the v3 error-contract change (PLT-1). Until it is documented I cannot tell you which failures are retryable.'],
    ['CHK-1', 'ananya', 'Drop-off is ~18% of card payments on the 3DS return leg. Safari and in-app webviews lose the checkout cookie.'],
    ['PAY-3', 'rishav', 'Netting the capture against the refund in one entry now. This one moves money — I would rather someone else signed it off than me.'],
  ] as const) {
    await appendEvent(db, {
      source: 'system',
      type: 'ui.item.commented',
      actorType: 'human',
      actorId: userIds[author],
      via: 'replay',
      payload: { id: newId(), workItemId: itemIds[identifier], body },
    })
  }

  // No PR is seeded on purpose. `github.pr.opened` is a live trigger for the F3
  // decomposition pipeline, so seeding one would mean the workspace looks
  // different depending on whether the server happened to be running during
  // `pnpm reset` (and would stack a hand-written unit set on top of the
  // pipeline's own). PRs enter through the /demo panel or the real ingester,
  // which is the authentic path and the one the demo drives.

  // Agent sessions come before the capability ledger: syncAgentTrustScore
  // divides handoffs by the session count at the time it runs.
  const sessions: Record<string, string> = {}
  for (const [agent, identifier] of [
    ['claude-payments', 'PAY-1'],
    ['claude-platform', 'PLT-1'],
    ['claude-platform', 'PLT-2'],
    ['claude-code', 'CHK-2'],
  ] as const) {
    const sessionId = newId()
    sessions[`${agent}:${identifier}`] = sessionId
    await appendEvent(db, {
      source: 'mcp',
      type: 'mcp.session.started',
      actorType: 'agent',
      actorId: agent,
      via: 'replay',
      payload: { id: sessionId, agentId: agentIds[agent], workItemId: itemIds[identifier] },
    })
  }

  for (const [agent, identifier, pct, note] of [
    ['claude-payments', 'PAY-1', 40, 'Raised the attempt ceiling to 6 and added a jitter ratio to the backoff. Dead-letter hook next.'],
    ['claude-platform', 'PLT-1', 25, 'Catalogued 31 call sites that relied on the v3 auth client throwing. Working through Payments first.'],
    ['claude-code', 'CHK-2', 15, 'Reproduced the stacking bug — the cart applies coupons in sequence instead of taking the max.'],
  ] as const) {
    await appendEvent(db, {
      source: 'mcp',
      type: 'mcp.progress.updated',
      actorType: 'agent',
      actorId: agent,
      via: 'replay',
      payload: { workItemId: itemIds[identifier], sessionId: sessions[`${agent}:${identifier}`], note, pct },
    })
  }

  // claude-platform gives PLT-2 back rather than guessing — the handoff card
  // the Inbox is built around.
  await appendEvent(db, {
    source: 'mcp',
    type: 'mcp.handoff',
    actorType: 'agent',
    actorId: 'claude-platform',
    via: 'replay',
    payload: {
      workItemId: itemIds['PLT-2'],
      sessionId: sessions['claude-platform:PLT-2'],
      attentionItemId: newId(),
      assigneeUserId: userIds.kousik,
      title: 'Handed back: Rate limiter misconfigured for burst traffic',
      attempted: ['Raised the burst bucket to 3x steady state', 'Replayed the checkout spike from 14 Aug'],
      ruledOut: ['Clock skew between limiter replicas', 'A single hot merchant key'],
      hypothesis:
        'The burst bucket and the sustained ceiling are enforced by different replicas, so the burst allowance is per-replica and effectively 1/6th of the configured value. Needs a decision on shared state before I change the numbers.',
    },
  })

  // PAY-2's cross-team blocker: Payments raises a dependency on Platform (F6).
  const dep = await allocate(db, teamIds.PLT)
  await appendEvent(db, {
    source: 'mcp',
    type: 'pipeline.dependency.created',
    actorType: 'agent',
    actorId: 'claude-payments',
    via: 'replay',
    payload: {
      id: dep.id,
      identifier: dep.identifier,
      teamId: teamIds.PLT,
      number: dep.number,
      title: 'Document the v3 auth client error contract for mandate renewal',
      description:
        'UPI autopay renewal (PAY-2) cannot tell a retryable auth failure from a permanent one until the v3 error contract is written down. Raised against Platform by claude-payments.',
      stateId: stateIds.PLT.triage,
      sourceItemId: itemIds['PAY-2'],
      attentionItemId: newId(),
      leadUserId: userIds.kousik,
      linkIdA: newId(),
      linkIdB: newId(),
    },
  })

  // Trust history, event-sourced so it survives `pnpm rebuild`.
  for (const [agentName, category, signal, count] of CAPABILITY_SIGNALS) {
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
    projects: Object.keys(projectIds).length,
    issues: ITEMS.length + 1,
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
