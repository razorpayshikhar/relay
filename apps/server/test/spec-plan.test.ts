import { describe, expect, it, beforeEach } from 'vitest'
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { testDb, resetDb } from '@relay/db'
import { newId, specPlanOutputSchema } from '@relay/shared'
import { rebuildDerived } from '@relay/core'
import type { CodingAgentPort, CodingAgentResult, PRFile } from '@relay/adapters'
import { createSimGit, createSimPullRequests, createFixtureLLM } from '@relay/adapters'
import { loadConfig, type RelayConfig } from '../src/config'
import { createAdapters } from '../src/adapters-factory'
import { ingestSpec, deriveTitle, htmlToText, parseAidocsRef, hashSpec, SpecIngestError } from '../src/spec-plan/ingest'
import {
  assembleTicketBody,
  flattenPlan,
  normalizeEdges,
  resolveExcerpt,
  splitSections,
} from '../src/spec-plan/context'
import { buildProposal, dedupeKeys, proposePlan } from '../src/spec-plan/plan'
import { acceptPlan, pruneOrphans } from '../src/spec-plan/accept'
import { loadPlanGraph, startPlanRun, cancelPlanRun, PlanRunError } from '../src/spec-plan/orchestrator'
import { rollUpFrom } from '../src/spec-plan/rollup'
import '@relay/core'

/**
 * Spec → plan → tickets → a story run, against a real Postgres.
 *
 * The LLM boundary is the deterministic fixture adapter (the demo's own
 * default), and the coding-agent boundary is a controllable fake — so no
 * `claude` process is spawned and no network call is made, but every event,
 * reducer and scheduling decision is the real one.
 */

const TEST_URL = process.env.DATABASE_URL_TEST ?? 'postgres://relay:relay@localhost:5433/relay_test'
const SANDBOX = 'razorpayshikhar/relay-agent-sandbox'
const SPEC_PATH = 'fixtures/specs/idempotent-refunds.md'
const REPO_ROOT = new URL('../../..', import.meta.url).pathname
const db = testDb()

const TEAMS = [
  { key: 'CHK', name: 'Checkout' },
  { key: 'PAY', name: 'Payments' },
  { key: 'PLT', name: 'Platform' },
]

function cfg(env: Record<string, string | undefined> = {}): RelayConfig {
  return loadConfig({
    DATABASE_URL: TEST_URL,
    RELAY_SANDBOX_REPO: SANDBOX,
    RELAY_SANDBOX_DIR: '/tmp/relay-sandbox',
    RELAY_HOME: REPO_ROOT,
    RELAY_AGENT_SIM_STEP_MS: '0',
    ...env,
  })
}

interface Seeded {
  teams: Record<string, string>
  states: Record<string, { todo: string; started: string; done: string }>
  userId: string
  agentId: string
}

beforeEach(async () => {
  await resetDb(db)
  process.env.RELAY_AGENT_SIM_STEP_MS = '0'
})

async function seed(): Promise<Seeded> {
  const userId = newId()
  const agentId = newId()
  await db.execute(sql`insert into users (id, handle, name, avatar_color) values (${userId}, 'ridham', 'Ridham', '#fff')`)
  await db.execute(sql`
    insert into agents (id, name, display_name, api_key_hash, avatar_color, scopes, status)
    values (${agentId}, 'claude-code', 'Claude Code',
      ${'sha256:' + createHash('sha256').update('rk_agent_dev_claude_code').digest('hex')},
      '#d97757', ${JSON.stringify({ teams: ['PAY'], repos: [SANDBOX], tools: ['*'] })}::jsonb, 'active')
  `)
  const teams: Record<string, string> = {}
  const states: Seeded['states'] = {}
  for (const t of TEAMS) {
    const teamId = newId()
    teams[t.key] = teamId
    await db.execute(sql`
      insert into teams (id, key, name, color, slack_channel, lead_user_id)
      values (${teamId}, ${t.key}, ${t.name}, '#fff', ${`#${t.name.toLowerCase()}-eng`}, ${userId})
    `)
    const todo = newId()
    const started = newId()
    const done = newId()
    await db.execute(sql`
      insert into workflow_states (id, team_id, name, category, color, position) values
        (${newId()}, ${teamId}, 'Triage', 'triage', '#fff', 0),
        (${todo}, ${teamId}, 'Todo', 'unstarted', '#fff', 1),
        (${started}, ${teamId}, 'In Progress', 'started', '#fff', 2),
        (${done}, ${teamId}, 'Done', 'completed', '#fff', 3)
    `)
    states[t.key] = { todo, started, done }
  }
  return { teams, states, userId, agentId }
}

async function ingest() {
  return ingestSpec({ kind: 'file', ref: SPEC_PATH }, { cwd: REPO_ROOT })
}

const agentIdentity = (id: string) => ({ id, name: 'claude-code', scopes: { teams: ['PAY'], repos: [SANDBOX], tools: ['*'] } })

/* ------------------------------------------------------------------ ingest -- */

describe('spec ingestion', () => {
  it('reads the bundled example spec from a file and derives its title', async () => {
    const spec = await ingest()
    expect(spec.kind).toBe('file')
    expect(spec.title).toBe('Idempotent refunds for the payments gateway')
    expect(spec.text).toContain('idempotency_keys')
    expect(spec.hash).toHaveLength(64)
  })

  it('hashes the same document identically from a file and from a paste', async () => {
    const spec = await ingest()
    const pasted = await ingestSpec({ kind: 'paste', text: `${spec.text}\n\n` })
    expect(pasted.hash).toBe(spec.hash)
    expect(hashSpec(`# A\r\n\r\nbody  \n`)).toBe(hashSpec('# A\n\nbody'))
  })

  it('refuses an empty spec and an unreadable file with a coded error', async () => {
    await expect(ingestSpec({ kind: 'paste', text: '   ' })).rejects.toThrow(SpecIngestError)
    await expect(ingestSpec({ kind: 'file', ref: '/nope/nothing.md' })).rejects.toMatchObject({ code: 'unreadable' })
    await expect(ingestSpec({ kind: 'file' })).rejects.toMatchObject({ code: 'bad_ref' })
  })

  it('pulls an aidocs document through the CLI rather than fetching the URL', async () => {
    const calls: { cmd: string; args: string[] }[] = []
    const spec = await ingestSpec(
      { kind: 'aidocs', ref: 'https://aidocs.dev.razorpay.in/documents/doc_abc123?x=1' },
      {
        exec: async (cmd, args) => {
          calls.push({ cmd, args })
          return { stdout: '<h1>Refund idempotency</h1><p>Keys live in a table.</p>', stderr: '', code: 0 }
        },
      },
    )
    expect(calls).toEqual([{ cmd: 'aidocs', args: ['docs', 'pull', 'doc_abc123'] }])
    expect(spec.title).toBe('Refund idempotency')
    expect(spec.text).toContain('Keys live in a table.')
    expect(spec.text).not.toContain('<h1>')
  })

  it('reports an aidocs failure with the CLI stderr rather than half-working', async () => {
    await expect(
      ingestSpec({ kind: 'aidocs', ref: 'doc_x' }, { exec: async () => ({ stdout: '', stderr: 'not found', code: 1 }) }),
    ).rejects.toMatchObject({ code: 'aidocs_failed' })
    await expect(ingestSpec({ kind: 'aidocs', ref: 'https://example.com/page' })).rejects.toMatchObject({
      code: 'bad_ref',
    })
  })

  it('parses a doc id out of every shape a human might paste', () => {
    expect(parseAidocsRef('doc_abc')).toBe('doc_abc')
    expect(parseAidocsRef('https://aidocs.example/d/doc_abc/view')).toBe('doc_abc')
    expect(parseAidocsRef('a doc_abc somewhere')).toBeNull()
    expect(htmlToText('<ul><li>one</li><li>two</li></ul>')).toBe('- one\n- two')
    expect(deriveTitle('no heading here\nmore', '')).toBe('no heading here')
  })
})

