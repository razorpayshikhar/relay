import { sql } from 'drizzle-orm'
import type { Db } from '@relay/db'
import type { GitHubPort, PRStatus } from '@relay/adapters'
import type { RelayConfig } from '../config'
import { canMerge, type MergeRefusal } from '../agent-run/guards'
import {
  prProvenance,
  readinessLine,
  reviewCountNote,
  reviewDestination,
  tallyUnits,
  type GithubMode,
  type RecordedDestination,
  type UnitTally,
} from './readiness'

/**
 * The PR/readiness block, assembled from three sources that are kept visibly
 * distinct rather than blended:
 *
 *  1. `prs` / `review_units` — what Relay's own event log derived;
 *  2. the GitHub port — what the source of truth says *right now* (real mode:
 *     the live REST API; sim mode: `sim_state`, labelled as such);
 *  3. `events` — where each review Relay submitted actually went, as a
 *     historical fact, because the operator may have restarted in another mode.
 *
 * Nothing here writes. Merging goes through `../pipelines/merge.ts`.
 */

export interface PrRowShape {
  id: string
  repo: string
  number: number
  title: string
  url: string
  state: 'open' | 'merged' | 'closed'
  headBranch: string
  baseBranch: string
  authorType: string
  authorId: string
  additions: number
  deletions: number
  fileCount: number
}

export interface UnitShape {
  id: string
  name: string
  risk: string
  verdict: string
  status: string
  /** Where this unit's review went, if one was submitted. */
  destination: RecordedDestination | null
}

export interface ModeStatement {
  github: GithubMode
  llm: string
  slack: string
  /** Reviews reach the real pull request only in real mode. */
  reviewsReachGithub: boolean
  /** Merging additionally needs the autonomy gate. */
  mergeConfigured: boolean
  /** Exactly what to set, when something is missing. No guessing in the UI. */
  blockedBy: { env: string; need: string; got: string }[]
  /** The one command that starts a real-mode server for the sandbox repo. */
  howToSwitch: string
}

export interface PrReadiness {
  pr: PrRowShape
  provenance: string
  units: UnitShape[]
  tally: UnitTally
  /** The source of truth's own answer, or null when the read failed. */
  live: PRStatus | null
  liveError: string | null
  reviewNote: string | null
  /** Where the F3 analysis comment went, if one was posted. */
  analysis: (ReturnType<typeof reviewDestination> & { at: string }) | null
  readiness: string
  ready: boolean
  merge: { available: boolean; refusals: MergeRefusal[]; method: 'squash' }
  mode: ModeStatement
}

/* ------------------------------------------------------------- mode ------- */

export const REAL_MODE_COMMAND = 'pnpm dev:real'

export function describeMode(config: RelayConfig): ModeStatement {
  const github = config.modes.github
  const blocked: { env: string; need: string; got: string }[] = []
  if (github !== 'real') blocked.push({ env: 'GITHUB_MODE', need: 'real', got: github })
  if (config.agentRun.autonomy !== 'pr') {
    blocked.push({ env: 'RELAY_AGENT_AUTONOMY', need: 'pr', got: config.agentRun.autonomy ?? '(unset)' })
  }
  return {
    github,
    llm: config.modes.llm,
    slack: config.modes.slack,
    reviewsReachGithub: github === 'real',
    mergeConfigured: blocked.length === 0,
    blockedBy: blocked,
    howToSwitch: REAL_MODE_COMMAND,
  }
}

/* -------------------------------------------------- where reviews went ---- */

/**
 * Read back from the event log — `pipeline.review.submitted` is appended by
 * `pipelines/inbox.ts` *after* the adapter call returns, so a row here means the
 * side-effect really happened, and `mode` is the mode it happened in.
 */
