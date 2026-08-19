import { describe, expect, it, beforeEach, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { testDb, resetDb } from '@relay/db'
import type { PRData, PullSummary, GhRest } from '@relay/adapters'
import { loadConfig } from '../src/config'
import { pollOnce } from '../src/ingest/github-poll'
import { prEventPayload, pollDedupeKey } from '../src/github-events'

const TEST_URL = process.env.DATABASE_URL_TEST ?? 'postgres://relay:relay@localhost:5433/relay_test'
const db = testDb()
const REPO = 'razorpayshikhar/relay-agent-sandbox'
const config = {
  ...loadConfig({ ...process.env, DATABASE_URL: TEST_URL, GITHUB_MODE: 'real', GITHUB_REPO: REPO }),
  databaseUrl: TEST_URL,
}

beforeEach(async () => {
  await resetDb(db)
})

afterAll(async () => {
  /* pool is shared/lazy; nothing to close */
})

const rest = {} as GhRest

function pr(number: number, overrides: Partial<PRData> = {}): PRData {
  return {
    repo: REPO,
    number,
    title: `PAY-3 add jitter to webhook retries`,
    body: 'Closes PAY-3',
    headBranch: 'PAY-3-jitter',
    baseBranch: 'main',
    authorType: 'human',
    authorId: 'razorpayshikhar',
    additions: 42,
    deletions: 6,
    files: [{ path: 'src/retry.ts', additions: 30, deletions: 4, patch: '@@ @@' }],
    url: `https://github.com/${REPO}/pull/${number}`,
    state: 'open',
    ...overrides,
  }
}

function deps(pulls: PullSummary[], prs: Record<number, PRData>, counters = { fetches: 0 }) {
  return {
    db,
    config,
    rest,
    list: async () => pulls,
    fetch: async (_r: GhRest, _repo: string, n: number) => {
      counters.fetches++
      return prs[n]!
    },
    counters,
  }
}

async function eventTypes(): Promise<string[]> {
  const rows = await db.execute(sql`select type from events order by seq asc`)
  return (rows.rows as { type: string }[]).map((r) => r.type)
}

describe('real-mode GitHub polling ingester', () => {
  it('emits github.pr.opened for a newly-seen PR, using the webhook payload shape', async () => {
    const res = await pollOnce(
      deps([{ number: 4, updatedAt: '2026-08-20T10:00:00Z', headSha: 'abc', state: 'open' }], { 4: pr(4) }),
    )
    expect(res.polled).toBe(1)
    expect(res.emitted.map((e) => e.kind)).toEqual(['opened'])
    expect(await eventTypes()).toEqual(['github.pr.opened'])

    const row = await db.execute(sql`select source, actor_type, actor_id, dedupe_key, payload, via from events limit 1`)
    const ev = row.rows[0] as any
    expect(ev.source).toBe('github')
    expect(ev.actor_type).toBe('human')
    expect(ev.actor_id).toBe('razorpayshikhar')
    expect(ev.via).toBe('live')
    expect(ev.dedupe_key).toBe(pollDedupeKey(REPO, 4, 'opened'))
    // Exactly the keys the webhook route's payload has (id is a fresh uuid).
    const expected = prEventPayload('opened', { ...pr(4), state: undefined } as never) as Record<string, unknown>
    expect(Object.keys(ev.payload).sort()).toEqual(Object.keys(expected).sort())
    expect(ev.payload.files).toEqual([{ path: 'src/retry.ts', additions: 30, deletions: 4, patch: '@@ @@' }])
    expect(ev.payload.url).toBe(`https://github.com/${REPO}/pull/4`)
  })

  it('does not re-emit or even re-fetch an unchanged PR on the next tick', async () => {
    const counters = { fetches: 0 }
    const d = deps([{ number: 4, updatedAt: 'x', headSha: 'abc', state: 'open' }], { 4: pr(4) }, counters)
    await pollOnce(d)
    expect(counters.fetches).toBe(1)
    const second = await pollOnce(d)
    expect(second.emitted).toEqual([])
    expect(counters.fetches).toBe(1) // no wasted file fetch for an unchanged PR
    expect(await eventTypes()).toEqual(['github.pr.opened'])
  })

  it('emits github.pr.synchronize once per new head sha', async () => {
    const prs = { 4: pr(4) }
    await pollOnce(deps([{ number: 4, updatedAt: 'x', headSha: 'abc', state: 'open' }], prs))
    await pollOnce(deps([{ number: 4, updatedAt: 'y', headSha: 'def', state: 'open' }], prs))
    await pollOnce(deps([{ number: 4, updatedAt: 'y', headSha: 'def', state: 'open' }], prs))
    expect(await eventTypes()).toEqual(['github.pr.opened', 'github.pr.synchronize'])
  })

  it('does not emit a redundant synchronize alongside the first opened', async () => {
    const res = await pollOnce(
      deps([{ number: 4, updatedAt: 'x', headSha: 'abc', state: 'open' }], { 4: pr(4) }),
    )
    expect(res.emitted.map((e) => e.kind)).toEqual(['opened'])
  })

  it('emits merged (once) for a PR that got merged, and closed for one that got closed', async () => {
    const prs = { 4: pr(4), 5: pr(5) }
    await pollOnce(deps([{ number: 4, updatedAt: 'x', headSha: 'abc', state: 'open' }], prs))
    await pollOnce(
      deps(
        [
          { number: 4, updatedAt: 'y', headSha: 'abc', state: 'merged' },
          { number: 5, updatedAt: 'y', headSha: 'zzz', state: 'closed' },
        ],
        { 4: pr(4, { state: 'merged' }), 5: pr(5, { state: 'closed' }) },
      ),
    )
    await pollOnce(
      deps([{ number: 4, updatedAt: 'y', headSha: 'abc', state: 'merged' }], { 4: pr(4, { state: 'merged' }) }),
    )
    const types = await eventTypes()
    expect(types.filter((t) => t === 'github.pr.merged')).toHaveLength(1)
    expect(types).toContain('github.pr.closed')
    // The merge payload is the identity-only shape the reducer expects.
    const merged = await db.execute(sql`select payload from events where type = 'github.pr.merged'`)
    expect(Object.keys((merged.rows[0] as any).payload).sort()).toEqual(['authorId', 'authorType', 'number', 'repo'])
  })

  it('picks up a PR that was already merged when first seen (opened + merged)', async () => {
    const res = await pollOnce(
      deps([{ number: 9, updatedAt: 'x', headSha: 'abc', state: 'merged' }], { 9: pr(9, { state: 'merged' }) }),
    )
    expect(res.emitted.map((e) => e.kind)).toEqual(['opened', 'merged'])
  })
})
