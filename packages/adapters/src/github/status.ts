import type { PRStatus } from '../types'

/**
 * The one derivation of "what do these reviews add up to", shared by the sim and
 * real GitHub ports so the two can never disagree about readiness.
 *
 * GitHub's REST API has no `reviewDecision` field — that is GraphQL-only — so it
 * is computed the way GitHub itself computes it: take the *latest* review per
 * reviewer, ignore pure comments, and let a single outstanding CHANGES_REQUESTED
 * beat any number of approvals.
 */
export type ReviewVerdict = 'approved' | 'changes_requested' | 'commented' | 'dismissed'

export interface ReviewLike {
  /** Reviewer identity. Sim reviews have none — pass a constant. */
  reviewer: string
  verdict: ReviewVerdict
}

export function deriveReviewDecision(reviews: ReviewLike[]): PRStatus['reviewDecision'] {
  // Latest wins per reviewer; a dismissed or comment-only review is not a verdict.
  const latest = new Map<string, ReviewVerdict>()
  for (const r of reviews) {
    if (r.verdict === 'dismissed') {
      latest.delete(r.reviewer)
      continue
    }
    if (r.verdict === 'commented' && latest.has(r.reviewer)) continue
    latest.set(r.reviewer, r.verdict)
  }
  const verdicts = [...latest.values()]
  if (verdicts.includes('changes_requested')) return 'changes_requested'
  if (verdicts.includes('approved')) return 'approved'
  if (verdicts.includes('commented')) return 'commented'
  return 'review_required'
}

/** GitHub's review `state` string → Relay's verdict vocabulary. */
export function verdictFromApiState(state: string | null | undefined): ReviewVerdict {
  switch ((state ?? '').toUpperCase()) {
    case 'APPROVED':
      return 'approved'
    case 'CHANGES_REQUESTED':
      return 'changes_requested'
    case 'DISMISSED':
      return 'dismissed'
    default:
      return 'commented'
  }
}

/** What `submitReview` recorded in `sim_state` → the same vocabulary. */
export function verdictFromSimReview(verdict: string | null | undefined): ReviewVerdict {
  return verdict === 'approve' ? 'approved' : verdict === 'request_changes' ? 'changes_requested' : 'commented'
}
