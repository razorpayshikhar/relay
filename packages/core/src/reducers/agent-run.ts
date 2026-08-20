import { sql } from 'drizzle-orm'
import type { Touched } from '@relay/shared'
import { registerReducer } from '../eventstore'

/**
 * `agent.run.*` — the derived state of an autonomous coding-agent run.
 *
 * Six stages, six reducers, one row per run. Nothing outside this file writes
 * `agent_runs`, so a run is fully auditable and `pnpm rebuild` reconstructs
 * every run's final state from the log alone. Reducers here only touch the
 * database — the spawn, the git work and the GitHub call all live in the runner
 * (`apps/server/src/agent-run/runner.ts`), because a reducer must never call an
 * adapter.
 *
 *   spawned    insert the row (status=running)
 *   progress   append narration
 *   committed  record the sha + file list; terminal when the autonomy gate held
 *   pushed     branch is on the remote
 *   pr_opened  terminal: PR number/url recorded, plus a `links` row + activity
 *              so the ticket's Provenance feed shows the agent's PR
 *   failed     terminal: reason recorded (timeout / cancelled / exit / guard)
 */

interface SpawnedPayload {
  id: string
  workItemId: string
  agentId: string
  autonomy: 'simulated' | 'local' | 'pr'
  mode: 'sim' | 'real'
  /** Which LLM adapter planned the work. Absent on runs recorded before the
   * column existed, which default to 'sim' — the truth for those runs, since
   * the sim coding agent was a hardcoded script at the time. */
  llmMode?: string
  repo: string
  branch: string
  baseBranch: string
  cwd: string
}

/* Every stage guards on `status not in ('pr_opened','failed')` (or the narrower
 * variant it needs): a `failed` event that arrives after `pr_opened` — a late
 * timeout losing the race with a successful PR — must not un-finish a finished
 * run, and a replay must land on the same final state whatever order the log
 * happens to hold. */

registerReducer('agent.run.spawned', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as SpawnedPayload
  // The partial unique index `agent_runs_one_live_per_item` makes this throw if
  // another run on the same item is still live — the concurrency guard, enforced
  // by Postgres inside this transaction rather than by a racy pre-check.
  await tx.execute(sql`
    insert into agent_runs (id, work_item_id, agent_id, status, stage, autonomy, mode, llm_mode, repo, branch, base_branch, cwd, started_at, updated_at)
    values (${p.id}, ${p.workItemId}, ${p.agentId}, 'running', 'spawned', ${p.autonomy}, ${p.mode}, ${p.llmMode ?? 'sim'},
            ${p.repo}, ${p.branch}, ${p.baseBranch}, ${p.cwd}, ${event.createdAt}, ${event.createdAt})
    on conflict (id) do nothing
  `)
  await tx.execute(sql`
    insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
    values (${event.id}, ${p.workItemId}, ${event.id}, 'agent_run', 'agent', ${event.actorId},
      ${JSON.stringify({ stage: 'spawned', repo: p.repo, branch: p.branch, autonomy: p.autonomy })}::jsonb,
      ${event.createdAt})
    on conflict (id) do nothing
  `)
  return [
    { kind: 'agent_run', id: p.id },
    { kind: 'work_item', id: p.workItemId },
  ]
})

registerReducer('agent.run.progress', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    id: string
    workItemId: string
    kind: 'progress' | 'log'
    note: string
    pct?: number
  }
  await tx.execute(sql`
    update agent_runs
    set progress = progress || ${JSON.stringify([
      { at: event.createdAt, kind: p.kind, note: p.note, pct: p.pct ?? null },
    ])}::jsonb,
        -- 'progress' must not overwrite a later stage's name.
        stage = case when status = 'running' then 'progress' else stage end,
        updated_at = now()
    -- A run held at a local commit by the autonomy gate still gets one last
    -- narration line ("…set RELAY_AGENT_AUTONOMY=pr to push"), so this admits
    -- 'committed' too — only genuinely finished runs stop accepting narration.
    where id = ${p.id} and status not in ('pr_opened', 'failed')
  `)
  return [
    { kind: 'agent_run', id: p.id },
    { kind: 'work_item', id: p.workItemId },
  ]
})

