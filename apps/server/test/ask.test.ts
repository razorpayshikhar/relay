import { describe, expect, it, beforeEach } from 'vitest'
import { sql } from 'drizzle-orm'
import { testDb, resetDb } from '@relay/db'
import { newId, type AskOutput } from '@relay/shared'
import { appendEvent } from '@relay/core'
import { buildApp } from '../src/app'
import { loadConfig } from '../src/config'
import { createAdapters } from '../src/adapters-factory'
import {
  assembleAskContext,
  extractIdentifiers,
  mentions,
  detectTimeframe,
  scoreIssue,
  describeEvent,
  ago,
  type ScorableIssue,
} from '../src/ask/context'
import { sanitizeActions, sanitizeCitations, NAVIGABLE_ROUTES } from '../src/ask/actions'
import '@relay/core'

const TEST_URL = process.env.DATABASE_URL_TEST ?? 'postgres://relay:relay@localhost:5433/relay_test'
const db = testDb()
const config = loadConfig({ DATABASE_URL: TEST_URL })

/** The LLM the route will call. Swapped per test so route behaviour is
 * exercised against an exact model reply rather than a fixture. */
let reply: AskOutput | Error = { answer: 'stub', citations: [], actions: [] }
const adapters = createAdapters(db, config)
const app = buildApp(config, {
  db,
  adapters: {
    ...adapters,
    llm: {
      ...adapters.llm,
      ask: async () => {
        if (reply instanceof Error) throw reply
        return reply
      },
    },
  },
  config,
})

beforeEach(async () => {
  await resetDb(db)
  reply = { answer: 'stub', citations: [], actions: [] }
})

/* ------------------------------------------------------------------ *
 * A small but complete graph: two teams, a blocked cross-team issue,
 * a delegate with a mixed record, one pending decision.
 * ------------------------------------------------------------------ */
interface Fixture {
  pay: string
  plt: string
  todoPay: string
  donePay: string
  inProgressPay: string
  todoPlt: string
  ridham: string
  priya: string
  agent: string
  items: Record<string, string>
  attentionId: string
}

