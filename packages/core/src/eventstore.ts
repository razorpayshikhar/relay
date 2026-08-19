import { sql, eq } from 'drizzle-orm'
import { events } from '@relay/db'
import type { Db, DbTx } from '@relay/db'
import { eventInputSchema, newId } from '@relay/shared'
import type { EventInput, RelayEvent, Touched } from '@relay/shared'

export type Reducer = (tx: DbTx, event: RelayEvent) => Promise<Touched[]>

const reducers = new Map<string, Reducer>()

/** Registers the single reducer for an event type. Re-registering (hot reload in
 * tests) overwrites — last write wins, which is what test suites want. */
export function registerReducer(type: string, r: Reducer): void {
  reducers.set(type, r)
}

function getReducer(type: string): Reducer | undefined {
  return reducers.get(type)
}

const committedListeners = new Set<(e: RelayEvent, touched: Touched[]) => void>()

/** In-process fan-out for same-process consumers (e.g. tests, or the server's
 * own WS bridge as a fast-path alongside the LISTEN/NOTIFY cross-process path). */
export function onCommitted(fn: (e: RelayEvent, touched: Touched[]) => void): () => void {
  committedListeners.add(fn)
  return () => committedListeners.delete(fn)
}

function rowToEvent(row: Record<string, unknown>): RelayEvent {
  return {
    id: row.id as string,
    seq: Number(row.seq),
    source: row.source as RelayEvent['source'],
    type: row.type as string,
    actorType: row.actor_type as RelayEvent['actorType'],
    actorId: (row.actor_id as string | null) ?? null,
    payload: row.payload,
    touched: (row.touched as Touched[] | null) ?? [],
    dedupeKey: (row.dedupe_key as string | null) ?? null,
    via: row.via as RelayEvent['via'],
    createdAt: new Date(row.created_at as string | Date).toISOString(),
  }
}

/**
 * The one door. Inserts the event, runs its reducer in the same transaction
 * (writing derived tables + activities, returning touched entities), persists
 * `touched` on the row, then NOTIFYs `relay_events` with `{seq}` only on commit.
 * Duplicate `dedupeKey` is a no-op that returns the original event.
 */
export async function appendEvent(
  db: Db,
  input: EventInput,
): Promise<{ event: RelayEvent; duplicate: boolean; touched: Touched[] }> {
  const parsed = eventInputSchema.parse(input)

  return db.transaction(async (tx) => {
    if (parsed.dedupeKey) {
      const existing = await tx.execute(
        sql`select * from events where dedupe_key = ${parsed.dedupeKey} limit 1`,
      )
      if (existing.rows[0]) {
        const event = rowToEvent(existing.rows[0] as Record<string, unknown>)
        return { event, duplicate: true, touched: event.touched }
      }
    }

    const id = newId()
    const inserted = await tx.execute(
      sql`insert into events (id, source, type, actor_type, actor_id, payload, dedupe_key, via)
          values (${id}, ${parsed.source}, ${parsed.type}, ${parsed.actorType},
                  ${parsed.actorId ?? null}, ${JSON.stringify(parsed.payload)}::jsonb,
                  ${parsed.dedupeKey ?? null}, ${parsed.via})
          returning *`,
    )
    let event = rowToEvent(inserted.rows[0] as Record<string, unknown>)

    const reducer = getReducer(parsed.type)
    const touched = reducer ? await reducer(tx, event) : []

    await tx
      .update(events)
      .set({ touched: touched as { kind: string; id: string }[] })
      .where(eq(events.id, event.id))
    event = { ...event, touched }

    // NOTIFY on commit: pg_notify inside the tx fires only if the tx commits.
    await tx.execute(sql`select pg_notify('relay_events', ${JSON.stringify({ seq: event.seq })})`)

    for (const fn of committedListeners) fn(event, touched)

    return { event, duplicate: false, touched }
  })
}

/**
 * Replays reducers only (never pipelines) over the full event log in seq order.
 * Truncates all derived tables first (never `events`/`sim_state` — sim_state is
 * adapter-populated and not replayable). Callers reset `teams.next_issue_number`
 * and `agents.trust_score/stats` before calling this, then re-derive
 * `next_issue_number` after replay (allocation is emitter-side and payload-carried,
 * so replaying alone never advances counters — see packages/db rebuild.ts).
 */
export async function rebuildDerived(db: Db): Promise<{ replayed: number }> {
  const rows = await db.execute(sql`select * from events order by seq asc`)
  let replayed = 0
  for (const row of rows.rows) {
    const event = rowToEvent(row as Record<string, unknown>)
    const reducer = getReducer(event.type)
    if (!reducer) continue
    await db.transaction(async (tx) => {
      const touched = await reducer(tx, event)
      await tx.update(events).set({ touched: touched as { kind: string; id: string }[] }).where(
        eq(events.id, event.id),
      )
    })
    replayed++
  }
  return { replayed }
}
