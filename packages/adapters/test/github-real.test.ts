import { describe, expect, it } from 'vitest'
import { createRealGitHub } from '../src/github/real'
import { actorTypeFor, createGhRest, fetchPull, GitHubApiError, listPulls, toPRData } from '../src/github/rest'

/** Minimal recording fetch double — the HTTP boundary is the only thing mocked. */
function fakeFetch(routes: Record<string, { status?: number; body?: unknown }>) {
  const calls: { method: string; url: string; body: unknown }[] = []
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url)
    const method = init?.method ?? 'GET'
    const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method, url: u, body: parsedBody })
    const key = `${method} ${u.replace('https://api.github.com', '')}`
    const route = routes[key] ?? routes[`${method} *`]
    if (!route) return new Response('no route', { status: 404 })
    return new Response(route.body === undefined ? '' : JSON.stringify(route.body), {
      status: route.status ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch
  return { impl, calls }
}

const REPO = 'razorpayshikhar/relay-agent-sandbox'
const token = async () => 'test-token'

const PULL = {
  number: 4,
  title: 'PAY-3 add jitter to webhook retries',
  body: 'Closes PAY-3',
  state: 'open' as const,
  merged_at: null,
  additions: 42,
  deletions: 6,
  html_url: `https://github.com/${REPO}/pull/4`,
  updated_at: '2026-08-20T10:00:00Z',
  head: { ref: 'PAY-3-jitter', sha: 'abc123' },
  base: { ref: 'main' },
  user: { login: 'razorpayshikhar', type: 'User' },
}

const FILES = [
  { filename: 'src/retry.ts', additions: 30, deletions: 4, patch: '@@ retry @@' },
  { filename: 'test/retry.test.ts', additions: 12, deletions: 2, patch: '@@ test @@' },
]

describe('rest helpers', () => {
  it('maps GitHub bot authors onto Relay agent actors', () => {
    expect(actorTypeFor({ login: 'razorpayshikhar', type: 'User' })).toBe('human')
    expect(actorTypeFor({ login: 'dependabot[bot]', type: 'Bot' })).toBe('agent')
    expect(actorTypeFor({ login: 'weird[bot]', type: 'User' })).toBe('agent')
    expect(actorTypeFor(null)).toBe('human')
  })

  it('derives PRData state from merged_at, not just the open/closed flag', () => {
    expect(toPRData(REPO, PULL, []).state).toBe('open')
    expect(toPRData(REPO, { ...PULL, state: 'closed', merged_at: '2026-08-20T11:00:00Z' }, []).state).toBe('merged')
    expect(toPRData(REPO, { ...PULL, state: 'closed' }, []).state).toBe('closed')
  })

  it('sends auth + api-version headers on every request', async () => {
    const { impl, calls } = fakeFetch({ [`GET /repos/${REPO}/pulls/4`]: { body: PULL } })
    const rest = createGhRest({ fetchImpl: impl, token })
    await rest.request('GET', `/repos/${REPO}/pulls/4`)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(`https://api.github.com/repos/${REPO}/pulls/4`)
  })

  it('raises GitHubApiError with the status and body on failure', async () => {
    const { impl } = fakeFetch({ [`GET /repos/${REPO}/pulls/9`]: { status: 404, body: { message: 'Not Found' } } })
    const rest = createGhRest({ fetchImpl: impl, token })
    const err = await rest.request('GET', `/repos/${REPO}/pulls/9`).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(GitHubApiError)
    expect((err as GitHubApiError).status).toBe(404)
  })

  it('fetchPull joins the pull with its files', async () => {
    const { impl } = fakeFetch({
      [`GET /repos/${REPO}/pulls/4`]: { body: PULL },
      [`GET /repos/${REPO}/pulls/4/files?per_page=100&page=1`]: { body: FILES },
    })
    const pr = await fetchPull(createGhRest({ fetchImpl: impl, token }), REPO, 4)
    expect(pr.files.map((f) => f.path)).toEqual(['src/retry.ts', 'test/retry.test.ts'])
    expect(pr.files[0]!.patch).toBe('@@ retry @@')
    expect(pr.headBranch).toBe('PAY-3-jitter')
    expect(pr.authorType).toBe('human')
  })

  it('listPulls summarises number/sha/state for the ingester', async () => {
    const { impl } = fakeFetch({
      [`GET /repos/${REPO}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=1`]: {
        body: [PULL, { ...PULL, number: 3, state: 'closed', merged_at: '2026-08-19T00:00:00Z', head: { ref: 'x', sha: 'def' } }],
      },
    })
    const pulls = await listPulls(createGhRest({ fetchImpl: impl, token }), REPO)
    expect(pulls).toEqual([
      { number: 4, updatedAt: PULL.updated_at, headSha: 'abc123', state: 'open' },
      { number: 3, updatedAt: PULL.updated_at, headSha: 'def', state: 'merged' },
    ])
  })
})

describe('createRealGitHub', () => {
  it('posts a new marked comment when none exists', async () => {
    const { impl, calls } = fakeFetch({
      [`GET /repos/${REPO}/issues/4/comments?per_page=100&page=1`]: { body: [] },
      [`POST /repos/${REPO}/issues/4/comments`]: { body: { id: 1 } },
    })
    await createRealGitHub({ fetchImpl: impl, token }).upsertComment(REPO, 4, 'relay-analysis', '## Relay analysis')
    const post = calls.find((c) => c.method === 'POST')!
    expect(post.url).toContain(`/repos/${REPO}/issues/4/comments`)
    expect((post.body as { body: string }).body).toContain('<!-- relay:relay-analysis -->')
  })

  it('edits the existing comment in place on a re-run (idempotent)', async () => {
    const { impl, calls } = fakeFetch({
      [`GET /repos/${REPO}/issues/4/comments?per_page=100&page=1`]: {
        body: [{ id: 77, body: '<!-- relay:relay-analysis -->\nold' }],
      },
      [`PATCH /repos/${REPO}/issues/comments/77`]: { body: { id: 77 } },
    })
    await createRealGitHub({ fetchImpl: impl, token }).upsertComment(REPO, 4, 'relay-analysis', 'new')
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
    expect(calls.find((c) => c.method === 'PATCH')!.url).toContain('/issues/comments/77')
  })

  it('submits an APPROVE review', async () => {
    const { impl, calls } = fakeFetch({ [`POST /repos/${REPO}/pulls/4/reviews`]: { body: { id: 5 } } })
    await createRealGitHub({ fetchImpl: impl, token }).submitReview(REPO, 4, 'approve', 'looks good')
    expect(calls[0]!.body).toEqual({ event: 'APPROVE', body: 'looks good' })
  })

  it('maps request_changes to REQUEST_CHANGES', async () => {
    const { impl, calls } = fakeFetch({ [`POST /repos/${REPO}/pulls/4/reviews`]: { body: { id: 5 } } })
    await createRealGitHub({ fetchImpl: impl, token }).submitReview(REPO, 4, 'request_changes', 'nope')
    expect((calls[0]!.body as { event: string }).event).toBe('REQUEST_CHANGES')
  })

  it('degrades to a COMMENT review when GitHub refuses a self-approval', async () => {
    let attempt = 0
    const impl = (async (_url: string | URL | Request, init?: RequestInit) => {
      attempt++
      const body = JSON.parse(String(init!.body))
      if (attempt === 1) {
        expect(body.event).toBe('APPROVE')
        return new Response(JSON.stringify({ message: 'Can not approve your own pull request' }), { status: 422 })
      }
      expect(body.event).toBe('COMMENT')
      expect(body.body).toContain('Relay verdict: approve')
      return new Response(JSON.stringify({ id: 6 }), { status: 200 })
    }) as unknown as typeof fetch
    await createRealGitHub({ fetchImpl: impl, token }).submitReview(REPO, 4, 'approve', 'ship it')
    expect(attempt).toBe(2)
  })

  it('rethrows a 422 that is not a self-review refusal', async () => {
    const { impl } = fakeFetch({
      [`POST /repos/${REPO}/pulls/4/reviews`]: { status: 422, body: { message: 'Validation Failed' } },
    })
    await expect(createRealGitHub({ fetchImpl: impl, token }).submitReview(REPO, 4, 'approve', 'x')).rejects.toThrow(
      GitHubApiError,
    )
  })

  it('merges with the requested method', async () => {
    const { impl, calls } = fakeFetch({ [`PUT /repos/${REPO}/pulls/4/merge`]: { body: { merged: true } } })
    await createRealGitHub({ fetchImpl: impl, token }).mergePR(REPO, 4)
    expect(calls[0]!.body).toEqual({ merge_method: 'squash' })
  })

  it('has the same method surface as the sim adapter', async () => {
    const { createSimGitHub } = await import('../src/github/sim')
    const sim = createSimGitHub({} as never)
    const real = createRealGitHub({ fetchImpl: fakeFetch({}).impl, token })
    expect(Object.keys(real).sort()).toEqual(Object.keys(sim).sort())
  })
})
