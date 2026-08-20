import { describe, expect, it } from 'vitest'
import { readdirSync } from 'node:fs'
import { taskPlanOutputSchema } from '@relay/shared'
import { createRealLLM } from '../src/llm/real'
import { createFixtureLLM, matchTaskPlanFixture, splitPlanSlug } from '../src/llm/fixture'
import { buildPrompt, TEMPLATES } from '../src/llm/prompts'
import type { ClaudeCliResult, ClaudeCliRunner } from '../src/llm/real'

/**
 * `LLMPort.planTaskWork` — the intelligence layer a simulated agent run now
 * reasons through instead of replaying a hardcoded script.
 *
 * Three things are load-bearing and each has a test here:
 *
 *  1. the schema, because the sim `GitPort` commits the plan's diff verbatim;
 *  2. **per-ticket** fixture selection, because "every ticket does the same
 *     work" is the exact bug being fixed;
 *  3. honest degradation — an unknown ticket must reach a plan that says it is
 *     generic, never a confident plan about files nobody looked at.
 */

const PLAN_DIR = new URL('../../../fixtures/llm/planTaskWork/', import.meta.url).pathname

function slugs(): string[] {
  return readdirSync(PLAN_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -'.json'.length))
    .filter((s) => s !== 'default')
}

function envelope(result: string): string {
  return JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, total_cost_usd: 0.004 })
}

function runnerReturning(res: Partial<ClaudeCliResult>, spy?: (args: string[], prompt: string) => void): ClaudeCliRunner {
  return async (args, prompt) => {
    spy?.(args, prompt)
    return { code: 0, stdout: '', stderr: '', timedOut: false, ...res }
  }
}

const TICKET = {
  ticket: { identifier: 'CHK-1', title: 'Checkout drop-off on 3DS redirect', description: '3DS redirect loses the session.' },
  repo: 'razorpayshikhar/relay-agent-sandbox',
  repoFiles: ['README.md', 'src/auth/signature.ts', 'src/retry.ts'],
}

describe('taskPlanOutputSchema', () => {
  it('accepts a minimal plan and fills the optional halves in', () => {
    const plan = taskPlanOutputSchema.parse({ steps: [{ note: 'did it', pct: 50 }] })
    expect(plan).toEqual({ approach: '', steps: [{ note: 'did it', pct: 50 }], files: [], summary: '', generic: false, notes: [] })
  })

  it('requires at least one narration step — a silent run is not a run', () => {
    expect(() => taskPlanOutputSchema.parse({ steps: [] })).toThrow()
  })

  it('refuses a pct outside 1-99, because the runner owns 100', () => {
    expect(() => taskPlanOutputSchema.parse({ steps: [{ note: 'x', pct: 100 }] })).toThrow()
    expect(() => taskPlanOutputSchema.parse({ steps: [{ note: 'x', pct: 0 }] })).toThrow()
    expect(() => taskPlanOutputSchema.parse({ steps: [{ note: 'x', pct: 12.5 }] })).toThrow()
  })

  it('refuses a file with no path, since the path is what gets committed', () => {
    expect(() => taskPlanOutputSchema.parse({ steps: [{ note: 'x', pct: 1 }], files: [{ path: '' }] })).toThrow()
  })

  it('defaults a file’s patch and why rather than dropping the file', () => {
    const plan = taskPlanOutputSchema.parse({ steps: [{ note: 'x', pct: 1 }], files: [{ path: 'src/a.ts' }] })
    expect(plan.files[0]).toEqual({ path: 'src/a.ts', why: '', patch: '' })
  })
})

describe('the planTaskWork prompt', () => {
  it('tells the model to ground paths in the repo listing and to admit when it cannot', () => {
    const rules = TEMPLATES.planTaskWork.rules!.join('\n')
    expect(rules).toMatch(/repoFiles/)
    expect(rules).toMatch(/generic/)
    expect(rules).toMatch(/Never invent a path/i)
  })

  it('embeds the ticket and the real file list in the prompt body', () => {
    const p = buildPrompt('planTaskWork', TICKET)
    expect(p).toContain('Task (planTaskWork)')
    expect(p).toContain('Checkout drop-off on 3DS redirect')
    expect(p).toContain('src/auth/signature.ts')
    expect(p).toContain('"steps"')
  })
})

