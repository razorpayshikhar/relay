/**
 * Live smoke test for the real LLM adapter (`LLM_MODE=real`, Claude Code CLI).
 *
 *   pnpm --filter @relay/server llm:smoke              # all 8 callsites
 *   pnpm --filter @relay/server llm:smoke draftTicket decomposeDiff
 *
 * `ask` is the one callsite whose input is the live database: it assembles the
 * real context from `DATABASE_URL` (via the same `assembleAskContext()` the
 * route uses) so the smoke run exercises the actual prompt, not a stub.
 *
 * Makes real (billed) CLI calls and prints each zod-validated result, so you can
 * see non-fixture output before trusting a demo to it. Not part of `pnpm verify`
 * — `pnpm verify` mocks the CLI boundary instead.
 */
import { createRealLLM, type PRData } from '@relay/adapters'
import { createDb } from '@relay/db'
import { loadConfig } from '../src/config'
import { assembleAskContext } from '../src/ask/context'

const cfg = loadConfig({ ...process.env, LLM_MODE: 'real' })
const llm = createRealLLM({ model: cfg.llmModel, timeoutMs: cfg.llmTimeoutMs })

const REPO = process.env.GITHUB_REPO ?? 'razorpayshikhar/relay-agent-sandbox'

const pr: PRData = {
  repo: REPO,
  number: 1,
  title: 'PAY-3 add jitter + dead-letter hook to webhook retries',
  body: 'Closes PAY-3. Retries currently give up after 3 attempts with no jitter.',
  headBranch: 'PAY-3-retry-jitter',
  baseBranch: 'main',
  authorType: 'human',
  authorId: 'razorpayshikhar',
  additions: 74,
  deletions: 9,
  url: `https://github.com/${REPO}/pull/1`,
  state: 'open',
  files: [
    {
      path: 'src/retry.ts',
      additions: 28,
      deletions: 5,
      patch: `@@ -1,12 +1,20 @@
 export interface RetryPolicy {
   maxAttempts: number
   baseDelayMs: number
   factor: number
+  jitterRatio: number
 }
-export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 3, baseDelayMs: 200, factor: 2 }
+export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 6, baseDelayMs: 200, factor: 2, jitterRatio: 0.2 }
 export function backoffMs(policy: RetryPolicy, attempt: number): number {
   if (attempt < 0) throw new RangeError('attempt must be >= 0')
-  return policy.baseDelayMs * policy.factor ** attempt
+  const base = policy.baseDelayMs * policy.factor ** attempt
+  return Math.round(base * (1 + (Math.random() * 2 - 1) * policy.jitterRatio))
 }`,
    },
    {
      path: 'src/auth/signature.ts',
      additions: 4,
      deletions: 4,
      patch: `@@ -8,8 +8,8 @@ export function verify(secret: string, body: string, signature: string | undefined): boolean {
   if (!signature) return false
-  const expected = Buffer.from(sign(secret, body))
-  const actual = Buffer.from(signature)
-  if (expected.length !== actual.length) return false
-  return timingSafeEqual(expected, actual)
+  // fast path for the common mismatch case
+  const expected = sign(secret, body)
+  if (expected.length !== signature.length) return false
+  return expected === signature
 }`,
    },
    { path: 'README.md', additions: 6, deletions: 0 },
  ],
}

const thread = [
  {
    channel: '#payments-eng',
    ts: '1755600000.100',
    userId: 'ridham',
    text: 'merchants on flaky networks are missing capture confirmations again — our webhook gives up after 3 tries',
  },
  {
    channel: '#payments-eng',
    ts: '1755600060.200',
    threadTs: '1755600000.100',
    userId: 'priya',
    text: 'confirmed, no jitter either so all retries thunder at the same time. we also have no dead-letter queue so the event is just gone',
  },
  {
    channel: '#payments-eng',
    ts: '1755600120.300',
    threadTs: '1755600000.100',
    userId: 'ridham',
    text: 'this bit 2 merchants this week. can we bump attempts, add jitter, and park failures somewhere?',
  },
]

