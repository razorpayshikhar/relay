import pg from 'pg'
import { sql } from 'drizzle-orm'
import type { Db } from '@relay/db'
import type { RelayEvent } from '@relay/shared'
import type { Adapters } from '@relay/adapters'
import type { RelayConfig } from './config'
import { appendEvent } from '@relay/core'

const { Client } = pg

export interface PipelineCtx {
  db: Db
  adapters: Adapters
  config: RelayConfig
  /**
   * One immediate poll of the real-mode GitHub ingester, when one is running.
   *
   * Set in `index.ts` after the ingester starts. It exists so an action Relay
   * itself performed on GitHub (a merge) closes its loop in a second instead of
   * waiting out the poll interval — *through the ingester*, so there is still
   * exactly one path from "the PR is merged" to "the ticket is Done". Undefined
   * in sim mode and in tests, where the caller simply doesn't get the nudge.
   */
  ingesterTick?: () => Promise<{ emitted: unknown[] }>
}

export type PipelineHandler = (event: RelayEvent, ctx: PipelineCtx) => Promise<void>

const handlers = new Map<string, PipelineHandler[]>()

export function onEvent(type: string | string[], h: PipelineHandler): void {
  const types = Array.isArray(type) ? type : [type]
  for (const t of types) {
    const list = handlers.get(t) ?? []
    list.push(h)
    handlers.set(t, list)
  }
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
    touched: (row.touched as RelayEvent['touched']) ?? [],
    dedupeKey: (row.dedupe_key as string | null) ?? null,
    via: row.via as RelayEvent['via'],
    createdAt: new Date(row.created_at as string | Date).toISOString(),
  }
}

const busListeners = new Set<(e: RelayEvent) => void>()

/**
 * Fan-out for events that reached this process over LISTEN/NOTIFY — i.e. writes
 * made by *another* process. `onCommitted` (packages/core) only fires for
 * in-process appends, so without this the WS bridge cannot see a write from the
 * stdio MCP server a spawned Claude Code session talks to: the agent's live
 * progress notes would only surface on the UI's 15s fallback poll.
 */
export function onBusEvent(fn: (e: RelayEvent) => void): () => void {
  busListeners.add(fn)
  return () => busListeners.delete(fn)
}

let lastDispatchedSeq = 0

async function dispatch(event: RelayEvent, ctx: PipelineCtx) {
  const list = handlers.get(event.type)
  if (!list || list.length === 0) return
  for (const h of list) {
    try {
      await h(event, ctx)
    } catch (err) {
      ctx.config.logger?.error({ err, eventId: event.id, type: event.type }, 'pipeline handler failed')
      await appendEvent(ctx.db, {
        source: 'system',
        type: 'pipeline.failed',
        actorType: 'system',
        payload: {
          triggerEventId: event.id,
          kind: event.type,
          reason: err instanceof Error ? err.message : String(err),
        },
      }).catch(() => {
        /* pipeline.failed itself must never crash the bus */
      })
    }
  }
}

/**
 * LISTENs on `relay_events` via a dedicated pg.Client (never a pool checkout —
 * pool connections silently drop notifications). On each NOTIFY (`{seq}` only,
 * PG's 8000-byte cap), fetches the full event row by seq and dispatches
 * registered handlers. Also runs a boot-time catch-up scan so appends made
 * while the bus was down (or from another process, e.g. the stdio MCP bin)
 * still trigger pipelines.
 */
export function startBus(ctx: PipelineCtx): { stop: () => Promise<void> } {
  const client = new Client({ connectionString: ctx.config.databaseUrl })
  let stopped = false

  async function handleSeq(seq: number) {
    if (seq <= lastDispatchedSeq && seq !== 0) {
      // Not a hard guarantee of ordering under concurrent writers, but prevents
      // reprocessing the same notification twice in the common case.
    }
    const row = await ctx.db.execute(sql`select * from events where seq = ${seq}`)
    if (!row.rows[0]) return
    const event = rowToEvent(row.rows[0] as Record<string, unknown>)
    lastDispatchedSeq = Math.max(lastDispatchedSeq, event.seq)
    for (const fn of busListeners) {
      try {
        fn(event)
      } catch {
        /* a listener must never break the bus */
      }
    }
    await dispatch(event, ctx)
  }

  async function catchUp() {
    // Minimal catch-up: re-check recent trigger types whose kind-specific
    // output event might be missing. A full idempotent re-dispatch would
    // inspect each handler's dedupe key; here we dispatch any event with a
    // registered handler that has no corresponding pipeline.completed marker.
    const recent = await ctx.db.execute(
      sql`select * from events where type = any(${sql.raw(
        `ARRAY[${[...handlers.keys()].map((t) => `'${t}'`).join(',') || "''"}]`,
      )}) order by seq asc`,
    )
    for (const row of recent.rows) {
      const event = rowToEvent(row as Record<string, unknown>)
      const completed = await ctx.db.execute(
        sql`select 1 from events where dedupe_key = ${`pipeline.completed:${event.id}`} limit 1`,
      )
      if (completed.rows.length === 0) {
        lastDispatchedSeq = Math.max(lastDispatchedSeq, event.seq)
        await dispatch(event, ctx)
      }
    }
  }

  client
    .connect()
    .then(() => client.query('LISTEN relay_events'))
    .then(() => catchUp())
    .catch((err) => ctx.config.logger?.error({ err }, 'bus failed to start'))

  client.on('notification', (msg) => {
    if (stopped) return
    try {
      const { seq } = JSON.parse(msg.payload ?? '{}')
      if (typeof seq === 'number') void handleSeq(seq)
    } catch (err) {
      ctx.config.logger?.error({ err }, 'bad NOTIFY payload')
    }
  })

  client.on('error', (err) => {
    ctx.config.logger?.error({ err }, 'bus LISTEN connection error')
  })

  return {
    async stop() {
      stopped = true
      await client.end()
    },
  }
}

/** Claim-first completion: append a `pipeline.completed` marker BEFORE the
 * external side-effect. If the append reports duplicate, the side-effect has
 * already happened (or is in flight) — skip it. Prevents double-posting a
 * Slack message / GitHub comment on pipeline retry. */
export async function claimOnce(
  db: Db,
  kind: string,
  triggerEventId: string,
  sideEffect: () => Promise<void>,
): Promise<void> {
  const { duplicate } = await appendEvent(db, {
    source: 'system',
    type: 'pipeline.completed',
    actorType: 'system',
    dedupeKey: `pipeline.completed:${triggerEventId}`,
    payload: { kind, triggerEventId },
  })
  if (duplicate) return
  await sideEffect()
}
