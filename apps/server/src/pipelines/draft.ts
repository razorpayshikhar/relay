import { sql } from 'drizzle-orm'
import { appendEvent } from '@relay/core'
import { newId } from '@relay/shared'
import { onEvent, claimOnce } from '../bus'

/**
 * F2 · Slack → ticket lifecycle (spec §F2). On slack.reaction_added (🎫):
 * fetch the full thread, draft via LLM, duplicate-check via embeddings,
 * emit `pipeline.draft.created` (reducer inserts drafts + attention item for
 * the suggested team's lead), then post the draft into the thread with
 * Confirm/Edit/Discard buttons (claim-first — never double-post on retry).
 */
onEvent('slack.reaction_added', async (event, ctx) => {
  const p = event.payload as { channel: string; ts: string; reaction: string; userId: string }
  if (p.reaction !== 'ticket' && p.reaction !== '🎫') return

  const thread = await ctx.adapters.slack.fetchThread(p.channel, p.ts)
  const teamsRows = await ctx.db.execute(sql`select key, name from teams order by key`)
  const teams = teamsRows.rows as { key: string; name: string }[]

  const draft = await ctx.adapters.llm.draftTicket({ thread, teams })

  const similar = await ctx.adapters.embeddings.similarItems(`${draft.title} ${draft.description}`)
  const similarItemId = similar[0]?.workItemId
  const similarity = similar[0]?.score

  const teamRow = await ctx.db.execute(sql`select id, lead_user_id from teams where key = ${draft.teamKey}`)
  const teamId = (teamRow.rows[0] as any)?.id
  const leadUserId = (teamRow.rows[0] as any)?.lead_user_id
  if (!teamId || !leadUserId) return

  const triageState = await ctx.db.execute(
    sql`select id from workflow_states where team_id = ${teamId} and category = 'triage' limit 1`,
  )
  const stateId = (triageState.rows[0] as any)?.id

  const draftId = newId()
  const attentionItemId = newId()

  await appendEvent(ctx.db, {
    source: 'system',
    type: 'pipeline.draft.created',
    actorType: 'system',
    payload: {
      id: draftId,
      slackChannel: p.channel,
      slackThreadTs: p.ts,
      proposed: { title: draft.title, description: draft.description, priority: draft.priority, teamId, stateId },
      similarItemId,
      similarity,
      attentionItemId,
      leadUserId,
    },
  })

  await claimOnce(ctx.db, 'slack-draft-post', event.id, async () => {
    const text = similarItemId
      ? `Possible duplicate found (similarity ${similarity?.toFixed(2)}). Draft: *${draft.title}*`
      : `Draft ticket ready: *${draft.title}*\n${draft.description}\nTeam: ${draft.teamKey} · Priority ${draft.priority}`
    await ctx.adapters.slack.postMessage({ channel: p.channel, threadTs: p.ts, text })
  })
})