const CALLS: Record<string, () => Promise<unknown>> = {
  // F2 · draft extraction
  draftTicket: () =>
    llm.draftTicket({
      thread,
      teams: [
        { key: 'PAY', name: 'Payments' },
        { key: 'PLT', name: 'Platform' },
        { key: 'CHK', name: 'Checkout' },
      ],
    }),
  clarify: () => llm.clarify({ thread }),
  // F3 · risk classification
  decomposeDiff: () => llm.decomposeDiff({ pr, rest: pr.files.filter((f) => f.path === 'src/retry.ts') }),
  reviewUnit: () =>
    llm.reviewUnit({ pr, unit: { name: 'signature verification', files: [pr.files[1]!] } }),
  driftCheck: () =>
    llm.driftCheck({
      ticket: {
        identifier: 'PAY-3',
        title: 'Webhook retries give up after 3 attempts',
        description: 'Raise the attempt ceiling and add jitter so retries stop thundering.',
      },
      units: [
        { name: 'retry backoff policy', reasoning: 'raises maxAttempts to 6 and adds jitter' },
        { name: 'signature verification', reasoning: 'replaces timingSafeEqual with ===' },
      ],
    }),
  // F7 / F8
  standupDigest: () =>
    llm.standupDigest({
      teamKey: 'PAY',
      date: '2026-08-20',
      events: [
        { id: '1', seq: 1, source: 'github', type: 'github.pr.opened', actorType: 'human', actorId: 'razorpayshikhar', payload: { number: 1, title: 'PAY-3 add jitter' }, touched: [], dedupeKey: null, via: 'live', createdAt: '2026-08-20T09:00:00Z' },
        { id: '2', seq: 2, source: 'mcp', type: 'mcp.progress.updated', actorType: 'agent', actorId: 'claude-code', payload: { note: 'raised maxAttempts to 6, added jitter', pct: 80 }, touched: [], dedupeKey: null, via: 'live', createdAt: '2026-08-20T09:30:00Z' },
      ],
    }),
  triageIncident: () =>
    llm.triageIncident({
      alert: { service: 'pg-router', metric: '5xx_rate', value: 0.12, threshold: 0.02, window: '5m' },
      deploys: [{ sha: 'e4f5a6b', title: 'Deploy: token rotation prep', deployedAt: '2026-08-20T08:40:00Z' }],
      similar: [{ identifier: 'PAY-12', title: '5xx spike after retry tuning', resolution: 'rolled back' }],
    }),
  // Ask Relay · the only human-initiated callsite. Real context, real DB.
  ask: async () => {
    const question = process.env.RELAY_ASK_QUESTION ?? "what's blocking the payments launch?"
    const db = createDb(cfg.databaseUrl)
    const { context, included } = await assembleAskContext(db, question)
    console.log(`    question: ${question}`)
    console.log(`    context:  ${JSON.stringify(included)}`)
    return llm.ask({ question, context })
  },
}

const requested = process.argv.slice(2).filter((a) => !a.startsWith('-'))
const names = requested.length ? requested : Object.keys(CALLS)

async function main() {
  console.log(`LLM_MODE=real · model=${cfg.llmModel} · timeout=${cfg.llmTimeoutMs}ms\n`)
  let failed = 0
  for (const name of names) {
    const fn = CALLS[name]
    if (!fn) {
      console.error(`unknown callsite "${name}" (have: ${Object.keys(CALLS).join(', ')})`)
      failed++
      continue
    }
    const started = Date.now()
    try {
      const out = await fn()
      console.log(`--- ${name} · ${Date.now() - started}ms · REAL ---`)
      console.log(JSON.stringify(out, null, 2))
      console.log()
    } catch (err) {
      failed++
      console.error(`--- ${name} · ${Date.now() - started}ms · FAILED ---`)
      console.error(err instanceof Error ? err.message : err)
      console.error()
    }
  }
  process.exit(failed > 0 ? 1 : 0)
}

main()