export async function loadReviewDestinations(
  db: Db,
  unitIds: string[],
): Promise<Map<string, RecordedDestination>> {
  const unique = [...new Set(unitIds)].filter(Boolean)
  if (unique.length === 0) return new Map()
  const rows = await db.execute(sql`
    select payload, created_at from events
    where type = 'pipeline.review.submitted'
      and payload->>'reviewUnitId' = any(${sql.raw(
        `ARRAY[${unique.map((id) => `'${id.replace(/'/g, "''")}'`).join(',')}]::text[]`,
      )})
    order by seq asc
  `)
  const out = new Map<string, RecordedDestination>()
  for (const r of rows.rows as { payload: Record<string, unknown>; created_at: string | Date }[]) {
    const p = r.payload ?? {}
    const unitId = typeof p.reviewUnitId === 'string' ? p.reviewUnitId : null
    if (!unitId) continue
    const verdict = p.verdict === 'request_changes' ? 'request_changes' : 'approve'
    const mode: GithubMode = p.mode === 'real' ? 'real' : 'sim'
    const base = reviewDestination({
      githubMode: mode,
      repo: String(p.repo ?? ''),
      number: Number(p.number ?? 0),
      url: typeof p.url === 'string' ? p.url : null,
      verdict,
    })
    // Later submissions on the same unit overwrite earlier ones — the last one
    // is where the review currently stands.
    out.set(unitId, { ...base, reviewUnitId: unitId, verdict, at: String(r.created_at) })
  }
  return out
}

/** Where the F3 analysis comment went, most recent first. Same reasoning as
 * `loadReviewDestinations`: a historical fact, so it is read from the log rather
 * than recomputed from the current mode. */
export async function loadAnalysisDestination(
  db: Db,
  repo: string,
  number: number,
): Promise<(ReturnType<typeof reviewDestination> & { at: string }) | null> {
  const rows = await db.execute(sql`
    select payload, created_at from events
    where type = 'pipeline.comment.posted'
      and payload->>'repo' = ${repo} and payload->>'number' = ${String(number)}
    order by seq desc limit 1
  `)
  const r = rows.rows[0] as { payload: Record<string, unknown>; created_at: string | Date } | undefined
  if (!r) return null
  const mode: GithubMode = r.payload?.mode === 'real' ? 'real' : 'sim'
  return {
    ...reviewDestination({
      githubMode: mode,
      repo,
      number,
      url: typeof r.payload?.url === 'string' ? r.payload.url : null,
    }),
    at: String(r.created_at),
  }
}

/**
 * Where a review on this unit is going, resolvable *before* the pipeline has
 * dispatched — the destination is a function of the mode and the pull request,
 * both known at click time. That is what lets the route answering the click say
 * "submitted on razorpayshikhar/relay-agent-sandbox#2" or "recorded in the
 * simulator — not sent to GitHub" in the same breath as `{ ok: true }`, instead
 * of the UI guessing.
 */
export async function destinationForUnit(
  db: Db,
  config: RelayConfig,
  reviewUnitId: string,
): Promise<(ReturnType<typeof reviewDestination> & { prId: string }) | null> {
  const rows = await db.execute(sql`
    select pr.id, pr.repo, pr.number, pr.url from review_units ru
    join prs pr on pr.id = ru.pr_id where ru.id::text = ${reviewUnitId}
  `)
  const r = rows.rows[0] as { id: string; repo: string; number: number; url: string | null } | undefined
  if (!r) return null
  return {
    ...reviewDestination({
      githubMode: config.modes.github,
      repo: r.repo,
      number: Number(r.number),
      url: r.url,
    }),
    prId: r.id,
  }
}

/* --------------------------------------------------- the live PR status --- */

/**
 * A tiny TTL cache in front of the port. The Inbox re-reads on every WS touch
 * and a live GitHub read costs two HTTP calls per pull request, so without this
 * a busy queue would hammer the API for numbers that change on the order of
 * minutes. Sim mode reads Postgres and hardly needs it; it goes through the same
 * path so the two modes cannot drift.
 */
const STATUS_TTL_MS = Number(process.env.RELAY_PR_STATUS_TTL_MS ?? 15_000)
const statusCache = new Map<string, { at: number; status: PRStatus }>()

export function clearPrStatusCache(): void {
  statusCache.clear()
}

export async function fetchLiveStatus(
  github: GitHubPort,
  repo: string,
  number: number,
  opts: { fresh?: boolean } = {},
): Promise<{ status: PRStatus | null; error: string | null }> {
  const key = `${repo}#${number}`
  const hit = statusCache.get(key)
  if (!opts.fresh && hit && Date.now() - hit.at < STATUS_TTL_MS) return { status: hit.status, error: null }
  try {
    const status = await github.getPRStatus(repo, number)
    statusCache.set(key, { at: Date.now(), status })
    return { status, error: null }
  } catch (err) {
    // A failed read is reported, never silently treated as "not ready" without
    // saying why — and never as "ready".
    return { status: null, error: err instanceof Error ? err.message : String(err) }
  }
}

