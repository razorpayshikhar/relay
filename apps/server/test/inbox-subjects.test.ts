import { describe, expect, it, beforeEach } from 'vitest'
import { sql } from 'drizzle-orm'
import { testDb, resetDb } from '@relay/db'
import { newId } from '@relay/shared'
import { buildApp } from '../src/app'
import { loadConfig } from '../src/config'
import { createAdapters } from '../src/adapters-factory'
import {
  alertTitleFromIncidentTitle,
  capPatch,
  fileTotals,
  loadAttentionDetail,
  loadInboxSubjects,
  patchNote,
  resolvePatch,
  summarizeFiles,
  type AttentionRow,
} from '../src/inbox/subjects'
import '@relay/core'

const TEST_URL = process.env.DATABASE_URL_TEST ?? 'postgres://relay:relay@localhost:5433/relay_test'
const db = testDb()
const config = loadConfig({ DATABASE_URL: TEST_URL })
const adapters = createAdapters(db, config)
const app = buildApp(config, { db, adapters, config })

beforeEach(async () => {
  await resetDb(db)
})

/* ------------------------------------------------------------------ pure ---- */

describe('file shaping', () => {
  it('reads the stored jsonb file entries, coercing missing numbers to 0', () => {
    expect(summarizeFiles([{ path: 'a.ts', additions: 3, deletions: 1, patch: '@@' }, { path: 'b.ts' }])).toEqual([
      { path: 'a.ts', additions: 3, deletions: 1, hasPatch: true },
      { path: 'b.ts', additions: 0, deletions: 0, hasPatch: false },
    ])
  })

  it('drops entries with no path, and tolerates a non-array', () => {
    expect(summarizeFiles([{ additions: 1 }, null, 'nope'])).toEqual([])
    expect(summarizeFiles(undefined)).toEqual([])
  })

  it('totals the diffstat', () => {
    expect(
      fileTotals([
        { path: 'a', additions: 3, deletions: 1, hasPatch: true },
        { path: 'b', additions: 10, deletions: 0, hasPatch: false },
      ]),
    ).toEqual({ files: 2, additions: 13, deletions: 1 })
  })

  it('caps a runaway patch and says it did', () => {
    expect(capPatch('abcdef', 10)).toEqual({ text: 'abcdef', truncated: false })
    expect(capPatch('abcdef', 3)).toEqual({ text: 'abc', truncated: true })
  })
})

describe('resolvePatch', () => {
  const prFiles = new Map([['src/a.ts', { path: 'src/a.ts', patch: 'from the pr' }]])

  it('prefers the patch recorded on the unit itself', () => {
    expect(resolvePatch({ path: 'src/a.ts', patch: 'from the unit' }, prFiles)).toEqual({
      patch: 'from the unit',
      patchSource: 'unit',
      truncated: false,
    })
  })

  it('falls back to the PR row’s copy of the same path', () => {
    expect(resolvePatch({ path: 'src/a.ts' }, prFiles)).toEqual({
      patch: 'from the pr',
      patchSource: 'pr',
      truncated: false,
    })
  })

  it('invents nothing when neither source has it', () => {
    expect(resolvePatch({ path: 'src/missing.ts' }, prFiles)).toEqual({
      patch: null,
      patchSource: null,
      truncated: false,
    })
  })

  it('caps a patch it does find', () => {
    const long = 'x'.repeat(30)
    expect(resolvePatch({ path: 'src/a.ts', patch: long }, prFiles, 10)).toEqual({
      patch: 'x'.repeat(10),
      patchSource: 'unit',
      truncated: true,
    })
  })
})

describe('patchNote — states the limit plainly, never fakes a diff', () => {
  it('is silent when every file has its hunks', () => {
    expect(patchNote('sim', { withPatch: 2, total: 2 })).toBeNull()
    expect(patchNote('real', { withPatch: 1, total: 1 })).toBeNull()
  })

  it('tells sim mode to use real mode for the actual patch', () => {
    const note = patchNote('sim', { withPatch: 0, total: 1 })
    expect(note).toContain('GITHUB_MODE=real')
    expect(note).toContain('No patch was recorded')
  })

  it('says something different in real mode, where the hunks were ingested', () => {
    const note = patchNote('real', { withPatch: 1, total: 3 })
    expect(note).toContain('2 of 3 patches were')
    expect(note).not.toContain('GITHUB_MODE=real')
  })

  it('explains an empty unit — the classifier named paths outside the changed set', () => {
    expect(patchNote('sim', { withPatch: 0, total: 0 })).toContain('no files for this unit')
  })
})

