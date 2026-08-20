import type { FastifyInstance } from 'fastify'
import { sql } from 'drizzle-orm'
import { appendEvent, allocateIdentifier, orderBetween, trustScore, attentionScore } from '@relay/core'
import { newId } from '@relay/shared'
import type { PipelineCtx } from '../bus'
import { generateStandupOnDemand, postStandupToSlack } from '../pipelines/standup'
import { loadInboxSubjects, loadAttentionDetail, type AttentionRow } from '../inbox/subjects'
import { destinationForUnit, findPrById, loadPrCardStatuses, loadPrReadiness } from '../pr-status/load'
import { reviewDestination } from '../pr-status/readiness'

function currentUser(req: any): string {
  return (req.headers['x-relay-user'] as string) ?? 'ridham'
}

/** Binding a bare JS array as a drizzle `sql` template parameter produces a
 * "malformed array literal" error against node-postgres in this codebase's
 * setup (same issue already worked around in packages/core/src/reducers/
 * github.ts's `findLinkedItemIds`) — so build an explicit `ARRAY[...]::uuid[]`
 * literal instead. Ids here are always server-generated UUIDs, but values are
 * still quote-escaped defensively. */
function uuidArray(ids: string[]) {
  if (ids.length === 0) return sql.raw(`ARRAY[]::uuid[]`)
  return sql.raw(`ARRAY[${ids.map((id) => `'${id.replace(/'/g, "''")}'`).join(',')}]::uuid[]`)
}

/**
 * Builds the human-run handoff for a delegated ticket: the shell command that
 * opens an interactive Claude Code session in the sandbox repo with Relay's MCP
 * server attached, plus the first message for that session.
 *
 * The prompt pins the branch/PR naming convention on purpose — Relay links a PR
 * to a ticket by `extractRefs()` over head branch + title + body, so a PR that
 * doesn't mention `TEAM-N` anywhere never reaches the ticket.
 */