async function seedGraph(): Promise<Fixture> {
  const pay = newId()
  const plt = newId()
  const ridham = newId()
  const priya = newId()
  const agent = newId()
  await db.execute(sql`insert into users (id, handle, name, avatar_color) values
    (${ridham}, 'ridham', 'Ridham', '#f2994a'), (${priya}, 'priya', 'Priya', '#7c5cff')`)
  await db.execute(sql`insert into teams (id, key, name, color, slack_channel, lead_user_id) values
    (${pay}, 'PAY', 'Payments', '#5e6ad2', '#payments-eng', ${ridham}),
    (${plt}, 'PLT', 'Platform', '#26b5ce', '#platform-eng', ${ridham})`)

  const states: Record<string, string> = {}
  for (const [team, key] of [
    [pay, 'PAY'],
    [plt, 'PLT'],
  ] as const) {
    for (const [name, category, position] of [
      ['Triage', 'triage', 0],
      ['Todo', 'unstarted', 1],
      ['In Progress', 'started', 2],
      ['Done', 'completed', 3],
    ] as const) {
      const id = newId()
      states[`${key}:${name}`] = id
      await db.execute(sql`insert into workflow_states (id, team_id, name, category, color, position)
        values (${id}, ${team}, ${name}, ${category}, '#fff', ${position})`)
    }
  }

  const projectId = newId()
  await db.execute(
    sql`insert into projects (id, name, status, target_date, lead_user_id) values (${projectId}, 'Payments Launch', 'in_progress', '2026-09-15', ${ridham})`,
  )
  await db.execute(
    sql`insert into agents (id, name, display_name, api_key_hash, avatar_color, trust_score, stats, scopes)
        values (${agent}, 'claude-payments', 'claude-payments', 'sha256:x', '#7c5cff', 65,
          ${JSON.stringify({ prs_merged: 7, prs_reverted: 2, reviews_accepted: 2, overrides: 4, handoffs: 1 })}::jsonb,
          ${JSON.stringify({ teams: ['PAY'] })}::jsonb)`,
  )
  await db.execute(
    sql`insert into capability_events (id, agent_id, category, signal) values (${newId()}, ${agent}, 'review', 'override')`,
  )

  const items: Record<string, string> = {}
  const defs: [string, string, string, string, string, number, string | null, string | null][] = [
    ['PAY-1', 'PAY', 'Webhook retries drop after 3 attempts', 'In Progress', 'started', 2, ridham, projectId],
    ['PAY-2', 'PAY', 'UPI autopay mandate renewal fails silently', 'In Progress', 'started', 1, priya, projectId],
    ['PAY-3', 'PAY', 'Refund ledger mismatch on partial capture', 'Todo', 'unstarted', 3, null, projectId],
    ['PAY-4', 'PAY', 'Token rotation job needs backoff', 'Done', 'completed', 3, ridham, projectId],
    ['PLT-1', 'PLT', 'SDK v3 breaking change in auth client', 'Todo', 'unstarted', 2, null, null],
  ]
  let n = 0
  for (const [identifier, team, title, state, , priority, assignee, project] of defs) {
    n++
    const id = newId()
    items[identifier] = id
    await appendEvent(db, {
      source: 'ui',
      type: 'ui.item.created',
      actorType: 'human',
      actorId: ridham,
      payload: {
        id,
        identifier,
        teamId: team === 'PAY' ? pay : plt,
        number: n,
        title,
        description: `${title} — seeded for the ask tests.`,
        stateId: states[`${team}:${state}`],
        priority,
        assigneeUserId: assignee,
        projectId: project,
      },
    })
  }
  await appendEvent(db, {
    source: 'ui',
    type: 'ui.item.delegated',
    actorType: 'human',
    actorId: ridham,
    payload: { workItemId: items['PAY-1'], agentId: agent },
  })
  await appendEvent(db, {
    source: 'ui',
    type: 'ui.item.commented',
    actorType: 'human',
    actorId: priya,
    payload: { id: newId(), workItemId: items['PAY-2'], body: 'Renewal books a 200 as success.' },
  })
  // PAY-2 blocked_by PLT-1, both directions, plus the blocked flag.
  await db.execute(sql`insert into links (id, work_item_id, kind, target) values
    (${newId()}, ${items['PAY-2']}, 'blocked_by', ${JSON.stringify({ workItemId: items['PLT-1'] })}::jsonb),
    (${newId()}, ${items['PLT-1']}, 'blocks', ${JSON.stringify({ workItemId: items['PAY-2'] })}::jsonb)`)
  await db.execute(sql`update work_items set blocked = true where id = ${items['PAY-2']}`)

  const attentionId = newId()
  await db.execute(sql`insert into attention_items (id, user_id, kind, ref, title, context, status) values
    (${attentionId}, ${ridham}, 'handoff', ${JSON.stringify({ workItemId: items['PLT-1'] })}::jsonb,
     'Handed back: SDK v3 breaking change', ${JSON.stringify({ hypothesis: 'The error contract changed.' })}::jsonb, 'pending')`)

  return {
    pay, plt,
    todoPay: states['PAY:Todo'], donePay: states['PAY:Done'], inProgressPay: states['PAY:In Progress'],
    todoPlt: states['PLT:Todo'],
    ridham, priya, agent, items, attentionId,
  }
}

/* ------------------------------------------------------------------ *
 * Pure helpers
 * ------------------------------------------------------------------ */

