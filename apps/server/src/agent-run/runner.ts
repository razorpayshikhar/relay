import { sql } from 'drizzle-orm'
import { appendEvent } from '@relay/core'
import { newId } from '@relay/shared'
import { updateProgress, type AgentIdentity } from '@relay/mcp'
import type { Db } from '@relay/db'
import type {
  Adapters,
  CodingAgentNarration,
  CodingAgentPort,
  GitPort,
  PullRequestPort,
} from '@relay/adapters'
import type { RelayConfig } from '../config'
import { fromPRData, pollDedupeKey, prEventInput } from '../github-events'
import {
  assertPushableBranch,
  assertSandboxRepo,
  canReachGitHub,
  computeBranch,
  resolveAutonomy,
  resolveReasoning,
  type Autonomy,
  type ResolvedRunMode,
  type RunReasoning,
} from './guards'
import { buildTaskCapsule } from './capsule'
import { buildAgentRunPrompt, AGENT_RUN_SYSTEM_PROMPT } from './prompt'

/**
 * The runner. One state machine; sim and real differ only in which adapters are
 * behind it (`apps/server/src/adapters-factory.ts`).
 *
 *   spawn a real headless Claude Code session with Relay's MCP server attached
 *     → it reads the ticket through MCP and narrates back through MCP
 *   → commit what it changed (guarded paths, never `git add -A`)
 *   → [autonomy gate] push a fresh branch
 *   → open a PR
 *   → append the same `github.pr.opened` the ingester would, so the existing
 *     F3 decomposition pipeline closes the loop on Relay's own PR
 *
 * Every transition goes through `appendEvent`, so a run is auditable and
 * replays; nothing here writes a derived table directly, and the reducer
 * (packages/core/src/reducers/agent-run.ts) never calls an adapter.
 */

export interface AgentRunDeps {
  db: Db
  config: RelayConfig
  adapters: Adapters
  coding: CodingAgentPort
  git: GitPort
  pullRequests: PullRequestPort
}

export interface AgentRunItem {
  id: string
  identifier: string
  title: string
  description?: string | null
}

export interface StartAgentRunInput {
  item: AgentRunItem
  agent: AgentIdentity
  /** Human who clicked Run — recorded so the audit trail names them. */
  requestedBy: string
  /**
   * This run's resolved mode, from `resolveRunMode()` in `./guards`. Optional:
   * omitted means "whatever the server env allows", which is the pre-existing
   * behaviour. It can only ever be *narrower* than the environment — the route
   * refuses an escalation before calling here — so passing it can never widen
   * what a run is permitted to do.
   */
  mode?: ResolvedRunMode
}

export interface StartedAgentRun {
  runId: string
  repo: string
  branch: string
  baseBranch: string
  cwd: string
  autonomy: Autonomy
  /** `simulated` | `simulated, real reasoning` | `real`, for the UI. */
  reasoning: RunReasoning
  /** Resolves when the background session finishes. Tests await it; the HTTP
   * route deliberately does not (a session runs for minutes). */
  done: Promise<void>
}

/** In-flight runs owned by *this* process, so the UI can cancel them. */
const live = new Map<string, AbortController>()

export function isRunLive(runId: string): boolean {
  return live.has(runId)
}

/** Aborts the spawned session. The runner's catch turns it into `agent.run.failed`. */
export function abortRun(runId: string): boolean {
  const controller = live.get(runId)
  if (!controller) return false
  controller.abort()
  return true
}

export class AgentRunError extends Error {
  constructor(
    message: string,
    readonly stage: string,
  ) {
    super(message)
    this.name = 'AgentRunError'
  }
}

/**
 * Validates, appends `agent.run.spawned`, and kicks the session off in the
 * background. Throws *before* creating a run when a guard refuses — so a
 * forbidden repo or a protected branch is a 4xx with a readable reason and
 * leaves no half-run behind.
 */
