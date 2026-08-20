import { describe, expect, it, beforeEach, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { testDb, resetDb } from '@relay/db'
import { newId } from '@relay/shared'
import type { CodingAgentPort, GitPort, PullRequestPort, PRFile } from '@relay/adapters'
import { createSimCodingAgent, createSimGit, createSimPullRequests } from '@relay/adapters'
import { buildApp } from '../src/app'
import { loadConfig, type RelayConfig } from '../src/config'
import { createAdapters } from '../src/adapters-factory'
import { AgentRunGuardError } from '../src/agent-run/guards'
import { reapOrphanRuns, startAgentRun, abortRun } from '../src/agent-run/runner'
import '@relay/core'

/**
 * The runner state machine, end to end against a real Postgres, with the three
 * agent-work ports swapped for controllable fakes (or the real *sim* adapters
 * where determinism is the point). No `claude` process is spawned and no
 * network call is made — the CLI/git/GitHub boundary is the seam.
 */

const TEST_URL = process.env.DATABASE_URL_TEST ?? 'postgres://relay:relay@localhost:5433/relay_test'
const SANDBOX = 'razorpayshikhar/relay-agent-sandbox'
const db = testDb()

function cfg(env: Record<string, string | undefined> = {}): RelayConfig {
  return loadConfig({
    DATABASE_URL: TEST_URL,
    RELAY_SANDBOX_REPO: SANDBOX,
    RELAY_SANDBOX_DIR: '/tmp/relay-sandbox',
    RELAY_HOME: '/repo/relay',
    RELAY_AGENT_SIM_STEP_MS: '0',
    ...env,
  })
}

beforeEach(async () => {
  await resetDb(db)
  process.env.RELAY_AGENT_SIM_STEP_MS = '0'
  // Belt and braces: some cases below configure `LLM_MODE=real` to assert how a
  // run is *labelled*, and the sim session plans through the LLM port. Pointing
  // the CLI at a path that does not exist means no test can shell out to the
  // real `claude` even by accident — the spawn fails fast and the run records
  // an honest failure instead.
  process.env.RELAY_CLAUDE_BIN = '/nonexistent/claude-must-not-be-spawned-in-tests'
})

async function seed(): Promise<{ item: { id: string; identifier: string; title: string }; agentId: string; userId: string }> {
  const teamId = newId()
  const stateId = newId()
  const userId = newId()
  const itemId = newId()
  const agentId = newId()
  await db.execute(sql`insert into users (id, handle, name, avatar_color) values (${userId}, 'shikhar', 'Shikhar', '#fff')`)
  await db.execute(
    sql`insert into teams (id, key, name, color, slack_channel, lead_user_id) values (${teamId}, 'PAY', 'Payments', '#fff', '#payments-eng', ${userId})`,
  )
  await db.execute(
    sql`insert into workflow_states (id, team_id, name, category, color, position) values (${stateId}, ${teamId}, 'Todo', 'unstarted', '#fff', 1)`,
  )
  await db.execute(sql`
    insert into agents (id, name, display_name, api_key_hash, avatar_color, scopes, status)
    values (${agentId}, 'claude-code', 'Claude Code',
      ${'sha256:' + createHash('sha256').update('rk_agent_dev_claude_code').digest('hex')},
      '#d97757', ${JSON.stringify({ teams: ['PAY'], repos: [SANDBOX], tools: ['*'] })}::jsonb, 'active')
  `)
  await db.execute(sql`
    insert into work_items (id, team_id, number, identifier, title, description, state_id, assignee_user_id, created_by_type, created_by_id)
    values (${itemId}, ${teamId}, 3, 'PAY-3', 'Webhook retries give up after 3 attempts', 'Retries are fixed-backoff.',
      ${stateId}, ${userId}, 'human', ${userId})
  `)
  return {
    item: { id: itemId, identifier: 'PAY-3', title: 'Webhook retries give up after 3 attempts' },
    agentId,
    userId,
  }
}

const agentIdentity = (id: string) => ({ id, name: 'claude-code', scopes: { teams: ['PAY'], repos: [SANDBOX], tools: ['*'] } })

function simDeps(config: RelayConfig, over: Partial<{ coding: CodingAgentPort; git: GitPort; pullRequests: PullRequestPort }> = {}) {
  const adapters = createAdapters(db, config)
  return {
    db,
    config,
    adapters,
    // stepMs: 0 — the sim session's demo pacing (900ms/step) is not what these
    // tests are about. The sim session plans through the LLM port, so it gets
    // the same fixture adapter the rest of the process uses; `listFiles` is
    // pinned so the plan's grounding does not depend on this machine having a
    // sandbox checkout.
    coding:
      over.coding ??
      createSimCodingAgent({ stepMs: 0, llm: adapters.llm, listFiles: () => ['src/retry.ts', 'src/webhook.ts', 'README.md'] }),
    git: over.git ?? createSimGit({ repo: SANDBOX }),
    pullRequests: over.pullRequests ?? createSimPullRequests(db),
  }
}

async function eventTypes(): Promise<string[]> {
  const rows = await db.execute(sql`select type from events order by seq asc`)
  return (rows.rows as { type: string }[]).map((r) => r.type)
}

async function run(runId: string): Promise<any> {
  const rows = await db.execute(sql`select * from agent_runs where id = ${runId}`)
  return rows.rows[0]
}

describe('the run, in sim mode, end to end', () => {
  it('walks spawned → progress → committed → pushed → pr_opened and lands a PR the F3 pipeline can read', async () => {
    const { item, agentId } = await seed()
    const started = await startAgentRun(simDeps(cfg()), {
      item,
      agent: agentIdentity(agentId),
      requestedBy: 'shikhar',
    })
    await started.done

    expect(started.autonomy).toBe('simulated')
    expect(started.branch).toBe('relay/PAY-3-webhook-retries-give-up-after')

    // Every stage transition went through the event door, in order.
    const types = await eventTypes()
    const stages = types.filter((t) => t.startsWith('agent.run.'))
    expect(stages[0]).toBe('agent.run.spawned')
    expect(stages).toContain('agent.run.progress')
    expect(stages.indexOf('agent.run.committed')).toBeLessThan(stages.indexOf('agent.run.pushed'))
    expect(stages.indexOf('agent.run.pushed')).toBeLessThan(stages.indexOf('agent.run.pr_opened'))
    expect(stages).not.toContain('agent.run.failed')

    const row = await run(started.runId)
    expect(row.status).toBe('pr_opened')
    expect(row.held).toBe(false)
    expect(row.mode).toBe('sim')
    expect(row.repo).toBe(SANDBOX)
    expect(Number(row.pr_number)).toBeGreaterThanOrEqual(501)
    expect(row.pr_url).toContain(`/${SANDBOX}/pull/`)
    expect(row.commit_sha).toBeTruthy()
    expect(row.llm_mode).toBe('sim')
    // The committed diff is the *planner's*, and the plan is about this ticket:
    // a webhook-retry ticket touches the delivery loop and its test, rather
    // than whatever a hardcoded script happened to name.
    const paths = (row.files as PRFile[]).map((f) => f.path)
    expect(paths).toContain('src/webhook.ts')
    expect(paths).toContain('test/retry.test.ts')
    expect(row.ended_at).toBeTruthy()

    // The simulated PR is in sim_state, which is exactly where the existing sim
    // GitHubPort.getPR reads from — so decomposition needs no special case.
    const simPr = await db.execute(
      sql`select state from sim_state where kind = 'github_pr' and key = ${`${SANDBOX}#${row.pr_number}`}`,
    )
    expect(simPr.rows).toHaveLength(1)
    expect((simPr.rows[0]!.state as any).headBranch).toBe(started.branch)

    // And Relay ingested its own PR through the same event the webhook route
    // and the polling ingester build.
    expect(types).toContain('github.pr.opened')
    const opened = await db.execute(sql`select dedupe_key, payload from events where type = 'github.pr.opened'`)
    // The poller's own dedupe key, so a real-mode poll tick emits nothing new.
    expect(opened.rows[0]!.dedupe_key).toBe(`github:poll:${SANDBOX}#${row.pr_number}:opened`)
    expect((opened.rows[0]!.payload as any).headSha).toBe(row.commit_sha)
  })

  it('narrates into the ticket’s Provenance feed with agent provenance, via the real MCP tool', async () => {
    const { item, agentId } = await seed()
    const started = await startAgentRun(simDeps(cfg()), { item, agent: agentIdentity(agentId), requestedBy: 'shikhar' })
    await started.done

    // mcp.progress.updated — the same event a real session's update_progress
    // call produces, which is what puts 🤖 provenance on the feed line.
    const progress = await db.execute(sql`
      select actor_type, actor_id, body from activities
      where work_item_id = ${item.id} and kind = 'progress' order by created_at asc
    `)
    expect(progress.rows.length).toBeGreaterThanOrEqual(4)
    expect(progress.rows[0]!.actor_type).toBe('agent')
    expect(progress.rows[0]!.actor_id).toBe('claude-code')
    expect((progress.rows[0]!.body as any).note).toContain('PAY-3')

    // ...and an agent_session, so the delegate's record shows the run.
    const sessions = await db.execute(sql`select state from agent_sessions where work_item_id = ${item.id}`)
    expect(sessions.rows).toHaveLength(1)

    // The run panel's own stream is separate from the ticket narration.
    const row = await run(started.runId)
    expect((row.progress as { note: string; kind: string }[]).length).toBeGreaterThanOrEqual(5)
    expect((row.progress as { kind: string }[]).some((p) => p.kind === 'log')).toBe(true)
  })
})

describe('guard 3 · the autonomy gate, at runner level', () => {
  it('real mode without RELAY_AGENT_AUTONOMY=pr commits locally, never pushes, and says what it would have pushed', async () => {
    const { item, agentId } = await seed()
    const git = createSimGit({ repo: SANDBOX })
    const push = vi.spyOn(git, 'push')
    const pullRequests: PullRequestPort = { createPR: vi.fn() }

    const config = cfg({ GITHUB_MODE: 'real', GITHUB_REPO: SANDBOX })
    const started = await startAgentRun(simDeps(config, { git, pullRequests }), {
      item,
      agent: agentIdentity(agentId),
      requestedBy: 'shikhar',
    })
    await started.done

    expect(started.autonomy).toBe('local')
    expect(push).not.toHaveBeenCalled()
    expect(pullRequests.createPR).not.toHaveBeenCalled()

    const stages = (await eventTypes()).filter((t) => t.startsWith('agent.run.'))
    expect(stages).toContain('agent.run.committed')
    expect(stages).not.toContain('agent.run.pushed')
    expect(stages).not.toContain('agent.run.pr_opened')
    expect(stages).not.toContain('agent.run.failed')

    const row = await run(started.runId)
    expect(row.status).toBe('committed')
    expect(row.held).toBe(true)
    expect(row.ended_at).toBeTruthy()

    const committed = await db.execute(sql`select payload from events where type = 'agent.run.committed'`)
    expect((committed.rows[0]!.payload as any).wouldPush).toEqual({
      repo: SANDBOX,
      branch: started.branch,
      base: 'main',
    })
    // And the human is told, in the run's own narration.
    expect((row.progress as { note: string }[]).some((p) => /RELAY_AGENT_AUTONOMY=pr/.test(p.note))).toBe(true)
  })

  it('a sim-mode click never reaches the real GitHub adapter even with the flag set', async () => {
    const { item, agentId } = await seed()
    const config = cfg({ GITHUB_MODE: 'sim', RELAY_AGENT_AUTONOMY: 'pr' })
    const started = await startAgentRun(simDeps(config), { item, agent: agentIdentity(agentId), requestedBy: 'shikhar' })
    await started.done
    expect(started.autonomy).toBe('simulated')
    // The PR exists, but only in sim_state.
    const row = await run(started.runId)
    expect(row.status).toBe('pr_opened')
    expect(row.pr_url).toContain('github.com')
    const simPr = await db.execute(sql`select count(*)::int as n from sim_state where kind = 'github_pr'`)
    expect((simPr.rows[0] as any).n).toBe(1)
  })
})

describe('guard 1 · the repo guard, at runner level', () => {
  it('refuses to start when the checkout’s origin remote is a razorpay repo', async () => {
    const { item, agentId } = await seed()
    const git = createSimGit({ repo: SANDBOX })
    // What git would actually push to — not what config claims.
    git.originRepo = async () => 'git@github.com:razorpay/pg-router.git'

    await expect(
      startAgentRun(simDeps(cfg(), { git }), { item, agent: agentIdentity(agentId), requestedBy: 'shikhar' }),
    ).rejects.toThrow(AgentRunGuardError)

    // Nothing was created — a refused run leaves no row and no event.
    const rows = await db.execute(sql`select count(*)::int as n from agent_runs`)
    expect((rows.rows[0] as any).n).toBe(0)
    expect(await eventTypes()).toEqual([])
  })

  it('refuses when the checkout points somewhere other than the configured sandbox', async () => {
    const { item, agentId } = await seed()
    const git = createSimGit({ repo: 'someoneelse/not-the-sandbox' })
    await expect(
      startAgentRun(simDeps(cfg(), { git }), { item, agent: agentIdentity(agentId), requestedBy: 'shikhar' }),
    ).rejects.toThrow(/not the configured sandbox/)
  })

  it('refuses in real mode when GITHUB_REPO points at a razorpay repo', async () => {
    const { item, agentId } = await seed()
    const config = cfg({ GITHUB_MODE: 'real', GITHUB_REPO: 'razorpay/pg-router' })
    await expect(
      startAgentRun(simDeps(config), { item, agent: agentIdentity(agentId), requestedBy: 'shikhar' }),
    ).rejects.toThrow(/razorpay/i)
  })
})

describe('guard 2 · the branch guard, at runner level', () => {
  it('refuses to start when the computed branch is the repo’s default branch', async () => {
    const { item, agentId } = await seed()
    const git = createSimGit({ repo: SANDBOX })
    // A repo whose default branch happens to be what we'd compute.
    git.defaultBranch = async () => 'relay/PAY-3-webhook-retries-give-up-after'
    await expect(
      startAgentRun(simDeps(cfg(), { git }), { item, agent: agentIdentity(agentId), requestedBy: 'shikhar' }),
    ).rejects.toThrow(/default branch/)
  })

  it('re-checks the branch after the session, before anything is pushed', async () => {
    const { item, agentId } = await seed()
    const git = createSimGit({ repo: SANDBOX })
    const push = vi.spyOn(git, 'push')
    let calls = 0
    // Guard 2's second pass: config was fine at spawn, hostile by push time.
    git.defaultBranch = async () => (++calls > 1 ? 'relay/PAY-3-webhook-retries-give-up-after' : 'main')

    const started = await startAgentRun(simDeps(cfg(), { git }), {
      item,
      agent: agentIdentity(agentId),
      requestedBy: 'shikhar',
    })
    await started.done

    expect(push).not.toHaveBeenCalled()
    const row = await run(started.runId)
    expect(row.status).toBe('failed')
    expect(row.reason).toMatch(/default branch/)
  })
})

describe('guard 4 · everything is event-sourced', () => {
  it('rebuilds the run’s final state from the event log alone', async () => {
    const { item, agentId } = await seed()
    const started = await startAgentRun(simDeps(cfg()), { item, agent: agentIdentity(agentId), requestedBy: 'shikhar' })
    await started.done
    const before = await run(started.runId)

    const { rebuildDerived } = await import('@relay/core')
    await db.execute(sql`truncate table agent_runs cascade`)
    await rebuildDerived(db)

    const after = await run(started.runId)
    expect(after.status).toBe(before.status)
    expect(after.pr_number).toBe(before.pr_number)
    expect(after.commit_sha).toBe(before.commit_sha)
    expect(after.files).toEqual(before.files)
    expect(after.progress).toEqual(before.progress)
  })
})

describe('concurrency, cancellation and timeouts', () => {
  it('refuses a second live run on the same issue', async () => {
    const { item, agentId } = await seed()
    const hang: CodingAgentPort = { run: () => new Promise(() => {}) }
    const first = await startAgentRun(simDeps(cfg(), { coding: hang }), {
      item,
      agent: agentIdentity(agentId),
      requestedBy: 'shikhar',
    })

    await expect(
      startAgentRun(simDeps(cfg()), { item, agent: agentIdentity(agentId), requestedBy: 'shikhar' }),
    ).rejects.toThrow(/agent_runs_one_live_per_item|duplicate key/)

    abortRun(first.runId)
  })

  it('allows a new run once the previous one has finished', async () => {
    const { item, agentId } = await seed()
    const a = await startAgentRun(simDeps(cfg()), { item, agent: agentIdentity(agentId), requestedBy: 'shikhar' })
    await a.done
    const b = await startAgentRun(simDeps(cfg()), { item, agent: agentIdentity(agentId), requestedBy: 'shikhar' })
    await b.done
    expect(b.runId).not.toBe(a.runId)
    expect((await run(b.runId)).status).toBe('pr_opened')
  })

  it('cancel from the UI kills the session and records a failed run with the reason', async () => {
    const { item, agentId } = await seed()
    const coding: CodingAgentPort = {
      run: (req) =>
        new Promise((resolve) => {
          const cancelled = () => resolve({ ok: false, summary: '', error: 'cancelled' })
          if (req.signal?.aborted) return cancelled()
          req.signal?.addEventListener('abort', cancelled, { once: true })
        }),
    }
    const started = await startAgentRun(simDeps(cfg(), { coding }), {
      item,
      agent: agentIdentity(agentId),
      requestedBy: 'shikhar',
    })
    expect(abortRun(started.runId)).toBe(true)
    await started.done

    const row = await run(started.runId)
    expect(row.status).toBe('failed')
    expect(row.reason).toBe('cancelled')
    expect(row.ended_at).toBeTruthy()
  })

  it('enforces a hard wall-clock cap in the runner, whatever the adapter does', async () => {
    const { item, agentId } = await seed()
    // A session that ignores the abort entirely — the cap must still fire.
    const coding: CodingAgentPort = {
      run: () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, summary: 'late', edits: [] }), 5_000)),
    }
    const started = await startAgentRun(simDeps(cfg({ RELAY_AGENT_TIMEOUT_MS: '60' }), { coding }), {
      item,
      agent: agentIdentity(agentId),
      requestedBy: 'shikhar',
    })
    await started.done
    const row = await run(started.runId)
    expect(row.status).toBe('failed')
    expect(row.reason).toMatch(/timed out after 60ms/)
  }, 10_000)

  it('records a failure rather than an empty PR when the session changed nothing', async () => {
    const { item, agentId } = await seed()
    const coding: CodingAgentPort = { run: async () => ({ ok: true, summary: 'nothing to do', edits: [] }) }
    const pullRequests: PullRequestPort = { createPR: vi.fn() }
    const started = await startAgentRun(simDeps(cfg(), { coding, pullRequests }), {
      item,
      agent: agentIdentity(agentId),
      requestedBy: 'shikhar',
    })
    await started.done
    expect(pullRequests.createPR).not.toHaveBeenCalled()
    expect((await run(started.runId)).reason).toMatch(/without changing any files/)
  })

  it('reaps runs orphaned by a server restart, through the event door', async () => {
    const { item, agentId } = await seed()
    const hang: CodingAgentPort = { run: () => new Promise(() => {}) }
    const started = await startAgentRun(simDeps(cfg(), { coding: hang }), {
      item,
      agent: agentIdentity(agentId),
      requestedBy: 'shikhar',
    })
    expect(await reapOrphanRuns(db)).toBe(1)

    const row = await run(started.runId)
    expect(row.status).toBe('failed')
    expect(row.reason).toMatch(/restarted/)
    // ...and the concurrency guard is unblocked again.
    const next = await startAgentRun(simDeps(cfg()), { item, agent: agentIdentity(agentId), requestedBy: 'shikhar' })
    await next.done
    expect((await run(next.runId)).status).toBe('pr_opened')
    abortRun(started.runId)
  })
})

