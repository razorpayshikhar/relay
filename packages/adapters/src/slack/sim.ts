import { sql } from 'drizzle-orm'
import type { Db } from '@relay/db'
import type { SlackPort, SlackMessage } from '../types'
import { newId } from '@relay/shared'

/** In-memory-via-sim_state Slack: channels/threads seeded by fixtures/replay;
 * postMessage/fetchThread reflect in `/demo`'s Slack tab via WS. */
export function createSimSlack(db: Db): SlackPort {
  return {
    async postMessage({ channel, text, blocks, threadTs }) {
      const ts = threadTs ?? String(Date.now() / 1000)
      const msg: SlackMessage = { channel, ts, threadTs, userId: 'relay-bot', text, blocks }
      const key = channel
      const row = await db.execute(sql`select state from sim_state where kind = 'slack_channel' and key = ${key}`)
      const state = (row.rows[0]?.state as any) ?? { messages: [] }
      state.messages = [...(state.messages ?? []), msg]
      await db.execute(sql`
        insert into sim_state (id, kind, key, state, updated_at)
        values (${newId()}, 'slack_channel', ${key}, ${JSON.stringify(state)}::jsonb, now())
        on conflict (kind, key) do update set state = excluded.state, updated_at = now()
      `)
      return { ts }
    },

    async fetchThread(channel, threadTs) {
      const row = await db.execute(sql`select state from sim_state where kind = 'slack_channel' and key = ${channel}`)
      const state = (row.rows[0]?.state as any) ?? { messages: [] }
      return (state.messages as SlackMessage[]).filter((m) => m.threadTs === threadTs || m.ts === threadTs)
    },
  }
}