export async function startAgentRun(deps: AgentRunDeps, input: StartAgentRunInput): Promise<StartedAgentRun> {
  const { config } = deps
  // The *effective* mode of this run, which a per-run opt-down can narrow but
  // never widen. Everything downstream — the ports, the ingest-repo guard, the
  // label on the run — keys off this rather than off the process's env, so a
  // simulated run inside a real-mode server is simulated all the way down.
  const githubMode = input.mode?.githubMode ?? config.modes.github
  const autonomy = input.mode?.autonomy ?? resolveAutonomy({ githubMode, autonomy: config.agentRun.autonomy })
  const reasoning = input.mode?.reasoning ?? resolveReasoning({ githubMode, llmMode: config.modes.llm })
  const cwd = config.agentRun.sandboxDir
  const sandboxRepo = config.agentRun.sandboxRepo

  // Guard 1, first pass. The target is what *git* would push to, read from the
  // checkout's origin remote — not just what config claims — so a re-pointed
  // remote is caught. In real mode GITHUB_REPO is checked too: a PR opened in
  // one repo and ingested from another is a misconfiguration, not a fallback.
  const origin = await deps.git.originRepo(cwd)
  assertSandboxRepo({
    target: origin,
    sandboxRepo,
    ingestRepo: githubMode === 'real' ? config.githubRepo : undefined,
  })

  // Guard 2, first pass: the branch is computed here, never supplied.
  const baseBranch = await deps.git.defaultBranch(cwd)
  const branch = computeBranch(input.item.identifier, input.item.title)
  assertPushableBranch(branch, { defaultBranch: baseBranch })

  const runId = newId()
  // The partial unique index on agent_runs makes a second live run on the same
  // item fail here, inside the reducer's transaction.
  await appendEvent(deps.db, {
    source: 'system',
    type: 'agent.run.spawned',
    actorType: 'agent',
    actorId: input.agent.name,
    payload: {
      id: runId,
      workItemId: input.item.id,
      agentId: input.agent.id,
      autonomy,
      mode: githubMode,
      // Recorded on the event, not read from config at display time: a run is
      // labelled by what was true when it ran, and a replay says the same
      // thing on a server whose env has since changed.
      llmMode: config.modes.llm,
      reasoning,
      optedDown: input.mode?.optedDown ?? false,
      repo: sandboxRepo,
      branch,
      baseBranch,
      cwd,
      requestedBy: input.requestedBy,
      timeoutMs: config.agentRun.timeoutMs,
    },
  })

  const controller = new AbortController()
  live.set(runId, controller)

  const done = execute(deps, {
    runId,
    item: input.item,
    agent: input.agent,
    autonomy,
    githubMode,
    repo: sandboxRepo,
    branch,
    baseBranch,
    cwd,
    controller,
    timedOut: { value: false },
  }).finally(() => live.delete(runId))

  // Unhandled rejection safety — `execute` already converts everything into an
  // `agent.run.failed` event, but a failure to *append* that must not crash the
  // process.
  done.catch((err) => config.logger?.error?.({ err, runId }, 'agent run supervisor failed'))

  return { runId, repo: sandboxRepo, branch, baseBranch, cwd, autonomy, reasoning, done }
}

interface ExecuteCtx {
  runId: string
  item: AgentRunItem
  agent: AgentIdentity
  autonomy: Autonomy
  /** This run's effective GitHub mode — see `startAgentRun`. */
  githubMode: 'sim' | 'real'
  repo: string
  branch: string
  baseBranch: string
  cwd: string
  controller: AbortController
  /** Set by the runner's own wall-clock timer, so the failure reason can say
   * "timed out" rather than "cancelled". */
  timedOut: { value: boolean }
}

