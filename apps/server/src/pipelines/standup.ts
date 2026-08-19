import { sql } from 'drizzle-orm'
import { appendEvent } from '@relay/core'
import { newId } from '@relay/shared'
import { onEvent, claimOnce, type PipelineCtx } from '../bus'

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

/**
 * On-demand digest generation (cmd+K → "demo: generate standup", spec §F7).
 * Same windowing/LLM-call logic as the cron trigger above, but run
 * synchronously for a REST request and — deliberately — NOT posted to Slack:
 * the on-demand flow shows the digest in a modal first with a separate
 * "Post to Slack" action (`postStandupToSlack` below), so a human reviews
 * before it goes out. No dedupe key: each click should produce a fresh
 * digest even if one was already generated today.
 */
export async function generateStandupOnDemand(
  ctx: PipelineCtx,
  teamKey: string,
  date: string,
): Promise<{ id: string; teamId: string; teamKey: string; slackChannel: string; body: string } | null> {
  const team = await ctx.db.execute(sql`select id, key, slack_channel from teams where key = ${teamKey}`)
  const teamRow = team.rows[0] as { id: string; key: string; slack_channel: string } | undefined
  if (!teamRow) return null

  const last = await ctx.db.execute(
    sql`select created_at from standups where team_id = ${teamRow.id} order by created_at desc limit 1`,
  )
  const since = (last.rows[0] as any)?.created_at ?? new Date(0).toISOString()

  const events = await ctx.db.execute(
    sql`select * from events where created_at > ${since} order by created_at asc limit 200`,
  )

  const digest = await ctx.adapters.llm.standupDigest({ teamKey, date, events: events.rows as any })

  const standupId = newId()
  await appendEvent(ctx.db, {
    source: 'ui',
    type: 'pipeline.standup.generated',
    actorType: 'human',
    payload: { id: standupId, teamId: teamRow.id, date, body: digest.markdown, postedToSlack: false },
  })

  return { id: standupId, teamId: teamRow.id, teamKey: teamRow.key, slackChannel: teamRow.slack_channel, body: digest.markdown }
}

/** Posts a previously generated standup's body to its team's Slack channel
 * and marks it posted (`ui.standup.posted` reducer, packages/core/src/reducers/ui.ts). */
export async function postStandupToSlack(ctx: PipelineCtx, standupId: string): Promise<void> {
  const row = await ctx.db.execute(sql`
    select s.body, t.slack_channel from standups s join teams t on t.id = s.team_id where s.id = ${standupId}
  `)
  const r = row.rows[0] as { body: string; slack_channel: string } | undefined
  if (!r) throw new Error(`postStandupToSlack: standup ${standupId} not found`)
  await ctx.adapters.slack.postMessage({ channel: r.slack_channel, text: r.body })
  await appendEvent(ctx.db, { source: 'ui', type: 'ui.standup.posted', actorType: 'human', payload: { standupId } })
}
