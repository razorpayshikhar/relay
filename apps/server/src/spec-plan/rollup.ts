import { sql } from 'drizzle-orm'
import { appendEvent } from '@relay/core'
import type { RelayEvent } from '@relay/shared'
import { onEvent, type PipelineCtx } from '../bus'

/**
 * Rolling status up the tree.
 *
 *   task's PR merged → task Done          (already worked: reducers/github.ts)
 *   every child task Done → the story transitions Done
 *   every story Done → the epic does
 *
 * A pipeline, not a reducer: it *reads* derived state ("are all my siblings
 * done?") and then appends a new event, and a reducer that appended events
 * would recurse inside its own transaction. It listens on its own output type
 * too, which is what makes story → epic cascade without a second handler.
 *
 * Idempotent by construction: the item is only transitioned when it is not
 * already in a completed state, and `dedupeKey` pins one roll-up per
 * (item, state) so a replayed or double-dispatched trigger is a no-op.
 */

/** Depth cap: task → story → epic is three. A few more than needed, so a
 * malformed `parent_id` chain terminates instead of looping forever. */
const MAX_DEPTH = 6

export function registerRollupPipeline(): void {
  onEvent(
    [
      'github.pr.merged',
      'ui.item.state_changed',
      'plan.run.task_settled',
      'plan.item.rolled_up',
      'plan.run.finished',
    ],
    rollUpFromEvent,
  )
}

async function rollUpFromEvent(event: RelayEvent, ctx: PipelineCtx): Promise<void> {
  const seeds = new Set<string>()
  for (const t of event.touched) if (t.kind === 'work_item') seeds.add(t.id)
  // `github.pr.merged` touches the items it transitioned; `ui.item.state_changed`
  // and the plan events carry the item in the payload. Both paths land here.
  const payload = event.payload as { workItemId?: string; rootItemId?: string } | null
  if (payload?.workItemId) seeds.add(payload.workItemId)
  if (payload?.rootItemId) seeds.add(payload.rootItemId)
  for (const id of seeds) await rollUpFrom(ctx, id)
}

/**
 * Walks up from a changed item, transitioning each ancestor whose children are
 * all finished. Exported so a test can drive it without the bus.
 */
export async function rollUpFrom(ctx: PipelineCtx, changedItemId: string): Promise<string[]> {
  const transitioned: string[] = []
  let cursor: string | null = changedItemId
  const seen = new Set<string>()

  for (let depth = 0; depth < MAX_DEPTH && cursor; depth++) {
    if (seen.has(cursor)) break
    seen.add(cursor)
    const parent = await loadParent(ctx, cursor)
    if (!parent) break
    if (parent.category === 'completed' || parent.category === 'canceled') {
      cursor = parent.id
      continue
    }

    const children = await loadChildStates(ctx, parent.id)
    if (children.length === 0) break
    // Cancelled children don't hold a parent open — that is how Relay already
    // computes project progress (`completed / (total - canceled)`).
    const live = children.filter((c) => c.category !== 'canceled')
    if (live.length === 0 || !live.every((c) => c.category === 'completed')) break

    const done = await completedStateFor(ctx, parent.teamId)
    if (!done) break

    await appendEvent(ctx.db, {
      source: 'system',
      type: 'plan.item.rolled_up',
      actorType: 'system',
      actorId: 'relay',
      // One roll-up per (item, target state): a replay or a second trigger for
      // the same completion is a duplicate, not a second transition.
      dedupeKey: `plan.rollup:${parent.id}:${done.id}`,
      payload: {
        workItemId: parent.id,
        stateId: done.id,
        category: 'completed',
        reason:
          parent.type === 'epic'
            ? `every story under ${parent.identifier} is done`
            : `every task under ${parent.identifier} is done`,
        childCount: live.length,
      },
    })
    transitioned.push(parent.id)
    cursor = parent.id
  }
  return transitioned
}

interface ParentRow {
  id: string
  identifier: string
  type: string
  teamId: string
  category: string
}

async function loadParent(ctx: PipelineCtx, childId: string): Promise<ParentRow | null> {
  const rows = await ctx.db.execute(sql`
    select p.id, p.identifier, p.type::text as type, p.team_id, ws.category::text as category
    from work_items c
    join work_items p on p.id = c.parent_id
    join workflow_states ws on ws.id = p.state_id
    where c.id = ${childId}
  `)
  const row = rows.rows[0] as
    | { id: string; identifier: string; type: string; team_id: string; category: string }
    | undefined
  return row
    ? { id: row.id, identifier: row.identifier, type: row.type, teamId: row.team_id, category: row.category }
    : null
}

async function loadChildStates(ctx: PipelineCtx, parentId: string): Promise<{ id: string; category: string }[]> {
  const rows = await ctx.db.execute(sql`
    select w.id, ws.category::text as category
    from work_items w join workflow_states ws on ws.id = w.state_id
    where w.parent_id = ${parentId}
  `)
  return rows.rows as never
}

async function completedStateFor(ctx: PipelineCtx, teamId: string): Promise<{ id: string } | null> {
  const rows = await ctx.db.execute(sql`
    select id from workflow_states where team_id = ${teamId} and category = 'completed'
    order by position asc limit 1
  `)
  return (rows.rows[0] as { id: string } | undefined) ?? null
}