describe('alertTitleFromIncidentTitle', () => {
  it('strips the severity the incident pipeline prefixes', () => {
    expect(alertTitleFromIncidentTitle('[sev1] Checkout 5xx spike')).toBe('Checkout 5xx spike')
    expect(alertTitleFromIncidentTitle('Checkout 5xx spike')).toBe('Checkout 5xx spike')
  })
})

/* ------------------------------------------------------------------- sql ---- */

async function fixture() {
  const teamId = newId()
  const plt = newId()
  const stateId = newId()
  const pltState = newId()
  const userId = newId()
  const agentId = newId()
  await db.execute(sql`insert into users (id, handle, name, avatar_color, is_oncall) values (${userId}, 'ridham', 'Ridham', '#fff', true)`)
  await db.execute(sql`insert into teams (id, key, name, color, slack_channel, lead_user_id) values (${teamId}, 'PAY', 'Payments', '#fff', '#payments-eng', ${userId})`)
  await db.execute(sql`insert into teams (id, key, name, color, slack_channel) values (${plt}, 'PLT', 'Platform', '#fff', '#platform-eng')`)
  await db.execute(sql`insert into workflow_states (id, team_id, name, category, color, position) values (${stateId}, ${teamId}, 'Todo', 'unstarted', '#fff', 1)`)
  await db.execute(sql`insert into workflow_states (id, team_id, name, category, color, position) values (${pltState}, ${plt}, 'Triage', 'triage', '#fff', 0)`)
  await db.execute(sql`insert into agents (id, name, display_name, api_key_hash, avatar_color) values (${agentId}, 'claude-payments', 'claude-payments', 'sha256:x', '#7c5cff')`)
  return { teamId, plt, stateId, pltState, userId, agentId }
}

async function insertItem(
  f: Awaited<ReturnType<typeof fixture>>,
  o: { identifier: string; number: number; title: string; description?: string; teamId?: string; stateId?: string; delegate?: string },
) {
  const id = newId()
  await db.execute(sql`
    insert into work_items (id, team_id, number, identifier, title, description, state_id, delegate_agent_id,
      created_by_type, created_by_id)
    values (${id}, ${o.teamId ?? f.teamId}, ${o.number}, ${o.identifier}, ${o.title}, ${o.description ?? ''},
      ${o.stateId ?? f.stateId}, ${o.delegate ?? null}, 'human', 'ridham')
  `)
  return id
}

async function attention(o: {
  userId: string
  kind: string
  ref: unknown
  title: string
  context?: unknown
  id?: string
}): Promise<AttentionRow> {
  const id = o.id ?? newId()
  await db.execute(sql`
    insert into attention_items (id, user_id, kind, ref, title, context, status)
    values (${id}, ${o.userId}, ${o.kind}::attention_kind, ${JSON.stringify(o.ref)}::jsonb, ${o.title},
      ${JSON.stringify(o.context ?? {})}::jsonb, 'pending')
  `)
  const rows = await db.execute(sql`select * from attention_items where id = ${id}`)
  return rows.rows[0] as unknown as AttentionRow
}

const UNIT_PATCH = '@@ -8,7 +8,7 @@\n-  return provided === expected\n+  return timingSafeEqual(a, b)'

