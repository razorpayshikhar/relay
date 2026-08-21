import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { Db } from '@relay/db'
import { newId, type TaskPlanOutput } from '@relay/shared'
import type { LLMPort, PRFile } from '../types'
import { seedSimPR } from '../github/sim'
import { listRepoFiles } from './files'
import type {
  CodingAgentPort,
  CodingAgentRequest,
  CodingAgentResult,
  CreatePRInput,
  CreatedPR,
  GitCommit,
  GitPort,
  PullRequestPort,
} from './types'

/**
 * Simulated agent work: zero credentials, zero network, fully deterministic.
 *
 * This is not a second implementation of the loop — the runner, the guards, the
 * event sequence and the UI are identical to real mode. Only these three
 * adapters change, so `GITHUB_MODE=sim` is a demo you can run on a plane and
 * `GITHUB_MODE=real` is the same code with the network attached.
 *
 * **The work itself is not simulated by this file.** It used to be: a hardcoded
 * retry/jitter script with the identifier and title interpolated in, so clicking
 * Run it on a Checkout 3DS bug narrated a webhook retry fix and named
 * `src/retry.ts`. Now the session asks `LLMPort.planTaskWork` — the *same port*
 * every other Relay pipeline reasons through — for a plan grounded in the
 * sandbox checkout's real file list, and narrates that. Which means:
 *
 *   LLM_MODE=sim  + GITHUB_MODE=sim   deterministic per-ticket fixtures
 *   LLM_MODE=real + GITHUB_MODE=sim   a real model plans it, nothing reaches GitHub
 *   LLM_MODE=real + GITHUB_MODE=real  a real Claude Code session, real branch, real PR
 *
 * The middle row is the demo mode worth having, and it did not exist before.
 */

/** Visible pacing so a demo watcher sees progress stream in. Read per call, not
 * at module load, so a test or a caller can set it to 0. */
function stepMs(override?: number): number {
  return override ?? Number(process.env.RELAY_AGENT_SIM_STEP_MS ?? 900)
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(t)
      reject(new Error('aborted'))
    }
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Additions/deletions read off the patch itself, so the file counts a reviewer
 * sees can never contradict the diff they are looking at. `+++`/`---` headers
 * are diff metadata, not changed lines. */
export function countPatchLines(patch: string): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++
  }
  return { additions, deletions }
}

/** Plan files → the `PRFile[]` the sim `GitPort` commits verbatim. */
export function planToEdits(plan: TaskPlanOutput): PRFile[] {
  return plan.files.map((f) => {
    const counted = countPatchLines(f.patch ?? '')
    return {
      path: f.path,
      additions: f.additions ?? counted.additions,
      deletions: f.deletions ?? counted.deletions,
      patch: f.patch || undefined,
    }
  })
}

/**
 * The one line of narration that is derived from the filesystem rather than
 * from the planner: which of the proposed paths actually exist in the sandbox
 * checkout, and which would be new. This is what stops a plausible-looking plan
 * from quietly inventing a file tree.
 */
export function describeScope(plan: TaskPlanOutput, repoFiles: string[]): string | null {
  if (plan.files.length === 0) return null
  const known = new Set(repoFiles)
  const parts = plan.files.map((f) => (known.has(f.path) ? f.path : `${f.path} (new file)`))
  return `Files in scope: ${parts.join(', ')}.`
}

export interface SimCodingAgentOptions {
  /**
   * The planner. Sim mode's intelligence lives behind this port, not in this
   * file — which is the entire point of the change. With `LLM_MODE=sim` it is
   * the fixture adapter (one authored plan per seeded ticket); with
   * `LLM_MODE=real` it is the authenticated `claude` CLI.
   */
  llm: LLMPort
  /** Demo pacing per narration line. 0 in tests. */
  stepMs?: number
  /** Injection seam for the sandbox listing — the filesystem boundary. */
  listFiles?: (cwd: string) => string[] | Promise<string[]>
  logger?: { info?: (o: unknown, m?: string) => void; error?: (o: unknown, m?: string) => void }
}

