import { sql } from 'drizzle-orm'
import type { Db } from '@relay/db'
import type { SlackPort, SlackMessage, SlackChannel, SlackUser } from '../types'
import { newId } from '@relay/shared'

interface SimChannelState {
  messages?: SlackMessage[]
  /** `${ts}` → emoji names, so the demo panel can render 🎫 the way Slack does. */
  reactions?: Record<string, string[]>
}

async function readChannel(db: Db, channel: string): Promise<SimChannelState> {
  const row = await db.execute(sql`select state from sim_state where kind = 'slack_channel' and key = ${channel}`)
  return (row.rows[0]?.state as SimChannelState | undefined) ?? { messages: [] }
}

async function writeChannel(db: Db, channel: string, state: SimChannelState): Promise<void> {
  await db.execute(sql`
    insert into sim_state (id, kind, key, state, updated_at)
    values (${newId()}, 'slack_channel', ${channel}, ${JSON.stringify(state)}::jsonb, now())
    on conflict (kind, key) do update set state = excluded.state, updated_at = now()
  `)
}

/** In-memory-via-sim_state Slack: channels/threads seeded by fixtures/replay;
 * postMessage/fetchThread reflect in `/demo`'s Slack tab via WS. Zero
 * credentials — this is the default for every demo. */
export function createSimSlack(db: Db): SlackPort {
  return {
    async postMessage({ channel, text, blocks, threadTs }) {
      const ts = threadTs ?? String(Date.now() / 1000)
      const msg: SlackMessage = { channel, ts, threadTs, userId: 'relay-bot', text, blocks }
      const state = await readChannel(db, channel)
      state.messages = [...(state.messages ?? []), msg]
      await writeChannel(db, channel, state)
      return { ts }
    },

    async fetchThread(channel, threadTs) {
      const state = await readChannel(db, channel)
      return (state.messages ?? []).filter((m) => m.threadTs === threadTs || m.ts === threadTs)
    },

    async addReaction({ channel, ts, name }) {
      const state = await readChannel(db, channel)
      const reactions = state.reactions ?? {}
      const emoji = name.replace(/:/g, '')
      const existing = reactions[ts] ?? []
      // Same idempotency contract as the real adapter: re-reacting is a no-op.
      reactions[ts] = existing.includes(emoji) ? existing : [...existing, emoji]
      await writeChannel(db, channel, { ...state, reactions })
    },

    /** Sim channels are keyed by the name Relay already stores
     * (`teams.slack_channel`), so the name *is* the id here. Reported as
     * public + joined: sim mode has no membership to get wrong. */
    async resolveChannel(nameOrId) {
      const name = nameOrId.replace(/^#/, '')
      return { id: nameOrId, name, isPrivate: false, isMember: true } satisfies SlackChannel
    },

    /** Sim Slack user ids are Relay handles (`ridham`), so this reads the real
     * `users` table when it can and degrades to the raw handle when it can't —
     * never throws, because sim mode must run on an empty database. */
    async lookupUser(userId) {
      const row = await db.execute(sql`select id, handle, name from users where handle = ${userId} limit 1`)
      const u = row.rows[0] as { id: string; handle: string; name: string } | undefined
      return {
        id: userId,
        name: u?.handle ?? userId,
        displayName: u?.name ?? userId,
        isBot: userId === 'relay-bot',
      } satisfies SlackUser
    },
  }
}
