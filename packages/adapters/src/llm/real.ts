import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import type { LLMPort } from '../types'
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
import { buildPrompt, extractJson, SYSTEM_PROMPT, type Callsite } from './prompts'

/**
 * Real LLM port, backed by the locally-authenticated **Claude Code CLI** in
 * headless mode (`claude -p … --output-format json`) rather than the Anthropic
 * SDK — this machine has no ANTHROPIC_API_KEY, but `claude` is logged in.
 *
 * These are pure text-in/text-out completion calls: the CLI is launched with
 * `--tools ''` (no tools at all), no MCP servers, no settings files and no
 * session persistence, and its permission configuration is never touched. Each
 * call is one turn.
 *
 * Failure semantics are deliberately identical to the fixture adapter's: a
 * timeout, non-zero exit, unparseable reply or zod mismatch **throws**, and the
 * pipelines degrade exactly as they already do for a missing fixture (F3 pushes
 * an `unclassified (LLM error)` unit at `needs_human` and the PR comment renders
 * that row; drift check falls back to no warnings).
 */

export interface ClaudeCliResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export type ClaudeCliRunner = (args: string[], prompt: string, timeoutMs: number) => Promise<ClaudeCliResult>

export interface RealLLMOptions {
  /** Path/name of the CLI binary. Default: `RELAY_CLAUDE_BIN` or `claude`. */
  bin?: string
  /** Model alias or id. Default: `RELAY_LLM_MODEL` or `claude-sonnet-5`. */
  model?: string
  /** Per-call wall-clock budget. Default: `RELAY_LLM_TIMEOUT_MS` or 60s. */
  timeoutMs?: number
  /** Working directory for the child. Default: os tmpdir — deliberately *not*
   * the repo, so no project CLAUDE.md/settings leak into a classification call. */
  cwd?: string
  /** Injection seam for unit tests (mock the CLI boundary, not the adapter). */
  run?: ClaudeCliRunner
  logger?: { info?: (o: unknown, m?: string) => void; error?: (o: unknown, m?: string) => void }
}

const DEFAULT_TIMEOUT_MS = 60_000

/** Flags that keep the CLI a plain completion endpoint. Nothing here alters the
 * user's permission settings — `--tools ''` simply hands it no tools to use. */
export function cliArgs(model: string): string[] {
  return [
    '-p',
    '--output-format',
    'json',
    '--model',
    model,
    '--tools',
    '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--setting-sources',
    '',
    '--no-session-persistence',
    '--system-prompt',
    SYSTEM_PROMPT,
  ]
}

function spawnRunner(bin: string, cwd: string): ClaudeCliRunner {
  return (args, prompt, timeoutMs) =>
    new Promise<ClaudeCliResult>((resolve, reject) => {
      const child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGKILL')
      }, timeoutMs)

      child.stdout.on('data', (d) => (stdout += String(d)))
      child.stderr.on('data', (d) => (stderr += String(d)))
      child.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve({ code, stdout, stderr, timedOut })
      })

      // Prompt goes over stdin, not argv — PR diffs routinely exceed ARG_MAX.
      child.stdin.on('error', () => {
        /* child already gone; the close handler reports it */
      })
      child.stdin.end(prompt)
    })
}

/** The `--output-format json` envelope, narrowed to what we consume. */
interface CliEnvelope {
  type?: string
  subtype?: string
  is_error?: boolean
  result?: string
  total_cost_usd?: number
  duration_ms?: number
  session_id?: string
}

export function parseEnvelope(stdout: string): string {
  const trimmed = stdout.trim()
  if (!trimmed) throw new Error('claude CLI produced no output')
  // Defensive: if anything ever prefixes the envelope, take the last JSON line.
  const line = trimmed.includes('\n') ? (trimmed.split('\n').filter((l) => l.trim().startsWith('{')).pop() ?? trimmed) : trimmed
  let env: CliEnvelope
  try {
    env = JSON.parse(line) as CliEnvelope
  } catch {
    throw new Error(`claude CLI output was not JSON: ${trimmed.slice(0, 300)}…`)
  }
  if (env.is_error) throw new Error(`claude CLI reported an error (subtype=${env.subtype ?? 'unknown'})`)
  if (typeof env.result !== 'string' || env.result.length === 0) {
    throw new Error(`claude CLI envelope had no assistant text (subtype=${env.subtype ?? 'unknown'})`)
  }
  return env.result
}

export function createRealLLM(opts: RealLLMOptions = {}): LLMPort {
  const bin = opts.bin ?? process.env.RELAY_CLAUDE_BIN ?? 'claude'
  const model = opts.model ?? process.env.RELAY_LLM_MODEL ?? 'claude-sonnet-5'
  const timeoutMs = opts.timeoutMs ?? Number(process.env.RELAY_LLM_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS)
  const cwd = opts.cwd ?? tmpdir()
  const run = opts.run ?? spawnRunner(bin, cwd)

  async function call<T>(callsite: Callsite, input: unknown, schema: { parse(v: unknown): T }): Promise<T> {
    const started = Date.now()
    // `decomposeSpec` reads a whole tech spec and writes a whole tree: an order
    // of magnitude more tokens both ways than any other callsite, and it
    // routinely runs past the 60s default. Floored at 3 minutes rather than
    // raising the global default, which would make a hung classification call
    // hold a webhook open for three minutes too.
    const budgetMs = callsite === 'decomposeSpec' ? Math.max(timeoutMs, 180_000) : timeoutMs
    const res = await run(cliArgs(model), buildPrompt(callsite, input), budgetMs)
    if (res.timedOut) {
      throw new Error(`claude CLI timed out after ${budgetMs}ms on ${callsite}`)
    }
    if (res.code !== 0) {
      throw new Error(`claude CLI exited ${res.code} on ${callsite}: ${res.stderr.slice(0, 300)}`)
    }
    const text = parseEnvelope(res.stdout)
    const parsed = schema.parse(extractJson(text))
    opts.logger?.info?.({ callsite, ms: Date.now() - started, model }, 'llm(real) ok')
    return parsed
  }

  return {
    draftTicket: (i) => call('draftTicket', i, draftOutputSchema),
    decomposeDiff: (i) => call('decomposeDiff', i, decomposeOutputSchema),
    reviewUnit: (i) => call('reviewUnit', i, reviewUnitOutputSchema),
    driftCheck: (i) => call('driftCheck', i, driftOutputSchema),
    standupDigest: (i) => call('standupDigest', i, standupOutputSchema),
    triageIncident: (i) => call('triageIncident', i, triageOutputSchema),
    clarify: (i) => call('clarify', i, clarifyOutputSchema),
    ask: (i) => call('ask', i, askOutputSchema),
    decomposeSpec: (i) => call('decomposeSpec', i, specPlanOutputSchema),
    // With `GITHUB_MODE=sim` this is the whole intelligence of an agent run:
    // a real model reads the ticket and the sandbox's real file list and plans
    // the change, and nothing is written to GitHub. See `agentwork/sim.ts`.
    planTaskWork: (i) => call('planTaskWork', i, taskPlanOutputSchema),
  }
}