describe('POST /api/items/:id/agent-run', () => {
  it('delegates and admits the run, resolving the item by TEAM-N', async () => {
    const { item, agentId } = await seed()
    const config = cfg()
    const app = buildApp(config, { db, adapters: createAdapters(db, config), config })
    const res = await app.inject({ method: 'POST', url: '/api/items/PAY-3/agent-run' })

    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.autonomy).toBe('simulated')
    expect(body.branch).toBe('relay/PAY-3-webhook-retries-give-up-after')
    expect(body.repo).toBe(SANDBOX)

    // Clicking Run *is* delegating — the delegate is the agent, assignee stays.
    const row = await db.execute(sql`select delegate_agent_id, assignee_user_id from work_items where id = ${item.id}`)
    expect(row.rows[0]!.delegate_agent_id).toBe(agentId)
    expect(row.rows[0]!.assignee_user_id).not.toBeNull()

    const runs = await app.inject({ method: 'GET', url: `/api/agent-runs/${body.runId}` })
    expect(runs.statusCode).toBe(200)
    expect(runs.json().run.identifier).toBe('PAY-3')
    expect(runs.json().autonomy.level).toBe('simulated')
  })

  it('answers a refused guard with a readable 400, not a 500', async () => {
    await seed()
    // RELAY_SANDBOX_REPO is razorpay-owned: the guard refuses before spawning.
    const config = cfg({ RELAY_SANDBOX_REPO: 'razorpay/pg-router' })
    const app = buildApp(config, { db, adapters: createAdapters(db, config), config })
    const res = await app.inject({ method: 'POST', url: '/api/items/PAY-3/agent-run' })
    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('repo_forbidden')
    expect(res.json().error).toMatch(/razorpay/i)
  })

  it('404s an unknown item and 409s when the agent is not seeded', async () => {
    const config = cfg()
    const app = buildApp(config, { db, adapters: createAdapters(db, config), config })
    expect((await app.inject({ method: 'POST', url: '/api/items/PAY-999/agent-run' })).statusCode).toBe(404)

    await seed()
    await db.execute(sql`update agents set status = 'disabled' where name = 'claude-code'`)
    const res = await app.inject({ method: 'POST', url: '/api/items/PAY-3/agent-run' })
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toMatch(/reset/)
  })

  /* --------------------------------------------------------------------- *
   * The per-run mode choice, at the HTTP boundary.
   *
   * The point is asymmetry: a real-capable server may be asked for a
   * simulated run, but a sim server asked for a real one must be *refused*
   * with instructions. A Run button that silently simulates is the credibility
   * bug this whole change is about.
   * --------------------------------------------------------------------- */

  it('tells the UI real is unavailable, and exactly what to set', async () => {
    await seed()
    const config = cfg()
    const app = buildApp(config, { db, adapters: createAdapters(db, config), config })
    const res = await app.inject({ method: 'GET', url: '/api/items/PAY-3/agent-runs' })
    expect(res.statusCode).toBe(200)
    const info = res.json().autonomy
    expect(info).toMatchObject({
      realAvailable: false,
      defaultMode: 'simulated',
      reasoning: 'simulated',
      reasoningLabel: 'simulated',
    })
    expect(info.realBlockedBy).toEqual([
      { env: 'GITHUB_MODE', need: 'real', got: 'sim' },
      { env: 'RELAY_AGENT_AUTONOMY', need: 'pr', got: '(unset)' },
    ])
  })

  it('labels a sim-GitHub run with a real LLM as "simulated, real reasoning"', async () => {
    await seed()
    const config = cfg({ LLM_MODE: 'real' })
    const app = buildApp(config, { db, adapters: createAdapters(db, config), config })
    const info = (await app.inject({ method: 'GET', url: '/api/items/PAY-3/agent-runs' })).json().autonomy
    expect(info).toMatchObject({
      llmMode: 'real',
      realAvailable: false,
      reasoning: 'simulated_real_reasoning',
      reasoningLabel: 'simulated, real reasoning',
    })
  })

  it('refuses a requested real run on a sim server rather than simulating it silently', async () => {
    await seed()
    const config = cfg()
    const app = buildApp(config, { db, adapters: createAdapters(db, config), config })
    const res = await app.inject({ method: 'POST', url: '/api/items/PAY-3/agent-run', payload: { mode: 'real' } })

    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('real_unavailable')
    expect(res.json().error).toContain('GITHUB_MODE=real')
    expect(res.json().error).toContain('RELAY_AGENT_AUTONOMY=pr')
    expect(res.json().blockedBy).toHaveLength(2)
    // Refused means refused: no run, no delegation, nothing in the log.
    expect(((await db.execute(sql`select count(*)::int as n from agent_runs`)).rows[0] as any).n).toBe(0)
    expect(await eventTypes()).toEqual([])
  })

  it('lets a real-configured server be opted down to a simulated run, and records it as sim', async () => {
    await seed()
    // A server that genuinely could open a pull request right now.
    const config = cfg({ GITHUB_MODE: 'real', GITHUB_REPO: SANDBOX, RELAY_AGENT_AUTONOMY: 'pr', LLM_MODE: 'real' })
    const app = buildApp(config, { db, adapters: createAdapters(db, config), config })

    const info = (await app.inject({ method: 'GET', url: '/api/items/PAY-3/agent-runs' })).json().autonomy
    expect(info).toMatchObject({ realAvailable: true, defaultMode: 'real', reasoning: 'real' })

    const res = await app.inject({ method: 'POST', url: '/api/items/PAY-3/agent-run', payload: { mode: 'simulated' } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({
      autonomy: 'simulated',
      mode: 'sim',
      // LLM_MODE=real survives the opt-down — that is the whole value of it.
      reasoning: 'simulated_real_reasoning',
      reasoningLabel: 'simulated, real reasoning',
      optedDown: true,
    })

    const row = await run(res.json().runId)
    expect(row.mode).toBe('sim')
    expect(row.autonomy).toBe('simulated')
    expect(row.llm_mode).toBe('real')
    // And the spawned event carries it, so a replay says the same thing.
    const spawned = await db.execute(sql`select payload from events where type = 'agent.run.spawned'`)
    expect(spawned.rows[0]!.payload).toMatchObject({ mode: 'sim', llmMode: 'real', optedDown: true })
  })

  it('rejects a mode it does not recognise instead of guessing', async () => {
    await seed()
    const config = cfg()
    const app = buildApp(config, { db, adapters: createAdapters(db, config), config })
    const res = await app.inject({ method: 'POST', url: '/api/items/PAY-3/agent-run', payload: { mode: 'yolo' } })
    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('bad_mode')
  })

  it('cancel is a no-op on a finished run and always leaves the row terminal', async () => {
    const { item, agentId } = await seed()
    const config = cfg()
    const app = buildApp(config, { db, adapters: createAdapters(db, config), config })
    const started = await startAgentRun(simDeps(config), { item, agent: agentIdentity(agentId), requestedBy: 'shikhar' })
    await started.done

    const res = await app.inject({ method: 'POST', url: `/api/agent-runs/${started.runId}/cancel` })
    expect(res.json()).toMatchObject({ ok: true, alreadyFinished: true, status: 'pr_opened' })
    expect((await run(started.runId)).status).toBe('pr_opened')
  })
})