async function execute(deps: AgentRunDeps, ctx: ExecuteCtx): Promise<void> {
  const { db, config } = deps
  let stage = 'spawned'

  /**
   * The hard wall-clock cap lives here, not only in the real adapter, so it
   * holds whatever is behind the port — and so it also covers the git and PR
   * steps, not just the model's thinking time. The real adapter keeps its own
   * SIGTERM/SIGKILL timer as well, because a child that ignores an abort still
   * has to die.
   */
  const capTimer = setTimeout(() => {
    ctx.timedOut.value = true
    ctx.controller.abort()
  }, config.agentRun.timeoutMs)
  capTimer.unref?.()

  try {
    await narrate(deps, ctx, {
      kind: 'log',
      note: `Session starting in ${ctx.cwd} on ${ctx.branch} (autonomy: ${ctx.autonomy}).`,
    })

    stage = 'branch'
    await deps.git.startBranch(ctx.cwd, ctx.branch)

    stage = 'session'
    // Cancelled between admission and spawn — don't start a session we're about
    // to kill.
    if (ctx.controller.signal.aborted) throw new AgentRunError('cancelled before the session started', 'session')
    // A real session reads this itself through `get_work_item`; a simulated one
    // has no tools, so the runner hands it the same picture and the planner
    // reasons over the ticket's real situation instead of just its title.
    const capsule = await buildTaskCapsule(db, ctx.item.id)
    const result = await deps.coding.run({
      cwd: ctx.cwd,
      repo: ctx.repo,
      prompt: buildAgentRunPrompt({
        item: ctx.item,
        repo: ctx.repo,
        branch: ctx.branch,
        agentName: ctx.agent.name,
        autonomy: ctx.autonomy,
      }),
      systemPrompt: AGENT_RUN_SYSTEM_PROMPT,
      mcpConfigPath: `${config.claudeCode.relayHome}/.mcp.json`,
      env: {
        RELAY_HOME: config.claudeCode.relayHome,
        RELAY_AGENT_KEY: config.claudeCode.agentKey,
        DATABASE_URL: config.databaseUrl,
      },
      model: config.agentRun.model,
      task: {
        identifier: ctx.item.identifier,
        title: ctx.item.title,
        description: ctx.item.description ?? undefined,
        capsule,
      },
      timeoutMs: config.agentRun.timeoutMs,
      maxBudgetUsd: config.agentRun.maxBudgetUsd,
      signal: ctx.controller.signal,
      onNarrate: (n) => narrate(deps, ctx, n),
    })

    if (!result.ok) throw new AgentRunError(result.error ?? 'the session failed without a reason', 'session')

    stage = 'commit'
    const message = `${ctx.item.identifier}: ${ctx.item.title}\n\nOpened by a Relay-spawned Claude Code session.\nRun ${ctx.runId}.`
    const commit = await deps.git.commitAll(ctx.cwd, message, result.edits)
    if (!commit) {
      throw new AgentRunError('the session finished without changing any files — nothing to commit', 'commit')
    }

    // Guard 1 + guard 2, second pass. A session can run for fifteen minutes;
    // re-read the remote and re-check the branch before anything leaves the
    // machine, so a config or checkout change mid-run cannot slip past.
    const originNow = await deps.git.originRepo(ctx.cwd)
    assertSandboxRepo({
      target: originNow,
      sandboxRepo: config.agentRun.sandboxRepo,
      ingestRepo: ctx.githubMode === 'real' ? config.githubRepo : undefined,
    })
    assertPushableBranch(ctx.branch, { defaultBranch: await deps.git.defaultBranch(ctx.cwd) })

    // Guard 3: `local` means real mode without RELAY_AGENT_AUTONOMY=pr. The run
    // stops here, having done real work, and reports what it *would* have pushed.
    const held = ctx.autonomy === 'local'
    await appendEvent(db, {
      source: 'system',
      type: 'agent.run.committed',
      actorType: 'agent',
      actorId: ctx.agent.name,
      payload: {
        id: ctx.runId,
        workItemId: ctx.item.id,
        sha: commit.sha,
        files: commit.files,
        skipped: commit.skipped,
        summary: result.summary,
        costUsd: result.costUsd,
        held,
        wouldPush: held ? { repo: ctx.repo, branch: ctx.branch, base: ctx.baseBranch } : undefined,
      },
    })

    if (held) {
      await narrate(deps, ctx, {
        kind: 'progress',
        note:
          `Committed ${commit.files.length} file(s) locally as ${commit.sha.slice(0, 8)} and stopped. ` +
          `Set RELAY_AGENT_AUTONOMY=pr to let Relay push ${ctx.branch} to ${ctx.repo} and open the PR.`,
        pct: 100,
      })
      return
    }

    stage = 'push'
    await deps.git.push(ctx.cwd, ctx.branch)
    await appendEvent(db, {
      source: 'system',
      type: 'agent.run.pushed',
      actorType: 'agent',
      actorId: ctx.agent.name,
      payload: { id: ctx.runId, workItemId: ctx.item.id, repo: ctx.repo, branch: ctx.branch, sha: commit.sha },
    })

    // `branch` autonomy shares the work and stops there. Pushing a branch is a
    // reversible act; filing a pull request against someone else's repo is a
    // notification to a team and a request for their time, so it needs its own
    // level rather than riding along with the push.
    // Only the `branch` level stops here. A simulated run still "opens" a PR in
    // sim_state — that is the demo loop and it touches nothing real — so gating
    // on !canOpenPr() would have silently broken it.
    if (ctx.autonomy === 'branch') {
      await narrate(deps, ctx, {
        kind: 'progress',
        note:
          `Pushed ${ctx.branch} to ${ctx.repo} (${commit.files.length} file(s), ${commit.sha.slice(0, 8)}). ` +
          `No pull request opened — autonomy is "${ctx.autonomy}". Open one yourself, or set ` +
          `RELAY_AGENT_AUTONOMY=pr for a repo that allows it.`,
        pct: 100,
      })
      return
    }

    stage = 'pr'
    const pr = await deps.pullRequests.createPR(ctx.repo, {
      // `extractRefs()` reads the head branch + title + body, so the identifier
      // must appear or the PR never reaches the ticket.
      title: `${ctx.item.identifier}: ${ctx.item.title}`,
      body: prBody(ctx, result.summary, commit.files.map((f) => f.path)),
      head: ctx.branch,
      base: ctx.baseBranch,
      files: commit.files,
      authorId: ctx.agent.name,
      headSha: commit.sha,
    })

    await appendEvent(db, {
      source: 'system',
      type: 'agent.run.pr_opened',
      actorType: 'agent',
      actorId: ctx.agent.name,
      payload: {
        id: ctx.runId,
        workItemId: ctx.item.id,
        repo: ctx.repo,
        number: pr.number,
        url: pr.url,
        reused: pr.reused,
      },
    })
    await narrate(deps, ctx, {
      kind: 'progress',
      note: `${pr.reused ? 'Updated' : 'Opened'} ${ctx.repo}#${pr.number} — ${pr.url}`,
      pct: 100,
    })

    stage = 'ingest'
    await ingestOwnPR(deps, ctx, pr.number, pr.headSha ?? commit.sha)
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err)
    const reason = ctx.timedOut.value
      ? `timed out after ${config.agentRun.timeoutMs}ms (hard wall-clock cap)`
      : ctx.controller.signal.aborted
        ? 'cancelled'
        : raw
    config.logger?.error?.({ err, runId: ctx.runId, stage }, 'agent run failed')
    await appendEvent(db, {
      source: 'system',
      type: 'agent.run.failed',
      actorType: 'agent',
      actorId: ctx.agent.name,
      payload: { id: ctx.runId, workItemId: ctx.item.id, reason, stage },
    }).catch(() => {
      /* the failure event itself must never crash the process */
    })
  } finally {
    clearTimeout(capTimer)
  }
}

