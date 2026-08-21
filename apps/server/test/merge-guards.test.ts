import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SANDBOX_REPO,
  MergeRefusedError,
  OPT_IN_REAL_REPOS,
  canMerge,
  type MergeContext,
} from '../src/agent-run/guards'

/**
 * Guard 5 — merging — as pure functions.
 *
 * Merging is the only thing in Relay that lands code on a base branch, so its
 * guard is tested the same way the push guards are: every refusal reason on its
 * own, and the one combination that is allowed spelled out in full so widening
 * it is impossible to do quietly.
 */

/** The one shape that is allowed: real mode, the sandbox, `pr` autonomy, an open
 * and mergeable PR, and nothing left for a human to decide. */
function ready(over: Partial<MergeContext> = {}): MergeContext {
  return {
    repo: DEFAULT_SANDBOX_REPO,
    githubMode: 'real',
    autonomy: 'pr',
    sandboxRepo: DEFAULT_SANDBOX_REPO,
    prState: 'open',
    mergeable: true,
    unresolvedUnits: 0,
    ...over,
  }
}

const codes = (ctx: MergeContext) => canMerge(ctx).refusals.map((r) => r.code)

describe('canMerge — the allowed shape', () => {
  it('allows exactly one configuration: real mode, the sandbox repo, pr autonomy, open+mergeable, zero unresolved units', () => {
    const verdict = canMerge(ready())
    expect(verdict.allowed).toBe(true)
    expect(verdict.refusals).toEqual([])
  })

  it('accepts the repo in any form it might arrive in (url, ssh, trailing .git)', () => {
    for (const repo of [
      `https://github.com/${DEFAULT_SANDBOX_REPO}`,
      `git@github.com:${DEFAULT_SANDBOX_REPO}.git`,
      `${DEFAULT_SANDBOX_REPO}/`,
    ]) {
      expect(canMerge(ready({ repo })).allowed).toBe(true)
    }
  })
})

describe('canMerge — mode', () => {
  it('refuses in sim mode, and says the reviews never left the simulator', () => {
    const verdict = canMerge(ready({ githubMode: 'sim', autonomy: 'pr' }))
    expect(verdict.allowed).toBe(false)
    expect(verdict.refusals.map((r) => r.code)).toContain('mode_simulated')
    expect(verdict.refusals.find((r) => r.code === 'mode_simulated')!.message).toMatch(
      /recorded in the simulator and never sent to GitHub/,
    )
  })

  it('sim mode cannot be talked round by the autonomy flag', () => {
    // The flag is what opens a *push*; it has never been able to make the sim
    // adapters reach the network, and it must not open a merge either.
    expect(canMerge(ready({ githubMode: 'sim', autonomy: 'pr' })).allowed).toBe(false)
  })
})

describe('canMerge — the autonomy ladder', () => {
  it.each(['local', 'branch', undefined, '', 'PR', 'yes'] as (string | undefined)[])(
    'refuses when RELAY_AGENT_AUTONOMY is %s (only the exact string `pr` counts)',
    (autonomy) => {
      expect(codes(ready({ autonomy }))).toContain('autonomy_too_low')
    },
  )

  it('refuses an opted-in razorpay repo even with autonomy=pr — it is capped at `branch`', () => {
    const repo = OPT_IN_REAL_REPOS[0]
    const verdict = canMerge(ready({ repo, sandboxRepo: repo }))
    expect(verdict.allowed).toBe(false)
    // Two independent refusals, either of which alone is enough: the owner block
    // (no opt-in escape for merging) and the `branch` cap via resolveAutonomy.
    expect(verdict.refusals.map((r) => r.code)).toEqual(
      expect.arrayContaining(['repo_forbidden', 'autonomy_too_low']),
    )
    expect(verdict.refusals.find((r) => r.code === 'autonomy_too_low')!.message).toMatch(/capped at `branch`/)
  })
})

describe('canMerge — the repo', () => {
  it('refuses any razorpay-owned repo, in any form, with no opt-in escape', () => {
    for (const repo of [
      'razorpay/pg-router',
      'RAZORPAY/pg-router',
      'https://github.com/razorpay/dcs',
      'git@github.com:razorpay/dcs.git',
    ]) {
      expect(codes(ready({ repo, sandboxRepo: repo }))).toContain('repo_forbidden')
    }
  })

  it('refuses a repo that is not the configured sandbox', () => {
    expect(codes(ready({ repo: 'someone/else' }))).toContain('repo_not_sandbox')
  })

  it('refuses a malformed repo rather than guessing at it', () => {
    expect(codes(ready({ repo: 'not-a-repo', sandboxRepo: 'not-a-repo' }))).toContain('repo_not_sandbox')
  })
})

describe('canMerge — the pull request', () => {
  it.each(['merged', 'closed'] as const)('refuses a %s pull request', (prState) => {
    expect(codes(ready({ prState }))).toContain('pr_not_open')
  })

  it('refuses when GitHub says the PR is not mergeable', () => {
    const verdict = canMerge(ready({ mergeable: false }))
    expect(verdict.refusals.find((r) => r.code === 'pr_not_mergeable')!.message).toMatch(/conflicts or a failing/)
  })

  it('refuses `mergeable: null` as "still being tested", not as a no', () => {
    const verdict = canMerge(ready({ mergeable: null }))
    expect(verdict.allowed).toBe(false)
    expect(verdict.refusals.find((r) => r.code === 'pr_not_mergeable')!.message).toMatch(/has not finished testing/)
  })
})

describe('canMerge — the human gate', () => {
  it('refuses while any review unit is unresolved, and counts them', () => {
    const verdict = canMerge(ready({ unresolvedUnits: 3 }))
    expect(verdict.allowed).toBe(false)
    expect(verdict.refusals.find((r) => r.code === 'units_unresolved')!.message).toMatch(
      /3 review units still want a decision/,
    )
  })

  it('is singular for one unit', () => {
    expect(canMerge(ready({ unresolvedUnits: 1 })).refusals.find((r) => r.code === 'units_unresolved')!.message).toMatch(
      /1 review unit still wants a decision/,
    )
  })

  it('reports every reason at once, not just the first', () => {
    const verdict = canMerge({
      repo: 'razorpay/pg-router',
      githubMode: 'sim',
      autonomy: undefined,
      sandboxRepo: DEFAULT_SANDBOX_REPO,
      prState: 'closed',
      mergeable: false,
      unresolvedUnits: 2,
    })
    expect(verdict.allowed).toBe(false)
    expect(verdict.refusals.map((r) => r.code).sort()).toEqual([
      'autonomy_too_low',
      'mode_simulated',
      'pr_not_mergeable',
      'pr_not_open',
      'repo_forbidden',
      'repo_not_sandbox',
      'units_unresolved',
    ])
  })
})

describe('MergeRefusedError', () => {
  it('carries every refusal and reads as one sentence', () => {
    const verdict = canMerge(ready({ githubMode: 'sim' }))
    const err = new MergeRefusedError(verdict.refusals)
    expect(err.code).toBe('merge_refused')
    expect(err.refusals).toHaveLength(verdict.refusals.length)
    expect(err.message).toMatch(/refusing to merge/)
  })
})
