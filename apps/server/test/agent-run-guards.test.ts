import { describe, expect, it } from 'vitest'
import {
  AgentRunGuardError,
  assertPushableBranch,
  assertSandboxRepo,
  canReachGitHub,
  computeBranch,
  describeModes,
  ModeUnavailableError,
  normalizeRepo,
  REASONING_LABEL,
  resolveAutonomy,
  resolveReasoning,
  resolveRunMode,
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

/* ------------------------------------------------------------------------- *
 * What a run *was* — the honesty layer on top of the gate.
 *
 * Guard 3 answers "may this push?". These answer "was any of that real?",
 * which is the question a demo audience actually asks and which the UI
 * previously could not answer: a fixture-scripted run and a run a real model
 * reasoned through looked identical.
 * ------------------------------------------------------------------------- */

describe('run reasoning · the three labels', () => {
  it('names the mode that did not exist before: real reasoning, no GitHub writes', () => {
    expect(resolveReasoning({ githubMode: 'sim', llmMode: 'real' })).toBe('simulated_real_reasoning')
    expect(REASONING_LABEL.simulated_real_reasoning).toBe('simulated, real reasoning')
  })

  it('calls a fixture-driven run simulated, whatever spelling of sim it is', () => {
    for (const llmMode of ['sim', 'fixture', undefined, '']) {
      expect(resolveReasoning({ githubMode: 'sim', llmMode })).toBe('simulated')
    }
    expect(REASONING_LABEL.simulated).toBe('simulated')
  })

  it('calls a real-GitHub run real, since a real session did the work', () => {
    expect(resolveReasoning({ githubMode: 'real', llmMode: 'real' })).toBe('real')
    // Even with LLM_MODE unset: GITHUB_MODE=real means a real Claude Code
    // session, and the run's own model choice is a separate variable.
    expect(resolveReasoning({ githubMode: 'real', llmMode: 'sim' })).toBe('real')
    expect(REASONING_LABEL.real).toBe('real')
  })

  it('gives every label a distinct string, so the UI cannot conflate two modes', () => {
    expect(new Set(Object.values(REASONING_LABEL)).size).toBe(3)
  })
})

describe('mode availability · what the UI is told before you click', () => {
  it('reports real available only when both variables are set', () => {
    const modes = describeModes({ githubMode: 'real', autonomy: 'pr', llmMode: 'real' })
    expect(modes).toMatchObject({ realAvailable: true, default: 'real', realBlockedBy: [], reasoning: 'real' })
  })

  it('names exactly what to set when real is unavailable, rather than staying quiet', () => {
    const modes = describeModes({ githubMode: 'sim', autonomy: undefined, llmMode: 'sim' })
    expect(modes.realAvailable).toBe(false)
    expect(modes.default).toBe('simulated')
    expect(modes.realBlockedBy).toEqual([
      { env: 'GITHUB_MODE', need: 'real', got: 'sim' },
      { env: 'RELAY_AGENT_AUTONOMY', need: 'pr', got: '(unset)' },
    ])
  })

  it('blocks on just the missing half when the other is already set', () => {
    expect(describeModes({ githubMode: 'real', autonomy: undefined, llmMode: 'real' }).realBlockedBy).toEqual([
      { env: 'RELAY_AGENT_AUTONOMY', need: 'pr', got: '(unset)' },
    ])
    expect(describeModes({ githubMode: 'sim', autonomy: 'pr', llmMode: 'real' }).realBlockedBy).toEqual([
      { env: 'GITHUB_MODE', need: 'real', got: 'sim' },
    ])
  })

  it('always offers a simulated run, and labels it by the LLM mode in force', () => {
    expect(describeModes({ githubMode: 'sim', autonomy: 'pr', llmMode: 'real' })).toMatchObject({
      simulatedAvailable: true,
      reasoning: 'simulated_real_reasoning',
    })
  })
})

describe('the per-run opt-down · narrower only, never wider', () => {
  const realServer = { githubMode: 'real' as const, autonomy: 'pr', llmMode: 'real' }
  const simServer = { githubMode: 'sim' as const, autonomy: undefined, llmMode: 'sim' }

  it('defaults to whatever the server env already permits', () => {
    expect(resolveRunMode(realServer)).toMatchObject({ githubMode: 'real', autonomy: 'pr', reasoning: 'real' })
    expect(resolveRunMode(simServer)).toMatchObject({ githubMode: 'sim', autonomy: 'simulated', reasoning: 'simulated' })
  })

  it('lets a real-capable server be asked for a simulated run — and then it is simulated all the way down', () => {
    const mode = resolveRunMode(realServer, 'simulated')
    expect(mode).toEqual({
      githubMode: 'sim',
      autonomy: 'simulated',
      // LLM_MODE=real is untouched by an opt-down, so this is the good demo mode.
      reasoning: 'simulated_real_reasoning',
      optedDown: true,
    })
    expect(canReachGitHub(mode.autonomy)).toBe(false)
  })

  it('REFUSES an escalation instead of silently simulating it', () => {
    // The failure this exists to prevent: a UI that asks for real, gets sim,
    // and says nothing.
    for (const env of [
      simServer,
      { githubMode: 'real' as const, autonomy: undefined, llmMode: 'real' },
      { githubMode: 'sim' as const, autonomy: 'pr', llmMode: 'real' },
    ]) {
      expect(() => resolveRunMode(env, 'real')).toThrow(ModeUnavailableError)
    }
  })

  it('puts the variables to set in the refusal message', () => {
    try {
      resolveRunMode(simServer, 'real')
      throw new Error('expected a throw')
    } catch (err) {
      expect(err).toBeInstanceOf(ModeUnavailableError)
      const e = err as ModeUnavailableError
      expect(e.code).toBe('real_unavailable')
      expect(e.message).toContain('GITHUB_MODE=real')
      expect(e.message).toContain('RELAY_AGENT_AUTONOMY=pr')
      expect(e.message).toMatch(/will not silently simulate/)
      expect(e.blockedBy).toHaveLength(2)
    }
  })

  it('an opt-down on an already-simulated server is a no-op, not a state change', () => {
    expect(resolveRunMode(simServer, 'simulated')).toMatchObject({ optedDown: false, autonomy: 'simulated' })
  })

  it('an opt-down cannot resurrect autonomy through the flag still being set', () => {
    // RELAY_AGENT_AUTONOMY=pr is still in the environment here; the opt-down
    // must win, because `resolveAutonomy` sees the narrowed GitHub mode.
    const mode = resolveRunMode({ githubMode: 'real', autonomy: 'pr', llmMode: 'real' }, 'simulated')
    expect(mode.autonomy).toBe('simulated')
  })
})
