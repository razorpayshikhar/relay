import { spawn, execFile } from 'node:child_process'
import type { PRFile } from '../types'
import { createGhRest, GitHubApiError, type Fetcher, type GhRest } from '../github/rest'
import {
  isExcludedFromCommit,
  type CodingAgentPort,
  type CodingAgentRequest,
  type CodingAgentResult,
  type CreatePRInput,
  type CreatedPR,
  type GitCommit,
  type GitPort,
  type PullRequestPort,
} from './types'

/* ------------------------------------------------------------------------- *
 * 1. Real coding agent — a headless Claude Code session with Relay's MCP
 *    server attached.
 *
 * Every flag below was read off `claude --help` on this machine (2.1.211), not
 * guessed. The prompt goes over stdin because a ticket description plus repo
 * context routinely exceeds ARG_MAX — the same reason the real LLM adapter does.
 *
 * This session runs unattended, which is the whole point of the feature and
 * also the reason `apps/server/src/agent-run/guards.ts` exists. Note what it is
 * *not* given: no git access is needed (Relay commits and pushes itself, behind
 * the branch and autonomy guards), and `--strict-mcp-config` means the only MCP
 * server it can see is Relay's.
 * ------------------------------------------------------------------------- */

export interface RealCodingAgentOptions {
  bin?: string
  /** Overrides the default permission mode. See RELAY_AGENT_PERMISSION_MODE. */
  permissionMode?: string
  /** Overrides the default tool allowlist. See RELAY_AGENT_ALLOWED_TOOLS. */
  allowedTools?: string
  logger?: { info?: (o: unknown, m?: string) => void; error?: (o: unknown, m?: string) => void }
  /** Injection seam for tests — mock the CLI boundary, not the adapter. */
  spawnImpl?: typeof spawn
}

/**
 * `acceptEdits` lets the session write files without a prompt but still asks
 * for anything else — which in headless mode means "denied". The allowlist below
 * is what a coding task actually needs: read/search, edit, run the sandbox's own
 * test command, and call Relay's MCP tools to narrate. Both are env-overridable
 * so an operator can tighten or loosen without a code change.
 */
export const DEFAULT_PERMISSION_MODE = 'acceptEdits'
export const DEFAULT_ALLOWED_TOOLS = [
  'Read',
  'Edit',
  'Write',
  'MultiEdit',
  'Glob',
  'Grep',
  'TodoWrite',
  'Bash',
  'mcp__relay',
].join(',')

export function codingCliArgs(opts: {
  model?: string
  mcpConfigPath: string
  permissionMode: string
  allowedTools: string
  systemPrompt?: string
  maxBudgetUsd?: number
}): string[] {
  return [
    '-p',
    // stream-json gives per-turn events, which is what makes the run panel's
    // progress live rather than one blob at the end.
    '--output-format',
    'stream-json',
    '--verbose',
    ...(opts.model ? ['--model', opts.model] : []),
    '--mcp-config',
    opts.mcpConfigPath,
    '--strict-mcp-config',
    '--permission-mode',
    opts.permissionMode,
    '--allowedTools',
    opts.allowedTools,
    // No user/project settings, which means no hooks, no plugins, no custom
    // agents, no skills. Verified empirically: without this the session inherits
    // whatever the operator has installed — on this machine a probe run loaded
    // five plugins and fired SessionStart hooks before doing any work, which is
    // both a cost and a correctness hazard for an unattended run (a "mandatory
    // skill" can redirect the session away from the ticket entirely). The real
    // LLM adapter does the same thing for the same reason.
    '--setting-sources',
    '',
    '--disable-slash-commands',
    '--no-session-persistence',
    ...(opts.maxBudgetUsd ? ['--max-budget-usd', String(opts.maxBudgetUsd)] : []),
    ...(opts.systemPrompt ? ['--append-system-prompt', opts.systemPrompt] : []),
  ]
}

/** One line of `--output-format stream-json`, narrowed to what we consume. */
interface StreamEvent {
  type?: string
  subtype?: string
  is_error?: boolean
  result?: string
  total_cost_usd?: number
  num_turns?: number
  message?: { content?: { type?: string; text?: string; name?: string }[] }
}

/** Turns one stream-json line into run-panel narration. Exported for tests. */
export function narrateStreamEvent(ev: StreamEvent): { kind: 'progress' | 'log'; note: string } | null {
  if (ev.type === 'assistant') {
    for (const block of ev.message?.content ?? []) {
      if (block.type === 'tool_use' && block.name) return { kind: 'log', note: `→ ${block.name}` }
      if (block.type === 'text' && block.text?.trim()) {
        return { kind: 'log', note: block.text.trim().split('\n')[0]!.slice(0, 180) }
      }
    }
  }
  return null
}

