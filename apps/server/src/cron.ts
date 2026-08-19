import cron from 'node-cron'
import { sql } from 'drizzle-orm'
import { appendEvent } from '@relay/core'
import type { PipelineCtx } from './bus'

/** Schedules the daily standup per team (default 09:30 IST, RELAY_STANDUP_CRON). */
export function startCron(ctx: PipelineCtx): { stop: () => void } {
  const task = cron.schedule(ctx.config.standupCron, async () => {
    const teams = await ctx.db.execute(sql`select key from teams`)
    const date = new Date().toISOString().slice(0, 10)
    for (const row of teams.rows as { key: string }[]) {
      await appendEvent(ctx.db, {
        source: 'cron',
        type: 'cron.standup.requested',
        actorType: 'system',
        dedupeKey: `standup-request:${row.key}:${date}`,
        payload: { teamKey: row.key, date },
      })
    }
  })
  return { stop: () => task.stop() }
}