/* ------------------------------------------------------------ zod + shape -- */

describe('the plan schema', () => {
  it('accepts a minimal tree and fills every optional field', () => {
    const parsed = specPlanOutputSchema.parse({ epic: { key: 'e', title: 'E' } })
    expect(parsed.epic.stories).toEqual([])
    expect(parsed.epic.acceptanceCriteria).toEqual([])
    expect(parsed.epic.blocks).toEqual([])
    expect(parsed.notes).toEqual([])
  })

  it('rejects a node with no key or no title — edges reference keys', () => {
    expect(() => specPlanOutputSchema.parse({ epic: { key: '', title: 'E' } })).toThrow()
    expect(() => specPlanOutputSchema.parse({ epic: { key: 'e', title: '' } })).toThrow()
    expect(() => specPlanOutputSchema.parse({ epic: { title: 'E' } })).toThrow()
  })

  it('rejects an estimate outside the allowed scale', () => {
    const withEstimate = (estimate: unknown) => ({
      epic: { key: 'e', title: 'E', stories: [{ key: 's', title: 'S', tasks: [{ key: 't', title: 'T', estimate }] }] },
    })
    expect(() => specPlanOutputSchema.parse(withEstimate(4))).toThrow()
    expect(specPlanOutputSchema.parse(withEstimate(5)).epic.stories[0]!.tasks[0]!.estimate).toBe(5)
  })

  it('validates the bundled fixture, so the demo path cannot drift from the schema', async () => {
    const spec = await ingest()
    const raw = await createFixtureLLM().decomposeSpec({ title: spec.title, text: spec.text, teams: TEAMS })
    expect(() => specPlanOutputSchema.parse(raw)).not.toThrow()
    expect(raw.epic.key).toBe('idempotent-refunds')
  })

  it('validates the default fallback fixture too', async () => {
    const raw = await createFixtureLLM().decomposeSpec({
      title: 'A document nobody recorded',
      text: 'Some spec text that no fixture was ever recorded for.',
      teams: TEAMS,
    })
    expect(() => specPlanOutputSchema.parse(raw)).not.toThrow()
    // Honest, not confident: the fallback says so and quotes nothing.
    expect(raw.notes.join(' ')).toMatch(/fallback, not a decomposition/)
    expect(flattenPlan(raw).every((n) => n.specExcerpt === '')).toBe(true)
  })
})

describe('key deduplication', () => {
  it('makes duplicate keys unique and rewrites the edges that referenced them', () => {
    const plan = specPlanOutputSchema.parse({
      epic: {
        key: 'e',
        title: 'E',
        stories: [
          {
            key: 's',
            title: 'S',
            tasks: [
              { key: 'dup', title: 'First' },
              { key: 'dup', title: 'Second', blockedBy: ['dup'] },
            ],
          },
        ],
      },
    })
    const fixed = dedupeKeys(plan)
    const tasks = fixed.epic.stories[0]!.tasks
    expect(tasks.map((t) => t.key)).toEqual(['dup', 'dup-2'])
    // The edge now points at the first claimant, which is a real node.
    expect(tasks[1]!.blockedBy).toEqual(['dup'])
  })

  it('invents a slug for a node whose key is unusable', () => {
    const plan = specPlanOutputSchema.parse({
      epic: { key: '!!!', title: 'E', stories: [{ key: '???', title: 'S', tasks: [] }] },
    })
    const fixed = dedupeKeys(plan)
    expect(fixed.epic.key).toBe('epic')
    expect(fixed.epic.stories[0]!.key).toBe('story-1')
  })
})

/* ------------------------------------------------------------ the excerpt -- */

describe('excerpt verification — the model is not trusted to quote', () => {
  const spec = [
    '# Title',
    '',
    'Preamble line.',
    '',
    '## The idempotency store',
    '',
    'Keys live in a new table, not in Redis, because a cache eviction would let a duplicate through.',
    '',
    '## Rollout',
    '',
    'Behind a per-merchant flag, off by default.',
  ].join('\n')

  it('splits a document into heading-delimited sections', () => {
    const sections = splitSections(spec)
    expect(sections.map((s) => s.title)).toEqual(['Title', 'The idempotency store', 'Rollout'])
    expect(sections[1]!.body).toContain('not in Redis')
    expect(sections[1]!.depth).toBe(2)
  })

  it('marks a genuine verbatim quote as quoted, whitespace differences and all', () => {
    const r = resolveExcerpt(spec, 'Keys live in a new table,   not in Redis,\nbecause a cache eviction would let a duplicate through.', 'The idempotency store')
    expect(r.provenance).toBe('quoted')
  })

  it('repairs a paraphrase from the named section instead of presenting it as a quote', () => {
    const r = resolveExcerpt(spec, 'The spec says keys should be durable and stored in Postgres somewhere.', 'The idempotency store')
    expect(r.provenance).toBe('repaired')
    expect(r.text).toContain('not in Redis')
  })

  it('carries no excerpt at all when neither the quote nor the section exists', () => {
    const r = resolveExcerpt(spec, 'Something the spec never said about caching layers.', 'A Section That Is Not There')
    expect(r.provenance).toBe('missing')
    expect(r.text).toBe('')
  })

  it('treats a too-short quote as unverifiable rather than trivially matching', () => {
    expect(resolveExcerpt(spec, 'Redis', '').provenance).toBe('missing')
  })

  it('clips a long excerpt at a sentence boundary and marks the cut', () => {
    const long = `## S\n\n${'One sentence here. '.repeat(60)}`
    const r = resolveExcerpt(long, 'nope nope nope nope nope nope', 'S', { maxChars: 120 })
    expect(r.text.endsWith('[…]')).toBe(true)
    expect(r.text.length).toBeLessThan(200)
  })
})

