import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { askOutputSchema } from '@relay/shared'
import { createFixtureLLM, matchAskFixture, questionTokens } from '../src/llm/fixture'
import { createRealLLM } from '../src/llm/real'
import { buildPrompt, TEMPLATES } from '../src/llm/prompts'

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'fixtures', 'llm', 'ask')

const THE_FIVE = [
  { question: "what's blocking the payments launch?", slug: 'blocking-payments-launch' },
  { question: 'summarise what changed today', slug: 'changed-today' },
  { question: 'who should review PAY-3?', slug: 'review-pay-3' },
  { question: 'file a ticket for the 3DS drop-off', slug: 'file-ticket-3ds-drop-off' },
  { question: 'which agents have low trust and why?', slug: 'agents-low-trust' },
]

function envelope(result: string): string {
  return JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result })
}

describe('askOutputSchema', () => {
  it('accepts a full answer and defaults the optional arrays', () => {
    expect(askOutputSchema.parse({ answer: 'PAY-2 is blocked.' })).toEqual({
      answer: 'PAY-2 is blocked.',
      citations: [],
      actions: [],
    })
  })

  it('rejects an unknown action kind rather than letting it through to the sanitizer', () => {
    expect(() =>
      askOutputSchema.parse({
        answer: 'x',
        actions: [{ label: 'delete everything', kind: 'delete_item', payload: {} }],
      }),
    ).toThrow()
  })

  it('rejects a missing answer, a non-string answer, and a malformed citation', () => {
    expect(() => askOutputSchema.parse({ citations: [] })).toThrow()
    expect(() => askOutputSchema.parse({ answer: 42 })).toThrow()
    expect(() => askOutputSchema.parse({ answer: 'x', citations: [{ identifier: 'PAY-1' }] })).toThrow()
  })

  it('defaults a missing action payload to an empty object', () => {
    const out = askOutputSchema.parse({ answer: 'x', actions: [{ label: 'Open the inbox', kind: 'navigate' }] })
    expect(out.actions[0].payload).toEqual({})
  })
})

describe('ask fixture selection', () => {
  it('drops stopwords when tokenizing a question', () => {
    expect(questionTokens("What's blocking the payments launch?")).toEqual(['blocking', 'payments', 'launch'])
    expect(questionTokens('which agents have low trust and why?')).toEqual(['agents', 'low', 'trust'])
  })

  it('matches each of the five demo questions to its own fixture, and nothing else', () => {
    const slugs = THE_FIVE.map((f) => f.slug)
    for (const { question, slug } of THE_FIVE) {
      expect(matchAskFixture(question, slugs)).toBe(slug)
    }
  })

  it('survives rephrasing', () => {
    const slugs = THE_FIVE.map((f) => f.slug)
    expect(matchAskFixture('what is blocking the payments launch', slugs)).toBe('blocking-payments-launch')
    expect(matchAskFixture('what changed today?', slugs)).toBe('changed-today')
    expect(matchAskFixture('who should review pay-3', slugs)).toBe('review-pay-3')
    expect(matchAskFixture('which agents have a low trust score', slugs)).toBe('agents-low-trust')
  })

  it('returns null (→ the default fixture) for a question nobody has answered', () => {
    const slugs = THE_FIVE.map((f) => f.slug)
    expect(matchAskFixture('how many merchants are on UPI?', slugs)).toBeNull()
    expect(matchAskFixture('hello', slugs)).toBeNull()
  })

  it('will not answer about a different issue than the fixture was written for', () => {
    expect(matchAskFixture('who should review CHK-2?', ['review-pay-3'])).toBeNull()
  })

  it('is deterministic when two fixtures tie', () => {
    const slugs = ['payments-launch', 'launch-payments']
    const first = matchAskFixture('the payments launch', slugs)
    for (let i = 0; i < 5; i++) expect(matchAskFixture('the payments launch', slugs)).toBe(first)
  })

  it('ignores hashed filenames when slug-matching (those are recorded, not authored)', () => {
    const hash = 'a'.repeat(64)
    expect(matchAskFixture('blocking payments launch', [hash, 'blocking-payments-launch'])).toBe(
      'blocking-payments-launch',
    )
  })
})