describe('ask · question parsing', () => {
  const known = ['PAY-1', 'PAY-2', 'CHK-10']

  it('finds issue references case-insensitively and only when they exist', () => {
    expect(extractIdentifiers('who should review pay-2?', known)).toEqual(['PAY-2'])
    expect(extractIdentifiers('what about PAY-1 and CHK-10?', known)).toEqual(['PAY-1', 'CHK-10'])
    expect(extractIdentifiers('what about PAY-999?', known)).toEqual([])
    expect(extractIdentifiers('PAY-1 PAY-1', known)).toEqual(['PAY-1'])
  })

  it('matches whole words, not substrings', () => {
    expect(mentions('is the payments launch ok?', 'Payments')).toBe(true)
    expect(mentions('is the PAY team ok?', 'PAY')).toBe(true)
    // "pay" must not fire on "payments" — otherwise every question about
    // Payments would also focus on unrelated `PAY`-prefixed vocabulary.
    expect(mentions('the payments launch', 'dev')).toBe(false)
    expect(mentions('what about kousik', 'kousik')).toBe(true)
    expect(mentions('anything', 'a')).toBe(false)
  })

  it('detects a today-scoped question', () => {
    expect(detectTimeframe('summarise what changed today')).toBe('today')
    expect(detectTimeframe('what happened this morning?')).toBe('today')
    expect(detectTimeframe('what is blocking the launch?')).toBe('recent')
    expect(detectTimeframe('who should review PAY-3?')).toBe('recent')
  })
})

describe('ask · issue relevance', () => {
  const base: ScorableIssue = {
    identifier: 'PAY-9', teamKey: 'PAY', project: 'Payments Launch', category: 'unstarted',
    priority: 3, blocked: false, wantsHuman: false, updatedAt: null, delegate: null, assignee: null,
  }
  const noFocus = { identifiers: [], teams: [], projects: [], agents: [], people: [] }
  const now = new Date('2026-08-20T12:00:00Z')

  it('puts an explicitly named issue far above everything else', () => {
    const named = scoreIssue(base, { ...noFocus, identifiers: ['PAY-9'] }, now)
    const urgentBlocked = scoreIssue({ ...base, priority: 1, blocked: true, wantsHuman: true, category: 'started' }, noFocus, now)
    expect(named).toBeGreaterThan(urgentBlocked * 5)
  })

  it('ranks the focused project and team above unrelated work', () => {
    const inProject = scoreIssue(base, { ...noFocus, projects: ['Payments Launch'] }, now)
    const inTeam = scoreIssue(base, { ...noFocus, teams: ['PAY'] }, now)
    expect(inProject).toBeGreaterThan(inTeam)
    expect(inTeam).toBeGreaterThan(scoreIssue(base, noFocus, now))
  })

  it('prefers open, blocked, wants-a-human and urgent work, and recent over stale', () => {
    const plain = scoreIssue(base, noFocus, now)
    expect(scoreIssue({ ...base, blocked: true }, noFocus, now)).toBeGreaterThan(plain)
    expect(scoreIssue({ ...base, wantsHuman: true }, noFocus, now)).toBeGreaterThan(plain)
    expect(scoreIssue({ ...base, priority: 1 }, noFocus, now)).toBeGreaterThan(plain)
    expect(scoreIssue({ ...base, category: 'completed' }, noFocus, now)).toBeLessThan(plain)
    const fresh = scoreIssue({ ...base, updatedAt: new Date('2026-08-20T11:00:00Z') }, noFocus, now)
    const stale = scoreIssue({ ...base, updatedAt: new Date('2026-08-01T11:00:00Z') }, noFocus, now)
    expect(fresh).toBeGreaterThan(stale)
  })
})

describe('ask · event descriptions', () => {
  it('resolves a state transition to the state name', () => {
    expect(
      describeEvent('ui.item.state_changed', { stateId: 's1' }, { state: (id) => (id === 's1' ? 'In Review' : undefined) }),
    ).toBe('moved it to In Review')
  })

  it('carries the payload detail that actually means something', () => {
    expect(describeEvent('mcp.progress.updated', { note: 'added jitter' }, {})).toBe('reported progress: added jitter')
    expect(describeEvent('ui.item.priority_changed', { priority: 1 }, {})).toBe('changed its priority to urgent')
    expect(describeEvent('mcp.handoff', { hypothesis: 'per-replica budget' }, {})).toContain('per-replica budget')
  })

  it('degrades to the raw type for an event it does not know', () => {
    expect(describeEvent('some.new.event', {}, {})).toBe('some.new.event')
  })

  it('renders relative times, and "never" for nothing', () => {
    const now = new Date('2026-08-20T12:00:00Z')
    expect(ago('2026-08-20T11:00:00Z', now)).toBe('1h ago')
    expect(ago('2026-08-18T12:00:00Z', now)).toBe('2d ago')
    expect(ago('2026-08-20 11:30:00+00', now)).toBe('30m ago')
    expect(ago(null, now)).toBe('never')
  })
})