export function buildClaudeCodeHandoff(
  cc: { agentName: string; agentKey: string; relayHome: string; sandboxDir: string },
  repo: string,
  item: { identifier: string; title: string; description?: string | null },
): { command: string; prompt: string; cwd: string; mcpConfig: string; env: Record<string, string> } {
  const mcpConfig = `${cc.relayHome}/.mcp.json`
  const prompt = [
    `You are working through Relay as the "${cc.agentName}" agent. Relay's MCP server is attached.`,
    ``,
    `1. Call \`list_my_work\` to see what has been delegated to you, then \`get_work_item\` on ${item.identifier} for the full context capsule.`,
    `2. Implement ${item.identifier} ("${item.title}") in this repo (${repo}). Ask me to approve your edits as normal.`,
    `3. Call \`update_progress\` on ${item.identifier} as you go — short notes, they show up live in Relay.`,
    `4. Commit on a branch named \`${item.identifier}-<short-slug>\` and open a PR whose title starts with "${item.identifier}: ".`,
    `   Relay links PRs to tickets by looking for ${item.identifier} in the branch name, PR title and body, so include it.`,
    `5. Call \`link_pr\` with the PR number, then \`update_progress\` one last time saying the PR is up.`,
    `   If you get stuck, call \`flag_blocker\` or \`handoff\` instead of guessing.`,
  ].join('\n')

  // Single-quote the prompt for the shell, escaping any embedded single quotes.
  const shellPrompt = `'${prompt.replace(/'/g, `'\\''`)}'`
  const command = [
    `cd ${cc.sandboxDir} &&`,
    `RELAY_HOME=${cc.relayHome}`,
    `RELAY_AGENT_KEY=${cc.agentKey}`,
    `claude --mcp-config ${mcpConfig} --strict-mcp-config`,
    shellPrompt,
  ].join(' ')

  return {
    command,
    prompt,
    cwd: cc.sandboxDir,
    mcpConfig,
    env: { RELAY_HOME: cc.relayHome, RELAY_AGENT_KEY: cc.agentKey },
  }
}

/** REST surface per plan's registry. Every mutation goes through appendEvent —
 * no direct derived-table writes here. Reads are plain SQL projections. */
export function registerApiRoutes(app: FastifyInstance, ctx: PipelineCtx) {
  app.get('/api/bootstrap', async () => {
    const [users, teams, states, labels, agents, projects] = await Promise.all([
      ctx.db.execute(sql`select id, handle, name, avatar_color, is_oncall from users order by handle`),
      ctx.db.execute(sql`select id, key, name, color, slack_channel from teams order by key`),
      ctx.db.execute(sql`select id, team_id, name, category, color, position from workflow_states order by team_id, position`),
      ctx.db.execute(sql`select id, name, color, team_id from labels`),
      ctx.db.execute(sql`select id, name, display_name, avatar_color, trust_score, status from agents order by name`),
      ctx.db.execute(sql`select id, name, status, target_date from projects order by name`),
    ])
    return {
      users: users.rows, teams: teams.rows, states: states.rows,
      labels: labels.rows, agents: agents.rows, projects: projects.rows,
    }
  })

  app.get('/api/items', async (req) => {
    const q = req.query as Record<string, string | undefined>
    const conditions: string[] = []
    if (q.team) conditions.push(`team_id = (select id from teams where key = '${q.team.replace(/'/g, "''")}')`)
    if (q.assignee) conditions.push(`assignee_user_id = (select id from users where handle = '${q.assignee.replace(/'/g, "''")}')`)
    if (q.type) conditions.push(`type = '${q.type.replace(/'/g, "''")}'`)
    if (q.project) conditions.push(`project_id = '${q.project.replace(/'/g, "''")}'`)
    const where = conditions.length ? `where ${conditions.join(' and ')}` : ''
    const rows = await ctx.db.execute(
      sql.raw(`select id, identifier, title, type, state_id, priority, assignee_user_id, delegate_agent_id,
        team_id, project_id, sort_order, blocked, due_date, updated_at from work_items ${where} order by sort_order asc`),
    )
    const ids = rows.rows.map((r: any) => r.id as string)
    const labelRows = ids.length
      ? await ctx.db.execute(sql`
          select wl.work_item_id, l.id, l.name, l.color from work_item_labels wl
          join labels l on l.id = wl.label_id
          where wl.work_item_id = any(${uuidArray(ids)})
        `)
      : { rows: [] as any[] }
    const labelsByItem = new Map<string, { id: string; name: string; color: string }[]>()
    for (const r of labelRows.rows as any[]) {
      const list = labelsByItem.get(r.work_item_id) ?? []
      list.push({ id: r.id, name: r.name, color: r.color })
      labelsByItem.set(r.work_item_id, list)
    }
    const items = rows.rows.map((r: any) => ({ ...r, labels: labelsByItem.get(r.id) ?? [] }))
    return { items }
  })

  app.get('/api/items/:identifier', async (req, reply) => {
    const { identifier } = req.params as { identifier: string }
    const item = await ctx.db.execute(sql`select * from work_items where identifier = ${identifier}`)
    if (!item.rows[0]) return reply.code(404).send({ error: 'not found' })
    const id = item.rows[0].id as string
    const [links, activities, comments, reviewUnits, labelRows] = await Promise.all([
      ctx.db.execute(sql`select * from links where work_item_id = ${id}`),
      ctx.db.execute(sql`select * from activities where work_item_id = ${id} order by created_at`),
      ctx.db.execute(sql`select * from comments where work_item_id = ${id} order by created_at`),
      ctx.db.execute(sql`select * from review_units where work_item_id = ${id}`),
      ctx.db.execute(sql`select l.id, l.name, l.color from work_item_labels wl join labels l on l.id = wl.label_id where wl.work_item_id = ${id}`),
    ])
    // Resolve identifiers for any linked work items (blocks/blocked_by/related/duplicate_of
    // carry a bare workItemId in `target` — the UI needs the human-readable identifier).
    const linkedIds = links.rows
      .map((l: any) => l.target?.workItemId as string | undefined)
      .filter((v: unknown): v is string => typeof v === 'string')
    const linkedItems = linkedIds.length
      ? await ctx.db.execute(sql`select id, identifier, title, state_id from work_items where id = any(${uuidArray(linkedIds)})`)
      : { rows: [] as any[] }
    return {
      item: item.rows[0], links: links.rows, activities: activities.rows,
      comments: comments.rows, reviewUnits: reviewUnits.rows, labels: labelRows.rows,
      linkedItems: linkedItems.rows,
    }
  })

  app.post('/api/items', async (req) => {
    const body = req.body as {
      teamId: string; title: string; description?: string; stateId: string; priority?: number
      parentId?: string; projectId?: string
    }
    const id = newId()
    const { number, identifier } = await ctx.db.transaction((tx) => allocateIdentifier(tx, body.teamId))
    await appendEvent(ctx.db, {
      source: 'ui',
      type: 'ui.item.created',
      actorType: 'human',
      actorId: currentUser(req),
      payload: {
        id, identifier, teamId: body.teamId, number, title: body.title, description: body.description,
        stateId: body.stateId, priority: body.priority, projectId: body.projectId ?? null,
      },
    })
    return { id, identifier }
  })

  /**
   * Diffs the request body against the current row and emits ONE granular
   * event per changed field (task 2.1's spec), instead of one catch-all
   * "updated" event — so the activity feed reads like Linear's ("changed
   * priority to High", "assigned to Ridham") rather than a blob.
   *
   * Board/list drag-reorder sends `beforeSortOrder`/`afterSortOrder` (the
   * neighbors' current sort_order at the drop point) rather than a computed
   * value — `orderBetween()` (packages/core/src/ordering.ts) runs here,
   * server-side, which is the single reused implementation per the task
   * brief ("reuse it, don't reinvent").
   */
  app.patch('/api/items/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = req.body as Partial<{
      stateId: string; category: string
      beforeSortOrder: number | null; afterSortOrder: number | null
      assigneeUserId: string | null; delegateAgentId: string | null
      priority: number; labelIds: string[]; title: string; description: string
      blocked: boolean; projectId: string | null | undefined
    }>
    const current = await ctx.db.execute(sql`select * from work_items where id = ${id}`)
    if (!current.rows[0]) return reply.code(404).send({ error: 'not found' })
    const row = current.rows[0] as any
    const actor = currentUser(req)
    const emitted: string[] = []

    const wantsReorder = body.beforeSortOrder !== undefined || body.afterSortOrder !== undefined
    const sortOrder = wantsReorder ? orderBetween(body.beforeSortOrder ?? null, body.afterSortOrder ?? null) : undefined

    if (body.stateId !== undefined && body.stateId !== row.state_id) {
      await appendEvent(ctx.db, {
        source: 'ui', type: 'ui.item.state_changed', actorType: 'human', actorId: actor,
        payload: { workItemId: id, stateId: body.stateId, category: body.category, sortOrder },
      })
      emitted.push('state_changed')
    } else if (wantsReorder && sortOrder !== undefined) {
      await appendEvent(ctx.db, {
        source: 'ui', type: 'ui.item.reordered', actorType: 'human', actorId: actor,
        payload: { workItemId: id, sortOrder },
      })
      emitted.push('reordered')
    }

    if (body.assigneeUserId !== undefined && body.assigneeUserId !== row.assignee_user_id) {
      await appendEvent(ctx.db, {
        source: 'ui', type: 'ui.item.assigned', actorType: 'human', actorId: actor,
        payload: { workItemId: id, assigneeUserId: body.assigneeUserId },
      })
      emitted.push('assigned')
    }
    if (body.delegateAgentId !== undefined && body.delegateAgentId !== row.delegate_agent_id) {
      await appendEvent(ctx.db, {
        source: 'ui', type: 'ui.item.delegated', actorType: 'human', actorId: actor,
        payload: { workItemId: id, agentId: body.delegateAgentId },
      })
      emitted.push('delegated')
    }
    if (body.priority !== undefined && body.priority !== row.priority) {
      await appendEvent(ctx.db, {
        source: 'ui', type: 'ui.item.priority_changed', actorType: 'human', actorId: actor,
        payload: { workItemId: id, priority: body.priority },
      })
      emitted.push('priority_changed')
    }
    if (body.labelIds !== undefined) {
      await appendEvent(ctx.db, {
        source: 'ui', type: 'ui.item.labels_set', actorType: 'human', actorId: actor,
        payload: { workItemId: id, labelIds: body.labelIds },
      })
      emitted.push('labels_set')
    }
    if (body.title !== undefined && body.title !== row.title) {
      await appendEvent(ctx.db, {
        source: 'ui', type: 'ui.item.retitled', actorType: 'human', actorId: actor,
        payload: { workItemId: id, title: body.title },
      })
      emitted.push('retitled')
    }
    if (body.description !== undefined && body.description !== row.description) {
      await appendEvent(ctx.db, {
        source: 'ui', type: 'ui.item.description_changed', actorType: 'human', actorId: actor,
        payload: { workItemId: id, description: body.description },
      })
      emitted.push('description_changed')
    }
    if (body.blocked !== undefined && body.blocked !== row.blocked) {
      await appendEvent(ctx.db, {
        source: 'ui', type: 'ui.item.blocked_changed', actorType: 'human', actorId: actor,
        payload: { workItemId: id, blocked: body.blocked },
      })
      emitted.push('blocked_changed')
    }
    if (body.projectId !== undefined && body.projectId !== row.project_id) {
      await appendEvent(ctx.db, {
        source: 'ui', type: 'ui.item.project_changed', actorType: 'human', actorId: actor,
        payload: { workItemId: id, projectId: body.projectId },
      })
      emitted.push('project_changed')
    }
    return { ok: true, emitted }
  })

  app.post('/api/items/:id/comments', async (req) => {
    const { id } = req.params as { id: string }
    const body = req.body as { body: string }
    const commentId = newId()
    await appendEvent(ctx.db, {
      source: 'ui', type: 'ui.item.commented', actorType: 'human', actorId: currentUser(req),
      payload: { id: commentId, workItemId: id, body: body.body },
    })
    return { id: commentId }
  })

  /**
   * "Delegate to Claude Code" — sets the item's **delegate** (Relay's assignee
   * is always the accountable human; `delegate` holds the agent), appends the
   * real `ui.item.delegated` event, and hands back the exact command a human
   * pastes into their own terminal to start the session.
   *
   * Deliberately does NOT spawn anything: Relay never runs a coding agent
   * unattended, and never touches Claude Code's permission behaviour. The human
   * runs the command and approves each action in their own session.
   */
  app.post('/api/items/:id/delegate-to-claude-code', async (req, reply) => {
    const { id } = req.params as { id: string }
    // `id::text = …` on purpose: Postgres coerces the bound literal to uuid
    // before it ever considers the `or` branch, so a bare `id = ${id}` 500s on
    // any non-uuid param (same bug already fixed once in /api/agents/:id).
    const item = await ctx.db.execute(
      sql`select id, identifier, title, description, delegate_agent_id from work_items where id::text = ${id} or identifier = ${id}`,
    )
    const row = item.rows[0] as
      | { id: string; identifier: string; title: string; description: string | null; delegate_agent_id: string | null }
      | undefined
    if (!row) return reply.code(404).send({ error: 'not found' })

    const cc = ctx.config.claudeCode
    const agentRow = await ctx.db.execute(
      sql`select id, name, display_name from agents where name = ${cc.agentName} and status = 'active'`,
    )
    const agent = agentRow.rows[0] as { id: string; name: string; display_name: string } | undefined
    if (!agent) {
      return reply.code(409).send({
        error: `no active agent named "${cc.agentName}" — run \`pnpm --filter @relay/server reset\` to seed it`,
      })
    }

    const alreadyDelegated = row.delegate_agent_id === agent.id
    if (!alreadyDelegated) {
      await appendEvent(ctx.db, {
        source: 'ui',
        type: 'ui.item.delegated',
        actorType: 'human',
        actorId: currentUser(req),
        payload: { workItemId: row.id, agentId: agent.id },
      })
    }

    return {
      ok: true,
      alreadyDelegated,
      agent: { id: agent.id, name: agent.name, displayName: agent.display_name },
      item: { id: row.id, identifier: row.identifier, title: row.title },
      handoff: buildClaudeCodeHandoff(cc, ctx.config.githubRepo, row),
    }
  })

  app.get('/api/inbox', async (req) => {
    const user = currentUser(req)
    const rows = await ctx.db.execute(sql`
      select a.* from attention_items a
      join users u on u.id = a.user_id
      where u.handle = ${user} and a.status = 'pending'
    `)
    // Ranked here rather than in the reducer that files the item. `attentionScore`
    // is risk × staleness × blast_radius, and staleness only means anything
    // against *now* — persisting it would freeze the score at creation and, worse,
    // make a `pnpm rebuild` produce different numbers than the original run.
    // Computing at read keeps the reducers deterministic and lets a decision
    // climb the queue while it waits, which is the whole point of the ranking.
    const now = new Date()
    const items = rows.rows
      .map((row: any) => {
        const c = row.context ?? {}
        const files = Array.isArray(c.files) ? c.files.length : undefined
        const { score, components } = attentionScore(
          {
            kind: row.kind,
            risk: c.risk,
            createdAt: new Date(row.created_at).toISOString(),
            affectedFiles: files,
            affectedTeams: typeof c.affectedTeams === 'number' ? c.affectedTeams : undefined,
          },
          now,
        )
        return { ...row, score: score.toFixed(1), score_components: components }
      })
      .sort((a, b) => Number(b.score) - Number(a.score) || (a.created_at < b.created_at ? 1 : -1))

    // What each decision is *about*, resolved from the rows the reducers already
    // wrote (apps/server/src/inbox/subjects.ts). Without this the queue can only
    // render `kind`, `title` and a free-form `context` blob — which is how the
    // Inbox ended up offering Approve / Request changes on a code change with no
    // PR, no issue, no file list and no way to look at any of it.
    const subjects = await loadInboxSubjects(ctx.db, items as AttentionRow[])

    // The pull request behind a review decision, and whether it is ready — the
    // question the user was left holding after approving ("what happens now").
    // Batched per PR (apps/server/src/pr-status/load.ts) with a short-TTL cache
    // in front of the GitHub port, so the whole queue stays one round trip.
    const prIds = [...subjects.values()]
      .map((s) => (s.kind === 'review_unit' ? s.pr?.id : undefined))
      .filter((v): v is string => typeof v === 'string')
    const prStatuses = await loadPrCardStatuses(
      { db: ctx.db, github: ctx.adapters.github, config: ctx.config },
      prIds,
    )

    return {
      items: items.map((i: any) => {
        const subject = subjects.get(i.id) ?? { kind: 'other' as const }
        const prId = subject.kind === 'review_unit' ? subject.pr?.id : undefined
        return { ...i, subject, prStatus: (prId && prStatuses.get(prId)) || null }
      }),
    }
  })

  /** One decision, with the expensive half attached: the diff hunks for a review
   * unit, the source Slack thread for a draft, the agent's own progress trail for
   * a blocker/handoff. Fetched on demand when a card is expanded, so opening the
   * Inbox stays one round trip. Read-only — actioning a decision still goes
   * through the existing endpoints, unchanged. */
  app.get('/api/attention/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const rows = await ctx.db.execute(sql`select * from attention_items where id::text = ${id}`)
    const row = rows.rows[0] as unknown as AttentionRow | undefined
    if (!row) return reply.code(404).send({ error: 'not found' })
    const subjects = await loadInboxSubjects(ctx.db, [row])
    const subject = subjects.get(row.id) ?? { kind: 'other' as const }
    const detail = await loadAttentionDetail(ctx.db, row, subject, {
      githubMode: ctx.config.modes.github,
      fetchThread: async (channel, ts) => {
        const messages = await ctx.adapters.slack.fetchThread(channel, ts)
        return messages.map((m) => ({ userId: m.userId, text: m.text, ts: m.ts }))
      },
    })
    return { item: row, subject, detail }
  })

  app.post('/api/attention/:id/resolve', async (req) => {
    const { id } = req.params as { id: string }
    await appendEvent(ctx.db, { source: 'ui', type: 'ui.attention.resolved', actorType: 'human', actorId: currentUser(req), payload: { attentionItemId: id } })
    return { ok: true }
  })

  app.post('/api/attention/:id/dismiss', async (req) => {
    const { id } = req.params as { id: string }
    await appendEvent(ctx.db, { source: 'ui', type: 'ui.attention.dismissed', actorType: 'human', actorId: currentUser(req), payload: { attentionItemId: id } })
    return { ok: true }
  })

  app.get('/api/drafts', async () => {
    const rows = await ctx.db.execute(sql`select * from drafts order by created_at desc`)
    return { drafts: rows.rows }
  })

  app.post('/api/drafts/:id/confirm', async (req) => {
    const { id } = req.params as { id: string }
    const draft = await ctx.db.execute(sql`select * from drafts where id = ${id}`)
    if (!draft.rows[0]) return { error: 'not found' }
    const proposed = (draft.rows[0] as any).proposed
    const workItemId = newId()
    const { number, identifier } = await ctx.db.transaction((tx) => allocateIdentifier(tx, proposed.teamId))
    await appendEvent(ctx.db, {
      source: 'ui', type: 'ui.draft.confirmed', actorType: 'human', actorId: currentUser(req),
      payload: { draftId: id, workItemId, identifier, teamId: proposed.teamId, number, title: proposed.title, description: proposed.description, priority: proposed.priority, stateId: proposed.stateId },
    })
    return { workItemId, identifier }
  })

  app.post('/api/drafts/:id/discard', async (req) => {
    const { id } = req.params as { id: string }
    await appendEvent(ctx.db, { source: 'ui', type: 'ui.draft.discarded', actorType: 'human', actorId: currentUser(req), payload: { draftId: id } })
    return { ok: true }
  })

  app.get('/api/agents/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    // :id may be a real uuid OR the agent's slug `name` (the UI links to both,
    // e.g. the command palette uses name, the directory uses id) — casting the
    // uuid column to text avoids Postgres throwing "invalid input syntax for
    // type uuid" when `id` isn't a valid uuid literal (a real bug hit while
    // manually verifying the Agents UI: `/api/agents/claude-payments` 500'd
    // because `id = 'claude-payments'` tries to parse the string as uuid
    // before the `or name = ...` branch is even considered).
    const agent = await ctx.db.execute(sql`select * from agents where id::text = ${id} or name = ${id}`)
    if (!agent.rows[0]) return reply.code(404).send({ error: 'not found' })
    const agentRow = agent.rows[0] as any
    const [sessions, capabilityEvents] = await Promise.all([
      ctx.db.execute(sql`
        select s.*, w.identifier, w.title from agent_sessions s
        join work_items w on w.id = s.work_item_id
        where s.agent_id = ${agentRow.id} order by s.started_at desc
      `),
      ctx.db.execute(sql`select * from capability_events where agent_id = ${agentRow.id} order by created_at asc`),
    ])

    // Trust-history sparkline: replay the capability ledger cumulatively
    // through the same pure trustScore() formula the reducer uses (packages/
    // core/src/trust.ts) — event-sourced, so this is always in sync with the
    // ledger rather than a separately-stored series that could drift.
    const counts = { merged: 0, reverted: 0, accepted: 0, overrides: 0, handoffs: 0 }
    const sessionsTotal = sessions.rows.length
    const history: { at: string; score: number }[] = []
    for (const ev of capabilityEvents.rows as any[]) {
      if (ev.signal === 'merged') counts.merged++
      else if (ev.signal === 'reverted') counts.reverted++
      else if (ev.signal === 'accepted') counts.accepted++
      else if (ev.signal === 'override') counts.overrides++
      else if (ev.signal === 'handoff') counts.handoffs++
      history.push({ at: ev.created_at, score: trustScore({ ...counts, sessions: Math.max(sessionsTotal, 1) }) })
    }

    return { agent: agentRow, sessions: sessions.rows, capabilityEvents: capabilityEvents.rows, history }
  })

  app.get('/api/agents', async () => {
    const rows = await ctx.db.execute(sql`
      select a.*,
        (select count(*) from agent_sessions s where s.agent_id = a.id and s.state = 'active')::int as active_sessions,
        (select count(*) from agent_sessions s where s.agent_id = a.id)::int as sessions_count
      from agents a order by a.name
    `)
    return { agents: rows.rows }
  })

  app.get('/api/standups', async (req) => {
    const q = req.query as { team?: string }
    const rows = q.team
      ? await ctx.db.execute(sql`select * from standups where team_id = (select id from teams where key = ${q.team}) order by date desc, created_at desc`)
      : await ctx.db.execute(sql`select s.*, t.key as team_key from standups s join teams t on t.id = s.team_id order by s.date desc, s.created_at desc`)
    return { standups: rows.rows }
  })

  /** On-demand "Generate standup" (spec §F7, cmd+K → demo: generate standup).
   * Runs the same digest pipeline as the cron trigger but scoped synchronously
   * to this request, and does NOT post to Slack — that's a separate explicit
   * action so the user can review the digest first. */
  app.post('/api/standups/generate', async (req, reply) => {
    const body = req.body as { teamKey: string; date?: string }
    const date = body.date ?? new Date().toISOString().slice(0, 10)
    const result = await generateStandupOnDemand(ctx, body.teamKey, date)
    if (!result) return reply.code(404).send({ error: `unknown team ${body.teamKey}` })
    return result
  })

  app.post('/api/standups/:id/post', async (req) => {
    const { id } = req.params as { id: string }
    await postStandupToSlack(ctx, id)
    return { ok: true }
  })

  /** Projects list with computed progress (spec §5.7 — "no manual progress
   * field anywhere in the product"): counts derived from work_items joined
   * through workflow_states.category. */
  app.get('/api/projects', async () => {
    const rows = await ctx.db.execute(sql`
      select p.id, p.name, p.description, p.status, p.target_date, p.lead_user_id,
        count(w.id)::int as total,
        count(w.id) filter (where ws.category = 'completed')::int as completed,
        count(w.id) filter (where ws.category = 'canceled')::int as canceled,
        count(w.id) filter (where w.blocked)::int as blocked_count
      from projects p
      left join work_items w on w.project_id = p.id
      left join workflow_states ws on ws.id = w.state_id
      group by p.id
      order by p.name
    `)
    return { projects: rows.rows }
  })

  app.get('/api/projects/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const project = await ctx.db.execute(sql`select * from projects where id = ${id}`)
    if (!project.rows[0]) return reply.code(404).send({ error: 'not found' })
    const items = await ctx.db.execute(sql`select * from work_items where project_id = ${id} order by sort_order asc`)
    const itemIds = items.rows.map((r: any) => r.id as string)

    const [links, sessions] = await Promise.all([
      itemIds.length
        ? ctx.db.execute(sql`select * from links where work_item_id = any(${uuidArray(itemIds)}) and kind in ('blocks','blocked_by')`)
        : Promise.resolve({ rows: [] as any[] }),
      itemIds.length
        ? ctx.db.execute(sql`
            select s.*, a.name as agent_name, a.display_name as agent_display_name
            from agent_sessions s join agents a on a.id = s.agent_id
            where s.work_item_id = any(${uuidArray(itemIds)}) and s.state = 'active'
          `)
        : Promise.resolve({ rows: [] as any[] }),
    ])

    // Related items referenced by blocks/blocked_by links but not themselves
    // in this project (cross-team dependencies) — resolve their identifiers
    // so the dependency-chain view can render "PAY-12 blocked by PLT-5".
    const relatedIds = [...new Set(links.rows.map((l: any) => l.target?.workItemId as string).filter(Boolean))]
    const relatedItems = relatedIds.length
      ? await ctx.db.execute(sql`select id, identifier, title, state_id, team_id from work_items where id = any(${uuidArray(relatedIds)})`)
      : { rows: [] as any[] }

    return {
      project: project.rows[0], items: items.rows, links: links.rows,
      relatedItems: relatedItems.rows, agentSessions: sessions.rows,
    }
  })

  // --- UI additions for the /demo panel + Inbox (not in the original plan's
  // registry — see BUILDLOG "Phase 2 UI" deviations) ---

  /** Raw event log tail, for the /demo panel's live "what Relay did" feed —
   * polled every 2s since the WS bridge only fans out same-process commits. */
  app.get('/api/events', async (req) => {
    const q = req.query as { since?: string }
    const since = q.since ? Number(q.since) : 0
    const rows = await ctx.db.execute(sql`
      select seq, source, type, actor_type, actor_id, payload, via, created_at
      from events where seq > ${since} order by seq asc limit 300
    `)
    return { events: rows.rows }
  })

  /** Review-unit decision-card actions (F5). The generic /api/attention/:id/resolve
   * only flips the attention item's status — it doesn't emit the `ui.review_unit.*`
   * event the inbox pipeline listens on to actually submit the GitHub review. No
   * such route existed pre-UI (see BUILDLOG); added so the Inbox's Approve button
   * drives the real side-effect instead of just clearing the card.
   *
   * Both responses now carry `destination` and the PR's readiness afterwards, so
   * the UI can say *where the review went* and whether that was the last unit —
   * the two things the user was left guessing at. Neither is computed in the
   * browser: `destination` comes from the server's own `GITHUB_MODE`, which is
   * the only thing that decides whether a review reaches GitHub at all. */
  app.post('/api/review-units/:id/approve', async (req) => {
    const { id } = req.params as { id: string }
    const body = req.body as { attentionItemId?: string }
    const destination = await destinationForUnit(ctx.db, ctx.config, id)
    await appendEvent(ctx.db, {
      source: 'ui', type: 'ui.review_unit.approved', actorType: 'human', actorId: currentUser(req),
      payload: { reviewUnitId: id, attentionItemId: body.attentionItemId ?? id },
    })
    return { ok: true, destination: withVerdict(destination, 'approve'), readiness: await readinessAfter(ctx, destination) }
  })

  app.post('/api/review-units/:id/request-changes', async (req) => {
    const { id } = req.params as { id: string }
    const body = req.body as { attentionItemId?: string }
    const destination = await destinationForUnit(ctx.db, ctx.config, id)
    await appendEvent(ctx.db, {
      source: 'ui', type: 'ui.review_unit.changes_requested', actorType: 'human', actorId: currentUser(req),
      payload: { reviewUnitId: id, attentionItemId: body.attentionItemId ?? id },
    })
    return {
      ok: true,
      destination: withVerdict(destination, 'request_changes'),
      readiness: await readinessAfter(ctx, destination),
    }
  })
}

/** The destination sentence, re-rendered for the verdict that was actually taken
 * ("Approved — …" vs "Changes requested — …"). */
function withVerdict(
  destination: Awaited<ReturnType<typeof destinationForUnit>>,
  verdict: 'approve' | 'request_changes',
) {
  if (!destination) return null
  return {
    ...destination,
    ...reviewDestination({
      githubMode: destination.mode,
      repo: destination.target.split('#')[0]!,
      number: Number(destination.target.split('#')[1]),
      url: destination.url,
      verdict,
    }),
    prId: destination.prId,
  }
}

/**
 * The PR's readiness *after* the decision. `appendEvent` runs the reducer in the
 * same transaction, so by the time the route resumes the unit's status is
 * already flipped — which is what makes "that was the last one, it's ready to
 * merge" sayable in the response to the click that made it true.
 */
async function readinessAfter(ctx: PipelineCtx, destination: Awaited<ReturnType<typeof destinationForUnit>>) {
  if (!destination) return null
  const pr = await findPrById(ctx.db, destination.prId)
  if (!pr) return null
  return loadPrReadiness({ db: ctx.db, github: ctx.adapters.github, config: ctx.config }, pr, { fresh: true })
}
