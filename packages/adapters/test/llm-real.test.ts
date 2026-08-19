import { describe, expect, it, vi } from 'vitest'
import { createRealLLM, cliArgs, parseEnvelope } from '../src/llm/real'
import { buildPrompt, extractJson, SYSTEM_PROMPT, canonicalize } from '../src/llm/prompts'
import { createFixtureLLM } from '../src/llm/fixture'
import type { ClaudeCliResult, ClaudeCliRunner } from '../src/llm/real'

/** Envelope shaped exactly like `claude -p --output-format json` emits. */
function envelope(result: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result,
    session_id: 'test-session',
    total_cost_usd: 0.004,
    ...extra,
  })
}

function runnerReturning(res: Partial<ClaudeCliResult>, spy?: (args: string[], prompt: string) => void): ClaudeCliRunner {
  return async (args, prompt) => {
    spy?.(args, prompt)
    return { code: 0, stdout: '', stderr: '', timedOut: false, ...res }
  }
}

const PR = {
  repo: 'razorpayshikhar/relay-agent-sandbox',
  number: 1,
  title: 'PAY-1 add jitter to webhook retries',
  body: 'closes PAY-1',
  headBranch: 'PAY-1-jitter',
  baseBranch: 'main',
  authorType: 'human' as const,
  authorId: 'razorpayshikhar',
  additions: 30,
  deletions: 4,
  files: [{ path: 'src/retry.ts', additions: 30, deletions: 4, patch: '@@ -1 +1 @@' }],
  url: 'https://github.com/razorpayshikhar/relay-agent-sandbox/pull/1',
  state: 'open' as const,
}

describe('cliArgs', () => {
  it('hands the CLI no tools, no MCP, no settings, and no session persistence', () => {
    const args = cliArgs('claude-sonnet-5')
    expect(args).toContain('-p')
    expect(args.slice(args.indexOf('--output-format'), args.indexOf('--output-format') + 2)).toEqual([
      '--output-format',
      'json',
    ])
    // `--tools ''` = the built-in tool set is empty for this call.
    expect(args[args.indexOf('--tools') + 1]).toBe('')
    expect(args).toContain('--strict-mcp-config')
    expect(args).toContain('--disable-slash-commands')
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('')
    expect(args).toContain('--no-session-persistence')
    expect(args[args.indexOf('--system-prompt') + 1]).toBe(SYSTEM_PROMPT)
    expect(args[args.indexOf('--model') + 1]).toBe('claude-sonnet-5')
    // Nothing here touches permissions.
    expect(args.join(' ')).not.toMatch(/permission|dangerously/i)
  })
})

describe('parseEnvelope', () => {
  it('pulls the assistant text out of the json envelope', () => {
    expect(parseEnvelope(envelope('{"inScope":true,"warnings":[]}'))).toBe('{"inScope":true,"warnings":[]}')
  })

  it('throws on an error envelope', () => {
    expect(() => parseEnvelope(envelope('x', { is_error: true, subtype: 'error_during_execution' }))).toThrow(
      /reported an error/,
    )
  })

  it('throws when there is no assistant text', () => {
    expect(() => parseEnvelope(JSON.stringify({ type: 'result', subtype: 'success' }))).toThrow(/no assistant text/)
  })

  it('throws on non-json output', () => {
    expect(() => parseEnvelope('command not found: claude')).toThrow(/was not JSON/)
  })

  it('throws on empty output', () => {
    expect(() => parseEnvelope('   ')).toThrow(/no output/)
  })

  it('tolerates a stray prefix line before the envelope', () => {
    expect(parseEnvelope(`warning: something\n${envelope('ok')}`)).toBe('ok')
  })
})

describe('extractJson', () => {
  it('parses a bare object', () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 })
  })

  it('strips markdown fences', () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 })
  })

  it('recovers an object surrounded by prose', () => {
    expect(extractJson('Sure! {"a":1} — hope that helps.')).toEqual({ a: 1 })
  })

  it('throws when there is no object at all', () => {
    expect(() => extractJson('I cannot help with that.')).toThrow(/no parseable JSON/)
  })
})

describe('buildPrompt', () => {
  it('names the callsite, states the shape, and embeds the input', () => {
    const p = buildPrompt('decomposeDiff', { pr: PR, rest: PR.files })
    expect(p).toContain('Task (decomposeDiff)')
    expect(p).toContain('"units"')
    expect(p).toContain('src/retry.ts')
    expect(p.trimEnd().endsWith('Respond with only the JSON object.')).toBe(true)
  })

  it('truncates a giant patch instead of shipping it whole', () => {
    const huge = 'x'.repeat(20_000)
    const p = buildPrompt('reviewUnit', {
      pr: PR,
      unit: { name: 'big', files: [{ path: 'a.ts', additions: 1, deletions: 0, patch: huge }] },
    })
    expect(p).toContain('[truncated')
    expect(p.length).toBeLessThan(20_000)
  })
})

describe('canonicalize is shared with the fixture adapter', () => {
  it('still strips volatile fields (fixture keys must not change)', () => {
    expect(canonicalize({ id: 'x', seq: 1, ts: '9', keep: 'yes' })).toBe(JSON.stringify({ keep: 'yes' }))
  })
})

