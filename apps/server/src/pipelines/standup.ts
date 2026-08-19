import { sql } from 'drizzle-orm'
import { appendEvent } from '@relay/core'
import { newId } from '@relay/shared'
import { onEvent, claimOnce } from '../bus'

/**
 * F7 · Auto-standup (spec §F7). Triggered by `cron.standup.requested` (cron.ts,
 * default 09:30 IST) or on-demand from the palette. Windows events since the
 * team's last standup, asks the LLM for a digest, stores it, and posts to Slack.
 */
onEvent('cron.standup.requested', async (event, ctx) => {
  const p = event.payload as { teamKey: string; date: string }
  const team = await ctx.db.execute(sql`select id, slack_channel from teams where key = ${p.teamKey}`)
  const teamRow = team.rows[0] as { id: string; slack_channel: string } | undefined
  if (!teamRow) return

  const last = await ctx.db.execute(
    sql`select created_at from standups where team_id = ${teamRow.id} order by created_at desc limit 1`,
  )
  const since = (last.rows[0] as any)?.created_at ?? new Date(0).toISOString()

  const events = await ctx.db.execute(
    sql`select * from events where created_at > ${since} order by created_at asc limit 200`,
  )

  const digest = await ctx.adapters.llm.standupDigest({
    teamKey: p.teamKey,
    date: p.date,
    events: events.rows as any,
  })

  const standupId = newId()
  await appendEvent(ctx.db, {
    source: 'system',
    type: 'pipeline.standup.generated',
    actorType: 'system',
    dedupeKey: `standup:${p.teamKey}:${p.date}`,
    payload: { id: standupId, teamId: teamRow.id, date: p.date, body: digest.markdown, postedToSlack: true },
  })

  await claimOnce(ctx.db, 'standup-slack-post', event.id, async () => {
    await ctx.adapters.slack.postMessage({ channel: teamRow.slack_channel, text: digest.markdown })
  })
})