describe('createRealLLM.planTaskWork', () => {
  it('validates a well-formed plan and returns it', async () => {
    const seen: { prompt: string }[] = []
    const llm = createRealLLM({
      run: runnerReturning(
        {
          stdout: envelope(
            JSON.stringify({
              approach: 'Carry the session in a signed state parameter.',
              steps: [{ note: 'Read the capsule.', pct: 20 }],
              files: [{ path: 'src/checkout/session.ts', why: 'new', patch: '@@ -0,0 +1 @@\n+x\n' }],
              summary: 'Signed state.',
              generic: false,
              notes: [],
            }),
          ),
        },
        (_a, prompt) => seen.push({ prompt }),
      ),
    })
    const plan = await llm.planTaskWork(TICKET)
    expect(plan.steps).toHaveLength(1)
    expect(plan.files[0]!.path).toBe('src/checkout/session.ts')
    expect(seen[0]!.prompt).toContain('Task (planTaskWork)')
  })

  it('throws on a schema mismatch, so the run fails honestly instead of half-planning', async () => {
    const llm = createRealLLM({ run: runnerReturning({ stdout: envelope('{"steps":"nope"}') }) })
    await expect(llm.planTaskWork(TICKET)).rejects.toThrow()
  })

  it('throws on a timeout, with the callsite named', async () => {
    const llm = createRealLLM({ run: runnerReturning({ timedOut: true, code: null }), timeoutMs: 900 })
    await expect(llm.planTaskWork(TICKET)).rejects.toThrow(/timed out after 900ms on planTaskWork/)
  })
})

describe('fixture keying · one authored plan per seeded ticket', () => {
  it('splits a slug into its identifier and its title tokens', () => {
    expect(splitPlanSlug('pay-1-webhook-retries-drop-after-3-attempts')).toEqual({
      identifier: 'PAY-1',
      tokens: ['webhook', 'retries', 'drop', 'after', '3', 'attempts'],
    })
    // A slug with no TEAM-N prefix still matches on its title alone.
    expect(splitPlanSlug('some-loose-fixture').identifier).toBe('')
  })

  it('picks the right plan for every seeded ticket', () => {
    const s = slugs()
    const cases: [string, string, string][] = [
      ['PAY-1', 'Webhook retries drop after 3 attempts', 'pay-1-webhook-retries-drop-after-3-attempts'],
      ['PAY-2', 'UPI autopay mandate renewal fails silently', 'pay-2-upi-autopay-mandate-renewal-fails-silently'],
      ['PAY-3', 'Refund ledger mismatch on partial capture', 'pay-3-refund-ledger-mismatch-on-partial-capture'],
      ['PAY-4', 'Token rotation job needs backoff', 'pay-4-token-rotation-job-needs-backoff'],
      ['PLT-1', 'SDK v3 breaking change in auth client', 'plt-1-sdk-v3-breaking-change-in-auth-client'],
      ['PLT-2', 'Rate limiter misconfigured for burst traffic', 'plt-2-rate-limiter-misconfigured-for-burst-traffic'],
      ['PLT-3', 'CI flakiness in integration suite', 'plt-3-ci-flakiness-in-integration-suite'],
      ['CHK-1', 'Checkout drop-off on 3DS redirect', 'chk-1-checkout-drop-off-on-3ds-redirect'],
      ['CHK-2', 'Coupon stacking bug on cart page', 'chk-2-coupon-stacking-bug-on-cart-page'],
      ['CHK-3', 'Address autofill breaks on Safari', 'chk-3-address-autofill-breaks-on-safari'],
    ]
    for (const [id, title, expected] of cases) {
      expect(matchTaskPlanFixture(id, title, s), `${id} — ${title}`).toBe(expected)
    }
  })

  it('will not serve a plan on an identifier match alone — the title has to agree', () => {
    // The trap: PAY-3 is the refund-ledger ticket in the seed, but a *different*
    // PAY-3 about webhook retries must get the webhook plan, not the ledger one.
    // Matching on identifier only is how the old script felt plausible.
    expect(matchTaskPlanFixture('PAY-3', 'Webhook retries give up after 3 attempts', slugs())).toBe(
      'pay-1-webhook-retries-drop-after-3-attempts',
    )
  })

  it('returns null rather than the nearest miss', () => {
    expect(matchTaskPlanFixture('ZZZ-9', 'Something nobody has ever written a plan for', slugs())).toBeNull()
    expect(matchTaskPlanFixture('PAY-6', 'This is optional', slugs())).toBeNull()
    // A near-neighbour is still a miss: half the tokens is below the threshold.
    expect(matchTaskPlanFixture('PLT-9', 'auth client change', slugs())).toBeNull()
  })

  it('is deterministic and order-independent', () => {
    const forwards = matchTaskPlanFixture('CHK-1', 'Checkout drop-off on 3DS redirect', slugs())
    const backwards = matchTaskPlanFixture('CHK-1', 'Checkout drop-off on 3DS redirect', [...slugs()].reverse())
    expect(backwards).toBe(forwards)
  })
})