/* ------------------------------------------------------------- the load --- */

async function loadPrRow(db: Db, where: ReturnType<typeof sql>): Promise<PrRowShape | null> {
  const rows = await db.execute(sql`
    select p.id, p.repo, p.number, p.title, p.url, p.state, p.head_branch, p.base_branch,
      p.author_type, p.author_id, p.additions, p.deletions,
      jsonb_array_length(coalesce(p.files, '[]'::jsonb)) as file_count
    from prs p where ${where}
    order by p.opened_at desc limit 1
  `)
  const r = rows.rows[0] as Record<string, unknown> | undefined
  if (!r) return null
  return {
    id: String(r.id),
    repo: String(r.repo),
    number: Number(r.number),
    title: String(r.title),
    url: String(r.url ?? ''),
    state: (r.state === 'merged' ? 'merged' : r.state === 'closed' ? 'closed' : 'open') as PrRowShape['state'],
    headBranch: String(r.head_branch ?? ''),
    baseBranch: String(r.base_branch ?? ''),
    authorType: String(r.author_type ?? 'human'),
    authorId: String(r.author_id ?? 'unknown'),
    additions: Number(r.additions ?? 0),
    deletions: Number(r.deletions ?? 0),
    fileCount: Number(r.file_count ?? 0),
  }
}

/** The PR linked to a work item, via the `links` row the `github.pr.opened`
 * reducer writes. Accepts a uuid or a `TEAM-N` identifier. */
export async function findPrForItem(db: Db, idOrIdentifier: string): Promise<PrRowShape | null> {
  const rows = await db.execute(sql`
    select l.target from links l
    join work_items w on w.id = l.work_item_id
    where l.kind = 'pr' and (w.id::text = ${idOrIdentifier} or w.identifier = ${idOrIdentifier})
    order by l.created_at desc
  `)
  const targets = (rows.rows as { target: { repo?: string; number?: number } | null }[])
    .map((r) => r.target)
    .filter((t): t is { repo: string; number: number } => Boolean(t?.repo && typeof t?.number === 'number'))
  if (targets.length === 0) return null
  const t = targets[0]!
  return loadPrRow(db, sql`p.repo = ${t.repo} and p.number = ${t.number}`)
}

export async function findPrById(db: Db, prId: string): Promise<PrRowShape | null> {
  return loadPrRow(db, sql`p.id::text = ${prId}`)
}

export interface ReadinessDeps {
  db: Db
  github: GitHubPort
  config: RelayConfig
}

/**
 * Everything the ticket and the inbox card show about a pull request, plus the
 * merge verdict. The merge verdict is recomputed here on every read rather than
 * cached alongside the button, so the UI can never offer a merge the server
 * would refuse — and `pipelines/merge.ts` runs `canMerge` again anyway.
 */
export async function loadPrReadiness(deps: ReadinessDeps, pr: PrRowShape, opts: { fresh?: boolean } = {}): Promise<PrReadiness> {
  const unitRows = await deps.db.execute(sql`
    select id, name, risk, verdict, status from review_units where pr_id = ${pr.id} order by created_at, name
  `)
  const rawUnits = unitRows.rows as { id: string; name: string; risk: string; verdict: string; status: string }[]
  const destinations = await loadReviewDestinations(deps.db, rawUnits.map((u) => u.id))
  const units: UnitShape[] = rawUnits.map((u) => ({ ...u, destination: destinations.get(u.id) ?? null }))
  const tally = tallyUnits(rawUnits)
  const analysis = await loadAnalysisDestination(deps.db, pr.repo, pr.number)

  const { status: live, error: liveError } = await fetchLiveStatus(deps.github, pr.repo, pr.number, opts)
  // The live read wins on state when it succeeded: `prs.state` is only as fresh
  // as the last ingested event, and readiness must not claim "open" for a pull
  // request somebody merged on GitHub a minute ago.
  const prState = live?.state ?? pr.state

  const verdict = canMerge({
    repo: pr.repo,
    githubMode: deps.config.modes.github,
    autonomy: deps.config.agentRun.autonomy,
    sandboxRepo: deps.config.agentRun.sandboxRepo,
    prState,
    mergeable: live?.mergeable ?? null,
    unresolvedUnits: tally.unresolved,
  })

  return {
    pr: { ...pr, state: prState },
    provenance: prProvenance(pr),
    units,
    tally,
    live,
    liveError,
    reviewNote: live ? reviewCountNote(live) : null,
    analysis,
    readiness: readinessLine({
      tally,
      prState,
      mergeAllowed: verdict.allowed,
      githubMode: deps.config.modes.github,
    }),
    ready: verdict.allowed,
    merge: { available: verdict.allowed, refusals: verdict.refusals, method: 'squash' },
    mode: describeMode(deps.config),
  }
}