/**
 * Relay ingesting its own PR.
 *
 * Not a second ingest path: this appends the exact event `prEventInput` builds
 * for the webhook route and the polling ingester, under the *poller's own*
 * dedupe key. So in real mode the next poll tick sees the key already present
 * and emits nothing (no duplicate `opened`, and no spurious `synchronize` —
 * `pendingKinds()` compares `payload->>'headSha'`), while sim mode, which has no
 * poller at all, still reaches the F3 decomposition pipeline.
 */
async function ingestOwnPR(deps: AgentRunDeps, ctx: ExecuteCtx, number: number, headSha: string): Promise<void> {
  const pr = await deps.adapters.github.getPR(ctx.repo, number)
  await appendEvent(
    deps.db,
    prEventInput(
      'opened',
      { ...fromPRData(pr), headSha },
      { dedupeKey: pollDedupeKey(ctx.repo, number, 'opened') },
    ),
  )
}

/**
 * Narration → two writes, on purpose:
 *
 *  - `agent.run.progress` drives the run panel's live stage/progress list.
 *  - `mcp.progress.updated`, via the same `updateProgress` tool a real session
 *    calls, puts the note in the ticket's Provenance feed with agent
 *    provenance. A **real** session already does this itself over stdio, so the
 *    real adapter only ever emits `log` narration here and the feed shows the
 *    agent's own words rather than the runner paraphrasing them.
 */
async function narrate(deps: AgentRunDeps, ctx: ExecuteCtx, n: CodingAgentNarration): Promise<void> {
  await appendEvent(deps.db, {
    source: 'system',
    type: 'agent.run.progress',
    actorType: 'agent',
    actorId: ctx.agent.name,
    payload: { id: ctx.runId, workItemId: ctx.item.id, kind: n.kind, note: n.note, pct: n.pct },
  })
  if (n.kind === 'progress') {
    await updateProgress(deps.db, ctx.agent, { item: ctx.item.identifier, note: n.note, pct: n.pct })
  }
}

function prBody(ctx: ExecuteCtx, summary: string, paths: string[]): string {
  return [
    `Implements **${ctx.item.identifier}** — ${ctx.item.title}`,
    '',
    summary.trim() || '_(the session left no summary)_',
    '',
    '---',
    '',
    `Files: ${paths.map((p) => `\`${p}\``).join(', ')}`,
    '',
    `Opened by Relay: a headless Claude Code session (\`${ctx.agent.name}\`) picked ${ctx.item.identifier} up through`,
    `Relay's MCP server, did the work in this repo, and Relay committed and pushed \`${ctx.branch}\` on its behalf.`,
    `Relay run \`${ctx.runId}\`. Every step is in Relay's event log.`,
  ].join('\n')
}

/**
 * A run is owned by the process that spawned it. If the server restarts
 * mid-session the child is gone but the row still says `running`, which would
 * also block the concurrency guard forever — so boot closes them out with a
 * real `failed` event rather than a silent UPDATE.
 */
export async function reapOrphanRuns(db: Db): Promise<number> {
  const rows = await db.execute(sql`
    select r.id, r.work_item_id, a.name as agent_name
    from agent_runs r join agents a on a.id = r.agent_id
    where r.status = 'running'
  `)
  for (const row of rows.rows as { id: string; work_item_id: string; agent_name: string }[]) {
    await appendEvent(db, {
      source: 'system',
      type: 'agent.run.failed',
      actorType: 'agent',
      actorId: row.agent_name,
      payload: {
        id: row.id,
        workItemId: row.work_item_id,
        reason: 'the Relay server restarted while this session was running',
        stage: 'orphaned',
      },
    })
  }
  return rows.rows.length
}