async function reviewUnitFixture(opts: { unitFiles: unknown[]; prFiles: unknown[] }) {
  const f = await fixture()
  const itemId = await insertItem(f, {
    identifier: 'PAY-5',
    number: 5,
    title: 'Capture validation lets a partial capture exceed the authorized amount',
    delegate: f.agentId,
  })
  const prId = newId()
  await db.execute(sql`
    insert into prs (id, repo, number, title, author_type, author_id, head_branch, base_branch, state,
      additions, deletions, files, url, body, opened_at)
    values (${prId}, 'razorpayshikhar/relay-agent-sandbox', 2, 'PAY-5: capture validation', 'agent', 'claude-code',
      'relay/PAY-5-capture', 'main', 'open', 12, 3, ${JSON.stringify(opts.prFiles)}::jsonb,
      'https://github.com/razorpayshikhar/relay-agent-sandbox/pull/2', '', now())
  `)
  const unitId = newId()
  const siblingId = newId()
  await db.execute(sql`
    insert into review_units (id, pr_id, work_item_id, name, files, risk, verdict, reasoning, findings, status)
    values (${unitId}, ${prId}, ${itemId}, 'payments', ${JSON.stringify(opts.unitFiles)}::jsonb, 'high',
      'needs_human', 'Touches the capture path.', ${JSON.stringify({ blocker: 'off-by-one' })}::jsonb, 'pending')
  `)
  await db.execute(sql`
    insert into review_units (id, pr_id, work_item_id, name, files, risk, verdict, reasoning, status)
    values (${siblingId}, ${prId}, ${itemId}, 'tests', ${JSON.stringify([{ path: 'test/capture.test.ts', additions: 39, deletions: 0 }])}::jsonb,
      'low', 'agent_review', 'matched policy bucket "tests"', 'pending')
  `)
  const row = await attention({
    id: unitId,
    userId: f.userId,
    kind: 'review_unit',
    ref: { reviewUnitId: unitId, prId },
    title: 'Review needed: payments',
    context: { risk: 'high', reasoning: 'Touches the capture path.', files: opts.unitFiles },
  })
  return { f, row, unitId, siblingId, prId, itemId }
}

describe('loadInboxSubjects — review_unit', () => {
  it('resolves the pull request, the issue and the sibling units the ref never carried', async () => {
    const { row, siblingId } = await reviewUnitFixture({
      unitFiles: [{ path: 'src/payments/capture.ts', additions: 12, deletions: 3, patch: UNIT_PATCH }],
      prFiles: [{ path: 'src/payments/capture.ts', additions: 12, deletions: 3, patch: UNIT_PATCH }],
    })
    const subject = (await loadInboxSubjects(db, [row])).get(row.id)
    if (subject?.kind !== 'review_unit') throw new Error('wrong kind')

    expect(subject.pr).toMatchObject({
      repo: 'razorpayshikhar/relay-agent-sandbox',
      number: 2,
      url: 'https://github.com/razorpayshikhar/relay-agent-sandbox/pull/2',
      headBranch: 'relay/PAY-5-capture',
      baseBranch: 'main',
      fileCount: 1,
    })
    expect(subject.issue?.identifier).toBe('PAY-5')
    expect(subject.unit).toMatchObject({ name: 'payments', risk: 'high', verdict: 'needs_human', hasFindings: true })
    expect(subject.files.map((f) => f.path)).toEqual(['src/payments/capture.ts'])
    expect(subject.totals).toEqual({ files: 1, additions: 12, deletions: 3 })
    expect(subject.siblings.map((s) => s.id)).toEqual([siblingId])
    expect(subject.siblings[0]).toMatchObject({ name: 'tests', verdict: 'agent_review', files: 1 })
  })

  it('falls back to the reducer-shaped context when the unit row is gone', async () => {
    const f = await fixture()
    const row = await attention({
      userId: f.userId,
      kind: 'review_unit',
      ref: { reviewUnitId: newId(), prId: newId() },
      title: 'Review needed: auth',
      context: { risk: 'high', reasoning: 'stale card', files: [{ path: 'x.ts', additions: 1, deletions: 0 }] },
    })
    const subject = (await loadInboxSubjects(db, [row])).get(row.id)
    if (subject?.kind !== 'review_unit') throw new Error('wrong kind')
    expect(subject.pr).toBeNull()
    expect(subject.unit.reasoning).toBe('stale card')
    expect(subject.files.map((f2) => f2.path)).toEqual(['x.ts'])
  })
})

