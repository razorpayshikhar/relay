import type { PRFile } from '../types'

/**
 * Ports for "Relay ran a coding agent and it opened a pull request".
 *
 * Three narrow ports, sim and real implementations behind each, so there is
 * exactly ONE runner (`apps/server/src/agent-run/runner.ts`) and no forked
 * sim/real logic:
 *
 *   CodingAgentPort   spawn a session and let it work    (claude CLI | scripted)
 *   GitPort           branch, commit, push               (git CLI   | in-memory)
 *   PullRequestPort   open the PR                        (GitHub API| sim_state)
 *
 * These live outside `GitHubPort` on purpose: `GitHubPort` is the *inbound
 * review* surface (read a PR, comment, review, merge) that pipelines use, and it
 * has a test pinning its sim/real method parity. Opening a PR is a different
 * capability with a different blast radius, gated by its own autonomy flag.
 */

// ------------------------------------------------------------------ coding ----

export interface CodingAgentNarration {
  /** `progress` is narration meant for a human reading the ticket; `log` is
   * transport noise (tool names, stderr) meant for the run panel only. */
  kind: 'progress' | 'log'
  note: string
  pct?: number
}

export interface CodingAgentRequest {
  /** Working directory the session runs in — always the sandbox checkout. */
  cwd: string
  /** `owner/name` the run targets. Narration only — the guards, not this, are
   * what keep a run inside the sandbox. */
  repo?: string
  /** The task. Delivered over stdin, never argv (prompts exceed ARG_MAX). */
  prompt: string
  /** Prepended to Claude Code's own system prompt. */
  systemPrompt?: string
  /** Path to Relay's `.mcp.json`, attached with `--strict-mcp-config`. */
  mcpConfigPath: string
  /** Extra env for the child (RELAY_AGENT_KEY, RELAY_HOME, DATABASE_URL). */
  env: Record<string, string>
  model?: string
  /**
   * The ticket, structured. The real adapter ignores it (the prompt already
   * carries it, and the session re-reads the ticket through MCP anyway); the
   * **sim** adapter hands it to `LLMPort.planTaskWork` and narrates the plan
   * that comes back, so a simulated run is the work *this* ticket needs rather
   * than a script.
   *
   * `capsule` is the bounded, uuid-free context slice built by
   * `apps/server/src/agent-run/capsule.ts` — state, team, project, people, and
   * the last few notes on the ticket. It is what lets a real model reason about
   * the ticket instead of guessing from its title.
   */
  task?: { identifier: string; title: string; description?: string; capsule?: unknown }
  /** Hard wall-clock cap. On expiry the child is killed and `ok` is false. */
  timeoutMs: number
  maxBudgetUsd?: number
  /** Killable from the UI: the runner aborts this on cancel. */
  signal?: AbortSignal
  /**
   * Narration sink. The **real** session narrates by calling Relay's own MCP
   * tools over stdio (that is the whole point of attaching the MCP server), so
   * the real adapter only pushes `log` lines here. The **sim** session has no
   * stdio, so it narrates through this hook and the runner turns each call into
   * the same `mcp.progress.updated` write — identical events, identical
   * Provenance feed, one code path.
   */
  onNarrate?: (n: CodingAgentNarration) => Promise<void>
}

export interface CodingAgentResult {
  ok: boolean
  /** The session's final message, used as the PR body's summary. */
  summary: string
  /**
   * Sim only. A simulated session has no working tree, so it hands its diff
   * through here and the sim `GitPort` commits exactly these files. The real
   * adapter leaves this undefined — its edits are already on disk.
   */
  edits?: PRFile[]
  costUsd?: number
  turns?: number
  /** Set when `ok` is false: timeout / cancelled / non-zero exit / crash. */
  error?: string
}

export interface CodingAgentPort {
  run(req: CodingAgentRequest): Promise<CodingAgentResult>
}

// --------------------------------------------------------------------- git ----

export interface GitCommit {
  sha: string
  files: PRFile[]
  /** Paths deliberately left out of the commit (see `EXCLUDED_FROM_COMMIT`). */
  skipped: string[]
}

export interface GitPort {
  /**
   * `owner/name` git would actually push to, read from the checkout's `origin`
   * remote. The repo guard is re-run against this, not just against config —
   * a checkout whose remote was re-pointed must not be pushable.
   */
  originRepo(cwd: string): Promise<string>
  defaultBranch(cwd: string): Promise<string>
  /** Fresh branch off the remote default branch. */
  startBranch(cwd: string, branch: string): Promise<void>
  /** Stages and commits the session's work. `null` when nothing changed. */
  commitAll(cwd: string, message: string, edits?: PRFile[]): Promise<GitCommit | null>
  push(cwd: string, branch: string): Promise<void>
}

// ---------------------------------------------------------------------- pr ----

export interface CreatePRInput {
  title: string
  body: string
  /** Head branch. Always a computed `relay/...` branch — see guards.ts. */
  head: string
  base: string
  /** Sim only: the file list the simulated PR should report (real GitHub
   * computes this from the branch and ignores it). */
  files?: PRFile[]
  additions?: number
  deletions?: number
  authorId?: string
  headSha?: string
}

export interface CreatedPR {
  number: number
  url: string
  headSha?: string
  /** True when an open PR for this head branch already existed and was reused
   * (a re-run of the same ticket) rather than created. */
  reused: boolean
}

export interface PullRequestPort {
  createPR(repo: string, input: CreatePRInput): Promise<CreatedPR>
}

/** Paths never swept into an agent's commit. The first real agent run in this
 * repo's history committed `tmp/slit_logs.jsonl` via `git add -A` and the drift
 * check caught it — this is that lesson, encoded. */
export const EXCLUDED_FROM_COMMIT = [
  /(^|\/)tmp\//,
  /(^|\/)node_modules\//,
  /(^|\/)\.env(\.|$)/,
  /(^|\/)\.DS_Store$/,
  /\.log$/,
  /(^|\/)\.claude\//,
  /(^|\/)dist\//,
  /(^|\/)coverage\//,
]

export function isExcludedFromCommit(path: string): boolean {
  return EXCLUDED_FROM_COMMIT.some((re) => re.test(path))
}