describe('the ticket body — actionable by an agent that never saw the spec', () => {
  const spec = { id: 'spec-1', title: 'Idempotent refunds', kind: 'file', ref: 'fixtures/specs/x.md' }

  it('carries criteria, the quoted excerpt, the files, the edges and the source link', () => {
    const body = assembleTicketBody({
      type: 'task',
      title: 'Add the idempotency_keys table',
      summary: 'The table the feature rests on.',
      acceptanceCriteria: ['A migration creates the table', '- state is constrained'],
      excerpt: { text: 'Keys live in a new table.', provenance: 'quoted', sectionTitle: 'The store' },
      files: ['migrations/', 'src/idempotency/'],
      spec,
      parentTitle: 'The idempotency key store',
      blockedBy: ['PAY-4'],
      blocks: ['PAY-6', 'PAY-7'],
    })
    expect(body).toContain('The table the feature rests on.')
    expect(body).toContain('**Part of** The idempotency key store')
    expect(body).toContain('**Acceptance criteria**')
    expect(body).toContain('- [ ] A migration creates the table')
    // A leading bullet in the model's criterion must not double up.
    expect(body).toContain('- [ ] state is constrained')
    expect(body).not.toContain('- [ ] - state')
    expect(body).toContain('**Blocked by** PAY-4')
    expect(body).toContain('**Blocks** PAY-6, PAY-7')
    expect(body).toContain('**Likely to touch** `migrations/`, `src/idempotency/`')
    expect(body).toContain('**From the spec — The store**')
    expect(body).toContain('> Keys live in a new table.')
    expect(body).toContain('**Source** Idempotent refunds — `fixtures/specs/x.md`')
  })

  it('labels a repaired excerpt as section text rather than as a quote', () => {
    const body = assembleTicketBody({
      type: 'task',
      title: 'T',
      summary: '',
      acceptanceCriteria: [],
      excerpt: { text: 'Section body.', provenance: 'repaired', sectionTitle: 'Rollout' },
      files: [],
      spec,
    })
    expect(body).toContain('the quoted passage could not be verified')
  })

  it('says plainly when no passage could be matched, instead of implying one', () => {
    const body = assembleTicketBody({
      type: 'task',
      title: 'T',
      summary: '',
      acceptanceCriteria: [],
      excerpt: { text: '', provenance: 'missing', sectionTitle: '' },
      files: [],
      spec,
    })
    expect(body).toContain('no passage in "Idempotent refunds" could be matched')
    expect(body).toContain('Read the source before starting')
  })

  it('uses only markdown Relay actually renders — no headings, no links', () => {
    const body = assembleTicketBody({
      type: 'story',
      title: 'S',
      summary: 'Summary.',
      acceptanceCriteria: ['One'],
      excerpt: { text: 'Quote.', provenance: 'quoted', sectionTitle: 'S' },
      files: ['a.ts'],
      spec,
      childTitles: ['Task one', 'Task two'],
    })
    expect(body).not.toMatch(/^#/m)
    expect(body).not.toMatch(/\[[^\]]+\]\([^)]+\)/)
    expect(body).toContain('**Breaks down into**')
    expect(body).toContain('- Task one')
  })
})

describe('edge normalisation', () => {
  it('collapses both directions into one canonical edge and drops the impossible ones', () => {
    const nodes = flattenPlan(
      specPlanOutputSchema.parse({
        epic: {
          key: 'e',
          title: 'E',
          stories: [
            {
              key: 's',
              title: 'S',
              tasks: [
                { key: 'a', title: 'A', blocks: ['b'] },
                { key: 'b', title: 'B', blockedBy: ['a', 'ghost'] },
                { key: 'c', title: 'C', blockedBy: ['c'] },
              ],
            },
          ],
        },
      }),
    )
    const { edges, dropped } = normalizeEdges(nodes)
    expect(edges).toEqual([{ fromKey: 'a', toKey: 'b' }])
    expect(dropped).toEqual(['b blocked by ghost', 'c blocked by c'])
  })
})

/* ------------------------------------------------------- propose + accept -- */

describe('proposing a plan', () => {
  it('stores the document once, proposes a reviewable tree, and creates nothing', async () => {
    const s = await seed()
    const config = cfg()
    const spec = await ingest()
    const result = await proposePlan(db, createAdapters(db, config), spec, {
      actorId: 'ridham',
      teamId: s.teams.PAY!,
      teams: TEAMS,
    })

    expect(result.proposal.counts).toEqual({ epics: 1, stories: 3, tasks: 10, edges: 8 })
    expect(result.proposal.cycle).toBeNull()
    // Every excerpt in the bundled fixture is a real quote from the document.
    expect(result.proposal.excerpts).toEqual({ quoted: 14, repaired: 0, missing: 0 })
    // Four independent tasks first, then the dependents, in five waves.
    expect(result.proposal.layers).toHaveLength(5)
    expect(result.proposal.layers[0]).toEqual([
      'store-migration',
      'canonical-request-hash',
      'key-validation',
      'runbook-section',
    ])

    // The document is stored once, in full, and nothing is in the work graph.
    const docs = await db.execute(sql`select id, title, hash, length(text) as chars from source_documents`)
    expect(docs.rows).toHaveLength(1)
    expect(Number((docs.rows[0] as { chars: number }).chars)).toBeGreaterThan(4000)
    const items = await db.execute(sql`select count(*)::int as n from work_items`)
    expect((items.rows[0] as { n: number }).n).toBe(0)

    const plans = await db.execute(sql`select status, counts from spec_plans`)
    expect(plans.rows).toHaveLength(1)
    expect((plans.rows[0] as { status: string }).status).toBe('proposed')
  })

  it('reuses the stored document when the same spec is imported twice', async () => {
    const s = await seed()
    const config = cfg()
    const adapters = createAdapters(db, config)
    const spec = await ingest()
    const opts = { actorId: 'ridham', teamId: s.teams.PAY!, teams: TEAMS }
    const first = await proposePlan(db, adapters, spec, opts)
    const second = await proposePlan(db, adapters, spec, opts)

    expect(second.specId).toBe(first.specId)
    expect(second.reusedSpec).toBe(true)
    expect(second.planId).not.toBe(first.planId)
    const docs = await db.execute(sql`select count(*)::int as n from source_documents`)
    expect((docs.rows[0] as { n: number }).n).toBe(1)
  })

  it('surfaces a cycle in the proposal rather than at Run time', async () => {
    const proposal = buildProposal(
      {
        epic: {
          key: 'e',
          title: 'E',
          stories: [
            {
              key: 's',
              title: 'S',
              tasks: [
                { key: 'a', title: 'A', blockedBy: ['b'] },
                { key: 'b', title: 'B', blockedBy: ['a'] },
              ],
            },
          ],
        },
      },
      { text: '' },
      TEAMS,
    )
    expect(proposal.cycle).not.toBeNull()
    expect(proposal.cycle!.join(' ')).toMatch(/A|B/)
    expect(proposal.layers).toEqual([])
  })

  it('replaces an invented team key with the epic\'s rather than failing the insert', () => {
    const proposal = buildProposal(
      {
        epic: {
          key: 'e',
          title: 'E',
          teamKey: 'PAY',
          stories: [{ key: 's', title: 'S', teamKey: 'NOPE', tasks: [{ key: 't', title: 'T', teamKey: 'PLT' }] }],
        },
      },
      { text: '' },
      TEAMS,
    )
    const byKey = new Map(proposal.nodes.map((n) => [n.key, n]))
    expect(byKey.get('s')!.teamKey).toBe('PAY')
    expect(byKey.get('t')!.teamKey).toBe('PLT')
  })
})

async function proposeAndAccept(s: Seeded, over: Partial<{ assignee: string }> = {}) {
  const config = cfg()
  const spec = await ingest()
  const proposed = await proposePlan(db, createAdapters(db, config), spec, {
    actorId: 'ridham',
    teamId: s.teams.PAY!,
    teams: TEAMS,
  })
  const accepted = await acceptPlan(
    db,
    {
      planId: proposed.planId,
      proposal: proposed.proposal,
      spec: { id: proposed.specId, title: spec.title, kind: spec.kind, ref: spec.ref, text: spec.text },
    },
    { actorId: 'ridham', defaultTeamId: s.teams.PAY!, assigneeUserId: over.assignee ?? s.userId },
  )
  return { proposed, accepted, spec, config }
}

