import { execFile } from 'node:child_process'
import type { ActorType } from '@relay/shared'
import type { PRData, PRFile, PRStatus } from '../types'
import { deriveReviewDecision, verdictFromApiState } from './status'

/**
 * Minimal authenticated GitHub REST client. No octokit — plain `fetch` plus the
 * token the user's already-authenticated `gh` CLI holds, fetched at runtime via
 * `gh auth token`. The token is never written to disk or into any committed
 * file; it lives in this process's memory for the process lifetime.
 */

const API = process.env.GITHUB_API_URL ?? 'https://api.github.com'

let cachedToken: string | null = null

function ghAuthToken(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(process.env.RELAY_GH_BIN ?? 'gh', ['auth', 'token'], (err, stdout, stderr) => {
      if (err) return reject(new Error(`\`gh auth token\` failed (is gh logged in?): ${stderr || err.message}`))
      const token = stdout.trim()
      if (!token) return reject(new Error('`gh auth token` returned an empty token'))
      resolve(token)
    })
  })
}

/** `GITHUB_TOKEN`/`GH_TOKEN` win when set (CI); otherwise ask the `gh` CLI. */
export async function githubToken(): Promise<string> {
  if (cachedToken) return cachedToken
  const fromEnv = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN
  cachedToken = fromEnv && fromEnv.length > 0 ? fromEnv : await ghAuthToken()
  return cachedToken
}

/** Test seam so unit tests never shell out to `gh`. */
export function __setTokenForTests(token: string | null): void {
  cachedToken = token
}

export type Fetcher = typeof fetch

export interface GhRest {
  request<T>(method: string, path: string, body?: unknown): Promise<T>
  paginate<T>(path: string, opts?: { maxPages?: number }): Promise<T[]>
}

export class GitHubApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly bodyText: string,
  ) {
    super(`GitHub ${status} on ${path}: ${bodyText.slice(0, 300)}`)
    this.name = 'GitHubApiError'
  }
}

export function createGhRest(opts: { fetchImpl?: Fetcher; token?: () => Promise<string> } = {}): GhRest {
  const f = opts.fetchImpl ?? fetch
  const getToken = opts.token ?? githubToken

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await f(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${await getToken()}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'relay-adapter',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    if (!res.ok) throw new GitHubApiError(res.status, path, text)
    return (text ? JSON.parse(text) : null) as T
  }

  async function paginate<T>(path: string, o: { maxPages?: number } = {}): Promise<T[]> {
    const max = o.maxPages ?? 5
    const out: T[] = []
    for (let page = 1; page <= max; page++) {
      const sep = path.includes('?') ? '&' : '?'
      const chunk = await request<T[]>('GET', `${path}${sep}per_page=100&page=${page}`)
      if (!Array.isArray(chunk) || chunk.length === 0) break
      out.push(...chunk)
      if (chunk.length < 100) break
    }
    return out
  }

  return { request, paginate }
}

interface ApiPull {
  number: number
  title: string
  body: string | null
  state: 'open' | 'closed'
  merged_at: string | null
  merged?: boolean
  draft?: boolean
  mergeable?: boolean | null
  mergeable_state?: string | null
  additions?: number
  deletions?: number
  html_url: string
  updated_at: string
  head: { ref: string; sha: string }
  base: { ref: string }
  user: { login: string; type: string } | null
}

interface ApiReview {
  id: number
  state: string | null
  user: { login: string } | null
  submitted_at?: string | null
}

interface ApiFile {
  filename: string
  additions: number
  deletions: number
  patch?: string
}

/** GitHub's `user.type` is App/Bot for machine authors; Relay's actor model only
 * has human/agent/system, and PR authors are never `system`. */
export function actorTypeFor(user: { login: string; type: string } | null | undefined): ActorType {
  if (!user) return 'human'
  return user.type === 'Bot' || user.login.endsWith('[bot]') ? 'agent' : 'human'
}

export function toPRData(repo: string, pull: ApiPull, files: PRFile[]): PRData {
  return {
    repo,
    number: pull.number,
    title: pull.title,
    body: pull.body ?? '',
    headBranch: pull.head.ref,
    baseBranch: pull.base.ref,
    authorType: actorTypeFor(pull.user),
    authorId: pull.user?.login ?? 'unknown',
    additions: pull.additions ?? files.reduce((s, f) => s + f.additions, 0),
    deletions: pull.deletions ?? files.reduce((s, f) => s + f.deletions, 0),
    files,
    url: pull.html_url,
    state: pull.merged_at ? 'merged' : pull.state === 'closed' ? 'closed' : 'open',
  }
}

export interface PullSummary {
  number: number
  updatedAt: string
  headSha: string
  state: 'open' | 'merged' | 'closed'
}

/** Everything the polling ingester needs to notice new/changed/closed PRs. */
export async function listPulls(rest: GhRest, repo: string): Promise<PullSummary[]> {
  const pulls = await rest.paginate<ApiPull>(`/repos/${repo}/pulls?state=all&sort=updated&direction=desc`, {
    maxPages: 2,
  })
  return pulls.map((p) => ({
    number: p.number,
    updatedAt: p.updated_at,
    headSha: p.head.sha,
    state: p.merged_at ? 'merged' : p.state === 'closed' ? 'closed' : 'open',
  }))
}

/**
 * Readiness, read live off GitHub: the pull itself for `mergeable`/state, plus
 * its reviews for the decision and — the honest number — how many reviews are
 * actually on it. Two calls, because the REST API exposes neither
 * `reviewDecision` nor a review count on the pull resource.
 *
 * `mergeable` is `null` while GitHub computes the test merge in the background;
 * that is passed through as `null` rather than coerced to `false`, because
 * "still working it out" and "cannot merge" are different answers.
 */
export async function fetchPullStatus(rest: GhRest, repo: string, number: number): Promise<PRStatus> {
  const pull = await rest.request<ApiPull>('GET', `/repos/${repo}/pulls/${number}`)
  const reviews = await rest.paginate<ApiReview>(`/repos/${repo}/pulls/${number}/reviews`, { maxPages: 3 })
  const verdicts = reviews.map((r) => ({
    reviewer: r.user?.login ?? 'unknown',
    verdict: verdictFromApiState(r.state),
  }))
  return {
    repo,
    number,
    title: pull.title,
    url: pull.html_url,
    state: pull.merged_at || pull.merged ? 'merged' : pull.state === 'closed' ? 'closed' : 'open',
    draft: Boolean(pull.draft),
    mergeable: pull.mergeable ?? null,
    mergeableState: pull.mergeable_state ?? null,
    reviewDecision: deriveReviewDecision(verdicts),
    reviewCount: reviews.length,
    source: 'github',
  }
}

export async function fetchPull(rest: GhRest, repo: string, number: number): Promise<PRData> {
  const pull = await rest.request<ApiPull>('GET', `/repos/${repo}/pulls/${number}`)
  const files = await rest.paginate<ApiFile>(`/repos/${repo}/pulls/${number}/files`, { maxPages: 3 })
  return toPRData(
    repo,
    pull,
    files.map((f) => ({ path: f.filename, additions: f.additions, deletions: f.deletions, patch: f.patch })),
  )
}
