import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LLMPort } from '../types'
import { canonicalize } from './prompts'
import {
  draftOutputSchema,
  decomposeOutputSchema,
  reviewUnitOutputSchema,
  driftOutputSchema,
  standupOutputSchema,
  triageOutputSchema,
  clarifyOutputSchema,
  askOutputSchema,
  specPlanOutputSchema,
  taskPlanOutputSchema,
} from '@relay/shared'

// This file lives at packages/adapters/src/llm/fixture.ts — repo root is 4 levels up.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const FIXTURES_ROOT = process.env.RELAY_FIXTURES_DIR ?? join(REPO_ROOT, 'fixtures', 'llm')

// `canonicalize` now lives in ./prompts so the fixture's cache key and the real
// adapter's prompt body derive from one definition of the call's input. The
// implementation is unchanged, so previously-recorded fixture hashes still match.

function loadFixture(callsite: string, input: unknown): unknown {
  const dir = join(FIXTURES_ROOT, callsite)
  const hash = createHash('sha256').update(canonicalize(input)).digest('hex')
  const keyed = join(dir, `${hash}.json`)
  const path = existsSync(keyed) ? keyed : join(dir, 'default.json')
  if (!existsSync(path)) {
    throw new Error(`no fixture for ${callsite} (looked for ${keyed} and default.json)`)
  }
  return JSON.parse(readFileSync(path, 'utf-8'))
}

/* ------------------------------------------------------------------ *
 * `ask` fixture keys
 *
 * The seven pipeline callsites key off sha256(canonicalize(input)), so a
 * fixture recorded from a real run matches byte-for-byte on replay.
 *
 * `ask` can't work that way: its input embeds a live slice of Postgres, so the
 * hash changes the moment anything in the workspace changes and a recorded key
 * would never be hit twice. Ask fixtures are therefore keyed off the
 * *question* — a readable slug file (`fixtures/llm/ask/blocking-payments-
 * launch.json`) selected by token overlap, so an authored answer survives
 * rephrasing and DB churn. The hash lookup still runs first, so
 * `RECORD_FIXTURES=1` behaves identically to every other callsite.
 * ------------------------------------------------------------------ */

/** Words that carry no selection signal in a question. */
const STOPWORDS = new Set([
  'a', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can', 'could', 'did', 'do',
  'does', 'for', 'from', 'get', 'give', 'has', 'have', 'how', 'i', 'in', 'into', 'is', 'it', 'its',
  'just', 'me', 'my', 'now', 'of', 'on', 'or', 'our', 'please', 'relay', 'right', 'should', 's',
  'show', 'so', 'tell', 'that', 'the', 'their', 'them', 'there', 'these', 'this', 'to', 'us', 'was',
  'we', 'were', 'what', 'whats', 'when', 'where', 'which', 'who', 'whos', 'why', 'will', 'with',
  'would', 'you', 'your',
])

/** Lowercase, drop punctuation, drop stopwords. `"What's blocking the payments
 * launch?"` → `['blocking','payments','launch']`. */
export function questionTokens(question: string): string[] {
  return question
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((w) => w.length > 0 && !STOPWORDS.has(w))
}

/**
 * Picks the ask fixture whose filename slug is best covered by the question.
 * Requires ≥60% of the *fixture's* tokens to be present, so a narrow fixture
 * (`review-pay-3`) never answers a question about a different issue. Ties break
 * on more matched tokens then alphabetically, so selection is deterministic.
 */
export function matchAskFixture(question: string, slugs: string[]): string | null {
  const asked = new Set(questionTokens(question))
  let best: { slug: string; ratio: number; hits: number } | null = null
  for (const slug of [...slugs].sort()) {
    const tokens = slug.split('-').filter((t) => t.length > 0 && !STOPWORDS.has(t))
    if (tokens.length === 0) continue
    const hits = tokens.filter((t) => asked.has(t)).length
    const ratio = hits / tokens.length
    if (ratio < 0.6) continue
    if (!best || ratio > best.ratio || (ratio === best.ratio && hits > best.hits)) {
      best = { slug, ratio, hits }
    }
  }
  return best?.slug ?? null
}