describe('accepting a plan', () => {
  it('creates the whole tree in ONE event, with parents, types and identifiers', async () => {
    const s = await seed()
    const { accepted } = await proposeAndAccept(s)

    expect(accepted.created).toHaveLength(14)
    expect(accepted.edges).toBe(8)
    expect(accepted.skippedKeys).toEqual([])

    const rows = await db.execute(sql`
      select w.identifier, w.type::text as type, w.parent_id, w.title, t.key as team_key, ws.category::text as category
      from work_items w join teams t on t.id = w.team_id join workflow_states ws on ws.id = w.state_id
      order by w.sort_order asc
    `)
    const items = rows.rows as never as { identifier: string; type: string; parent_id: string | null; team_key: string; category: string }[]
    expect(items.filter((i) => i.type === 'epic')).toHaveLength(1)
    expect(items.filter((i) => i.type === 'story')).toHaveLength(3)
    expect(items.filter((i) => i.type === 'task')).toHaveLength(10)
    // The epic has no parent; everything else does.
    expect(items.filter((i) => i.parent_id === null)).toHaveLength(1)
    // Accepted work lands in Todo, not buried in Triage.
    expect(new Set(items.map((i) => i.category))).toEqual(new Set(['unstarted']))
    // The runbook task went to Platform, as the plan asked.
    expect(items.find((i) => i.team_key === 'PLT')).toBeTruthy()

    // Exactly one event created all fourteen — all-or-nothing.
    const events = await db.execute(sql`select type from events order by seq asc`)
    const types = (events.rows as { type: string }[]).map((e) => e.type)
    expect(types.filter((t) => t === 'spec.plan.accepted')).toHaveLength(1)
    expect(types).toEqual(['spec.ingested', 'spec.plan.proposed', 'spec.plan.accepted'])
  })

  it('gives every task its context: criteria, a verbatim excerpt, files and the source', async () => {
    const s = await seed()
    await proposeAndAccept(s)
    const rows = await db.execute(sql`
      select identifier, title, description, source from work_items where type = 'task' order by sort_order asc
    `)
    const tasks = rows.rows as never as { identifier: string; title: string; description: string; source: Record<string, unknown> }[]
    expect(tasks).toHaveLength(10)

    for (const task of tasks) {
      expect(task.description).toContain('**Acceptance criteria**')
      expect(task.description).toContain('- [ ] ')
      expect(task.description).toContain('**From the spec')
      expect(task.description).toContain('**Source** Idempotent refunds for the payments gateway')
      expect(task.description).toContain('**Part of**')
      // The pointer back to the document, not a copy of it.
      expect(task.source.kind).toBe('spec')
      expect(task.source.specId).toBeTruthy()
      expect(task.source.excerpt).toBe('quoted')
      expect(task.source.nodeKey).toBeTruthy()
    }

    // The excerpt on a specific task really is that task's passage.
    const migration = tasks.find((t) => t.title.includes('idempotency_keys table'))!
    expect(migration.description).toContain('> idempotency_keys')
    expect(migration.description).toContain('**Likely to touch** `migrations/`')

    // Forty tickets do not each carry the whole document.
    const doc = await db.execute(sql`select length(text) as chars from source_documents`)
    const docChars = Number((doc.rows[0] as { chars: number }).chars)
    for (const task of tasks) expect(task.description.length).toBeLessThan(docChars)
  })

  it('writes the identifiers of the real blockers into the dependent\'s description', async () => {
    const s = await seed()
    await proposeAndAccept(s)
    const rows = await db.execute(sql`
      select identifier, description from work_items where title like 'Branch the refund handler%'
    `)
    const handler = rows.rows[0] as { identifier: string; description: string }
    expect(handler.description).toMatch(/\*\*Blocked by\*\* PAY-\d+, PAY-\d+/)
    expect(handler.description).toMatch(/\*\*Blocks\*\* PAY-\d+/)
  })

  it('creates blocks/blocked_by links in both directions', async () => {
    const s = await seed()
    await proposeAndAccept(s)
    const rows = await db.execute(sql`select kind::text as kind, count(*)::int as n from links group by kind`)
    const byKind = Object.fromEntries((rows.rows as never as { kind: string; n: number }[]).map((r) => [r.kind, r.n]))
    expect(byKind.blocks).toBe(8)
    expect(byKind.blocked_by).toBe(8)
  })

  it('re-resolves excerpts against the STORED document, so an edited quote cannot fake provenance', async () => {
    const s = await seed()
    const config = cfg()
    const spec = await ingest()
    const proposed = await proposePlan(db, createAdapters(db, config), spec, {
      actorId: 'ridham',
      teamId: s.teams.PAY!,
      teams: TEAMS,
    })
    // Tamper: claim a quote the document never contained.
    const tampered = structuredClone(proposed.proposal)
    const task = tampered.nodes.find((n) => n.type === 'task')!
    task.specExcerpt = 'The spec mandates that all refunds be approved by the CFO in person.'
    task.sectionTitle = 'Nowhere'

    await acceptPlan(
      db,
      {
        planId: proposed.planId,
        proposal: tampered,
        spec: { id: proposed.specId, title: spec.title, kind: spec.kind, ref: spec.ref, text: spec.text },
      },
      { actorId: 'ridham', defaultTeamId: s.teams.PAY! },
    )
    const rows = await db.execute(sql`select description, source from work_items where source->>'nodeKey' = ${task.key}`)
    const created = rows.rows[0] as { description: string; source: Record<string, unknown> }
    expect(created.source.excerpt).toBe('missing')
    expect(created.description).not.toContain('CFO')
    expect(created.description).toContain('could be matched to this item')
  })

  it('drops a node whose parent was removed in review, and its children with it', async () => {
    const s = await seed()
    const config = cfg()
    const spec = await ingest()
    const proposed = await proposePlan(db, createAdapters(db, config), spec, {
      actorId: 'ridham',
      teamId: s.teams.PAY!,
      teams: TEAMS,
    })
    const pruned = structuredClone(proposed.proposal)
    pruned.nodes = pruned.nodes.filter((n) => n.key !== 'observability')
    const accepted = await acceptPlan(
      db,
      {
        planId: proposed.planId,
        proposal: pruned,
        spec: { id: proposed.specId, title: spec.title, kind: spec.kind, ref: spec.ref, text: spec.text },
      },
      { actorId: 'ridham', defaultTeamId: s.teams.PAY! },
    )
    // The story and its three tasks are gone; nothing orphaned was created.
    expect(accepted.created).toHaveLength(10)
    expect(accepted.skippedKeys).toEqual(['counters', 'conflict-alert', 'runbook-section'])
    const rows = await db.execute(sql`select count(*)::int as n from work_items where parent_id is null`)
    expect((rows.rows[0] as { n: number }).n).toBe(1)
  })

  it('prunes orphans transitively', () => {
    const kept = pruneOrphans([
      { key: 'e', parentKey: null },
      { key: 's', parentKey: 'gone' },
      { key: 't', parentKey: 's' },
      { key: 's2', parentKey: 'e' },
    ])
    expect(kept.map((n) => n.key)).toEqual(['e', 's2'])
  })

  it('replays byte-identically — the tree is fully derived from the log', async () => {
    const s = await seed()
    await proposeAndAccept(s)
    const before = await db.execute(sql`
      select identifier, type::text as type, title, description, parent_id, source, state_id, sort_order
      from work_items order by identifier
    `)
    const linksBefore = await db.execute(sql`select work_item_id, kind::text as kind, target from links order by id`)

    await db.execute(sql`truncate table work_items, links, activities, spec_plans, source_documents cascade`)
    await db.execute(sql`update teams set next_issue_number = 1`)
    const { replayed } = await rebuildDerived(db)
    expect(replayed).toBeGreaterThanOrEqual(3)

    const after = await db.execute(sql`
      select identifier, type::text as type, title, description, parent_id, source, state_id, sort_order
      from work_items order by identifier
    `)
    const linksAfter = await db.execute(sql`select work_item_id, kind::text as kind, target from links order by id`)
    expect(after.rows).toEqual(before.rows)
    expect(linksAfter.rows).toEqual(linksBefore.rows)

    // And the document came back too.
    const docs = await db.execute(sql`select count(*)::int as n from source_documents`)
    expect((docs.rows[0] as { n: number }).n).toBe(1)
    const plan = await db.execute(sql`select status, epic_item_id from spec_plans`)
    expect((plan.rows[0] as { status: string }).status).toBe('accepted')
  })
})