export function createSimCodingAgent(opts: SimCodingAgentOptions): CodingAgentPort {
  const list = opts.listFiles ?? ((cwd: string) => listRepoFiles(cwd))

  return {
    async run(req: CodingAgentRequest): Promise<CodingAgentResult> {
      if (req.signal?.aborted) return { ok: false, summary: '', error: 'cancelled' }
      const pace = stepMs(opts.stepMs)
      const identifier = req.task?.identifier ?? 'UNKNOWN-0'
      const title = req.task?.title ?? 'untitled'
      const cancelled = (): CodingAgentResult => ({ ok: false, summary: '', error: 'cancelled' })

      /** Narrate one line, after the demo pause. Returns false if aborted. */
      const say = async (note: string, pct?: number): Promise<boolean> => {
        try {
          await sleep(pace, req.signal)
        } catch {
          return false
        }
        if (req.signal?.aborted) return false
        await req.onNarrate?.({ kind: 'progress', note, pct })
        return true
      }

      if (!(await say(`Picked up ${identifier} — "${title}". Reading the context capsule.`, 6))) return cancelled()

      const repoFiles = await list(req.cwd)
      const grounded = repoFiles.length > 0
      const groundingNote = grounded
        ? `Listed the checkout at ${req.cwd}: ${repoFiles.length} file${repoFiles.length === 1 ? '' : 's'}. Planning against those, not from memory.`
        : `There is no checkout at ${req.cwd}, so I cannot see the repository's files. I will not name paths I have not verified.`
      if (!(await say(groundingNote, 12))) return cancelled()

      let plan: TaskPlanOutput
      try {
        plan = await opts.llm.planTaskWork({
          ticket: { identifier, title, description: req.task?.description },
          repo: req.repo ?? '',
          repoFiles,
          capsule: req.task?.capsule,
        })
      } catch (err) {
        // Same contract as every other LLM callsite: degrade, never guess. The
        // reason is the operator's, verbatim — a missing fixture and a CLI
        // timeout read differently and both matter.
        const message = err instanceof Error ? err.message : String(err)
        opts.logger?.error?.({ err, identifier }, 'sim agent: planTaskWork failed')
        await req.onNarrate?.({ kind: 'log', note: `Could not plan ${identifier}: ${message}` })
        return { ok: false, summary: '', error: `could not plan ${identifier}: ${message}` }
      }

      if (req.signal?.aborted) return cancelled()

      if (plan.generic) {
        // The honest degradation. No authored plan, nothing in the listing that
        // relates to the ticket — so say that, in the run's own narration, and
        // stop. Naming `src/retry.ts` here is exactly the lie being removed.
        await req.onNarrate?.({
          kind: 'progress',
          note:
            `I have no grounded plan for ${identifier}. ` +
            (grounded
              ? 'Nothing in this repository plainly relates to it, and I am not going to invent file paths to look busy. '
              : 'The sandbox checkout is missing, so I have nothing to plan against. ') +
            'Run with LLM_MODE=real for genuine per-ticket reasoning, or author a plan fixture for this ticket.',
          pct: 20,
        })
        for (const note of plan.notes) {
          await req.onNarrate?.({ kind: 'log', note })
        }
        if (plan.files.length === 0) {
          return {
            ok: false,
            summary: '',
            error:
              `no grounded plan for ${identifier} — sim mode has no authored plan for this ticket and would have to ` +
              `invent file paths. Set LLM_MODE=real (GITHUB_MODE can stay sim) for real reasoning with no GitHub writes.`,
          }
        }
      }

      const scope = describeScope(plan, repoFiles)
      if (scope && !(await say(scope, 18))) return cancelled()

      for (const step of plan.steps) {
        if (!(await say(step.note, step.pct))) return cancelled()
      }

      if (plan.notes.length > 0) {
        // Caveats belong on the ticket, not only in the transport log — they are
        // what a reviewer needs before trusting the diff.
        if (!(await say(`Worth knowing: ${plan.notes.join(' · ')}`))) return cancelled()
      }

      const edits = planToEdits(plan)
      return {
        ok: true,
        summary:
          plan.summary.trim() ||
          [`Implemented ${identifier} (${title}).`, '', ...edits.map((f) => `- \`${f.path}\``)].join('\n'),
        edits,
        costUsd: 0,
        turns: plan.steps.length,
      }
    },
  }
}

