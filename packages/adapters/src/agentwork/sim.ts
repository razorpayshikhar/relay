import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { Db } from '@relay/db'
import type { PRFile } from '../types'
import { seedSimPR } from '../github/sim'
import type {
  CodingAgentPort,
  CodingAgentRequest,
  CodingAgentResult,
  CreatePRInput,
  CreatedPR,
  GitCommit,
  GitPort,
  PullRequestPort,
} from './types'

/**
 * Simulated agent work: zero credentials, zero network, fully deterministic.
 *
 * This is not a second implementation of the loop — the runner, the guards, the
 * event sequence and the UI are identical to real mode. Only these three
 * adapters change, so `GITHUB_MODE=sim` is a demo you can run on a plane and
 * `GITHUB_MODE=real` is the same code with the network attached.
 */

/** Visible pacing so a demo watcher sees progress stream in. Read per call, not
 * at module load, so a test or a caller can set it to 0. */
function stepMs(override?: number): number {
  return override ?? Number(process.env.RELAY_AGENT_SIM_STEP_MS ?? 900)
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(t)
      reject(new Error('aborted'))
    }
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * The scripted session. The diff it "writes" deliberately mirrors what the
 * first real agent run in this repo actually did (see docs/BUILDLOG.md): a
 * retry/jitter change, its call site, a test, a README line — and one
 * out-of-scope touch under `src/auth/**`, which `policy/risk.yaml` buckets as
 * `needs_human`. That last file is why a sim run still produces an Inbox
 * decision card and a drift warning: the simulation reproduces the real run's
 * scope creep instead of pretending an agent is tidier than it is.
 */
function simEdits(identifier: string, title: string): PRFile[] {
  return [
    {
      path: 'src/retry.ts',
      additions: 18,
      deletions: 4,
      patch: [
        '@@ -1,8 +1,22 @@',
        ' export interface RetryPolicy {',
        '   maxAttempts: number',
        '   baseDelayMs: number',
        '+  /** 0..1 — fraction of the computed delay to randomise away. */',
        '+  jitterRatio: number',
        ' }',
        '',
        '-export function nextDelay(p: RetryPolicy, attempt: number): number {',
        '-  return p.baseDelayMs * 2 ** attempt',
        '+export function nextDelay(p: RetryPolicy, attempt: number, rand = Math.random): number {',
        '+  const raw = p.baseDelayMs * 2 ** attempt',
        '+  const jitter = raw * p.jitterRatio * rand()',
        '+  return Math.round(raw - jitter)',
        ' }',
      ].join('\n'),
    },
    {
      path: 'src/webhook.ts',
      additions: 9,
      deletions: 2,
      patch: [
        '@@ -14,7 +14,14 @@',
        '   for (let attempt = 0; attempt < policy.maxAttempts; attempt++) {',
        '     const ok = await deliver(event)',
        '     if (ok) return',
        '-    await sleep(nextDelay(policy, attempt))',
        '+    await sleep(nextDelay(policy, attempt))',
        '+    if (attempt === policy.maxAttempts - 1) {',
        '+      await deadLetter(event, `gave up after ${policy.maxAttempts} attempts`)',
        '+    }',
        '   }',
      ].join('\n'),
    },
    {
      path: 'test/retry.test.ts',
      additions: 34,
      deletions: 0,
      patch: [
        '@@ -1,3 +1,37 @@',
        "+it('spreads retries with jitter instead of a fixed backoff', () => {",
        "+  const p = { maxAttempts: 5, baseDelayMs: 100, jitterRatio: 0.2 }",
        '+  expect(nextDelay(p, 3, () => 1)).toBeLessThan(nextDelay(p, 3, () => 0))',
        '+})',
      ].join('\n'),
    },
    {
      path: 'README.md',
      additions: 6,
      deletions: 1,
      patch: [
        '@@ -20,1 +20,6 @@',
        '-Retries use a fixed exponential backoff.',
        '+Retries use exponential backoff with jitter (`jitterRatio`), and the final',
        `+failed attempt is dead-lettered. See ${identifier}.`,
      ].join('\n'),
    },
    {
      path: 'src/auth/signature.ts',
      additions: 3,
      deletions: 3,
      patch: [
        '@@ -8,7 +8,7 @@',
        '-  return provided === expected',
        '+  return timingSafeEqual(Buffer.from(provided), Buffer.from(expected))',
      ].join('\n'),
    },
  ].map((f) => ({ ...f, patch: `${f.patch}\n// ${title}` }))
}