/* ------------------------------------------------------------- the roll-up -- */

async function setState(itemId: string, stateId: string) {
  await db.execute(sql`update work_items set state_id = ${stateId} where id = ${itemId}`)
}

async function categoryOf(itemId: string): Promise<string> {
  const rows = await db.execute(sql`
    select ws.category::text as category from work_items w join workflow_states ws on ws.id = w.state_id where w.id = ${itemId}
  `)
  return (rows.rows[0] as { category: string }).category
}

describe('rolling status up the tree', () => {
  async function tree(s: Seeded) {
    const { accepted } = await proposeAndAccept(s)
    const rows = await db.execute(sql`select id, identifier, type::text as type, parent_id from work_items`)
    const all = rows.rows as never as { id: string; identifier: string; type: string; parent_id: string | null }[]
    const epic = all.find((n) => n.type === 'epic')!
    const stories = all.filter((n) => n.type === 'story')
    const tasksOf = (storyId: string) => all.filter((n) => n.parent_id === storyId)
    return { accepted, all, epic, stories, tasksOf }
  }

  it('transitions the story only when EVERY child task is done', async () => {
    const s = await seed()
    const ctx = { db, adapters: createAdapters(db, cfg()), config: cfg() }
    const { stories, tasksOf } = await tree(s)
    const story = stories.find((st) => tasksOf(st.id).length === 3)!
    const tasks = tasksOf(story.id)

    await setState(tasks[0]!.id, s.states.PAY!.done)
    await rollUpFrom(ctx, tasks[0]!.id)
    expect(await categoryOf(story.id)).toBe('unstarted')

    await setState(tasks[1]!.id, s.states.PAY!.done)
    await rollUpFrom(ctx, tasks[1]!.id)
    expect(await categoryOf(story.id)).toBe('unstarted')

    await setState(tasks[2]!.id, s.states.PAY!.done)
    const moved = await rollUpFrom(ctx, tasks[2]!.id)
    expect(moved).toContain(story.id)
    expect(await categoryOf(story.id)).toBe('completed')
  })

  it('cascades story → epic in one walk once the last story lands', async () => {
    const s = await seed()
    const ctx = { db, adapters: createAdapters(db, cfg()), config: cfg() }
    const { epic, stories, tasksOf, all } = await tree(s)

    // Finish every task except the last story's, then the last story's.
    for (const story of stories) {
      for (const task of tasksOf(story.id)) {
        const teamRow = await db.execute(sql`select team_id from work_items where id = ${task.id}`)
        const teamId = (teamRow.rows[0] as { team_id: string }).team_id
        const done = Object.entries(s.teams).find(([, id]) => id === teamId)![0]
        await setState(task.id, s.states[done]!.done)
      }
    }
    const last = all.find((n) => n.type === 'task')!
    const moved = await rollUpFrom(ctx, last.id)
    // The walk transitions this task's story, then the epic.
    expect(moved).toContain(epic.id)
    expect(await categoryOf(epic.id)).toBe('completed')
    for (const story of stories) expect(await categoryOf(story.id)).toBe('completed')
  })

  it('is idempotent — a second trigger appends no second transition', async () => {
    const s = await seed()
    const ctx = { db, adapters: createAdapters(db, cfg()), config: cfg() }
    const { stories, tasksOf } = await tree(s)
    const story = stories.find((st) => tasksOf(st.id).length === 3)!
    for (const task of tasksOf(story.id)) await setState(task.id, s.states.PAY!.done)
    await rollUpFrom(ctx, tasksOf(story.id)[0]!.id)
    await rollUpFrom(ctx, tasksOf(story.id)[1]!.id)
    const rows = await db.execute(sql`select count(*)::int as n from events where type = 'plan.item.rolled_up'`)
    // One per ancestor that moved (the story, then the epic is still open).
    expect((rows.rows[0] as { n: number }).n).toBe(1)
  })

  it('does not hold a parent open on a cancelled child', async () => {
    const s = await seed()
    const ctx = { db, adapters: createAdapters(db, cfg()), config: cfg() }
    const { stories, tasksOf } = await tree(s)
    const cancelled = newId()
    await db.execute(sql`
      insert into workflow_states (id, team_id, name, category, color, position)
      values (${cancelled}, ${s.teams.PAY}, 'Canceled', 'canceled', '#fff', 4)
    `)
    const story = stories.find((st) => tasksOf(st.id).length === 3)!
    const tasks = tasksOf(story.id)
    await setState(tasks[0]!.id, s.states.PAY!.done)
    await setState(tasks[1]!.id, s.states.PAY!.done)
    await setState(tasks[2]!.id, cancelled)
    await rollUpFrom(ctx, tasks[2]!.id)
    expect(await categoryOf(story.id)).toBe('completed')
  })

  it('never walks past a parent that is already done', async () => {
    const s = await seed()
    const ctx = { db, adapters: createAdapters(db, cfg()), config: cfg() }
    const { stories, tasksOf } = await tree(s)
    const story = stories.find((st) => tasksOf(st.id).length === 3)!
    await setState(story.id, s.states.PAY!.done)
    for (const task of tasksOf(story.id)) await setState(task.id, s.states.PAY!.done)
    const moved = await rollUpFrom(ctx, tasksOf(story.id)[0]!.id)
    expect(moved).not.toContain(story.id)
  })
})

/* -------------------------------------------------------- the orchestrator -- */

/**
 * A coding-agent fake with a controllable outcome and an observable overlap
 * window, so "these two really ran at the same time" is measured rather than
 * assumed.
 */
function scriptedAgent(script: {
  fail?: (identifier: string) => string | null
  onStart?: (identifier: string) => void
  onEnd?: (identifier: string) => void
  delayMs?: number
}): CodingAgentPort & { started: string[]; maxOverlap: number } {
  let inflight = 0
  const self = {
    started: [] as string[],
    maxOverlap: 0,
    async run(req: Parameters<CodingAgentPort['run']>[0]): Promise<CodingAgentResult> {
      const identifier = req.task?.identifier ?? '?'
      self.started.push(identifier)
      inflight++
      self.maxOverlap = Math.max(self.maxOverlap, inflight)
      script.onStart?.(identifier)
      await new Promise((r) => setTimeout(r, script.delayMs ?? 15))
      inflight--
      script.onEnd?.(identifier)
      const failure = script.fail?.(identifier)
      if (failure) return { ok: false, summary: '', error: failure }
      const edits: PRFile[] = [{ path: `src/${identifier.toLowerCase()}.ts`, additions: 4, deletions: 1, patch: '@@' }]
      return { ok: true, summary: `Implemented ${identifier}.`, edits }
    },
  }
  return self
}