describe('authored ask fixtures', () => {
  const files = readdirSync(FIXTURE_DIR).filter((f) => f.endsWith('.json'))

  it('has a fixture for every demo question plus a default', () => {
    for (const { slug } of THE_FIVE) expect(files).toContain(`${slug}.json`)
    expect(files).toContain('default.json')
  })

  it.each(files)('%s is schema-valid, cites real-looking identifiers and proposes bounded actions', (file) => {
    const parsed = askOutputSchema.parse(JSON.parse(readFileSync(join(FIXTURE_DIR, file), 'utf-8')))
    expect(parsed.answer.length).toBeGreaterThan(20)
    // Only **bold**/`code` render (components/Markdown.tsx) — an authored answer
    // must not rely on headings, links, raw HTML or single-asterisk italics
    // (which would show the literal asterisks on screen; caught in the browser).
    expect(parsed.answer).not.toMatch(/<[a-z/]/i)
    expect(parsed.answer).not.toMatch(/\]\(http/)
    expect(parsed.answer.replace(/\*\*/g, '')).not.toContain('*')
    expect(parsed.answer).not.toMatch(/^#{1,6} /m)
    for (const c of parsed.citations) {
      expect(c.identifier).toMatch(/^[A-Z]{2,5}-\d+$/)
      expect(c.why.length).toBeGreaterThan(4)
    }
    expect(parsed.actions.length).toBeLessThanOrEqual(4)
    for (const a of parsed.actions) {
      expect(a.label.length).toBeGreaterThan(2)
      expect(Object.keys(a.payload).length).toBeGreaterThan(0)
    }
  })

  it('the default fixture states the sim-mode limit instead of guessing', () => {
    const parsed = askOutputSchema.parse(JSON.parse(readFileSync(join(FIXTURE_DIR, 'default.json'), 'utf-8')))
    expect(parsed.answer).toMatch(/sim mode/i)
    expect(parsed.answer).toMatch(/LLM_MODE=real/)
    expect(parsed.citations).toEqual([])
    expect(parsed.actions).toEqual([])
  })
})

describe('fixture LLM · ask', () => {
  it('answers each demo question from its own fixture, deterministically', async () => {
    const llm = createFixtureLLM()
    const first = await llm.ask({ question: "what's blocking the payments launch?", context: { anything: true } })
    const again = await llm.ask({ question: "what's blocking the payments launch?", context: { different: 'context' } })
    expect(first).toEqual(again)
    expect(first.answer).toContain('PAY-2')
    expect(first.citations.map((c) => c.identifier)).toContain('PLT-4')
    expect(first.actions.some((a) => a.kind === 'assign')).toBe(true)
  })

  it('answers the other four demo questions specifically', async () => {
    const llm = createFixtureLLM()
    expect((await llm.ask({ question: 'summarise what changed today', context: {} })).answer).toContain('PAY-4')
    expect((await llm.ask({ question: 'who should review PAY-3?', context: {} })).answer).toMatch(/Ridham/)
    expect((await llm.ask({ question: 'file a ticket for the 3DS drop-off', context: {} })).answer).toContain('CHK-1')
    expect((await llm.ask({ question: 'which agents have low trust and why?', context: {} })).answer).toContain(
      'oncall-bot',
    )
  })

  it('falls back to the default fixture — which admits it does not know — for anything else', async () => {
    const llm = createFixtureLLM()
    const out = await llm.ask({ question: 'how many merchants churned last quarter?', context: {} })
    expect(out.answer).toMatch(/don't have a recorded answer/i)
    expect(out.actions).toEqual([])
  })
})

describe('real LLM · ask', () => {
  it('builds a prompt that names the callsite, the shape and the no-inventing rule', () => {
    const prompt = buildPrompt('ask', { question: 'who owns PAY-2?', context: { issues: [{ identifier: 'PAY-2' }] } })
    expect(prompt).toContain('Task (ask)')
    expect(prompt).toContain('"citations"')
    expect(prompt).toContain('PAY-2')
    expect(prompt).toMatch(/ONLY facts present in `context`/)
    expect(prompt).toMatch(/Relay executes them; you never do/)
  })

  it('lists every action kind the sanitizer understands, so the model is never steered at a dead kind', () => {
    const shape = TEMPLATES.ask.shape
    for (const kind of ['navigate', 'create_item', 'patch_item', 'assign', 'resolve_attention']) {
      expect(shape).toContain(kind)
    }
  })

  it('validates and returns a well-formed reply', async () => {
    const llm = createRealLLM({
      run: async () => ({
        code: 0,
        stdout: envelope(
          JSON.stringify({
            answer: 'PAY-2 is blocked by PLT-4.',
            citations: [{ identifier: 'PAY-2', why: 'blocked' }],
            actions: [{ label: 'Open PLT-4', kind: 'navigate', payload: { identifier: 'PLT-4' } }],
          }),
        ),
        stderr: '',
        timedOut: false,
      }),
    })
    const out = await llm.ask({ question: 'q', context: {} })
    expect(out.answer).toContain('PLT-4')
    expect(out.actions[0].kind).toBe('navigate')
  })

  it('throws (never invents an answer) when the reply fails zod', async () => {
    const llm = createRealLLM({
      run: async () => ({ code: 0, stdout: envelope('{"answer":{"not":"a string"}}'), stderr: '', timedOut: false }),
    })
    await expect(llm.ask({ question: 'q', context: {} })).rejects.toThrow()
  })

  it('throws on a timeout, like every other callsite', async () => {
    const llm = createRealLLM({
      run: async () => ({ code: null, stdout: '', stderr: '', timedOut: true }),
      timeoutMs: 900,
    })
    await expect(llm.ask({ question: 'q', context: {} })).rejects.toThrow(/timed out after 900ms on ask/)
  })
})
