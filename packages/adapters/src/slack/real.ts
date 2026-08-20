import type { SlackPort, SlackMessage, SlackChannel, SlackUser } from '../types'
import {
  createSlackWeb,
  slackBotToken,
  SlackApiError,
  type SlackEnvelope,
  type SlackWeb,
  type SlackWebOptions,
} from './web'

/**
 * Real Slack port — the same five methods as `createSimSlack`, against the live
 * Web API using the bot token from the environment.
 *
 * Two things worth knowing before reading:
 *
 * - **Channel references are normalised to ids.** Relay's `teams.slack_channel`
 *   holds human names (`#payments-eng`), but `chat.postMessage`'s support for
 *   names is deprecated and `conversations.replies` never accepted them. Every
 *   method therefore runs its channel argument through `resolveChannel` first
 *   (memoised per process), so the same seed data works in sim and real without
 *   the pipelines knowing which mode they're in.
 * - **`addReaction` treats `already_reacted` as success.** Relay's side effects
 *   are claim-first, but a crash between the claim append and the API call means
 *   a retry can re-add a reaction; making that a no-op keeps the retry honest.
 *
 * Everything else about failure is loud: any other `ok:false` throws a
 * `SlackApiError` carrying Slack's own error string.
 */

export interface RealSlackOptions extends SlackWebOptions {
  web?: SlackWeb
  /** Bot token. Omit to read `SLACK_BOT_TOKEN` from the environment. */
  botToken?: string
  /** Default channel (`SLACK_DEFAULT_CHANNEL`) used when a caller passes none. */
  defaultChannel?: string
}

/** `C…` public, `G…` legacy private, `D…` DM — Slack ids are uppercase-alnum. */
const CHANNEL_ID = /^[CGD][A-Z0-9]{6,}$/

interface ConversationsInfo extends SlackEnvelope {
  channel: { id: string; name?: string; is_private?: boolean; is_member?: boolean; is_im?: boolean }
}

interface ConversationsListChannel {
  id: string
  name: string
  is_private?: boolean
  is_member?: boolean
}

interface ConversationsReplies extends SlackEnvelope {
  messages?: {
    ts: string
    thread_ts?: string
    user?: string
    bot_id?: string
    text?: string
    blocks?: unknown
  }[]
}

interface UsersInfo extends SlackEnvelope {
  user: {
    id: string
    name: string
    real_name?: string
    is_bot?: boolean
    tz?: string
    profile?: { display_name?: string; real_name?: string }
  }
}

/** Resolves the token eagerly (unless a web client was injected) so
 * `SLACK_MODE=real` with no credentials fails at boot with an actionable
 * `SlackConfigError` rather than halfway through the F2 draft pipeline. */
function resolveWeb(opts: RealSlackOptions): SlackWeb {
  if (opts.web) return opts.web
  const token = opts.botToken?.trim() || slackBotToken()
  return createSlackWeb({ ...opts, token: () => token })
}

export function createRealSlack(opts: RealSlackOptions = {}): SlackPort {
  const api = resolveWeb(opts)
  const defaultChannel = opts.defaultChannel ?? process.env.SLACK_DEFAULT_CHANNEL

  /** name → channel. Ids are never cached (they're already the answer). */
  const byName = new Map<string, SlackChannel>()

  async function resolveChannel(nameOrId: string): Promise<SlackChannel> {
    const raw = (nameOrId || defaultChannel || '').trim()
    if (!raw) {
      throw new SlackApiError('conversations.info', 'channel_not_found', 200, 'no channel given and SLACK_DEFAULT_CHANNEL is unset')
    }
    if (CHANNEL_ID.test(raw)) {
      const info = await api.call<ConversationsInfo>('conversations.info', { channel: raw })
      return {
        id: info.channel.id,
        name: info.channel.name ?? raw,
        isPrivate: Boolean(info.channel.is_private),
        isMember: info.channel.is_im ? true : Boolean(info.channel.is_member),
      }
    }

    const name = raw.replace(/^#/, '')
    const cached = byName.get(name)
    if (cached) return cached

    // Private channels are a different `types` bucket; asking for both is the
    // only way a name lookup finds a private demo channel the bot was invited
    // to (and needs `groups:read` alongside `channels:read`).
    const channels = await api.paginate<ConversationsListChannel>(
      'conversations.list',
      { types: 'public_channel,private_channel', exclude_archived: true },
      'channels',
    )
    const hit = channels.find((c) => c.name === name)
    if (!hit) {
      throw new SlackApiError(
        'conversations.list',
        'channel_not_found',
        200,
        `no channel named "${name}" is visible to this bot — invite it, or set SLACK_DEFAULT_CHANNEL to the channel id`,
      )
    }
    const resolved: SlackChannel = {
      id: hit.id,
      name: hit.name,
      isPrivate: Boolean(hit.is_private),
      isMember: Boolean(hit.is_member),
    }
    byName.set(name, resolved)
    return resolved
  }

  async function channelId(nameOrId: string): Promise<string> {
    const raw = (nameOrId || defaultChannel || '').trim()
    // An id needs no round trip — resolving it would cost a conversations.info
    // call (and `channels:read`) on every post.
    if (CHANNEL_ID.test(raw)) return raw
    return (await resolveChannel(raw)).id
  }

  return {
    /** `thread_ts` set → a threaded reply; unset → a top-level message. One
     * method for both, exactly as the port has always been shaped. */
    async postMessage({ channel, text, blocks, threadTs }) {
      const res = await api.call<SlackEnvelope & { ts: string; channel: string }>('chat.postMessage', {
        channel: await channelId(channel),
        text,
        blocks,
        thread_ts: threadTs,
      })
      return { ts: res.ts }
    },

    async fetchThread(channel, threadTs) {
      const id = await channelId(channel)
      const res = await api.call<ConversationsReplies>('conversations.replies', {
        channel: id,
        ts: threadTs,
        limit: 200,
      })
      return (res.messages ?? []).map(
        (m): SlackMessage => ({
          channel: id,
          ts: m.ts,
          threadTs: m.thread_ts,
          // A bot post has no `user`; keeping the bot id as the actor preserves
          // provenance instead of inventing an empty author.
          userId: m.user ?? m.bot_id ?? 'unknown',
          text: m.text ?? '',
          blocks: m.blocks,
        }),
      )
    },

    async addReaction({ channel, ts, name }) {
      try {
        await api.call('reactions.add', {
          channel: await channelId(channel),
          timestamp: ts,
          name: name.replace(/:/g, ''),
        })
      } catch (err) {
        if (err instanceof SlackApiError && err.slackError === 'already_reacted') return
        throw err
      }
    },

    resolveChannel,

    async lookupUser(userId) {
      const res = await api.call<UsersInfo>('users.info', { user: userId })
      const u = res.user
      return {
        id: u.id,
        name: u.name,
        displayName: u.profile?.display_name || u.real_name || u.profile?.real_name || u.name,
        isBot: Boolean(u.is_bot),
        tz: u.tz,
      } satisfies SlackUser
    },
  }
}