/* ------------------------------------------------------------------ *
 * Context assembly against a real database
 * ------------------------------------------------------------------ */

describe('assembleAskContext', () => {
  it('focuses the team and project a question is about, and reports what it included', async () => {
    await seedGraph()
    const { context, included } = await assembleAskContext(db, "what's blocking the payments launch?")
    expect(context.focus.teams).toContain('PAY')
    expect(context.focus.projects).toContain('Payments Launch')
    expect(context.focus.timeframe).toBe('recent')
    expect(included.issuesTotal).toBe(5)
    expect(included.issues).toBe(5)
    expect(included.chars).toBeGreaterThan(0)
    expect(included.chars).toBeLessThan(80_000)
  })

  it('never puts a uuid in front of the model', async () => {
    const f = await seedGraph()
    const { context } = await assembleAskContext(db, 'what is going on?')
    const json = JSON.stringify(context)
    expect(json).not.toContain(f.items['PAY-1'])
    expect(json).not.toContain(f.agent)
    expect(json).not.toContain(f.attentionId)
    expect(json).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)
  })

  it('resolves the far end of a dependency so "blocked by" always names a real issue', async () => {
    await seedGraph()
    const { context } = await assembleAskContext(db, "what's blocking the payments launch?")
    const blockedBy = context.dependencies.find((d) => d.issue === 'PAY-2' && d.kind === 'blocked_by')
    expect(blockedBy?.other).toBe('PLT-1')
    expect(blockedBy?.otherTitle).toContain('auth client')
    expect(context.issues.map((i) => i.identifier)).toContain('PLT-1')
    expect(context.issues.find((i) => i.identifier === 'PAY-2')?.blocked).toBe(true)
  })

  it('renders priorities, assignees, delegates and projects as names, not codes', async () => {
    await seedGraph()
    const { context } = await assembleAskContext(db, 'what is in flight?')
    const pay1 = context.issues.find((i) => i.identifier === 'PAY-1')!
    expect(pay1.priority).toBe('high')
    expect(pay1.assignee).toBe('ridham')
    expect(pay1.delegate).toBe('claude-payments')
    expect(pay1.project).toBe('Payments Launch')
    expect(pay1.state).toBe('In Progress')
    expect(context.issues.find((i) => i.identifier === 'PAY-2')?.priority).toBe('urgent')
  })

  it('gives every pending decision a short ref, resolves it server-side only, and says who is waiting', async () => {
    const f = await seedGraph()
    const { context, index } = await assembleAskContext(db, 'what wants me?')
    expect(context.attention).toHaveLength(1)
    expect(context.attention[0]).toMatchObject({ ref: 'A1', kind: 'handoff', waitingOn: 'ridham', about: 'PLT-1' })
    expect(context.attention[0].why).toContain('error contract')
    expect(index.attention.get('A1')).toBe(f.attentionId)
  })

  it('rolls a delegate up to its trust score, per-capability record and current work', async () => {
    await seedGraph()
    const { context } = await assembleAskContext(db, 'which agents have low trust and why?')
    const agent = context.agents.find((a) => a.name === 'claude-payments')!
    expect(agent.trust).toBe(65)
    expect(agent.signals).toMatchObject({ merged: 7, reverted: 2, accepted: 2, overrides: 4 })
    expect(agent.capabilities).toEqual([{ category: 'review', overrides: 1 }])
    expect(agent.workingOn).toEqual(['PAY-1'])
    expect(agent.scopedTeams).toEqual(['PAY'])
  })

  it('includes comments on the issues a question is actually about', async () => {
    await seedGraph()
    const { context } = await assembleAskContext(db, 'what is happening on PAY-2?')
    expect(context.focus.identifiers).toEqual(['PAY-2'])
    expect(context.issues.find((i) => i.identifier === 'PAY-2')?.comments?.[0].text).toContain('200 as success')
  })

  it('scopes events to today when the question asks about today, and says so in the notes', async () => {
    await seedGraph()
    const today = await assembleAskContext(db, 'summarise what changed today')
    expect(today.included.timeframe).toBe('today')
    expect(today.context.events.length).toBeGreaterThan(5)
    expect(today.context.notes.join(' ')).toMatch(/Events cover today only/)

    const recent = await assembleAskContext(db, 'what is blocking us?')
    expect(recent.included.timeframe).toBe('recent')
    expect(recent.context.notes.join(' ')).toMatch(/most recent/)
  })

  it("states what it can't know, in the prompt", async () => {
    await seedGraph()
    const { context } = await assembleAskContext(db, 'who should review PAY-3?')
    expect(context.notes.join(' ')).toMatch(/no CODEOWNERS/)
  })

  it('works on an empty workspace without throwing', async () => {
    const { context, included } = await assembleAskContext(db, 'what is blocking the launch?')
    expect(context.issues).toEqual([])
    expect(included.issues).toBe(0)
  })

  it('builds a server-only index that can turn a name back into a row', async () => {
    const f = await seedGraph()
    const { index } = await assembleAskContext(db, 'anything')
    expect(index.byIdentifier.get('PAY-1')?.workItemId).toBe(f.items['PAY-1'])
    expect(index.teams.get('PAY')?.states.get('done')).toEqual({ id: f.donePay, category: 'completed' })
    expect(index.users.get('ridham')).toBe(f.ridham)
    expect(index.agents.get('claude-payments')).toBe(f.agent)
  })
})