registerReducer('agent.run.committed', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    id: string
    workItemId: string
    sha: string
    files: { path: string; additions: number; deletions: number }[]
    skipped?: string[]
    summary?: string
    costUsd?: number
    /** True when the autonomy gate stopped here — this is then terminal. */
    held: boolean
  }
  await tx.execute(sql`
    update agent_runs
    set status = 'committed', stage = 'committed', commit_sha = ${p.sha},
        files = ${JSON.stringify(p.files)}::jsonb,
        skipped = ${JSON.stringify(p.skipped ?? [])}::jsonb,
        summary = coalesce(${p.summary ?? null}, summary),
        cost_usd = coalesce(${p.costUsd ?? null}, cost_usd),
        held = ${p.held},
        ended_at = case when ${p.held} then ${event.createdAt}::timestamptz else ended_at end,
        updated_at = now()
    where id = ${p.id} and status not in ('pr_opened', 'failed')
  `)
  await tx.execute(sql`
    insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
    values (${event.id}, ${p.workItemId}, ${event.id}, 'agent_run', 'agent', ${event.actorId},
      ${JSON.stringify({ stage: 'committed', sha: p.sha.slice(0, 8), files: p.files.map((f) => f.path), held: p.held })}::jsonb,
      ${event.createdAt})
    on conflict (id) do nothing
  `)
  return [
    { kind: 'agent_run', id: p.id },
    { kind: 'work_item', id: p.workItemId },
  ]
})

registerReducer('agent.run.pushed', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { id: string; workItemId: string; repo: string; branch: string }
  await tx.execute(sql`
    update agent_runs set status = 'pushed', stage = 'pushed', updated_at = now()
    where id = ${p.id} and status not in ('pr_opened', 'failed')
  `)
  return [
    { kind: 'agent_run', id: p.id },
    { kind: 'work_item', id: p.workItemId },
  ]
})

registerReducer('agent.run.pr_opened', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as {
    id: string
    workItemId: string
    repo: string
    number: number
    url: string
    reused?: boolean
  }
  await tx.execute(sql`
    update agent_runs
    set status = 'pr_opened', stage = 'pr_opened', pr_number = ${p.number}, pr_url = ${p.url},
        ended_at = ${event.createdAt}, updated_at = now()
    where id = ${p.id} and status <> 'failed'
  `)
  // Deliberately no `links` row here. The runner appends `github.pr.opened`
  // (under the poller's dedupe key) immediately after this, and *that* reducer
  // owns PR→ticket linking for every trigger — webhook, poll, and now Relay's
  // own run. Inserting one here too gave the ticket the same PR twice.
  await tx.execute(sql`
    insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
    values (${event.id}, ${p.workItemId}, ${event.id}, 'agent_run', 'agent', ${event.actorId},
      ${JSON.stringify({ stage: 'pr_opened', repo: p.repo, number: p.number, url: p.url })}::jsonb,
      ${event.createdAt})
    on conflict (id) do nothing
  `)
  return [
    { kind: 'agent_run', id: p.id },
    { kind: 'work_item', id: p.workItemId },
  ]
})

registerReducer('agent.run.failed', async (tx, event): Promise<Touched[]> => {
  const p = event.payload as { id: string; workItemId: string; reason: string; stage?: string }
  await tx.execute(sql`
    update agent_runs
    set status = 'failed', stage = 'failed', reason = ${p.reason},
        ended_at = ${event.createdAt}, updated_at = now()
    where id = ${p.id} and status <> 'pr_opened'
  `)
  await tx.execute(sql`
    insert into activities (id, work_item_id, event_id, kind, actor_type, actor_id, body, created_at)
    values (${event.id}, ${p.workItemId}, ${event.id}, 'agent_run', 'agent', ${event.actorId},
      ${JSON.stringify({ stage: 'failed', reason: p.reason, at: p.stage ?? null })}::jsonb, ${event.createdAt})
    on conflict (id) do nothing
  `)
  return [
    { kind: 'agent_run', id: p.id },
    { kind: 'work_item', id: p.workItemId },
  ]
})