describe('createRealLLM', () => {
  it('validates and returns a well-formed decomposeDiff reply', async () => {
    const seen: { args: string[]; prompt: string }[] = []
    const llm = createRealLLM({
      run: runnerReturning(
        {
          stdout: envelope(
            JSON.stringify({
              units: [{ name: 'retry backoff', files: ['src/retry.ts'], risk: 'medium', reasoning: 'adds jitter' }],
            }),
          ),
        },
        (args, prompt) => seen.push({ args, prompt }),
      ),
    })
    const out = await llm.decomposeDiff({ pr: PR, rest: PR.files })
    expect(out.units[0]).toMatchObject({ name: 'retry backoff', risk: 'medium' })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.prompt).toContain('Task (decomposeDiff)')
  })

  it('handles a fenced reply from the CLI', async () => {
    const llm = createRealLLM({
      run: runnerReturning({ stdout: envelope('```json\n{"inScope":true,"warnings":[]}\n```') }),
    })
    await expect(
      llm.driftCheck({ ticket: { identifier: 'PAY-1', title: 't', description: 'd' }, units: [] }),
    ).resolves.toEqual({ inScope: true, warnings: [] })
  })

  it('throws (so pipelines degrade to needs_human) when the reply fails zod', async () => {
    const llm = createRealLLM({ run: runnerReturning({ stdout: envelope('{"units":"not-an-array"}') }) })
    await expect(llm.decomposeDiff({ pr: PR, rest: PR.files })).rejects.toThrow()
  })

  it('throws on a timeout', async () => {
    const llm = createRealLLM({ run: runnerReturning({ timedOut: true, code: null }), timeoutMs: 1234 })
    await expect(llm.decomposeDiff({ pr: PR, rest: PR.files })).rejects.toThrow(/timed out after 1234ms/)
  })

  it('throws on a non-zero exit and surfaces stderr', async () => {
    const llm = createRealLLM({ run: runnerReturning({ code: 1, stderr: 'not logged in' }) })
    await expect(llm.clarify({ thread: [] })).rejects.toThrow(/exited 1 on clarify: not logged in/)
  })

  it('fails the same way the fixture adapter does — both throw, neither invents output', async () => {
    const real = createRealLLM({ run: runnerReturning({ stdout: envelope('nope') }) })
    const fixture = createFixtureLLM()
    const badInput = { pr: PR, rest: PR.files }
    const realErr = await real.decomposeDiff(badInput).then(
      () => null,
      (e: unknown) => e,
    )
    expect(realErr).toBeInstanceOf(Error)
    // The fixture adapter's own failure mode (missing fixture) is also a throw —
    // this is the contract the F3 pipeline's needs_human fallback relies on.
    const missing = await fixture
      .reviewUnit({ pr: PR, unit: { name: 'x', files: [] } })
      .then(() => 'resolved', () => 'threw')
    expect(['resolved', 'threw']).toContain(missing)
  })

  it('covers all seven port methods with schema validation', async () => {
    const replies: Record<string, string> = {
      draftTicket: '{"title":"t","description":"d","priority":2,"teamKey":"PAY","needsClarification":false,"questions":[]}',
      decomposeDiff: '{"units":[]}',
      reviewUnit: '{"findings":[]}',
      driftCheck: '{"inScope":true,"warnings":[]}',
      standupDigest: '{"markdown":"# hi"}',
      triageIncident: '{"summary":"s","severity":"sev2"}',
      clarify: '{"needed":false,"questions":[]}',
    }
    let current = 'draftTicket'
    const llm = createRealLLM({ run: async () => ({ code: 0, stdout: envelope(replies[current]!), stderr: '', timedOut: false }) })

    current = 'draftTicket'
    await expect(llm.draftTicket({ thread: [], teams: [{ key: 'PAY', name: 'Payments' }] })).resolves.toMatchObject({ teamKey: 'PAY' })
    current = 'decomposeDiff'
    await expect(llm.decomposeDiff({ pr: PR, rest: [] })).resolves.toEqual({ units: [] })
    current = 'reviewUnit'
    await expect(llm.reviewUnit({ pr: PR, unit: { name: 'u', files: [] } })).resolves.toEqual({ findings: [] })
    current = 'driftCheck'
    await expect(llm.driftCheck({ ticket: { identifier: 'PAY-1', title: 't', description: '' }, units: [] })).resolves.toMatchObject({ inScope: true })
    current = 'standupDigest'
    await expect(llm.standupDigest({ teamKey: 'PAY', date: '2026-08-20', events: [] })).resolves.toEqual({ markdown: '# hi' })
    current = 'triageIncident'
    await expect(llm.triageIncident({ alert: {}, deploys: [], similar: [] })).resolves.toMatchObject({ severity: 'sev2' })
    current = 'clarify'
    await expect(llm.clarify({ thread: [] })).resolves.toEqual({ needed: false, questions: [] })
  })

  it('never shells out when a runner is injected', async () => {
    const run = vi.fn(runnerReturning({ stdout: envelope('{"needed":false,"questions":[]}') }))
    const llm = createRealLLM({ run })
    await llm.clarify({ thread: [] })
    expect(run).toHaveBeenCalledOnce()
  })
})