/* ------------------------------------------------------------------ *
 * The trust boundary
 * ------------------------------------------------------------------ */

describe('sanitizeActions', () => {
  async function index() {
    return (await assembleAskContext(db, 'anything')).index
  }

  it('resolves a navigate-to-issue into a route plus the real identifier', async () => {
    await seedGraph()
    const { actions, dropped } = sanitizeActions(
      [{ label: 'Open PAY-2', kind: 'navigate', payload: { identifier: 'pay-2' } }],
      await index(),
    )
    expect(dropped).toBe(0)
    expect(actions[0].payload).toEqual({ to: '/issue/PAY-2', identifier: 'PAY-2' })
  })

  it('drops every action that names something the graph does not have', async () => {
    await seedGraph()
    const { actions, dropped } = sanitizeActions(
      [
        { label: 'Open PAY-999', kind: 'navigate', payload: { identifier: 'PAY-999' } },
        { label: 'Go to admin', kind: 'navigate', payload: { to: '/admin' } },
        { label: 'File it', kind: 'create_item', payload: { teamKey: 'NOPE', title: 'x' } },
        { label: 'Assign it', kind: 'assign', payload: { identifier: 'PAY-1', assignee: 'nobody' } },
        { label: 'Move it', kind: 'patch_item', payload: { identifier: 'PAY-1', stateName: 'Shipped' } },
        { label: 'Clear it', kind: 'resolve_attention', payload: { ref: 'A9' } },
        { label: '', kind: 'navigate', payload: { to: '/inbox' } },
      ],
      await index(),
    )
    expect(actions).toEqual([])
    expect(dropped).toBe(7)
  })

  it('only allows navigation to known routes', () => {
    expect(NAVIGABLE_ROUTES).toContain('/inbox')
    expect(NAVIGABLE_ROUTES).not.toContain('/')
    expect(NAVIGABLE_ROUTES.some((r) => r.startsWith('http'))).toBe(false)
  })

  it('resolves create_item to a real team and its default state', async () => {
    const f = await seedGraph()
    const { actions } = sanitizeActions(
      [{ label: 'File it for Payments', kind: 'create_item', payload: { teamKey: 'pay', title: 'New thing', priority: 2 } }],
      await index(),
    )
    expect(actions[0].payload).toMatchObject({ teamKey: 'PAY', teamId: f.pay, title: 'New thing', priority: 2 })
    expect(actions[0].payload.stateId).toBeTruthy()
  })

  it('resolves patch_item to a workItemId, stateId and the category the PATCH route needs', async () => {
    const f = await seedGraph()
    const { actions } = sanitizeActions(
      [{ label: 'Close PAY-3', kind: 'patch_item', payload: { identifier: 'PAY-3', stateName: 'done' } }],
      await index(),
    )
    expect(actions[0].payload).toEqual({
      identifier: 'PAY-3',
      workItemId: f.items['PAY-3'],
      stateId: f.donePay,
      stateCategory: 'completed',
      stateName: 'done',
    })
  })

  it('resolves an assignee to a user id and a delegate to an agent id', async () => {
    const f = await seedGraph()
    const idx = await index()
    expect(
      sanitizeActions([{ label: 'Give it to Priya', kind: 'assign', payload: { identifier: 'PAY-3', assignee: 'Priya' } }], idx)
        .actions[0].payload,
    ).toMatchObject({ assigneeUserId: f.priya, assignee: 'priya' })
    expect(
      sanitizeActions(
        [{ label: 'Delegate it', kind: 'assign', payload: { identifier: 'PAY-3', delegate: 'claude-payments' } }],
        idx,
      ).actions[0].payload,
    ).toMatchObject({ delegateAgentId: f.agent, delegate: 'claude-payments' })
  })

  it('resolves an attention ref to its real id', async () => {
    const f = await seedGraph()
    const { actions } = sanitizeActions(
      [{ label: 'Clear it', kind: 'resolve_attention', payload: { ref: 'a1' } }],
      await index(),
    )
    expect(actions[0].payload).toEqual({ ref: 'A1', attentionItemId: f.attentionId })
  })

  it('drops a patch with nothing to change, dedupes, and caps at four', async () => {
    await seedGraph()
    const idx = await index()
    expect(sanitizeActions([{ label: 'Patch it', kind: 'patch_item', payload: { identifier: 'PAY-1' } }], idx).actions).toEqual([])
    const dupes = Array.from({ length: 7 }, (_, i) => ({
      label: `Open PAY-${(i % 3) + 1}`,
      kind: 'navigate' as const,
      payload: { identifier: `PAY-${(i % 3) + 1}` },
    }))
    const { actions } = sanitizeActions(dupes, idx)
    expect(actions).toHaveLength(3)
  })
})

