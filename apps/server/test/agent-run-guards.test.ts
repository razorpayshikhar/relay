import { describe, expect, it } from 'vitest'
import {
  AgentRunGuardError,
  assertPushableBranch,
  assertSandboxRepo,
  canReachGitHub,
  computeBranch,
  normalizeRepo,
  resolveAutonomy,
  resolveSandboxRepo,
} from '../src/agent-run/guards'

/**
 * The four non-negotiable bounds on an autonomous run, as code. Every case here
 * is a thing a coding agent must never be able to do, so these are hard throws
 * rather than warnings — the runner calls them before spawning AND again before
 * the push, so a run whose config changed mid-flight is still stopped.
 */

describe('guard 1 · sandbox repo only', () => {
  const sandbox = 'razorpayshikhar/relay-agent-sandbox'

  it('accepts the configured sandbox repo', () => {
    expect(() => assertSandboxRepo({ target: sandbox, sandboxRepo: sandbox })).not.toThrow()
  })

  it('hard-fails on a razorpay-owned target, even if it is what was configured', () => {
    // Both args agree — this is *not* a mismatch, it is a forbidden owner. If
    // the only check were "target === configured", setting RELAY_SANDBOX_REPO=
    // razorpay/pg-router would sail straight through to a real push.
    expect(() => assertSandboxRepo({ target: 'razorpay/pg-router', sandboxRepo: 'razorpay/pg-router' })).toThrow(
      AgentRunGuardError,
    )
    try {
      assertSandboxRepo({ target: 'razorpay/pg-router', sandboxRepo: 'razorpay/pg-router' })
    } catch (err) {
      expect((err as AgentRunGuardError).code).toBe('repo_forbidden')
      expect((err as Error).message).toMatch(/razorpay/i)
    }
  })

  it('is case- and form-insensitive about the forbidden owner', () => {
    for (const target of [
      'Razorpay/pg-router',
      'RAZORPAY/pg-router',
      'https://github.com/razorpay/pg-router',
      'git@github.com:razorpay/pg-router.git',
      'razorpay/pg-router.git',
    ]) {
      expect(() => assertSandboxRepo({ target, sandboxRepo: target })).toThrow(/razorpay/i)
    }
  })

  it('hard-fails when the target is not the configured sandbox', () => {
    try {
      assertSandboxRepo({ target: 'someoneelse/other-repo', sandboxRepo: sandbox })
      throw new Error('expected a throw')
    } catch (err) {
      expect((err as AgentRunGuardError).code).toBe('repo_mismatch')
      expect((err as Error).message).toContain(sandbox)
    }
  })

  it('hard-fails on a malformed repo instead of guessing an owner', () => {
    for (const bad of ['', 'no-slash', 'a/b/c', '/x', 'x/']) {
      expect(() => assertSandboxRepo({ target: bad, sandboxRepo: bad })).toThrow(AgentRunGuardError)
    }
  })

  it('also refuses to run when real-mode ingest points at a razorpay repo', () => {
    // GITHUB_MODE=real GITHUB_REPO=razorpay/... means the poller is aimed at a
    // real org repo; refuse the whole run rather than silently pushing elsewhere.
    try {
      assertSandboxRepo({ target: sandbox, sandboxRepo: sandbox, ingestRepo: 'razorpay/pg-router' })
      throw new Error('expected a throw')
    } catch (err) {
      expect((err as AgentRunGuardError).code).toBe('repo_forbidden')
    }
  })

  it('refuses a real-mode ingest repo that differs from the sandbox', () => {
    expect(() =>
      assertSandboxRepo({ target: sandbox, sandboxRepo: sandbox, ingestRepo: 'someoneelse/other' }),
    ).toThrow(/repo_mismatch|does not match/i)
  })

  it('normalizeRepo strips URL/ssh/.git forms down to owner/name', () => {
    expect(normalizeRepo('https://github.com/a/b')).toBe('a/b')
    expect(normalizeRepo('git@github.com:a/b.git')).toBe('a/b')
    expect(normalizeRepo(' a/b.git ')).toBe('a/b')
  })

  it('resolveSandboxRepo never falls back to a razorpay-owned GITHUB_REPO', () => {
    // The dev default of GITHUB_REPO is razorpay/pg-router (fixtures reference
    // it); an agent run must not inherit that as its push target.
    expect(resolveSandboxRepo({ sandboxRepo: undefined, githubRepo: 'razorpay/pg-router' })).toBe(
      'razorpayshikhar/relay-agent-sandbox',
    )
    expect(resolveSandboxRepo({ sandboxRepo: undefined, githubRepo: 'me/my-sandbox' })).toBe('me/my-sandbox')
    expect(resolveSandboxRepo({ sandboxRepo: 'explicit/repo', githubRepo: 'me/other' })).toBe('explicit/repo')
  })
})

describe('guard 2 · never push the default branch', () => {
  it('computes a fresh namespaced branch carrying the identifier', () => {
    const branch = computeBranch('PAY-3', 'Webhook retries give up after 3 attempts')
    expect(branch).toBe('relay/PAY-3-webhook-retries-give-up-after')
    // extractRefs() must still find PAY-3 in the branch or the PR never links back.
    expect(/\bPAY-3\b/.test(branch)).toBe(true)
  })

  it('survives a title with no usable characters', () => {
    expect(computeBranch('PAY-9', '!!! ???')).toBe('relay/PAY-9-work')
  })

  it('rejects every spelling of a default branch', () => {
    for (const branch of ['main', 'master', 'MAIN', 'Master', 'trunk', 'develop', 'HEAD', 'refs/heads/main']) {
      expect(() => assertPushableBranch(branch)).toThrow(AgentRunGuardError)
    }
  })

  it('rejects the repo’s actual default branch even when it is unusual', () => {
    try {
      assertPushableBranch('production', { defaultBranch: 'production' })
      throw new Error('expected a throw')
    } catch (err) {
      expect((err as AgentRunGuardError).code).toBe('branch_forbidden')
    }
  })

  it('rejects malformed refs that git would resolve somewhere surprising', () => {
    for (const branch of ['', '   ', '-x', 'a..b', 'a b', 'a\nb', 'relay/', 'relay/main']) {
      expect(() => assertPushableBranch(branch)).toThrow(AgentRunGuardError)
    }
  })

  it('accepts a computed relay branch', () => {
    expect(() =>
      assertPushableBranch(computeBranch('PAY-3', 'retries'), { defaultBranch: 'main' }),
    ).not.toThrow()
  })
})

describe('guard 3 · the push+PR autonomy gate', () => {
  it('only reaches real GitHub with GITHUB_MODE=real AND RELAY_AGENT_AUTONOMY=pr', () => {
    expect(resolveAutonomy({ githubMode: 'real', autonomy: 'pr' })).toBe('pr')
    expect(canReachGitHub('pr')).toBe(true)
  })

  it('holds at a local commit in real mode without the flag', () => {
    for (const autonomy of [undefined, '', 'off', 'commit', 'PR ', 'true', 'yes']) {
      expect(resolveAutonomy({ githubMode: 'real', autonomy })).toBe('local')
    }
    expect(canReachGitHub('local')).toBe(false)
  })

  it('a stray click in a sim-mode demo can never reach GitHub, flag or no flag', () => {
    expect(resolveAutonomy({ githubMode: 'sim', autonomy: 'pr' })).toBe('simulated')
    expect(resolveAutonomy({ githubMode: 'sim', autonomy: undefined })).toBe('simulated')
    expect(canReachGitHub('simulated')).toBe(false)
  })
})