/**
 * Sim git. There is no working tree, so `commitAll` commits exactly the diff the
 * simulated session handed over and the sha is a deterministic hash of it —
 * replaying the same run produces the same sha.
 */
export function createSimGit(opts: { repo: string; defaultBranch?: string }): GitPort {
  return {
    async originRepo() {
      return opts.repo
    },
    async defaultBranch() {
      return opts.defaultBranch ?? 'main'
    },
    async startBranch() {
      /* no working tree to switch */
    },
    async commitAll(_cwd, message, edits): Promise<GitCommit | null> {
      const files = edits ?? []
      if (files.length === 0) return null
      const sha = createHash('sha1')
        .update(message)
        .update(files.map((f) => `${f.path}:${f.additions}:${f.deletions}`).join('|'))
        .digest('hex')
      return { sha, files, skipped: [] }
    },
    async push() {
      /* nothing leaves the machine in sim mode — that is the point */
    },
  }
}

/** Sim PRs land in `sim_state` as `github_pr` rows, which is exactly what the
 * existing sim `GitHubPort.getPR` reads — so the F3 decomposition pipeline
 * consumes a simulated PR through its normal path with no special casing. */
export function createSimPullRequests(db: Db): PullRequestPort {
  return {
    async createPR(repo: string, input: CreatePRInput): Promise<CreatedPR> {
      const existing = await db.execute(sql`
        select state from sim_state
        where kind = 'github_pr' and key like ${`${repo}#%`}
      `)
      const rows = existing.rows as { state: { number?: number; headBranch?: string; state?: string } }[]

      const reusable = rows.find((r) => r.state?.headBranch === input.head && r.state?.state === 'open')
      if (reusable?.state.number) {
        const number = reusable.state.number
        await seedSimPR(db, prData(repo, number, input))
        return { number, url: simUrl(repo, number), headSha: input.headSha, reused: true }
      }

      // Claiming the number has to be atomic. Reading the current maximum and
      // then writing is a read-modify-write race, and a plan-run drives several
      // tasks through here at once: every concurrent call read the same maximum
      // and produced the *same* PR number, quietly collapsing three tasks onto
      // two pull requests. One PR per task is the whole point of decomposing a
      // spec into small tasks, so it is worth an insert-or-retry rather than a
      // lock: `sim_state_kind_key_uq` decides the winner, the loser takes the
      // next number.
      let candidates = rows
      for (let attempt = 0; attempt < 64; attempt++) {
        // Sim PR numbers start well above the fixtures' (#101…#210) so a
        // simulated agent PR is never confused with a replayed one.
        const highest = candidates.reduce((max, r) => Math.max(max, Number(r.state?.number ?? 0)), 0)
        const number = Math.max(highest + 1, 501)
        const claim = await db.execute(sql`
          insert into sim_state (id, kind, key, state)
          values (${newId()}, 'github_pr', ${`${repo}#${number}`}, '{}'::jsonb)
          on conflict (kind, key) do nothing
        `)
        if ((claim.rowCount ?? 0) === 0) {
          // Someone else took it between the read and the insert — re-read and
          // try the next number up.
          const again = await db.execute(sql`
            select state from sim_state where kind = 'github_pr' and key like ${`${repo}#%`}
          `)
          candidates = again.rows as typeof rows
          continue
        }
        await seedSimPR(db, prData(repo, number, input))
        return { number, url: simUrl(repo, number), headSha: input.headSha, reused: false }
      }
      throw new Error(`could not allocate a simulated PR number for ${repo} after 64 attempts`)
    },
  }
}

function simUrl(repo: string, number: number): string {
  return `https://github.com/${repo}/pull/${number}`
}

function prData(repo: string, number: number, input: CreatePRInput) {
  const files = input.files ?? []
  return {
    repo,
    number,
    title: input.title,
    body: input.body,
    headBranch: input.head,
    baseBranch: input.base,
    authorType: 'agent' as const,
    authorId: input.authorId ?? 'relay-agent',
    additions: input.additions ?? files.reduce((s, f) => s + f.additions, 0),
    deletions: input.deletions ?? files.reduce((s, f) => s + f.deletions, 0),
    files,
    url: simUrl(repo, number),
    state: 'open' as const,
  }
}