function listSlugs(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -'.json'.length))
    .filter((s) => s !== 'default' && !/^[0-9a-f]{64}$/.test(s))
}

function loadAskFixture(input: { question: string }): unknown {
  const dir = join(FIXTURES_ROOT, 'ask')
  const hash = createHash('sha256').update(canonicalize(input)).digest('hex')
  const keyed = join(dir, `${hash}.json`)
  if (existsSync(keyed)) return JSON.parse(readFileSync(keyed, 'utf-8'))
  const slug = matchAskFixture(input.question ?? '', listSlugs(dir))
  const path = slug ? join(dir, `${slug}.json`) : join(dir, 'default.json')
  if (!existsSync(path)) throw new Error(`no fixture for ask (looked for ${keyed}, a slug match, and default.json)`)
  return JSON.parse(readFileSync(path, 'utf-8'))
}

/* ------------------------------------------------------------------ *
 * `planTaskWork` fixture keys
 *
 * Same problem as `ask`, one step worse: the input carries the ticket's
 * context capsule *and* the sandbox repo's live file list, so an input hash
 * changes whenever either moves and a recorded key would never be hit twice.
 *
 * Plan fixtures are therefore keyed off the **ticket** — a readable slug file
 * (`fixtures/llm/planTaskWork/chk-1-checkout-drop-off-on-3ds-redirect.json`)
 * whose leading `TEAM-N` is the identifier and whose tail is the title. Both
 * have to agree: the title must still overlap (the same ≥60% rule `ask` uses),
 * so a recycled identifier cannot serve a plan for a completely different
 * ticket — the exact failure this whole change exists to remove.
 *
 * Unlike `ask`, load and record hash the *same* reduced key
 * (`{ticket:{identifier,title}}`), so `RECORD_FIXTURES=1` writes a file the
 * loader will actually find.
 * ------------------------------------------------------------------ */

interface PlanTicket {
  identifier?: string
  title?: string
}

/** The key both the loader and the recorder hash. Deliberately excludes the
 * capsule and the repo listing — see the note above. */
function planKey(input: { ticket?: PlanTicket }): { ticket: { identifier: string; title: string } } {
  return { ticket: { identifier: input.ticket?.identifier ?? '', title: input.ticket?.title ?? '' } }
}

/** `pay-1-webhook-retries-drop` → `{ identifier: 'PAY-1', tokens: [...] }`.
 * A slug with no `TEAM-N` prefix is matched on its title tokens alone. */
export function splitPlanSlug(slug: string): { identifier: string; tokens: string[] } {
  const m = /^([a-z]+-\d+)-(.+)$/.exec(slug)
  const rest = m ? m[2]! : slug
  return {
    identifier: m ? m[1]!.toUpperCase() : '',
    tokens: rest.split('-').filter((t) => t.length > 0 && !STOPWORDS.has(t)),
  }
}

/**
 * Picks the plan fixture for a ticket. Requires ≥60% of the *fixture's* title
 * tokens to appear in the asked title — an identifier match alone is never
 * enough — then prefers a matching identifier, then a better ratio, then more
 * hits, then alphabetical order. Deterministic, and returns `null` rather than
 * reaching for a near-miss.
 */
export function matchTaskPlanFixture(identifier: string, title: string, slugs: string[]): string | null {
  const asked = new Set(questionTokens(title))
  const wanted = identifier.trim().toUpperCase()
  let best: { slug: string; sameId: boolean; ratio: number; hits: number } | null = null
  for (const slug of [...slugs].sort()) {
    const { identifier: slugId, tokens } = splitPlanSlug(slug)
    if (tokens.length === 0) continue
    const hits = tokens.filter((t) => asked.has(t)).length
    const ratio = hits / tokens.length
    if (ratio < 0.6) continue
    const sameId = slugId !== '' && slugId === wanted
    const better =
      !best ||
      (sameId && !best.sameId) ||
      (sameId === best.sameId && (ratio > best.ratio || (ratio === best.ratio && hits > best.hits)))
    if (better) best = { slug, sameId, ratio, hits }
  }
  return best?.slug ?? null
}