function planDeps(config: RelayConfig, coding: CodingAgentPort) {
  return {
    db,
    config,
    adapters: createAdapters(db, config),
    coding,
    git: createSimGit({ repo: SANDBOX }),
    pullRequests: createSimPullRequests(db),
  }
}

async function acceptedGraph(s: Seeded) {
  const { accepted } = await proposeAndAccept(s)
  const rows = await db.execute(sql`select id, identifier, type::text as type, title from work_items`)
  const all = rows.rows as never as { id: string; identifier: string; type: string; title: string }[]
  return { accepted, all }
}

describe('the orchestrator', () => {
  it('runs a story\'s independent tasks concurrently and serialises the dependents', async () => {
    const s = await seed()
    const { all } = await acceptedGraph(s)
    const story = all.find((n) => n.title.startsWith('The idempotency key store'))!
    const graph = (await loadPlanGraph(db, story.id))!

    // 3 tasks: the migration blocks the other two.
    expect(graph.tasks).toHaveLength(3)
    const migration = graph.tasks.find((t) => t.title.includes('idempotency_keys table'))!
    expect([...graph.blockers.values()].flat()).toEqual([migration.id, migration.id])

    const coding = scriptedAgent({})
    const started = await startPlanRun(planDeps(cfg({ RELAY_PLAN_CONCURRENCY: '3' }), coding), {
      ...graph,
      agent: agentIdentity(s.agentId),
      requestedBy: 'ridham',
    })
    expect(started.layers).toHaveLength(2)
    await started.done

    // The migration ran alone first; the two dependents then overlapped.
    expect(coding.started[0]).toBe(migration.identifier)
    expect(coding.maxOverlap).toBe(2)
    expect(coding.started).toHaveLength(3)

    const rows = await db.execute(sql`select status, count(*)::int as n from plan_run_tasks group by status`)
    expect(rows.rows).toEqual([{ status: 'done', n: 3 }])
    const run = await db.execute(sql`select status from plan_runs where id = ${started.runId}`)
    expect((run.rows[0] as { status: string }).status).toBe('completed')
  })

  it('gives each task its OWN pull request — never one batched PR per story', async () => {
    const s = await seed()
    const { all } = await acceptedGraph(s)
    const story = all.find((n) => n.title.startsWith('The idempotency key store'))!
    const graph = (await loadPlanGraph(db, story.id))!
    const started = await startPlanRun(planDeps(cfg(), scriptedAgent({})), {
      ...graph,
      agent: agentIdentity(s.agentId),
      requestedBy: 'ridham',
    })
    await started.done

    const runs = await db.execute(sql`
      select work_item_id, branch, pr_number, pr_url, status from agent_runs order by started_at asc
    `)
    const agentRuns = runs.rows as never as { work_item_id: string; branch: string; pr_number: number; status: string }[]
    expect(agentRuns).toHaveLength(3)
    expect(new Set(agentRuns.map((r) => r.branch)).size).toBe(3)
    expect(new Set(agentRuns.map((r) => r.pr_number)).size).toBe(3)
    expect(new Set(agentRuns.map((r) => r.work_item_id)).size).toBe(3)
    expect(agentRuns.every((r) => r.status === 'pr_opened')).toBe(true)
    for (const r of agentRuns) expect(r.branch.startsWith('relay/')).toBe(true)
  })

  it('honours the concurrency cap even when the DAG would allow more', async () => {
    const s = await seed()
    const { all } = await acceptedGraph(s)
    const epic = all.find((n) => n.type === 'epic')!
    const graph = (await loadPlanGraph(db, epic.id))!
    expect(graph.tasks).toHaveLength(10)

    const coding = scriptedAgent({ delayMs: 25 })
    const started = await startPlanRun(planDeps(cfg({ RELAY_PLAN_CONCURRENCY: '2' }), coding), {
      ...graph,
      agent: agentIdentity(s.agentId),
      requestedBy: 'ridham',
    })
    expect(started.concurrency).toBe(2)
    // Four tasks are independent, so an uncapped run would start four at once.
    expect(started.layers[0]).toHaveLength(4)
    await started.done
    expect(coding.maxOverlap).toBe(2)
    expect(coding.started).toHaveLength(10)
  })

  it('refuses a cycle with a readable message instead of deadlocking', async () => {
    const s = await seed()
    const { all } = await acceptedGraph(s)
    const story = all.find((n) => n.title.startsWith('The idempotency key store'))!
    const graph = (await loadPlanGraph(db, story.id))!
    const [a, b] = graph.tasks
    // Force a loop between two real tasks.
    const blockers = new Map(graph.blockers)
    blockers.set(a!.id, [b!.id])
    blockers.set(b!.id, [a!.id])

    await expect(
      startPlanRun(planDeps(cfg(), scriptedAgent({})), {
        ...graph,
        blockers,
        agent: agentIdentity(s.agentId),
        requestedBy: 'ridham',
      }),
    ).rejects.toMatchObject({ code: 'cycle' })

    // Nothing was admitted — no half-run, no spawned session.
    const runs = await db.execute(sql`select count(*)::int as n from plan_runs`)
    expect((runs.rows[0] as { n: number }).n).toBe(0)
    const agentRuns = await db.execute(sql`select count(*)::int as n from agent_runs`)
    expect((agentRuns.rows[0] as { n: number }).n).toBe(0)
  })

  it('refuses a story with no child tasks rather than starting an empty run', async () => {
    const s = await seed()
    const lone = newId()
    await db.execute(sql`
      insert into work_items (id, team_id, number, identifier, type, title, state_id, created_by_type, created_by_id)
      values (${lone}, ${s.teams.PAY}, 99, 'PAY-99', 'story', 'An empty story', ${s.states.PAY!.todo}, 'human', 'ridham')
    `)
    const graph = (await loadPlanGraph(db, lone))!
    await expect(
      startPlanRun(planDeps(cfg(), scriptedAgent({})), {
        ...graph,
        agent: agentIdentity(s.agentId),
        requestedBy: 'ridham',
      }),
    ).rejects.toMatchObject({ code: 'no_tasks' })
  })

  it('strands a failed task\'s dependents explicitly — blocked, with the reason, and a decision card', async () => {
    const s = await seed()
    const { all } = await acceptedGraph(s)
    const story = all.find((n) => n.title.startsWith('The idempotency key store'))!
    const graph = (await loadPlanGraph(db, story.id))!
    const migration = graph.tasks.find((t) => t.title.includes('idempotency_keys table'))!

    const coding = scriptedAgent({
      fail: (identifier) => (identifier === migration.identifier ? 'the migration would not apply cleanly' : null),
    })
    const started = await startPlanRun(planDeps(cfg(), coding), {
      ...graph,
      agent: agentIdentity(s.agentId),
      requestedBy: 'ridham',
    })
    await started.done

    // The dependents were never spawned.
    expect(coding.started).toEqual([migration.identifier])

    const rows = await db.execute(sql`
      select t.status, t.reason, w.identifier from plan_run_tasks t join work_items w on w.id = t.work_item_id
      where t.plan_run_id = ${started.runId} order by w.number asc
    `)
    const tasks = rows.rows as never as { status: string; reason: string | null; identifier: string }[]
    expect(tasks.filter((t) => t.status === 'failed')).toHaveLength(1)
    expect(tasks.filter((t) => t.status === 'blocked')).toHaveLength(2)
    for (const blocked of tasks.filter((t) => t.status === 'blocked')) {
      expect(blocked.reason).toContain(migration.identifier)
      expect(blocked.reason).toContain('did not finish')
      expect(blocked.reason).toContain('the migration would not apply cleanly')
    }

    // The blocked items say so in the ledger, and a human was told.
    const blockedItems = await db.execute(sql`select count(*)::int as n from work_items where blocked = true`)
    expect((blockedItems.rows[0] as { n: number }).n).toBe(2)
    const cards = await db.execute(sql`
      select kind::text as kind, title, context, user_id from attention_items where status = 'pending'
    `)
    const attention = cards.rows as never as { kind: string; title: string; context: Record<string, unknown>; user_id: string }[]
    expect(attention).toHaveLength(2)
    expect(attention.every((a) => a.kind === 'agent_blocker')).toBe(true)
    expect(attention.every((a) => a.title.startsWith('Blocked: '))).toBe(true)
    expect(attention.every((a) => a.user_id === s.userId)).toBe(true)

    // Partial, not failed — nothing landed here, but the distinction is real.
    const run = await db.execute(sql`select status from plan_runs where id = ${started.runId}`)
    expect((run.rows[0] as { status: string }).status).toBe('failed')
  })

  it('reports `partial` when some tasks land and others do not', async () => {
    const s = await seed()
    const { all } = await acceptedGraph(s)
    const story = all.find((n) => n.title.startsWith('Wire idempotency'))!
    const graph = (await loadPlanGraph(db, story.id))!
    const victim = graph.tasks.find((t) => t.title.includes('Cap key length'))!
    const started = await startPlanRun(
      planDeps(cfg(), scriptedAgent({ fail: (id) => (id === victim.identifier ? 'nope' : null) })),
      { ...graph, agent: agentIdentity(s.agentId), requestedBy: 'ridham' },
    )
    await started.done
    const run = await db.execute(sql`select status from plan_runs where id = ${started.runId}`)
    expect((run.rows[0] as { status: string }).status).toBe('partial')
  })

  it('is cancellable mid-run, and the run reports cancelled', async () => {
    const s = await seed()
    const { all } = await acceptedGraph(s)
    const epic = all.find((n) => n.type === 'epic')!
    const graph = (await loadPlanGraph(db, epic.id))!

    let runId: string | undefined
    const coding = scriptedAgent({
      delayMs: 40,
      onStart: () => {
        if (runId) cancelPlanRun(runId)
      },
    })
    const started = await startPlanRun(planDeps(cfg({ RELAY_PLAN_CONCURRENCY: '2' }), coding), {
      ...graph,
      agent: agentIdentity(s.agentId),
      requestedBy: 'ridham',
    })
    runId = started.runId
    cancelPlanRun(runId)
    await started.done

    const run = await db.execute(sql`select status, reason, ended_at from plan_runs where id = ${started.runId}`)
    const row = run.rows[0] as { status: string; reason: string | null; ended_at: string | null }
    expect(row.status).toBe('cancelled')
    expect(row.reason).toBe('cancelled')
    expect(row.ended_at).toBeTruthy()
    // Far fewer than the ten tasks were ever dispatched.
    expect(coding.started.length).toBeLessThan(10)
    // No task is left claiming to be running.
    const stuck = await db.execute(sql`select count(*)::int as n from plan_run_tasks where status = 'running'`)
    expect((stuck.rows[0] as { n: number }).n).toBe(0)
  })

  it('runs a single task on its own', async () => {
    const s = await seed()
    const { all } = await acceptedGraph(s)
    const task = all.find((n) => n.title.includes('Cap key length'))!
    const graph = (await loadPlanGraph(db, task.id))!
    expect(graph.tasks.map((t) => t.id)).toEqual([task.id])

    const started = await startPlanRun(planDeps(cfg(), scriptedAgent({})), {
      ...graph,
      agent: agentIdentity(s.agentId),
      requestedBy: 'ridham',
    })
    await started.done
    expect(started.taskCount).toBe(1)
    const runs = await db.execute(sql`select count(*)::int as n from agent_runs`)
    expect((runs.rows[0] as { n: number }).n).toBe(1)
  })

  it('delegates each task as it dispatches it — assignee stays the human', async () => {
    const s = await seed()
    const { all } = await acceptedGraph(s)
    const story = all.find((n) => n.title.startsWith('The idempotency key store'))!
    const graph = (await loadPlanGraph(db, story.id))!
    const started = await startPlanRun(planDeps(cfg(), scriptedAgent({})), {
      ...graph,
      agent: agentIdentity(s.agentId),
      requestedBy: 'ridham',
    })
    await started.done
    const rows = await db.execute(sql`
      select delegate_agent_id, assignee_user_id from work_items where type = 'task' and delegate_agent_id is not null
    `)
    const delegated = rows.rows as never as { delegate_agent_id: string; assignee_user_id: string | null }[]
    expect(delegated).toHaveLength(3)
    expect(delegated.every((d) => d.delegate_agent_id === s.agentId)).toBe(true)
  })

  it('refuses a second live plan run on the same story', async () => {
    const s = await seed()
    const { all } = await acceptedGraph(s)
    const story = all.find((n) => n.title.startsWith('The idempotency key store'))!
    const graph = (await loadPlanGraph(db, story.id))!
    const deps = planDeps(cfg(), scriptedAgent({ delayMs: 120 }))
    const first = await startPlanRun(deps, { ...graph, agent: agentIdentity(s.agentId), requestedBy: 'ridham' })
    await expect(
      startPlanRun(deps, { ...graph, agent: agentIdentity(s.agentId), requestedBy: 'ridham' }),
    ).rejects.toThrow(/plan_runs_one_live_per_root|duplicate key/i)
    cancelPlanRun(first.runId)
    await first.done
  })

  it('does not re-dispatch a task that already landed a pull request', async () => {
    const s = await seed()
    const { all } = await acceptedGraph(s)
    const story = all.find((n) => n.title.startsWith('The idempotency key store'))!
    const graph = (await loadPlanGraph(db, story.id))!

    const firstCoding = scriptedAgent({})
    const first = await startPlanRun(planDeps(cfg(), firstCoding), {
      ...graph,
      agent: agentIdentity(s.agentId),
      requestedBy: 'ridham',
    })
    await first.done
    expect(firstCoding.started).toHaveLength(3)

    const secondCoding = scriptedAgent({})
    const second = await startPlanRun(planDeps(cfg(), secondCoding), {
      ...graph,
      agent: agentIdentity(s.agentId),
      requestedBy: 'ridham',
    })
    await second.done
    expect(secondCoding.started).toEqual([])
    const run = await db.execute(sql`select status from plan_runs where id = ${second.runId}`)
    expect((run.rows[0] as { status: string }).status).toBe('completed')
  })

  it('under RELAY_PLAN_GATE=merged, an open pull request is not enough to release a dependent', async () => {
    const s = await seed()
    const { all } = await acceptedGraph(s)
    const story = all.find((n) => n.title.startsWith('The idempotency key store'))!
    const graph = (await loadPlanGraph(db, story.id))!
    const migration = graph.tasks.find((t) => t.title.includes('idempotency_keys table'))!

    const coding = scriptedAgent({})
    const started = await startPlanRun(planDeps(cfg({ RELAY_PLAN_GATE: 'merged' }), coding), {
      ...graph,
      agent: agentIdentity(s.agentId),
      requestedBy: 'ridham',
    })
    expect(started.gate).toBe('merged')
    await started.done

    // The migration opened its PR but was not merged, so the dependents waited
    // and were then stranded rather than run against an unmerged blocker.
    expect(coding.started).toEqual([migration.identifier])
    const rows = await db.execute(sql`select status, count(*)::int as n from plan_run_tasks group by status order by status`)
    expect(rows.rows).toEqual([
      { status: 'blocked', n: 2 },
      { status: 'failed', n: 1 },
    ])
  })

  it('every plan-run transition is an event, and the run replays', async () => {
    const s = await seed()
    const { all } = await acceptedGraph(s)
    const story = all.find((n) => n.title.startsWith('The idempotency key store'))!
    const graph = (await loadPlanGraph(db, story.id))!
    const started = await startPlanRun(planDeps(cfg(), scriptedAgent({})), {
      ...graph,
      agent: agentIdentity(s.agentId),
      requestedBy: 'ridham',
    })
    await started.done

    const types = (await db.execute(sql`select type from events order by seq asc`)).rows as { type: string }[]
    const plan = types.map((t) => t.type).filter((t) => t.startsWith('plan.run.'))
    expect(plan[0]).toBe('plan.run.started')
    expect(plan.filter((t) => t === 'plan.run.task_dispatched')).toHaveLength(3)
    expect(plan.filter((t) => t === 'plan.run.task_settled')).toHaveLength(3)
    expect(plan[plan.length - 1]).toBe('plan.run.finished')

    const before = await db.execute(sql`select * from plan_runs where id = ${started.runId}`)
    const tasksBefore = await db.execute(sql`
      select work_item_id, status, reason from plan_run_tasks where plan_run_id = ${started.runId} order by work_item_id
    `)
    await db.execute(sql`truncate table plan_runs, plan_run_tasks cascade`)
    await rebuildDerived(db)
    const after = await db.execute(sql`select * from plan_runs where id = ${started.runId}`)
    const tasksAfter = await db.execute(sql`
      select work_item_id, status, reason from plan_run_tasks where plan_run_id = ${started.runId} order by work_item_id
    `)
    // `updated_at` is a reducer-side now(); everything that describes the run's
    // outcome comes back identical.
    const strip = (r: unknown) => {
      const { updated_at, ...rest } = r as Record<string, unknown>
      return rest
    }
    expect(strip(after.rows[0]!)).toEqual(strip(before.rows[0]!))
    expect(tasksAfter.rows).toEqual(tasksBefore.rows)
  })
})