describe('loadAttentionDetail — where the diff comes from', () => {
  it('serves the hunks recorded on the unit', async () => {
    const { row } = await reviewUnitFixture({
      unitFiles: [{ path: 'src/payments/capture.ts', additions: 12, deletions: 3, patch: UNIT_PATCH }],
      prFiles: [{ path: 'src/payments/capture.ts', additions: 12, deletions: 3, patch: 'pr copy' }],
    })
    const subject = (await loadInboxSubjects(db, [row])).get(row.id)!
    const detail = await loadAttentionDetail(db, row, subject, { githubMode: 'real' })
    expect(detail.files).toHaveLength(1)
    expect(detail.files![0].patch).toBe(UNIT_PATCH)
    expect(detail.files![0].patchSource).toBe('unit')
    expect(detail.patchNote).toBeNull()
    expect(detail.findings).toEqual({ blocker: 'off-by-one' })
  })

  it('falls back to the PR row when the unit stored the path but not the patch', async () => {
    const { row } = await reviewUnitFixture({
      unitFiles: [{ path: 'src/payments/capture.ts', additions: 12, deletions: 3 }],
      prFiles: [{ path: 'src/payments/capture.ts', additions: 12, deletions: 3, patch: 'pr copy' }],
    })
    const subject = (await loadInboxSubjects(db, [row])).get(row.id)!
    const detail = await loadAttentionDetail(db, row, subject, { githubMode: 'sim' })
    expect(detail.files![0].patch).toBe('pr copy')
    expect(detail.files![0].patchSource).toBe('pr')
  })

  it('says so plainly rather than inventing a diff when neither has one', async () => {
    const { row } = await reviewUnitFixture({
      unitFiles: [{ path: 'src/payments/capture.ts', additions: 12, deletions: 3 }],
      prFiles: [{ path: 'src/payments/capture.ts', additions: 12, deletions: 3 }],
    })
    const subject = (await loadInboxSubjects(db, [row])).get(row.id)!
    const detail = await loadAttentionDetail(db, row, subject, { githubMode: 'sim' })
    expect(detail.files![0].patch).toBeNull()
    expect(detail.patchNote).toContain('GITHUB_MODE=real')
  })

  it('offers the PR’s own files, with hunks, when the unit recorded none', async () => {
    const { row } = await reviewUnitFixture({
      unitFiles: [],
      prFiles: [
        { path: 'src/payments/capture.ts', additions: 12, deletions: 3, patch: UNIT_PATCH },
        { path: 'package-lock.json', additions: 1540, deletions: 0, patch: 'lock' },
      ],
    })
    const subject = (await loadInboxSubjects(db, [row])).get(row.id)!
    const detail = await loadAttentionDetail(db, row, subject, { githubMode: 'sim' })
    expect(detail.files).toEqual([])
    expect(detail.prFiles).toHaveLength(2)
    expect(detail.prFiles!.map((f) => (f as { patch?: string | null }).patch)).toEqual([UNIT_PATCH, 'lock'])
    expect(detail.prFiles!.map((f) => (f as { patchSource?: string | null }).patchSource)).toEqual(['pr', 'pr'])
    expect(detail.patchNote).toContain('no files for this unit')
  })

  it('keeps the PR list a summary when the unit has its own files (no 1500-line lockfile diff)', async () => {
    const { row } = await reviewUnitFixture({
      unitFiles: [{ path: 'src/payments/capture.ts', additions: 12, deletions: 3, patch: UNIT_PATCH }],
      prFiles: [
        { path: 'src/payments/capture.ts', additions: 12, deletions: 3, patch: UNIT_PATCH },
        { path: 'package-lock.json', additions: 1540, deletions: 0, patch: 'lock' },
      ],
    })
    const subject = (await loadInboxSubjects(db, [row])).get(row.id)!
    const detail = await loadAttentionDetail(db, row, subject, { githubMode: 'real' })
    expect(detail.prFiles).toHaveLength(2)
    for (const f of detail.prFiles!) expect('patch' in f).toBe(false)
    // The summary still says a patch exists, so the UI can say "open the PR".
    expect(detail.prFiles!.every((f) => f.hasPatch)).toBe(true)
  })
})

