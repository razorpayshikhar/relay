import type { GitHubPort, PRData, PRStatus } from '../types'
import { createGhRest, fetchPull, fetchPullStatus, GitHubApiError, type Fetcher, type GhRest } from './rest'

/**
 * Real GitHub port. Same three-and-a-bit methods as `createSimGitHub`, against
 * the live REST API using the token the user's `gh` CLI already holds.
 *
 * Real-mode caveat, deliberately handled rather than hidden: GitHub refuses an
 * APPROVE review on your own pull request (422). Relay's demo author and its
 * reviewer are the same GitHub account, so `submitReview('approve')` falls back
 * to posting the same text as a COMMENT review, prefixed so the degradation is
 * visible on the PR. Requesting changes on your own PR is refused the same way
 * and degrades identically.
 */
export interface RealGitHubOptions {
  fetchImpl?: Fetcher
  token?: () => Promise<string>
  rest?: GhRest
  logger?: { info?: (o: unknown, m?: string) => void; error?: (o: unknown, m?: string) => void }
}

const SELF_REVIEW_HINT = /own pull request/i

function markerTag(marker: string): string {
  return `<!-- relay:${marker} -->`
}

export function createRealGitHub(opts: RealGitHubOptions = {}): GitHubPort {
  const rest = opts.rest ?? createGhRest({ fetchImpl: opts.fetchImpl, token: opts.token })

  return {
    async getPR(repo, n): Promise<PRData> {
      return fetchPull(rest, repo, n)
    },

    /** Two live reads (the pull plus its reviews), labelled `source: 'github'`.
     * The review count is the number of reviews that really are on the pull
     * request — the number the user went looking for and found empty. */
    async getPRStatus(repo, n): Promise<PRStatus> {
      return fetchPullStatus(rest, repo, n)
    },

    /** One comment per marker, edited in place on re-run (idempotent alongside
     * the pipeline's claim-first guard). */
    async upsertComment(repo, n, marker, body) {
      const tag = markerTag(marker)
      const existing = await rest.paginate<{ id: number; body: string | null }>(
        `/repos/${repo}/issues/${n}/comments`,
        { maxPages: 3 },
      )
      const mine = existing.find((c) => (c.body ?? '').includes(tag))
      const payload = { body: `${tag}\n${body}` }
      if (mine) {
        await rest.request('PATCH', `/repos/${repo}/issues/comments/${mine.id}`, payload)
      } else {
        await rest.request('POST', `/repos/${repo}/issues/${n}/comments`, payload)
      }
    },

    async submitReview(repo, n, verdict, body) {
      const event = verdict === 'approve' ? 'APPROVE' : 'REQUEST_CHANGES'
      try {
        await rest.request('POST', `/repos/${repo}/pulls/${n}/reviews`, { event, body })
      } catch (err) {
        if (err instanceof GitHubApiError && err.status === 422 && SELF_REVIEW_HINT.test(err.bodyText)) {
          opts.logger?.info?.({ repo, n, verdict }, 'github(real): self-review refused, degrading to COMMENT review')
          await rest.request('POST', `/repos/${repo}/pulls/${n}/reviews`, {
            event: 'COMMENT',
            body: `**Relay verdict: ${verdict}** _(posted as a comment review — GitHub does not allow ${event} on your own pull request)_\n\n${body}`,
          })
          return
        }
        throw err
      }
    },

    async mergePR(repo, n, method = 'squash') {
      await rest.request('PUT', `/repos/${repo}/pulls/${n}/merge`, { merge_method: method })
    },
  }
}
