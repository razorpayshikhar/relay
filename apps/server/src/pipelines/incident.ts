import { sql } from 'drizzle-orm'
import { appendEvent, allocateIdentifier } from '@relay/core'
import { newId } from '@relay/shared'
import { onEvent, claimOnce } from '../bus'

/**
 * F8 · On-call bot (thin, spec §F8). On alert.fired: create an incident work
 * item immediately (no draft-confirm step — incidents skip F2's negotiation),
 * attach recent deploys for the affected service, pg_trgm-search past
 * incidents, LLM-triage a summary, assign on-call, and post to Slack.
 */
onEvent('alert.fired', async (event, ctx) => {
  const p = event.payload as { service: string; title: string; teamKey?: string }
  const teamKey = p.teamKey ?? 'PLT'
  const team = await ctx.db.execute(sql`select id, slack_channel from teams where key = ${teamKey}`)
  const teamRow = team.rows[0] as { id: string; slack_channel: string } | undefined
  if (!teamRow) return

  const oncall = await ctx.db.execute(sql`select id from users where is_oncall = true limit 1`)
  const onCallUserId = (oncall.rows[0] as any)?.id
  if (!onCallUserId) return

  const triageState = await ctx.db.execute(
    sql`select id from workflow_states where team_id = ${teamRow.id} and category = 'triage' limit 1`,
  )
  const stateId = (triageState.rows[0] as any)?.id

  const deploys = await ctx.db.execute(
    sql`select service, sha, title, deployed_at from deploys where service = ${p.service} order by deployed_at desc limit 3`,
  )
  const similar = await ctx.adapters.embeddings.similarItems(p.title, { threshold: 0.4 }).catch(() => [])

  const triage = await ctx.adapters.llm.triageIncident({ alert: event.payload, deploys: deploys.rows, similar })

  const { number, identifier } = await ctx.db.transaction((tx) => allocateIdentifier(tx, teamRow.id))
  const id = newId()
  const attentionItemId = newId()

  await appendEvent(ctx.db, {
    source: 'system',
    type: 'pipeline.incident.triaged',
    actorType: 'system',
    payload: {
      id, identifier, teamId: teamRow.id, number,
      title: `[${triage.severity}] ${p.title}`,
      description: `${triage.summary}${triage.suspectedCause ? `\n\nSuspected cause: ${triage.suspectedCause}` : ''}`,
      stateId, attentionItemId, onCallUserId,
    },
  })

  await claimOnce(ctx.db, 'incident-slack-post', event.id, async () => {
    await ctx.adapters.slack.postMessage({ channel: teamRow.slack_channel, text: `🚨 ${identifier}: ${triage.summary}` })
  })
})