/* ------------------------------------------------- the compact inbox shape - */

/** What an inbox card needs: the PR, the count still outstanding, whether the
 * decision it is offering will reach GitHub, and readiness in one line. Kept
 * separate from the full block so the queue stays one round trip. */
export interface PrCardStatus {
  repo: string
  number: number
  title: string
  url: string
  state: string
  unresolved: number
  total: number
  reviewDecision: PRStatus['reviewDecision'] | null
  mergeable: boolean | null
  mergeableState: string | null
  reviewCount: number | null
  source: 'github' | 'sim' | null
  reviewNote: string | null
  readiness: string
  ready: boolean
  /** Where a decision taken from this card will go. */
  destination: ReturnType<typeof reviewDestination>
}

/**
 * Batched per pull request for a whole queue — the Inbox renders every card at
 * once, so this must not be one round trip per card.
 */
export async function loadPrCardStatuses(
  deps: ReadinessDeps,
  prIds: string[],
): Promise<Map<string, PrCardStatus>> {
  const unique = [...new Set(prIds)].filter(Boolean)
  const out = new Map<string, PrCardStatus>()
  if (unique.length === 0) return out

  const prRows = await deps.db.execute(sql`
    select p.id, p.repo, p.number, p.title, p.url, p.state,
      count(ru.id)::int as total,
      count(ru.id) filter (where ru.status not in ('approved','changes_requested','cleared'))::int as unresolved,
      count(ru.id) filter (where ru.status = 'changes_requested')::int as changes_requested
    from prs p left join review_units ru on ru.pr_id = p.id
    where p.id::text = any(${sql.raw(`ARRAY[${unique.map((id) => `'${id.replace(/'/g, "''")}'`).join(',')}]::text[]`)})
    group by p.id
  `)

  for (const r of prRows.rows as Record<string, unknown>[]) {
    const repo = String(r.repo)
    const number = Number(r.number)
    const { status: live } = await fetchLiveStatus(deps.github, repo, number)
    const prState = live?.state ?? (String(r.state) as 'open' | 'merged' | 'closed')
    const unresolved = Number(r.unresolved ?? 0)
    const tally: UnitTally = {
      total: Number(r.total ?? 0),
      resolved: Number(r.total ?? 0) - unresolved,
      unresolved,
      needsHuman: 0,
      changesRequested: Number(r.changes_requested ?? 0),
      unresolvedNames: [],
    }
    const verdict = canMerge({
      repo,
      githubMode: deps.config.modes.github,
      autonomy: deps.config.agentRun.autonomy,
      sandboxRepo: deps.config.agentRun.sandboxRepo,
      prState,
      mergeable: live?.mergeable ?? null,
      unresolvedUnits: unresolved,
    })
    out.set(String(r.id), {
      repo,
      number,
      title: String(r.title ?? ''),
      url: String(r.url ?? ''),
      state: prState,
      unresolved,
      total: tally.total,
      reviewDecision: live?.reviewDecision ?? null,
      mergeable: live?.mergeable ?? null,
      mergeableState: live?.mergeableState ?? null,
      reviewCount: live?.reviewCount ?? null,
      source: live?.source ?? null,
      reviewNote: live ? reviewCountNote(live) : null,
      readiness: readinessLine({
        tally,
        prState,
        mergeAllowed: verdict.allowed,
        githubMode: deps.config.modes.github,
      }),
      ready: verdict.allowed,
      destination: reviewDestination({
        githubMode: deps.config.modes.github,
        repo,
        number,
        url: String(r.url ?? ''),
      }),
    })
  }
  return out
}
