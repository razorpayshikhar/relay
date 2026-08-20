import { sql } from 'drizzle-orm'
import type { Db } from '@relay/db'

/**
 * A bounded, uuid-free slice of what Relay knows about one ticket, for the
 * planner behind `LLMPort.planTaskWork`.
 *
 * A real Claude Code session reads this for itself by calling `get_work_item`
 * over MCP. A *simulated* session has no stdio and no tools, so the runner
 * hands it the same picture — which is the difference between a plan reasoned
 * from the ticket's actual situation (state, team, project, who owns it, what
 * humans and agents have already said about it) and one guessed from a title.
 *
 * Deliberately shaped for a prompt, not for the UI:
 *
 *  - **No ids and no timestamps.** They are noise to a model, they cost tokens,
 *    and they would make every fixture key unstable.
 *  - **Two queries, both bounded.** This runs on the hot path of every agent
 *    run, including real ones that do not use it.
 *  - **Failures are not fatal.** A capsule is an enrichment; if the read fails
 *    the run proceeds without it rather than dying before the session starts.
 */

export interface TaskCapsule {
  state?: string
  stateCategory?: string
  team?: string
  project?: string
  priority?: number
  assignee?: string
  delegate?: string
  labels: string[]
  blockedBy: string[]
  blocks: string[]
  /** Most recent first: what people and agents have already said here. */
  recentNotes: { by: string; kind: string; note: string }[]
}

const MAX_NOTE_CHARS = 400

export async function buildTaskCapsule(db: Db, workItemId: string): Promise<TaskCapsule | undefined> {
  try {
    const head = await db.execute(sql`
      select
        s.name as state, s.category as state_category,
        t.key as team, p.name as project, w.priority,
        u.handle as assignee, a.name as delegate,
        coalesce((select array_agg(l.name order by l.name) from work_item_labels wl
                  join labels l on l.id = wl.label_id where wl.work_item_id = w.id), '{}') as labels,
        coalesce((select array_agg(bw.identifier order by bw.identifier) from links k
                  join work_items bw on bw.id = (k.target->>'workItemId')::uuid
                  where k.work_item_id = w.id and k.kind = 'blocked_by'), '{}') as blocked_by,
        coalesce((select array_agg(bw.identifier order by bw.identifier) from links k
                  join work_items bw on bw.id = (k.target->>'workItemId')::uuid
                  where k.work_item_id = w.id and k.kind = 'blocks'), '{}') as blocks
      from work_items w
      left join workflow_states s on s.id = w.state_id
      left join teams t on t.id = w.team_id
      left join projects p on p.id = w.project_id
      left join users u on u.id = w.assignee_user_id
      left join agents a on a.id = w.delegate_agent_id
      where w.id = ${workItemId}
    `)
    const row = head.rows[0] as
      | {
          state: string | null
          state_category: string | null
          team: string | null
          project: string | null
          priority: number | null
          assignee: string | null
          delegate: string | null
          labels: string[] | null
          blocked_by: string[] | null
          blocks: string[] | null
        }
      | undefined
    if (!row) return undefined

    // Comments and progress notes only — the stage-transition chatter an agent
    // run itself produces would just feed the planner its own tail.
    const notes = await db.execute(sql`
      select kind, actor_type, actor_id, body from activities
      where work_item_id = ${workItemId} and kind in ('comment', 'progress', 'handoff', 'blocker')
      order by created_at desc limit 8
    `)

    return {
      state: row.state ?? undefined,
      stateCategory: row.state_category ?? undefined,
      team: row.team ?? undefined,
      project: row.project ?? undefined,
      priority: row.priority ?? undefined,
      assignee: row.assignee ?? undefined,
      delegate: row.delegate ?? undefined,
      labels: row.labels ?? [],
      blockedBy: row.blocked_by ?? [],
      blocks: row.blocks ?? [],
      recentNotes: (notes.rows as { kind: string; actor_type: string; actor_id: string; body: unknown }[])
        .map((n) => ({
          by: `${n.actor_id}${n.actor_type === 'agent' ? ' (agent)' : ''}`,
          kind: n.kind,
          note: noteText(n.body).slice(0, MAX_NOTE_CHARS),
        }))
        .filter((n) => n.note.length > 0),
    }
  } catch {
    // Enrichment, not a precondition.
    return undefined
  }
}

function noteText(body: unknown): string {
  if (typeof body === 'string') return body
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>
    for (const key of ['note', 'text', 'body', 'summary', 'reason']) {
      if (typeof b[key] === 'string') return b[key] as string
    }
  }
  return ''
}
