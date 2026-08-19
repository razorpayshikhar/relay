import type { FastifyInstance } from 'fastify'
import { sql } from 'drizzle-orm'
import { appendEvent, allocateIdentifier, orderBetween, trustScore } from '@relay/core'
import { newId } from '@relay/shared'
import type { PipelineCtx } from '../bus'
import { generateStandupOnDemand, postStandupToSlack } from '../pipelines/standup'

function currentUser(req: any): string {
  return (req.headers['x-relay-user'] as string) ?? 'shikhar'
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

  app.get('/api/inbox', async (req) => {
    const user = currentUser(req)
    const rows = await ctx.db.execute(sql`
      select a.* from attention_items a
      join users u on u.id = a.user_id
      where u.handle = ${user} and a.status = 'pending'
      order by a.score desc, a.created_at desc
    `)
    return { items: rows.rows }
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
   * drives the real side-effect instead of just clearing the card. */
  app.post('/api/review-units/:id/approve', async (req) => {
    const { id } = req.params as { id: string }
    const body = req.body as { attentionItemId?: string }
    await appendEvent(ctx.db, {
      source: 'ui', type: 'ui.review_unit.approved', actorType: 'human', actorId: currentUser(req),
      payload: { reviewUnitId: id, attentionItemId: body.attentionItemId ?? id },
    })
    return { ok: true }
  })

  app.post('/api/review-units/:id/request-changes', async (req) => {
    const { id } = req.params as { id: string }
    const body = req.body as { attentionItemId?: string }
    await appendEvent(ctx.db, {
      source: 'ui', type: 'ui.review_unit.changes_requested', actorType: 'human', actorId: currentUser(req),
      payload: { reviewUnitId: id, attentionItemId: body.attentionItemId ?? id },
    })
    return { ok: true }
  })
}