function loadTaskPlanFixture(input: { ticket?: PlanTicket }): unknown {
  const dir = join(FIXTURES_ROOT, 'planTaskWork')
  const hash = createHash('sha256').update(canonicalize(planKey(input))).digest('hex')
  const keyed = join(dir, `${hash}.json`)
  if (existsSync(keyed)) return JSON.parse(readFileSync(keyed, 'utf-8'))
  const slug = matchTaskPlanFixture(input.ticket?.identifier ?? '', input.ticket?.title ?? '', listSlugs(dir))
  const path = slug ? join(dir, `${slug}.json`) : join(dir, 'default.json')
  if (!existsSync(path)) {
    throw new Error(`no fixture for planTaskWork (looked for ${keyed}, a ticket match, and default.json)`)
  }
  return JSON.parse(readFileSync(path, 'utf-8'))
}

function recordFixture(callsite: string, input: unknown, output: unknown): void {
  if (process.env.RECORD_FIXTURES !== '1') return
  const dir = join(FIXTURES_ROOT, callsite)
  mkdirSync(dir, { recursive: true })
  const hash = createHash('sha256').update(canonicalize(input)).digest('hex')
  writeFileSync(join(dir, `${hash}.json`), JSON.stringify(output, null, 2))
}

/** Deterministic fixture LLM port — the demo's default (no ANTHROPIC_API_KEY
 * required). Every call is zod-validated; callers degrade to needs_human on
 * schema mismatch (never here — that's the pipeline's job per §7). */
export function createFixtureLLM(): LLMPort {
  function call<T>(callsite: string, input: unknown, schema: { parse(v: unknown): T }): T {
    const raw = loadFixture(callsite, input)
    const parsed = schema.parse(raw)
    recordFixture(callsite, input, raw)
    return parsed
  }

  return {
    async draftTicket(i) {
      return call('draftTicket', i, draftOutputSchema)
    },
    async decomposeDiff(i) {
      return call('decomposeDiff', i, decomposeOutputSchema)
    },
    async reviewUnit(i) {
      return call('reviewUnit', i, reviewUnitOutputSchema)
    },
    async driftCheck(i) {
      return call('driftCheck', i, driftOutputSchema)
    },
    async standupDigest(i) {
      return call('standupDigest', i, standupOutputSchema)
    },
    async triageIncident(i) {
      return call('triageIncident', i, triageOutputSchema)
    },
    async clarify(i) {
      return call('clarify', i, clarifyOutputSchema)
    },
    async decomposeSpec(i) {
      // Input-hashed like the other pipeline callsites, so a fixture recorded
      // from a real run replays byte-for-byte. `default.json` is the honest
      // fallback for a document sim mode has never seen — it says so in the
      // plan's own notes rather than inventing a confident-looking tree.
      return call('decomposeSpec', i, specPlanOutputSchema)
    },
    async ask(i) {
      // Question-keyed rather than input-keyed — see the note above
      // `questionTokens`. Still zod-validated and still deterministic.
      const raw = loadAskFixture(i)
      const parsed = askOutputSchema.parse(raw)
      recordFixture('ask', { question: i.question }, raw)
      return parsed
    },
    async planTaskWork(i) {
      // Ticket-keyed — see the note above `splitPlanSlug`. One authored plan
      // per seeded ticket, so different tickets visibly produce different work,
      // and `default.json` for a ticket sim mode has never seen: it sets
      // `generic` and says so, rather than confidently naming files.
      const raw = loadTaskPlanFixture(i)
      const parsed = taskPlanOutputSchema.parse(raw)
      recordFixture('planTaskWork', planKey(i), raw)
      return parsed
    },
  }
}