describe('createFixtureLLM.planTaskWork', () => {
  const llm = createFixtureLLM()

  it('answers a seeded ticket with a plan grounded in files the sandbox has', async () => {
    const plan = await llm.planTaskWork({
      ticket: { identifier: 'PLT-1', title: 'SDK v3 breaking change in auth client' },
      repo: 'razorpayshikhar/relay-agent-sandbox',
      repoFiles: [],
    })
    expect(plan.generic).toBe(false)
    expect(plan.files.map((f) => f.path)).toContain('src/auth/signature.ts')
    expect(plan.steps.map((s) => s.pct)).toEqual([...plan.steps.map((s) => s.pct)].sort((a, b) => a - b))
    expect(plan.steps.at(-1)!.pct).toBeLessThan(100)
    for (const f of plan.files) expect(f.patch).toMatch(/^@@ /)
  })

  it('gives different tickets genuinely different plans', async () => {
    const ask = (identifier: string, title: string) =>
      llm.planTaskWork({ ticket: { identifier, title }, repo: 'o/r', repoFiles: [] })
    const [chk, plt, pay] = await Promise.all([
      ask('CHK-1', 'Checkout drop-off on 3DS redirect'),
      ask('PLT-1', 'SDK v3 breaking change in auth client'),
      ask('PAY-3', 'Refund ledger mismatch on partial capture'),
    ])
    const paths = [chk, plt, pay].map((p) => p.files.map((f) => f.path).join())
    expect(new Set(paths).size).toBe(3)
    const first = [chk, plt, pay].map((p) => p.steps[0]!.note)
    expect(new Set(first).size).toBe(3)
    // No fixture may reach for the retired script's file.
    expect(paths.join()).not.toContain('src/retry.ts')
  })

  it('degrades an unknown ticket to a plan that says it is generic, with no files', async () => {
    const plan = await llm.planTaskWork({
      ticket: { identifier: 'ZZZ-9', title: 'Something nobody has ever written a plan for' },
      repo: 'o/r',
      repoFiles: [],
    })
    expect(plan.generic).toBe(true)
    expect(plan.files).toEqual([])
    expect(plan.notes.join(' ')).toMatch(/LLM_MODE=real/)
  })

  it('every shipped plan fixture parses and stays inside the schema', async () => {
    for (const slug of slugs()) {
      const { identifier, tokens } = splitPlanSlug(slug)
      const plan = await llm.planTaskWork({
        ticket: { identifier, title: tokens.join(' ') },
        repo: 'o/r',
        repoFiles: [],
      })
      expect(plan.steps.length, slug).toBeGreaterThan(0)
      expect(plan.summary.length, slug).toBeGreaterThan(0)
    }
  })
})
