import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LLMPort } from '../types'
import {
  draftOutputSchema,
  decomposeOutputSchema,
  reviewUnitOutputSchema,
  driftOutputSchema,
  standupOutputSchema,
  triageOutputSchema,
  clarifyOutputSchema,
} from '@relay/shared'

// This file lives at packages/adapters/src/llm/fixture.ts — repo root is 4 levels up.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const FIXTURES_ROOT = process.env.RELAY_FIXTURES_DIR ?? join(REPO_ROOT, 'fixtures', 'llm')

/** Strips volatile fields (ids/seq/timestamps) before hashing so fixture keys
 * survive reseeds — canonicalization per spec §6. */
function canonicalize(input: unknown): string {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip)
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, val] of Object.entries(v)) {
        if (['id', 'seq', 'createdAt', 'updatedAt', 'ts'].includes(k)) continue
        out[k] = strip(val)
      }
      return out
    }
    return v
  }
  return JSON.stringify(strip(input), Object.keys(strip(input) as object).sort())
}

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
  }
}