describe('loadInboxSubjects — the other kinds', () => {
  it('dependency_request shows both issues and the stated reason (the reducer files an empty context)', async () => {
    const f = await fixture()
    const source = await insertItem(f, { identifier: 'PAY-2', number: 2, title: 'UPI autopay renewal fails silently' })
    const dep = await insertItem(f, {
      identifier: 'PLT-4',
      number: 4,
      title: 'Document the v3 auth error contract',
      description: 'Raised by PAY-2 (UPI autopay renewal fails silently): the v3 error contract is not written down.',
      teamId: f.plt,
      stateId: f.pltState,
    })
    const row = await attention({
      userId: f.userId,
      kind: 'dependency_request',
      ref: { workItemId: dep, sourceItemId: source },
      title: 'Dependency: Document the v3 auth error contract',
      context: {},
    })
    const subject = (await loadInboxSubjects(db, [row])).get(row.id)
    if (subject?.kind !== 'dependency_request') throw new Error('wrong kind')
    expect(subject.issue?.identifier).toBe('PLT-4')
    expect(subject.issue?.teamKey).toBe('PLT')
    expect(subject.source?.identifier).toBe('PAY-2')
    expect(subject.reason).toContain('the v3 error contract is not written down')
  })

  it('handoff names the agent from the delegate, plus what it tried', async () => {
    const f = await fixture()
    const itemId = await insertItem(f, {
      identifier: 'PAY-7',
      number: 7,
      title: 'Rate limiter misconfigured',
      delegate: f.agentId,
    })
    const row = await attention({
      userId: f.userId,
      kind: 'handoff',
      ref: { workItemId: itemId, sessionId: newId() },
      title: 'Handed back: Rate limiter misconfigured',
      context: { attempted: ['Raised the bucket'], ruledOut: ['Clock skew'], hypothesis: 'Per-replica allowance' },
    })
    const subject = (await loadInboxSubjects(db, [row])).get(row.id)
    if (subject?.kind !== 'handoff') throw new Error('wrong kind')
    expect(subject.issue?.identifier).toBe('PAY-7')
    expect(subject.agent?.name).toBe('claude-payments')
    expect(subject.attempted).toEqual(['Raised the bucket'])
    expect(subject.ruledOut).toEqual(['Clock skew'])
    expect(subject.hypothesis).toBe('Per-replica allowance')
  })

  it('agent_blocker carries the issue and the reason it stopped', async () => {
    const f = await fixture()
    const itemId = await insertItem(f, { identifier: 'PAY-8', number: 8, title: 'Needs a credential' })
    const row = await attention({
      userId: f.userId,
      kind: 'agent_blocker',
      ref: { workItemId: itemId },
      title: 'Blocked: Needs a credential',
      context: { reason: 'No sandbox key for the PSP' },
    })
    const subject = (await loadInboxSubjects(db, [row])).get(row.id)
    if (subject?.kind !== 'agent_blocker') throw new Error('wrong kind')
    expect(subject.issue?.identifier).toBe('PAY-8')
    expect(subject.reason).toBe('No sandbox key for the PSP')
  })

  it('draft_confirm shows the drafted ticket, its team, the Slack thread and the duplicate', async () => {
    const f = await fixture()
    const similar = await insertItem(f, { identifier: 'PAY-9', number: 9, title: 'Webhook retries drop' })
    const draftId = newId()
    await db.execute(sql`
      insert into drafts (id, slack_channel, slack_thread_ts, proposed, similar_item_id, similarity, status)
      values (${draftId}, '#payments-eng', '1723.0001',
        ${JSON.stringify({ title: 'Retries give up too early', description: 'Merchants miss captures.', priority: 2, teamId: f.teamId })}::jsonb,
        ${similar}, 0.62, 'pending')
    `)
    const row = await attention({
      userId: f.userId,
      kind: 'draft_confirm',
      ref: { draftId },
      title: 'Draft: Retries give up too early',
      context: { title: 'Retries give up too early' },
    })
    const subject = (await loadInboxSubjects(db, [row])).get(row.id)
    if (subject?.kind !== 'draft_confirm') throw new Error('wrong kind')
    expect(subject.draft).toMatchObject({ title: 'Retries give up too early', description: 'Merchants miss captures.', priority: 2 })
    expect(subject.team).toEqual({ key: 'PAY', name: 'Payments' })
    expect(subject.slack).toEqual({ channel: '#payments-eng', threadTs: '1723.0001' })
    expect(subject.similar).toEqual({ identifier: 'PAY-9', title: 'Webhook retries drop', similarity: 0.62 })
  })

  it('incident_triage finds the alert that fired, which nothing links to the item', async () => {
    const { appendEvent } = await import('@relay/core')
    const f = await fixture()
    await appendEvent(db, {
      source: 'alert',
      type: 'alert.fired',
      actorType: 'system',
      payload: { service: 'pg-router', title: 'Checkout 5xx spike', threshold: '2%' },
    })
    const itemId = await insertItem(f, {
      identifier: 'PAY-10',
      number: 10,
      title: '[sev1] Checkout 5xx spike',
      description: 'Error rate tripled after the 14:02 deploy.',
    })
    const row = await attention({
      userId: f.userId,
      kind: 'incident_triage',
      ref: { workItemId: itemId },
      title: '[sev1] Checkout 5xx spike',
      context: {},
    })
    const subject = (await loadInboxSubjects(db, [row])).get(row.id)
    if (subject?.kind !== 'incident_triage') throw new Error('wrong kind')
    expect(subject.issue?.identifier).toBe('PAY-10')
    expect(subject.alert).toMatchObject({ service: 'pg-router', title: 'Checkout 5xx spike', threshold: '2%' })
  })

  it('resolves a whole mixed queue in one pass (no N+1 per card)', async () => {
    const f = await fixture()
    const itemId = await insertItem(f, { identifier: 'PAY-11', number: 11, title: 'x', delegate: f.agentId })
    const rows = [
      await attention({ userId: f.userId, kind: 'handoff', ref: { workItemId: itemId }, title: 'h', context: { attempted: [], ruledOut: [], hypothesis: 'y' } }),
      await attention({ userId: f.userId, kind: 'agent_blocker', ref: { workItemId: itemId }, title: 'b', context: { reason: 'r' } }),
    ]
    const subjects = await loadInboxSubjects(db, rows)
    expect([...subjects.values()].map((s) => s.kind)).toEqual(['agent_blocker', 'handoff'])
  })
})