export function createSimCodingAgent(opts: { stepMs?: number } = {}): CodingAgentPort {
  return {
    async run(req: CodingAgentRequest): Promise<CodingAgentResult> {
      if (req.signal?.aborted) return { ok: false, summary: '', error: 'cancelled' }
      const pace = stepMs(opts.stepMs)
      const identifier = req.task?.identifier ?? 'UNKNOWN-0'
      const title = req.task?.title ?? 'untitled'

      const script: { note: string; pct: number }[] = [
        { note: `Picked up ${identifier}. Reading the context capsule.`, pct: 10 },
        {
          note: `Plan: ${title.toLowerCase()} — add a jitterRatio to RetryPolicy, apply it in nextDelay(), and dead-letter the final failed attempt.`,
          pct: 30,
        },
        { note: 'Implemented src/retry.ts and threaded it through src/webhook.ts.', pct: 55 },
        { note: 'Added a regression test in test/retry.test.ts. Suite is green (14 passing).', pct: 75 },
        {
          note: 'Also tightened the signature comparison in src/auth/signature.ts while I was in there — flagging it, it is outside this ticket.',
          pct: 88,
        },
      ]

      for (const step of script) {
        try {
          await sleep(pace, req.signal)
        } catch {
          return { ok: false, summary: '', error: 'cancelled' }
        }
        if (req.signal?.aborted) return { ok: false, summary: '', error: 'cancelled' }
        await req.onNarrate?.({ kind: 'progress', note: step.note, pct: step.pct })
      }

      return {
        ok: true,
        summary: [
          `Implemented ${identifier} (${title}).`,
          '',
          '- `src/retry.ts` — `RetryPolicy.jitterRatio`, applied in `nextDelay()`',
          '- `src/webhook.ts` — dead-letter the final failed attempt',
          '- `test/retry.test.ts` — regression test for jittered backoff',
          '- `src/auth/signature.ts` — constant-time signature comparison (out of scope, flagged)',
        ].join('\n'),
        edits: simEdits(identifier, title),
        costUsd: 0,
        turns: script.length,
      }
    },
  }
}

/**
 * Sim git. There is no working tree, so `commitAll` commits exactly the diff the
 * simulated session handed over and the sha is a deterministic hash of it —
 * replaying the same run produces the same sha.
 */
export function createSimGit(opts: { repo: string; defaultBranch?: string }): GitPort {
  return {
    async originRepo() {
      return opts.repo
    },
    async defaultBranch() {
      return opts.defaultBranch ?? 'main'
    },
    async startBranch() {
      /* no working tree to switch */
    },
    async commitAll(_cwd, message, edits): Promise<GitCommit | null> {
      const files = edits ?? []
      if (files.length === 0) return null
      const sha = createHash('sha1')
        .update(message)
        .update(files.map((f) => `${f.path}:${f.additions}:${f.deletions}`).join('|'))
        .digest('hex')
      return { sha, files, skipped: [] }
    },
    async push() {
      /* nothing leaves the machine in sim mode — that is the point */
    },
  }
}

/** Sim PRs land in `sim_state` as `github_pr` rows, which is exactly what the
 * existing sim `GitHubPort.getPR` reads — so the F3 decomposition pipeline
 * consumes a simulated PR through its normal path with no special casing. */
export function createSimPullRequests(db: Db): PullRequestPort {
  return {
    async createPR(repo: string, input: CreatePRInput): Promise<CreatedPR> {
      const existing = await db.execute(sql`
        select state from sim_state
        where kind = 'github_pr' and key like ${`${repo}#%`}
      `)
      const rows = existing.rows as { state: { number?: number; headBranch?: string; state?: string } }[]

      const reusable = rows.find((r) => r.state?.headBranch === input.head && r.state?.state === 'open')
      if (reusable?.state.number) {
        const number = reusable.state.number
        await seedSimPR(db, prData(repo, number, input))
        return { number, url: simUrl(repo, number), headSha: input.headSha, reused: true }
      }

      // Sim PR numbers start well above the fixtures' (#101…#210) so a simulated
      // agent PR is never confused with a replayed one.
      const highest = rows.reduce((max, r) => Math.max(max, Number(r.state?.number ?? 0)), 0)
      const number = Math.max(highest + 1, 501)
      await seedSimPR(db, prData(repo, number, input))
      return { number, url: simUrl(repo, number), headSha: input.headSha, reused: false }
    },
  }
}

function simUrl(repo: string, number: number): string {
  return `https://github.com/${repo}/pull/${number}`
}

function prData(repo: string, number: number, input: CreatePRInput) {
  const files = input.files ?? []
  return {
    repo,
    number,
    title: input.title,
    body: input.body,
    headBranch: input.head,
    baseBranch: input.base,
    authorType: 'agent' as const,
    authorId: input.authorId ?? 'relay-agent',
    additions: input.additions ?? files.reduce((s, f) => s + f.additions, 0),
    deletions: input.deletions ?? files.reduce((s, f) => s + f.deletions, 0),
    files,
    url: simUrl(repo, number),
    state: 'open' as const,
  }
}
