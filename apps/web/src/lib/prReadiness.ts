/**
 * The pull request block's shapes and its prose.
 *
 * Server counterpart: `apps/server/src/pr-status/{readiness,load}.ts`. The
 * *sentences* about destination and readiness are composed on the server (they
 * depend on `GITHUB_MODE`, which only the server knows) and rendered verbatim
 * here — the browser must never be the thing that decides whether a review
 * reached GitHub. What lives in this file is presentation: tone, ordering, and
 * the few labels that are purely visual.
 */

export interface ReviewDestination {
  mode: 'sim' | 'real'
  reachedGithub: boolean
  target: string
  url: string | null
  where: string
  sentence: string
}

export interface PrUnit {
  id: string
  name: string
  risk: string
  verdict: string
  status: string
  destination: (ReviewDestination & { verdict: string; at: string }) | null
}

export interface PrLiveStatus {
  repo: string
  number: number
  title: string
  url: string
  state: 'open' | 'merged' | 'closed'
  draft: boolean
  mergeable: boolean | null
  mergeableState: string | null
  reviewDecision: 'approved' | 'changes_requested' | 'commented' | 'review_required'
  reviewCount: number
  source: 'github' | 'sim'
}

export interface MergeRefusal {
  code: string
  message: string
}

export interface ModeStatement {
  github: 'sim' | 'real'
  llm: string
  slack: string
  reviewsReachGithub: boolean
  mergeConfigured: boolean
  blockedBy: { env: string; need: string; got: string }[]
  howToSwitch: string
}

export interface PrReadiness {
  pr: {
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
  provenance: string
  units: PrUnit[]
  tally: {
    total: number
    resolved: number
    unresolved: number
    needsHuman: number
    changesRequested: number
    unresolvedNames: string[]
  }
  live: PrLiveStatus | null
  liveError: string | null
  reviewNote: string | null
  analysis: (ReviewDestination & { at: string }) | null
  readiness: string
  ready: boolean
  merge: { available: boolean; refusals: MergeRefusal[]; method: string }
  mode: ModeStatement
}

/** `GET /api/items/:id/pr` returns this when nothing is linked yet. */
export interface NoPrResponse {
  pr: null
  mode: ModeStatement
}

export type PrResponse = PrReadiness | NoPrResponse

export function hasPr(r: PrResponse | undefined): r is PrReadiness {
  return Boolean(r && r.pr !== null)
}

/** The compact form attached to each inbox decision card. */
export interface PrCardStatus {
  repo: string
  number: number
  title: string
  url: string
  state: string
  unresolved: number
  total: number
  reviewDecision: PrLiveStatus['reviewDecision'] | null
  mergeable: boolean | null
  mergeableState: string | null
  reviewCount: number | null
  source: 'github' | 'sim' | null
  reviewNote: string | null
  readiness: string
  ready: boolean
  destination: ReviewDestination
}

/* ------------------------------------------------------------------ prose --- */

/** `MERGE READY` gold, `1 OF 4 OPEN` muted — the micro-label above the block. */
export function readinessLabel(r: { ready: boolean; tally: { unresolved: number; total: number } }): string {
  if (r.ready) return 'Ready to merge'
  if (r.tally.unresolved > 0) return `${r.tally.unresolved} of ${r.tally.total} open`
  return 'Held'
}

/** Gold means a human is still needed; sage means cleared. */
export function readinessTone(r: { ready: boolean; pr: { state: string }; tally: { unresolved: number } }): 'flag' | 'good' | 'mute' {
  if (r.pr.state === 'merged') return 'good'
  if (r.ready) return 'good'
  if (r.tally.unresolved > 0) return 'flag'
  return 'mute'
}

/** GitHub's `reviewDecision`, in Relay's register. */
export function decisionLabel(decision: PrLiveStatus['reviewDecision'] | null): string {
  switch (decision) {
    case 'approved':
      return 'approved'
    case 'changes_requested':
      return 'changes requested'
    case 'commented':
      return 'commented, no verdict'
    case 'review_required':
      return 'no review yet'
    default:
      return 'unknown'
  }
}

/**
 * Mergeability as a sentence rather than a tri-state boolean, because `null`
 * ("GitHub is still working it out") is a real and common answer that renders as
 * a confident "no" if you let it.
 */
export function mergeableLabel(live: PrLiveStatus | null): string {
  if (!live) return 'not read'
  if (live.mergeable === true) return `mergeable${live.mergeableState ? ` · ${live.mergeableState}` : ''}`
  if (live.mergeable === false) return `not mergeable${live.mergeableState ? ` · ${live.mergeableState}` : ''}`
  return 'GitHub is still testing the merge'
}

/**
 * The one line that names the live mode, for the block's footer. Stated whether
 * or not it is real — a viewer should never have to guess, and "real" is the
 * claim that needs evidence, so it is the one that carries the repo.
 */
export function modeLine(mode: ModeStatement, target?: string): string {
  if (mode.github === 'real') {
    return `GITHUB_MODE=real — reviews and merges from Relay go to ${target ?? 'GitHub'}.`
  }
  return `GITHUB_MODE=sim — every review Relay submits is recorded in the simulator and never sent to GitHub. Start the server with \`${mode.howToSwitch}\` to work against the real pull request.`
}

/** What `POST /api/review-units/:id/{approve,request-changes}` answers with. */
export interface ReviewActionResponse {
  ok?: boolean
  destination: (ReviewDestination & { prId?: string }) | null
  readiness: PrReadiness | null
}

/**
 * What a review action says the moment it happens: where it went, then what is
 * left. Both halves come from the server — the first because only the server
 * knows `GITHUB_MODE`, the second because `appendEvent` already ran the reducer,
 * so the count in the response is the count *after* this decision.
 *
 * The "that was the last one" branch is the sentence the user was asking for.
 */
export function reviewActionToast(
  out: ReviewActionResponse | undefined,
  verdict: 'approve' | 'request_changes',
): string {
  const parts: string[] = []
  parts.push(
    out?.destination?.sentence ?? (verdict === 'approve' ? 'Approved.' : 'Changes requested.'),
  )
  const r = out?.readiness
  if (r) {
    const target = `${r.pr.repo}#${r.pr.number}`
    if (r.pr.state === 'merged') parts.push(`${target} is already merged.`)
    else if (r.tally.unresolved > 0) {
      parts.push(
        `${r.tally.unresolved} of ${r.tally.total} review unit${r.tally.total === 1 ? '' : 's'} still open.`,
      )
    } else if (r.ready) parts.push(`That was the last one — ${target} is ready to merge.`)
    else parts.push(r.readiness)
  }
  return parts.join(' ')
}

/** What a merge would say afterwards. Never claims Done unless the ticket got
 * there — the ingester owns that transition and may not have ticked yet. */
export function mergeOutcomeLine(out: {
  repo: string
  number: number
  performed: boolean
  item: { identifier: string; state: string; category: string } | null
}): string {
  const what = out.performed ? 'Merged' : 'Already merged'
  const target = `${out.repo}#${out.number}`
  if (!out.item) return `${what} ${target}.`
  if (out.item.category === 'completed') return `${what} ${target} — ${out.item.identifier} is ${out.item.state}.`
  return `${what} ${target}. ${out.item.identifier} is still ${out.item.state}; the ingester moves it to Done when it sees the merge.`
}