describe('the detail beyond the diff', () => {
  it('reads the Slack thread a draft came from, through the same port the pipeline used', async () => {
    const f = await fixture()
    const draftId = newId()
    await db.execute(sql`
      insert into drafts (id, slack_channel, slack_thread_ts, proposed, status)
      values (${draftId}, '#payments-eng', '1723.0001', ${JSON.stringify({ title: 't', description: 'd', priority: 2, teamId: f.teamId })}::jsonb, 'pending')
    `)
    const row = await attention({ userId: f.userId, kind: 'draft_confirm', ref: { draftId }, title: 'Draft: t' })
    const subject = (await loadInboxSubjects(db, [row])).get(row.id)!
    const detail = await loadAttentionDetail(db, row, subject, {
      githubMode: 'sim',
      fetchThread: async (channel, ts) => [{ userId: 'U1', text: `read ${channel} ${ts}`, ts }],
    })
    expect(detail.thread).toEqual([{ userId: 'U1', text: 'read #payments-eng 1723.0001', ts: '1723.0001' }])
  })

  it('reports a thread it could not read instead of showing an empty panel', async () => {
    const f = await fixture()
    const draftId = newId()
    await db.execute(sql`
      insert into drafts (id, slack_channel, slack_thread_ts, proposed, status)
      values (${draftId}, '#payments-eng', '1723.0001', ${JSON.stringify({ title: 't', description: 'd', priority: 2, teamId: f.teamId })}::jsonb, 'pending')
    `)
    const row = await attention({ userId: f.userId, kind: 'draft_confirm', ref: { draftId }, title: 'Draft: t' })
    const subject = (await loadInboxSubjects(db, [row])).get(row.id)!
    const detail = await loadAttentionDetail(db, row, subject, {
      githubMode: 'sim',
      fetchThread: async () => {
        throw new Error('channel_not_found')
      },
    })
    expect(detail.thread).toBeUndefined()
    expect(detail.threadNote).toContain('channel_not_found')
  })

  it('shows what the agent actually did, from the activity record', async () => {
    const f = await fixture()
    const itemId = await insertItem(f, {
      identifier: 'PAY-12',
      number: 12,
      title: 'Rate limiter',
      description: 'The burst bucket is sized for steady state.',
      delegate: f.agentId,
    })
    for (const [kind, body] of [
      ['progress', { note: 'Read the ticket', pct: 20 }],
      ['handoff', { hypothesis: 'Per-replica allowance' }],
      ['commented', { note: 'not in the trail' }],
    ] as const) {
      await db.execute(sql`
        insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body)
        values (${newId()}, ${itemId}, ${newId()}, ${kind}, 'agent', 'claude-payments', ${JSON.stringify(body)}::jsonb)
      `)
    }
    const row = await attention({
      userId: f.userId,
      kind: 'handoff',
      ref: { workItemId: itemId },
      title: 'Handed back',
      context: { attempted: [], ruledOut: [], hypothesis: 'Per-replica allowance' },
    })
    const subject = (await loadInboxSubjects(db, [row])).get(row.id)!
    const detail = await loadAttentionDetail(db, row, subject, { githubMode: 'sim' })
    expect(detail.description).toBe('The burst bucket is sized for steady state.')
    expect(detail.trail?.map((t) => t.kind)).toEqual(['progress', 'handoff'])
    expect(detail.trail?.[0]).toMatchObject({ actorId: 'claude-payments', note: 'Read the ticket', pct: 20 })
    expect(detail.trail?.[1].note).toBe('Per-replica allowance')
  })
})

