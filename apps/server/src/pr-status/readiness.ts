/**
 * Where a review went, and whether the pull request is ready — as pure
 * functions, so the sentences the product says are unit-tested rather than
 * eyeballed in a browser.
 *
 * The gap this closes, in the user's own words: *"I opened the diff, and
 * approved it, what happens now."* Two things were true at once and neither was
 * said out loud:
 *
 *  - in sim mode the approval went into `sim_state` and never reached GitHub, and
 *    nothing in the UI distinguished that from a real review landing on a real
 *    pull request;
 *  - clearing the last review unit produced no statement at all — no "this is
 *    ready", no way to merge, and the ticket only reached Done if somebody went
 *    and merged it somewhere else.
 *
 * So: every review action states its destination, and readiness is a first-class
 * thing with a number in it.
 *
 * The pull request itself is *not* created here. An agent run opens it (see
 * `apps/server/src/agent-run/runner.ts`); approving reviews a pull request that
 * already exists. `prProvenance()` says that in the product, because nothing did.
 */

export type GithubMode = 'sim' | 'real'

/* ------------------------------------------------------- where it went ---- */

export interface ReviewDestination {
  mode: GithubMode
  /** True only when the review really was sent to GitHub. */
  reachedGithub: boolean
  /** `razorpayshikhar/relay-agent-sandbox#2` */
  target: string
  url: string | null
  /** The clause used inline: `submitted on <repo>#<n>` / `recorded in the
   * simulator — not sent to GitHub`. */
  where: string
  /** The whole sentence, for a toast or the record. */
  sentence: string
}

/**
 * The destination of one review action. Deterministic from the mode and the PR,
 * so the UI can state it at the moment of the click — before the pipeline's
 * `submitReview` has even been dispatched — and again afterwards from the
 * recorded event.
 */
export function reviewDestination(input: {
  githubMode: GithubMode
  repo: string
  number: number
  url?: string | null
  verdict?: 'approve' | 'request_changes'
}): ReviewDestination {
  const target = `${input.repo}#${input.number}`
  const url = input.url && input.url.length > 0 ? input.url : `https://github.com/${input.repo}/pull/${input.number}`
  const verb = input.verdict === 'request_changes' ? 'Changes requested' : 'Approved'
  if (input.githubMode === 'real') {
    return {
      mode: 'real',
      reachedGithub: true,
      target,
      url,
      where: `submitted on ${target}`,
      sentence: `${verb} — review submitted on ${target}.`,
    }
  }
  return {
    mode: 'sim',
    reachedGithub: false,
    target,
    // No link: there is nothing at the other end of it to see. Offering one
    // would be the same lie in a different font.
    url: null,
    where: 'recorded in the simulator — not sent to GitHub',
    sentence: `${verb} — recorded in the simulator, not sent to GitHub. Nothing changed on ${target}.`,
  }
}

/** Recorded on `pipeline.review.submitted`, read back per unit afterwards. This
 * is a historical fact, so it is stored rather than recomputed — the operator
 * may have restarted in a different mode since. */
export interface RecordedDestination extends ReviewDestination {
  reviewUnitId: string
  verdict: 'approve' | 'request_changes'
  at: string
}

/* ---------------------------------------------------------- readiness ---- */

export type UnitStatus = 'pending' | 'cleared' | 'approved' | 'changes_requested' | string

export interface UnitRow {
  id: string
  name: string
  verdict: string
  status: UnitStatus
}

export interface UnitTally {
  total: number
  /** A unit is resolved once a human (or the policy) has settled it. */
  resolved: number
  unresolved: number
  /** Unresolved units the policy said want a human specifically. */
  needsHuman: number
  /** Units a human sent back — resolved, but blocking readiness in spirit. */
  changesRequested: number
  unresolvedNames: string[]
}

/**
 * `auto_cleared` units land with status `cleared` and were never a human's to
 * decide; `approved` and `changes_requested` are decisions. Everything else —
 * `pending` above all — is still owed an answer.
 */
export function isResolved(status: UnitStatus): boolean {
  return status === 'approved' || status === 'changes_requested' || status === 'cleared'
}

export function tallyUnits(units: UnitRow[]): UnitTally {
  const unresolved = units.filter((u) => !isResolved(u.status))
  return {
    total: units.length,
    resolved: units.length - unresolved.length,
    unresolved: unresolved.length,
    needsHuman: unresolved.filter((u) => u.verdict === 'needs_human').length,
    changesRequested: units.filter((u) => u.status === 'changes_requested').length,
    unresolvedNames: unresolved.map((u) => u.name),
  }
}

/**
 * The one line the user was asking for. Counted and declarative, in the
 * register the design uses, and unmistakable at the moment the last unit clears
 * — that is the whole point of it existing.
 */
export function readinessLine(input: {
  tally: UnitTally
  prState: 'open' | 'merged' | 'closed'
  mergeAllowed: boolean
  githubMode: GithubMode
}): string {
  const { tally } = input
  if (input.prState === 'merged') return 'Merged. This is done.'
  if (input.prState === 'closed') return 'This pull request was closed without merging.'
  if (tally.total === 0) return 'Relay decomposed no review units for this pull request.'
  if (tally.unresolved > 0) {
    const n = tally.unresolved
    return `${n} of ${tally.total} review unit${tally.total === 1 ? '' : 's'} still ${n === 1 ? 'wants' : 'want'} a decision.`
  }
  if (tally.changesRequested > 0) {
    return `Every review unit is settled, but ${tally.changesRequested} was sent back — the branch needs another pass before this merges.`
  }
  if (input.mergeAllowed) return 'Every review unit is cleared. This pull request is ready to merge.'
  if (input.githubMode !== 'real') {
    return 'Every review unit is cleared — in the simulator. Nothing was sent to GitHub, so there is nothing here to merge.'
  }
  return 'Every review unit is cleared. Merging is still held back — see below.'
}

/**
 * Who opened this pull request, said plainly, because the premise behind the
 * complaint ("no PR is created") was inverted: the PR already exists. The agent
 * run opens it as part of doing the work; approving reviews it.
 */
export function prProvenance(pr: { authorType: string; authorId: string }): string {
  return pr.authorType === 'agent'
    ? `Opened by ${pr.authorId} when it did the work — approving reviews this pull request, it does not create one.`
    : `Opened by ${pr.authorId}.`
}

/**
 * The honest caption under the review count. In sim mode the number *is* the
 * evidence: N verdicts recorded, zero of them on GitHub.
 */
export function reviewCountNote(status: { source: 'github' | 'sim'; reviewCount: number; repo: string; number: number }): string {
  const target = `${status.repo}#${status.number}`
  if (status.source === 'github') {
    return status.reviewCount === 0
      ? `No reviews on ${target} yet.`
      : `${status.reviewCount} review${status.reviewCount === 1 ? '' : 's'} on ${target}.`
  }
  return status.reviewCount === 0
    ? `Nothing recorded in the simulator yet, and nothing on ${target}.`
    : `${status.reviewCount} verdict${status.reviewCount === 1 ? '' : 's'} recorded in the simulator. None of them is on ${target}.`
}