/* -------------------------------------------------------------- the routes -- */

describe('the HTTP surface', () => {
  it('proposes, reviews, accepts and runs through the API', async () => {
    const s = await seed()
    const config = cfg()
    const { buildApp } = await import('../src/app')
    const app = buildApp(config, { db, adapters: createAdapters(db, config), config })

    const proposeRes = await app.inject({
      method: 'POST',
      url: '/api/specs/propose',
      headers: { 'x-relay-user': 'ridham' },
      payload: { kind: 'file', ref: SPEC_PATH, teamKey: 'PAY' },
    })
    expect(proposeRes.statusCode).toBe(200)
    const proposed = proposeRes.json()
    expect(proposed.proposal.counts.tasks).toBe(10)

    // Still nothing created.
    const none = await app.inject({ method: 'GET', url: '/api/spec-plans' })
    expect(none.json().plans[0].status).toBe('proposed')
    const items = await db.execute(sql`select count(*)::int as n from work_items`)
    expect((items.rows[0] as { n: number }).n).toBe(0)

    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/spec-plans/${proposed.planId}/accept`,
      headers: { 'x-relay-user': 'ridham' },
      payload: {},
    })
    expect(acceptRes.statusCode).toBe(200)
    const accepted = acceptRes.json()
    expect(accepted.created).toHaveLength(14)

    // Accepting twice is refused, not duplicated.
    const again = await app.inject({
      method: 'POST',
      url: `/api/spec-plans/${proposed.planId}/accept`,
      payload: {},
    })
    expect(again.statusCode).toBe(409)

    const hierarchy = await app.inject({ method: 'GET', url: `/api/items/${accepted.epic.identifier}/hierarchy` })
    expect(hierarchy.statusCode).toBe(200)
    const tree = hierarchy.json()
    expect(tree.nodes).toHaveLength(14)
    expect(tree.links.length).toBe(16)
    expect(tree.autonomy.concurrency).toBe(3)
    expect(tree.autonomy.gate).toBe('pr')

    await app.close()
  })

  it('rejects an empty spec with a coded 400 and a bad document with a 502 the UI can show', async () => {
    await seed()
    const config = cfg()
    const { buildApp } = await import('../src/app')
    const app = buildApp(config, { db, adapters: createAdapters(db, config), config })

    const empty = await app.inject({ method: 'POST', url: '/api/specs/propose', payload: { kind: 'paste', text: '' } })
    expect(empty.statusCode).toBe(400)
    expect(empty.json().code).toBe('empty')

    const missing = await app.inject({
      method: 'POST',
      url: '/api/specs/propose',
      payload: { kind: 'file', ref: '/definitely/not/here.md' },
    })
    expect(missing.statusCode).toBe(400)
    expect(missing.json().code).toBe('unreadable')
    await app.close()
  })

  it('discards a proposal without creating anything', async () => {
    const s = await seed()
    const config = cfg()
    const { buildApp } = await import('../src/app')
    const app = buildApp(config, { db, adapters: createAdapters(db, config), config })
    const proposed = (
      await app.inject({ method: 'POST', url: '/api/specs/propose', payload: { kind: 'file', ref: SPEC_PATH } })
    ).json()
    const res = await app.inject({ method: 'POST', url: `/api/spec-plans/${proposed.planId}/discard`, payload: {} })
    expect(res.statusCode).toBe(200)
    const rows = await db.execute(sql`select status from spec_plans`)
    expect((rows.rows[0] as { status: string }).status).toBe('discarded')
    const items = await db.execute(sql`select count(*)::int as n from work_items`)
    expect((items.rows[0] as { n: number }).n).toBe(0)
    await app.close()
  })

  it('reports a cycle refusal as a 400 with the loop named', async () => {
    const s = await seed()
    const a = newId()
    const b = newId()
    const story = newId()
    for (const [id, num, type, parent] of [
      [story, 90, 'story', null],
      [a, 91, 'task', story],
      [b, 92, 'task', story],
    ] as const) {
      await db.execute(sql`
        insert into work_items (id, team_id, number, identifier, type, title, state_id, parent_id, created_by_type, created_by_id)
        values (${id}, ${s.teams.PAY}, ${num}, ${`PAY-${num}`}, ${type}, ${`Item ${num}`}, ${s.states.PAY!.todo}, ${parent}, 'human', 'ridham')
      `)
    }
    await db.execute(sql`
      insert into links (id, work_item_id, kind, target) values
        (${newId()}, ${a}, 'blocked_by', ${JSON.stringify({ workItemId: b })}::jsonb),
        (${newId()}, ${b}, 'blocked_by', ${JSON.stringify({ workItemId: a })}::jsonb)
    `)

    const config = cfg()
    const { buildApp } = await import('../src/app')
    const app = buildApp(config, { db, adapters: createAdapters(db, config), config })
    const res = await app.inject({ method: 'POST', url: `/api/items/PAY-90/plan-run`, payload: {} })
    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('cycle')
    expect(res.json().error).toMatch(/PAY-91|PAY-92/)
    await app.close()
  })
})