export function createRealCodingAgent(opts: RealCodingAgentOptions = {}): CodingAgentPort {
  const bin = opts.bin ?? process.env.RELAY_CLAUDE_BIN ?? 'claude'
  const permissionMode = opts.permissionMode ?? process.env.RELAY_AGENT_PERMISSION_MODE ?? DEFAULT_PERMISSION_MODE
  const allowedTools = opts.allowedTools ?? process.env.RELAY_AGENT_ALLOWED_TOOLS ?? DEFAULT_ALLOWED_TOOLS
  const spawnFn = opts.spawnImpl ?? spawn

  return {
    run(req: CodingAgentRequest): Promise<CodingAgentResult> {
      const args = codingCliArgs({
        model: req.model,
        mcpConfigPath: req.mcpConfigPath,
        permissionMode,
        allowedTools,
        systemPrompt: req.systemPrompt,
        maxBudgetUsd: req.maxBudgetUsd,
      })

      opts.logger?.info?.({ cwd: req.cwd, bin, permissionMode }, 'agent-run: spawning claude session')

      return new Promise<CodingAgentResult>((resolve) => {
        const child = spawnFn(bin, args, {
          cwd: req.cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, ...req.env },
        })

        let stderr = ''
        let buffer = ''
        let summary = ''
        let costUsd: number | undefined
        let turns: number | undefined
        let sawError = false
        let settled = false
        let reason: 'timeout' | 'cancelled' | null = null

        const finish = (result: CodingAgentResult) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          req.signal?.removeEventListener('abort', onAbort)
          resolve(result)
        }

        /** SIGTERM, then SIGKILL if the session ignores it. */
        const kill = () => {
          child.kill('SIGTERM')
          setTimeout(() => {
            try {
              child.kill('SIGKILL')
            } catch {
              /* already gone */
            }
          }, 3000).unref?.()
        }

        const timer = setTimeout(() => {
          reason = 'timeout'
          kill()
        }, req.timeoutMs)

        function onAbort() {
          reason = 'cancelled'
          kill()
        }
        if (req.signal?.aborted) onAbort()
        else req.signal?.addEventListener('abort', onAbort, { once: true })

        child.stdout?.on('data', (d) => {
          buffer += String(d)
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const line of lines) {
            const trimmed = line.trim()
            if (!trimmed.startsWith('{')) continue
            let ev: StreamEvent
            try {
              ev = JSON.parse(trimmed) as StreamEvent
            } catch {
              continue
            }
            if (ev.type === 'result') {
              summary = ev.result ?? summary
              costUsd = ev.total_cost_usd ?? costUsd
              turns = ev.num_turns ?? turns
              if (ev.is_error) sawError = true
              continue
            }
            const narration = narrateStreamEvent(ev)
            if (narration) void req.onNarrate?.(narration)?.catch(() => {})
          }
        })

        child.stderr?.on('data', (d) => {
          stderr += String(d)
          if (stderr.length > 20_000) stderr = stderr.slice(-20_000)
        })

        child.on('error', (err) => {
          finish({ ok: false, summary: '', error: `failed to spawn ${bin}: ${err.message}` })
        })

        child.on('close', (code) => {
          if (reason === 'timeout') {
            return finish({ ok: false, summary, error: `session exceeded its ${req.timeoutMs}ms wall-clock cap` })
          }
          if (reason === 'cancelled') {
            return finish({ ok: false, summary, error: 'cancelled' })
          }
          if (code !== 0 || sawError) {
            return finish({
              ok: false,
              summary,
              costUsd,
              turns,
              error: `claude session exited ${code}${stderr ? `: ${stderr.slice(-400)}` : ''}`,
            })
          }
          finish({ ok: true, summary: summary || '(no final message)', costUsd, turns })
        })

        child.stdin?.on('error', () => {
          /* child already gone; the close handler reports it */
        })
        child.stdin?.end(req.prompt)
      })
    },
  }
}

/* ------------------------------------------------------------------------- *
 * 2. Real git — the `git` CLI in the sandbox checkout.
 * ------------------------------------------------------------------------- */

export type GitRunner = (cwd: string, args: string[]) => Promise<string>

function execGit(bin: string): GitRunner {
  return (cwd, args) =>
    new Promise<string>((resolve, reject) => {
      execFile(bin, args, { cwd, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) return reject(new Error(`git ${args.join(' ')} failed: ${(stderr || err.message).trim()}`))
        resolve(stdout)
      })
    })
}

export interface RealGitOptions {
  bin?: string
  /** Injection seam for tests. */
  run?: GitRunner
  logger?: { info?: (o: unknown, m?: string) => void; error?: (o: unknown, m?: string) => void }
}

/** `git status --porcelain` → paths, minus everything on the exclusion list. */
export function selectCommittablePaths(porcelain: string): { paths: string[]; skipped: string[] } {
  const paths: string[] = []
  const skipped: string[] = []
  for (const line of porcelain.split('\n')) {
    if (!line.trim()) continue
    // "XY path" or "XY old -> new" for renames.
    const raw = line.slice(3).trim()
    const path = (raw.includes(' -> ') ? raw.split(' -> ').pop()! : raw).replace(/^"|"$/g, '')
    if (!path) continue
    if (isExcludedFromCommit(path)) skipped.push(path)
    else paths.push(path)
  }
  return { paths, skipped }
}

