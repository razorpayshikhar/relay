import type { FastifyInstance } from 'fastify'
import { sql } from 'drizzle-orm'
import { appendEvent } from '@relay/core'
import { newId } from '@relay/shared'
import { allocateIdentifier } from '@relay/core'
import type { PipelineCtx } from '../bus'

function currentUser(req: any): string {
  return (req.headers['x-relay-user'] as string) ?? 'shikhar'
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
    const where = conditions.length ? `where ${conditions.join(' and ')}` : ''
    const rows = await ctx.db.execute(
      sql.raw(`select id, identifier, title, state_id, priority, assignee_user_id, delegate_agent_id, team_id, sort_order, updated_at from work_items ${where} order by sort_order asc`),
    )
    return { items: rows.rows }
  })

  app.get('/api/items/:identifier', async (req, reply) => {
    const { identifier } = req.params as { identifier: string }
    const item = await ctx.db.execute(sql`select * from work_items where identifier = ${identifier}`)
    if (!item.rows[0]) return reply.code(404).send({ error: 'not found' })
    const id = item.rows[0].id as string
    const [links, activities, comments, reviewUnits] = await Promise.all([
      ctx.db.execute(sql`select * from links where work_item_id = ${id}`),
      ctx.db.execute(sql`select * from activities where work_item_id = ${id} order by created_at`),
      ctx.db.execute(sql`select * from comments where work_item_id = ${id} order by created_at`),
      ctx.db.execute(sql`select * from review_units where work_item_id = ${id}`),
    ])
    return {
      item: item.rows[0], links: links.rows, activities: activities.rows,
      comments: comments.rows, reviewUnits: reviewUnits.rows,
    }
  })

  app.post('/api/items', async (req) => {
    const body = req.body as { teamId: string; title: string; description?: string; stateId: string; priority?: number }
    const id = newId()
    const { number, identifier } = await ctx.db.transaction((tx) => allocateIdentifier(tx, body.teamId))
    await appendEvent(ctx.db, {
      source: 'ui',
      type: 'ui.item.created',
      actorType: 'human',
      actorId: currentUser(req),
      payload: { id, identifier, teamId: body.teamId, number, title: body.title, description: body.description, stateId: body.stateId, priority: body.priority },
    })
    return { id, identifier }
  })

  app.patch('/api/items/:id', async (req) => {
    const { id } = req.params as { id: string }
    const body = req.body as { stateId?: string; category?: string; title?: string }
    if (body.stateId) {
      await appendEvent(ctx.db, {
        source: 'ui', type: 'ui.item.state_changed', actorType: 'human', actorId: currentUser(req),
        payload: { workItemId: id, stateId: body.stateId, category: body.category },
      })
    }
    return { ok: true }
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
    const agent = await ctx.db.execute(sql`select * from agents where id = ${id} or name = ${id}`)
    if (!agent.rows[0]) return reply.code(404).send({ error: 'not found' })
    const sessions = await ctx.db.execute(sql`select * from agent_sessions where agent_id = ${(agent.rows[0] as any).id}`)
    return { agent: agent.rows[0], sessions: sessions.rows }
  })

  app.get('/api/agents', async () => {
    const rows = await ctx.db.execute(sql`select * from agents order by name`)
    return { agents: rows.rows }
  })

  app.get('/api/standups', async (req) => {
    const q = req.query as { team?: string }
    const rows = q.team
      ? await ctx.db.execute(sql`select * from standups where team_id = (select id from teams where key = ${q.team}) order by date desc`)
      : await ctx.db.execute(sql`select * from standups order by date desc`)
    return { standups: rows.rows }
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