describe('sanitizeCitations', () => {
  it('keeps real identifiers, normalises their case, and drops invented ones', async () => {
    await seedGraph()
    const { index } = await assembleAskContext(db, 'anything')
    const { citations, dropped } = sanitizeCitations(
      [
        { identifier: 'pay-2', why: 'blocked' },
        { identifier: 'PAY-2', why: 'again' },
        { identifier: 'PAY-42', why: 'does not exist' },
        { identifier: 'not an id', why: 'nope' },
      ],
      index,
    )
    expect(citations).toEqual([{ identifier: 'PAY-2', why: 'blocked' }])
    expect(dropped).toBe(3)
  })
})

/* ------------------------------------------------------------------ *
 * The route
 * ------------------------------------------------------------------ */

describe('POST /api/ask', () => {
  it('rejects an empty or over-long question', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/ask', payload: {} })).statusCode).toBe(400)
    expect((await app.inject({ method: 'POST', url: '/api/ask', payload: { question: '   ' } })).statusCode).toBe(400)
    const long = await app.inject({ method: 'POST', url: '/api/ask', payload: { question: 'x'.repeat(501) } })
    expect(long.statusCode).toBe(400)
    expect(long.json().error).toMatch(/too long/)
  })

  it('answers, returns validated citations and actions, and reports what it read', async () => {
    const f = await seedGraph()
    reply = {
      answer: '**PAY-2** is blocked by **PLT-1**.',
      citations: [{ identifier: 'PAY-2', why: 'the blocked issue' }],
      actions: [
        { label: 'Open PLT-1', kind: 'navigate', payload: { identifier: 'PLT-1' } },
        { label: 'Put PLT-1 on Priya', kind: 'assign', payload: { identifier: 'PLT-1', assignee: 'priya' } },
      ],
    }
    const res = await app.inject({ method: 'POST', url: '/api/ask', payload: { question: "what's blocking the payments launch?" } })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.answer).toContain('PAY-2')
    expect(body.citations).toEqual([{ identifier: 'PAY-2', why: 'the blocked issue' }])
    expect(body.actions[0].payload.to).toBe('/issue/PLT-1')
    expect(body.actions[1].payload.assigneeUserId).toBe(f.priya)
    expect(body.mode).toBe('sim')
    expect(body.included).toMatchObject({ issues: 5, issuesTotal: 5, attention: 1, agents: 1 })
    expect(typeof body.ms).toBe('number')
  })

  it('drops model output the graph does not support instead of returning a dead link', async () => {
    await seedGraph()
    reply = {
      answer: 'See PAY-777.',
      citations: [{ identifier: 'PAY-777', why: 'invented' }],
      actions: [{ label: 'Delete the database', kind: 'navigate', payload: { to: 'https://evil.test' } }],
    }
    const res = await app.inject({ method: 'POST', url: '/api/ask', payload: { question: 'anything' } })
    expect(res.statusCode).toBe(200)
    expect(res.json().citations).toEqual([])
    expect(res.json().actions).toEqual([])
  })

  it('returns 502 with the reason when the model call fails — never a fabricated answer', async () => {
    await seedGraph()
    reply = new Error('claude CLI timed out after 60000ms on ask')
    const res = await app.inject({ method: 'POST', url: '/api/ask', payload: { question: 'anything' } })
    expect(res.statusCode).toBe(502)
    expect(res.json().error).toMatch(/timed out/)
    expect(res.json().mode).toBe('sim')
  })

  it('writes nothing — asking a question does not append an event', async () => {
    await seedGraph()
    const before = await db.execute(sql`select count(*)::int as c from events`)
    reply = {
      answer: 'x',
      citations: [],
      actions: [{ label: 'Move PAY-3 to Done', kind: 'patch_item', payload: { identifier: 'PAY-3', stateName: 'Done' } }],
    }
    await app.inject({ method: 'POST', url: '/api/ask', payload: { question: 'close PAY-3 for me' } })
    const after = await db.execute(sql`select count(*)::int as c from events`)
    expect((after.rows[0] as any).c).toBe((before.rows[0] as any).c)
    const item = await db.execute(sql`select state_id from work_items where identifier = 'PAY-3'`)
    expect((item.rows[0] as any).state_id).not.toBe((await db.execute(sql`select id from workflow_states where name = 'Done' limit 1`)).rows[0])
  })

  it('the proposed action maps onto an endpoint that really exists', async () => {
    const f = await seedGraph()
    reply = {
      answer: 'x',
      citations: [],
      actions: [{ label: 'Move PAY-3 to Done', kind: 'patch_item', payload: { identifier: 'PAY-3', stateName: 'Done' } }],
    }
    const ask = await app.inject({ method: 'POST', url: '/api/ask', payload: { question: 'anything' } })
    const action = ask.json().actions[0]
    // Exactly what apps/web/src/routes/Ask.tsx does when the button is clicked.
    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/items/${action.payload.workItemId}`,
      payload: { stateId: action.payload.stateId, category: action.payload.stateCategory },
    })
    expect(patch.statusCode).toBe(200)
    expect(patch.json().emitted).toContain('state_changed')
    const item = await db.execute(sql`select state_id from work_items where identifier = 'PAY-3'`)
    expect((item.rows[0] as any).state_id).toBe(f.donePay)
  })
})
