import { sql } from 'drizzle-orm'
import { appendEvent } from '@relay/core'
import { createGhRest, fetchPull, listPulls, type GhRest, type PullSummary } from '@relay/adapters'
import type { Db } from '@relay/db'
import type { RelayConfig } from '../config'
import { fromPRData, pollDedupeKey, prEventInput, type PrEventKind } from '../github-events'

/**
 * Real-mode GitHub ingester.
 *
 * There is no public URL for GitHub webhooks to reach localhost, so instead of a
 * webhook Relay polls the configured repo and appends the *same* `github.pr.*`
 * events the signed webhook route produces (`../github-events.ts` is the single
 * payload builder for both). Everything downstream — reducers, the LISTEN/NOTIFY
 * bus, the F3 decomposition pipeline — is untouched and unaware of the trigger.
 *
 * Idempotency needs no cursor table: every emitted event carries a deterministic
 * dedupe key (`github:poll:<repo>#<n>:<kind>[:sync:<sha>]`), so the event log
 * itself is the cursor. The poller checks for that key *before* fetching PR
 * files, so an unchanged PR costs one cheap list call per tick.
 *
 * Sim mode keeps its signed webhooks; this never runs there.
 */

export interface IngesterDeps {
  db: Db
  config: RelayConfig
  rest?: GhRest
  /** Injection seam for tests — defaults to the real REST list call. */
  list?: (rest: GhRest, repo: string) => Promise<PullSummary[]>
  fetch?: (rest: GhRest, repo: string, n: number) => Promise<import('@relay/adapters').PRData>
}

/** Which events (if any) a polled PR still owes the log, cheapest-first. */
async function pendingKinds(db: Db, repo: string, p: PullSummary): Promise<{ kind: PrEventKind; dedupeKey: string }[]> {
  const openedKey = pollDedupeKey(repo, p.number, 'opened')
  const wanted: { kind: PrEventKind; dedupeKey: string }[] = [
    { kind: 'opened', dedupeKey: openedKey },
    { kind: 'synchronize', dedupeKey: pollDedupeKey(repo, p.number, 'synchronize', p.headSha) },
  ]
  if (p.state === 'merged') wanted.push({ kind: 'merged', dedupeKey: pollDedupeKey(repo, p.number, 'merged') })
  if (p.state === 'closed') wanted.push({ kind: 'closed', dedupeKey: pollDedupeKey(repo, p.number, 'closed') })

  const keys = wanted.map((w) => w.dedupeKey)
  const rows = await db.execute(
    sql`select dedupe_key from events where dedupe_key = any(${sql.raw(
      `ARRAY[${keys.map((k) => `'${k.replace(/'/g, "''")}'`).join(',')}]::text[]`,
    )})`,
  )
  const seen = new Set((rows.rows as { dedupe_key: string }[]).map((r) => r.dedupe_key))

  // `opened` already carries the head it was ingested at, so a PR first seen at
  // sha X must not also get a `synchronize` for X — on this tick or any later
  // one. The event log stays the only cursor; no extra bookkeeping table.
  const openedAtThisSha = await db.execute(
    sql`select 1 from events where dedupe_key = ${openedKey} and payload->>'headSha' = ${p.headSha} limit 1`,
  )
  if (openedAtThisSha.rows.length > 0) seen.add(pollDedupeKey(repo, p.number, 'synchronize', p.headSha))

  const missing = wanted.filter((w) => !seen.has(w.dedupeKey))
  const firstSighting = missing.some((m) => m.kind === 'opened')
  return firstSighting ? missing.filter((m) => m.kind !== 'synchronize') : missing
}

export interface PollResult {
  polled: number
  emitted: { number: number; kind: PrEventKind; seq: number; duplicate: boolean }[]
}

/** One poll tick. Safe to call repeatedly; emits only what's missing. */
export async function pollOnce(deps: IngesterDeps): Promise<PollResult> {
  const { db, config } = deps
  const repo = config.githubRepo
  const rest = deps.rest ?? createGhRest()
  const list = deps.list ?? listPulls
  const fetchOne = deps.fetch ?? fetchPull

  const pulls = await list(rest, repo)
  const emitted: PollResult['emitted'] = []

  for (const p of pulls) {
    const pending = await pendingKinds(db, repo, p)
    if (pending.length === 0) continue

    // Only now is a full fetch (PR + files) worth paying for.
    const pr = await fetchOne(rest, repo, p.number)
    const source = { ...fromPRData(pr), headSha: p.headSha }

    for (const { kind, dedupeKey } of pending) {
      const { event, duplicate } = await appendEvent(db, prEventInput(kind, source, { dedupeKey }))
      emitted.push({ number: p.number, kind, seq: event.seq, duplicate })
      config.logger?.info?.({ repo, number: p.number, kind, seq: event.seq, duplicate }, 'github ingester emitted')
    }
  }

  return { polled: pulls.length, emitted }
}

export interface IngesterHandle {
  stop: () => void
  /** Resolves after the next tick completes — handy in tests/scripts. */
  tick: () => Promise<PollResult>
}

/** Starts the poll loop. No-op-safe: callers only start this in real mode. */
export function startGithubIngester(deps: IngesterDeps): IngesterHandle {
  let stopped = false
  let running = false

  const tick = async (): Promise<PollResult> => {
    if (running) return { polled: 0, emitted: [] }
    running = true
    try {
      return await pollOnce(deps)
    } catch (err) {
      deps.config.logger?.error?.({ err }, 'github ingester tick failed')
      return { polled: 0, emitted: [] }
    } finally {
      running = false
    }
  }

  const timer = setInterval(() => {
    if (!stopped) void tick()
  }, deps.config.githubPollMs)
  // Don't hold the process open on its own.
  timer.unref?.()
  void tick()

  return {
    stop: () => {
      stopped = true
      clearInterval(timer)
    },
    tick,
  }
}
