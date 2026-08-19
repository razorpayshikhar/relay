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

describe('ui.item.* property-edit reducers (phase-2 polish)', () => {
  async function makeItem() {
    const { teamId, stateId } = await seedTeamAndState()
    const itemId = newId()
    await appendEvent(db, {
      source: 'ui', type: 'ui.item.created', actorType: 'human', actorId: 'shikhar',
      payload: { id: itemId, identifier: 'PAY-1', teamId, number: 1, title: 'Fix bug', stateId },
    })
    return { teamId, stateId, itemId }
  }

  it('assigned sets assignee_user_id + activity', async () => {
    const { itemId } = await makeItem()
    const userId = newId()
    await appendEvent(db, { source: 'ui', type: 'ui.item.assigned', actorType: 'human', actorId: 'shikhar', payload: { workItemId: itemId, assigneeUserId: userId } })
    const item = await db.execute(sql`select assignee_user_id from work_items where id = ${itemId}`)
    expect(item.rows[0].assignee_user_id).toBe(userId)
    const act = await db.execute(sql`select kind from activities where work_item_id = ${itemId} order by created_at desc limit 1`)
    expect(act.rows[0].kind).toBe('assigned')
  })

  it('priority_changed updates priority', async () => {
    const { itemId } = await makeItem()
    await appendEvent(db, { source: 'ui', type: 'ui.item.priority_changed', actorType: 'human', actorId: 'shikhar', payload: { workItemId: itemId, priority: 1 } })
    const item = await db.execute(sql`select priority from work_items where id = ${itemId}`)
    expect(item.rows[0].priority).toBe(1)
  })

  it('labels_set replaces the full label set', async () => {
    const { itemId } = await makeItem()
    const l1 = newId()
    const l2 = newId()
    await db.execute(sql`insert into labels (id, name, color) values (${l1}, 'bug', '#eb5757'), (${l2}, 'debt', '#8a8f98')`)
    await appendEvent(db, { source: 'ui', type: 'ui.item.labels_set', actorType: 'human', actorId: 'shikhar', payload: { workItemId: itemId, labelIds: [l1, l2] } })
    const first = await db.execute(sql`select label_id from work_item_labels where work_item_id = ${itemId} order by label_id`)
    expect(first.rows).toHaveLength(2)
    await appendEvent(db, { source: 'ui', type: 'ui.item.labels_set', actorType: 'human', actorId: 'shikhar', payload: { workItemId: itemId, labelIds: [l1] } })
    const second = await db.execute(sql`select label_id from work_item_labels where work_item_id = ${itemId}`)
    expect(second.rows).toHaveLength(1)
    expect(second.rows[0].label_id).toBe(l1)
  })

  it('reordered updates sort_order without writing an activity', async () => {
    const { itemId } = await makeItem()
    await appendEvent(db, { source: 'ui', type: 'ui.item.reordered', actorType: 'human', actorId: 'shikhar', payload: { workItemId: itemId, sortOrder: 4.5 } })
    const item = await db.execute(sql`select sort_order from work_items where id = ${itemId}`)
    expect(Number(item.rows[0].sort_order)).toBe(4.5)
    const acts = await db.execute(sql`select kind from activities where work_item_id = ${itemId}`)
    expect(acts.rows.map((r: any) => r.kind)).toEqual(['created'])
  })

  it('project_changed sets and clears project_id', async () => {
    const { itemId } = await makeItem()
    const projectId = newId()
    await db.execute(sql`insert into projects (id, name) values (${projectId}, 'Test Project')`)
    await appendEvent(db, { source: 'ui', type: 'ui.item.project_changed', actorType: 'human', actorId: 'shikhar', payload: { workItemId: itemId, projectId } })
    const item = await db.execute(sql`select project_id from work_items where id = ${itemId}`)
    expect(item.rows[0].project_id).toBe(projectId)
    await appendEvent(db, { source: 'ui', type: 'ui.item.project_changed', actorType: 'human', actorId: 'shikhar', payload: { workItemId: itemId, projectId: null } })
    const cleared = await db.execute(sql`select project_id from work_items where id = ${itemId}`)
    expect(cleared.rows[0].project_id).toBeNull()
  })

  it('retitled, description_changed, blocked_changed all persist + rebuild byte-identical', async () => {
    const { itemId } = await makeItem()
    await appendEvent(db, { source: 'ui', type: 'ui.item.retitled', actorType: 'human', actorId: 'shikhar', payload: { workItemId: itemId, title: 'New title' } })
    await appendEvent(db, { source: 'ui', type: 'ui.item.description_changed', actorType: 'human', actorId: 'shikhar', payload: { workItemId: itemId, description: 'details' } })
    await appendEvent(db, { source: 'ui', type: 'ui.item.blocked_changed', actorType: 'human', actorId: 'shikhar', payload: { workItemId: itemId, blocked: true } })

    const before = await db.execute(sql`select * from work_items order by id`)
    await db.execute(sql`truncate table work_items, activities, comments`)
    await rebuildDerived(db)
    const after = await db.execute(sql`select * from work_items order by id`)
    expect(after.rows).toEqual(before.rows)
    expect((after.rows[0] as any).title).toBe('New title')
    expect((after.rows[0] as any).description).toBe('details')
    expect((after.rows[0] as any).blocked).toBe(true)
  })
})
