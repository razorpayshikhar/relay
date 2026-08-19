import { describe, expect, it, beforeAll, beforeEach } from 'vitest'
import { sql } from 'drizzle-orm'
import { testDb, resetDb } from '@relay/db'
import { appendEvent, registerReducer, rebuildDerived } from '../src/eventstore'
import { listenOnce } from './helpers'

const db = testDb()

beforeAll(async () => {
  await resetDb(db)
})

beforeEach(async () => {
  await resetDb(db)
})

describe('appendEvent', () => {
  it('appends, runs reducer in same tx, notifies relay_events with {seq}', async () => {
    registerReducer('test.noop', async (_tx, _e) => [{ kind: 'team', id: 't1' } as const])

    const notified = listenOnce('relay_events')
    await notified.ready
    const { event, touched } = await appendEvent(db, {
      source: 'ui',
      type: 'test.noop',
      actorType: 'system',
      payload: {},
    })

    expect(event.seq).toBeGreaterThan(0)
    expect(touched).toEqual([{ kind: 'team', id: 't1' }])
    const payload = await notified.result
    expect(payload.seq).toBe(event.seq)
  })

  it('dedupes on dedupeKey — second append is a no-op returning the original event', async () => {
    registerReducer('test.dedupe', async () => [])
    const input = {
      source: 'ui' as const,
      type: 'test.dedupe',
      actorType: 'system' as const,
      payload: {},
      dedupeKey: 'delivery-123',
    }
    const a = await appendEvent(db, input)
    const b = await appendEvent(db, input)
    expect(b.duplicate).toBe(true)
    expect(b.event.id).toBe(a.event.id)
    expect(a.duplicate).toBe(false)
  })

  it('persists touched entities on the event row', async () => {
    registerReducer('test.touch', async () => [{ kind: 'work_item', id: 'wi-1' } as const])
    const { event } = await appendEvent(db, {
      source: 'system',
      type: 'test.touch',
      actorType: 'system',
      payload: {},
    })
    const row = await db.execute(sql`select touched from events where id = ${event.id}`)
    expect(row.rows[0].touched).toEqual([{ kind: 'work_item', id: 'wi-1' }])
  })
})

describe('rebuildDerived', () => {
  it('replays reducers and reproduces identical derived state', async () => {
    registerReducer('test.upsert_team', async (tx, event) => {
      const p = event.payload as { id: string; name: string }
      await tx.execute(
        sql`insert into teams (id, key, name, color, slack_channel)
            values (${p.id}, ${'RB'}, ${p.name}, ${'#fff'}, ${'#test'})
            on conflict (id) do update set name = excluded.name`,
      )
      return [{ kind: 'team' as const, id: p.id }]
    })

    const teamId = '00000000-0000-7000-8000-000000000001'
    await appendEvent(db, {
      source: 'system',
      type: 'test.upsert_team',
      actorType: 'system',
      payload: { id: teamId, name: 'Rebuild Test' },
    })

    const before = await db.execute(sql`select id, name from teams order by id`)

    // Truncate only the derived table under test (not events) and replay.
    await db.execute(sql`truncate table teams`)
    const { replayed } = await rebuildDerived(db)
    expect(replayed).toBeGreaterThan(0)

    const after = await db.execute(sql`select id, name from teams order by id`)
    expect(after.rows).toEqual(before.rows)
  })
})