/* ----------------------------------------------------------------- routes ---- */

describe('GET /api/inbox — every card carries its subject', () => {
  it('attaches the resolved subject to each ranked decision', async () => {
    await reviewUnitFixture({
      unitFiles: [{ path: 'src/payments/capture.ts', additions: 12, deletions: 3, patch: UNIT_PATCH }],
      prFiles: [{ path: 'src/payments/capture.ts', additions: 12, deletions: 3, patch: UNIT_PATCH }],
    })
    const res = await app.inject({ method: 'GET', url: '/api/inbox', headers: { 'x-relay-user': 'ridham' } })
    expect(res.statusCode).toBe(200)
    const [card] = res.json().items
    expect(card.subject.kind).toBe('review_unit')
    expect(card.subject.issue.identifier).toBe('PAY-5')
    expect(card.subject.pr.url).toBe('https://github.com/razorpayshikhar/relay-agent-sandbox/pull/2')
    // The collapsed card must be readable without a second request.
    expect(card.subject.files[0].path).toBe('src/payments/capture.ts')
  })
})

describe('GET /api/attention/:id — the expand', () => {
  it('returns the item, its subject and the hunks', async () => {
    const { row } = await reviewUnitFixture({
      unitFiles: [{ path: 'src/payments/capture.ts', additions: 12, deletions: 3, patch: UNIT_PATCH }],
      prFiles: [{ path: 'src/payments/capture.ts', additions: 12, deletions: 3, patch: UNIT_PATCH }],
    })
    const res = await app.inject({ method: 'GET', url: `/api/attention/${row.id}` })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.item.id).toBe(row.id)
    expect(body.subject.kind).toBe('review_unit')
    expect(body.detail.files[0].patch).toBe(UNIT_PATCH)
  })

  it('404s on an unknown id, and does not 500 on a non-uuid one', async () => {
    expect((await app.inject({ method: 'GET', url: `/api/attention/${newId()}` })).statusCode).toBe(404)
    expect((await app.inject({ method: 'GET', url: '/api/attention/not-a-uuid' })).statusCode).toBe(404)
  })

  it('reads only — expanding a decision appends no event', async () => {
    const { row } = await reviewUnitFixture({ unitFiles: [], prFiles: [] })
    const before = await db.execute(sql`select count(*)::int as n from events`)
    await app.inject({ method: 'GET', url: `/api/attention/${row.id}` })
    const after = await db.execute(sql`select count(*)::int as n from events`)
    expect((after.rows[0] as any).n).toBe((before.rows[0] as any).n)
  })
})

describe('the approve pipeline is untouched', () => {
  it('POST /api/review-units/:id/approve still emits ui.review_unit.approved with the attention item', async () => {
    const { row, unitId } = await reviewUnitFixture({
      unitFiles: [{ path: 'src/payments/capture.ts', additions: 12, deletions: 3, patch: UNIT_PATCH }],
      prFiles: [{ path: 'src/payments/capture.ts', additions: 12, deletions: 3, patch: UNIT_PATCH }],
    })
    const res = await app.inject({
      method: 'POST',
      url: `/api/review-units/${unitId}/approve`,
      payload: { attentionItemId: row.id },
      headers: { 'x-relay-user': 'ridham' },
    })
    expect(res.statusCode).toBe(200)
    const ev = await db.execute(sql`select type, payload, actor_id from events where type = 'ui.review_unit.approved'`)
    expect(ev.rows).toHaveLength(1)
    expect((ev.rows[0] as any).payload).toEqual({ reviewUnitId: unitId, attentionItemId: row.id })
    expect((ev.rows[0] as any).actor_id).toBe('ridham')
    const unit = await db.execute(sql`select status from review_units where id = ${unitId}`)
    expect((unit.rows[0] as any).status).toBe('approved')
  })
})