/** `git diff --numstat` → PRFile[]. Binary files report `-` for both counts. */
export function parseNumstat(numstat: string): PRFile[] {
  const files: PRFile[] = []
  for (const line of numstat.split('\n')) {
    if (!line.trim()) continue
    const [add, del, ...rest] = line.split('\t')
    const path = rest.join('\t').trim()
    if (!path) continue
    files.push({ path, additions: add === '-' ? 0 : Number(add), deletions: del === '-' ? 0 : Number(del) })
  }
  return files
}

export function createRealGit(opts: RealGitOptions = {}): GitPort {
  const run = opts.run ?? execGit(opts.bin ?? process.env.RELAY_GIT_BIN ?? 'git')

  return {
    async originRepo(cwd) {
      return (await run(cwd, ['remote', 'get-url', 'origin'])).trim()
    },

    async defaultBranch(cwd) {
      try {
        const ref = (await run(cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).trim()
        const name = ref.replace(/^origin\//, '')
        if (name) return name
      } catch {
        /* no origin/HEAD ref locally — fall through */
      }
      return 'main'
    },

    /**
     * Always branches off the *remote* default, so a stale local checkout can't
     * produce a PR against yesterday's tree. `-B` because the same ticket
     * delegated twice computes the same branch name and a re-run should replace
     * its own previous attempt rather than fail.
     */
    async startBranch(cwd, branch) {
      const base = await this.defaultBranch(cwd)
      await run(cwd, ['fetch', 'origin', '--prune'])
      await run(cwd, ['checkout', '-B', branch, `origin/${base}`])
    },

    /**
     * Deliberately not `git add -A`: the first real agent run in this repo swept
     * a stray `tmp/slit_logs.jsonl` into its commit that way (the LLM drift check
     * is what caught it). Paths are enumerated from `git status --porcelain` and
     * filtered, and what was left out is reported so it lands in the event log.
     */
    async commitAll(cwd, message): Promise<GitCommit | null> {
      const porcelain = await run(cwd, ['status', '--porcelain'])
      const { paths, skipped } = selectCommittablePaths(porcelain)
      if (paths.length === 0) return null

      await run(cwd, ['add', '--', ...paths])
      // Nothing staged after filtering (e.g. every change was excluded).
      const staged = (await run(cwd, ['diff', '--cached', '--numstat'])).trim()
      if (!staged) return null

      await run(cwd, ['-c', 'user.name=Relay', '-c', 'user.email=relay@localhost', 'commit', '-m', message])
      const sha = (await run(cwd, ['rev-parse', 'HEAD'])).trim()
      const files = parseNumstat(await run(cwd, ['show', '--numstat', '--format=', 'HEAD']))
      opts.logger?.info?.({ sha, files: files.length, skipped }, 'agent-run: committed')
      return { sha, files, skipped }
    },

    /**
     * `--force-with-lease` so a re-run of the same ticket replaces its own
     * branch instead of erroring. Safe by construction: `assertPushableBranch`
     * has already refused anything that resolves to a default/protected branch,
     * so the only thing a force here can touch is a `relay/*` branch.
     */
    async push(cwd, branch) {
      await run(cwd, ['push', '--force-with-lease', '-u', 'origin', `${branch}:${branch}`])
    },
  }
}

/* ------------------------------------------------------------------------- *
 * 3. Real pull requests — the GitHub REST API, same token resolution as the
 *    existing real GitHub adapter (`gh auth token`, memory-only).
 * ------------------------------------------------------------------------- */

export interface RealPullRequestOptions {
  fetchImpl?: Fetcher
  token?: () => Promise<string>
  rest?: GhRest
  logger?: { info?: (o: unknown, m?: string) => void; error?: (o: unknown, m?: string) => void }
}

const ALREADY_EXISTS = /already exists/i

export function createRealPullRequests(opts: RealPullRequestOptions = {}): PullRequestPort {
  const rest = opts.rest ?? createGhRest({ fetchImpl: opts.fetchImpl, token: opts.token })

  return {
    async createPR(repo: string, input: CreatePRInput): Promise<CreatedPR> {
      const body = { title: input.title, body: input.body, head: input.head, base: input.base }
      try {
        const pr = await rest.request<{ number: number; html_url: string; head?: { sha?: string } }>(
          'POST',
          `/repos/${repo}/pulls`,
          body,
        )
        return { number: pr.number, url: pr.html_url, headSha: pr.head?.sha ?? input.headSha, reused: false }
      } catch (err) {
        // A re-run pushed to the same branch; GitHub refuses a second PR for it.
        // Reuse the open one rather than failing the run.
        if (err instanceof GitHubApiError && err.status === 422 && ALREADY_EXISTS.test(err.bodyText)) {
          const owner = repo.split('/')[0]
          const open = await rest.request<{ number: number; html_url: string; head?: { sha?: string } }[]>(
            'GET',
            `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${input.head}`)}`,
          )
          const existing = open[0]
          if (existing) {
            opts.logger?.info?.({ repo, number: existing.number }, 'agent-run: reusing existing PR for branch')
            return {
              number: existing.number,
              url: existing.html_url,
              headSha: existing.head?.sha ?? input.headSha,
              reused: true,
            }
          }
        }
        throw err
      }
    },
  }
}
