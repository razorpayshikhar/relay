import { describe, expect, it, beforeEach } from 'vitest'
import { sql } from 'drizzle-orm'
import { testDb, resetDb } from '@relay/db'
import { newId } from '@relay/shared'
import { appendEvent, rebuildDerived } from '../src/eventstore'
import './reducers-load' // side-effect: registers all reducers

const db = testDb()

async function seedTeamAndState() {
  const teamId = newId()
  const stateId = newId()
  await db.execute(sql`insert into teams (id, key, name, color, slack_channel) values (${teamId}, 'PAY', 'Payments', '#fff', '#payments-eng')`)
  await db.execute(sql`insert into workflow_states (id, team_id, name, category, color, position) values (${stateId}, ${teamId}, 'Todo', 'unstarted', '#fff', 1)`)
  return { teamId, stateId }
}

beforeEach(async () => {
  await resetDb(db)
})

describe('ui.item.* reducers', () => {
  it('created -> state_changed -> commented builds the full derived row + activity + comment', async () => {
    const { teamId, stateId } = await seedTeamAndState()
    const itemId = newId()

    await appendEvent(db, {
      source: 'ui',
      type: 'ui.item.created',
      actorType: 'human',
      actorId: 'shikhar',
      payload: { id: itemId, identifier: 'PAY-1', teamId, number: 1, title: 'Fix bug', stateId },
    })

    const doneStateId = newId()
    await db.execute(sql`insert into workflow_states (id, team_id, name, category, color, position) values (${doneStateId}, ${teamId}, 'Done', 'completed', '#fff', 6)`)

    await appendEvent(db, {
      source: 'ui',
      type: 'ui.item.state_changed',
      actorType: 'human',
      actorId: 'shikhar',
      payload: { workItemId: itemId, stateId: doneStateId, category: 'completed' },
    })

    const commentId = newId()
    await appendEvent(db, {
      source: 'ui',
      type: 'ui.item.commented',
      actorType: 'human',
      actorId: 'shikhar',
      payload: { id: commentId, workItemId: itemId, body: 'looks good' },
    })

    const item = await db.execute(sql`select * from work_items where id = ${itemId}`)
    expect(item.rows[0].identifier).toBe('PAY-1')
    expect(item.rows[0].state_id).toBe(doneStateId)
    expect(item.rows[0].completed_at).not.toBeNull()

    const activities = await db.execute(sql`select kind from activities where work_item_id = ${itemId} order by created_at`)
    expect(activities.rows.map((r: any) => r.kind)).toEqual(['created', 'state_changed', 'commented'])

    const comments = await db.execute(sql`select body from comments where work_item_id = ${itemId}`)
    expect(comments.rows[0].body).toBe('looks good')
  })

  it('rebuild reproduces byte-identical derived state', async () => {
    const { teamId, stateId } = await seedTeamAndState()
    const itemId = newId()
    await appendEvent(db, {
      source: 'ui',
      type: 'ui.item.created',
      actorType: 'agent',
      actorId: 'claude-payments',
      payload: { id: itemId, identifier: 'PAY-1', teamId, number: 1, title: 'Rebuild me', stateId },
    })

    const before = await db.execute(sql`select * from work_items order by id`)
    const beforeActivities = await db.execute(sql`select * from activities order by id`)

    await db.execute(sql`truncate table work_items, activities, comments`)
    const { replayed } = await rebuildDerived(db)
    expect(replayed).toBeGreaterThan(0)

    const after = await db.execute(sql`select * from work_items order by id`)
    const afterActivities = await db.execute(sql`select * from activities order by id`)
    expect(after.rows).toEqual(before.rows)
    expect(afterActivities.rows).toEqual(beforeActivities.rows)
  })
})
