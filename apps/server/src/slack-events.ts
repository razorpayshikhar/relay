import type { EventInput, Via } from '@relay/shared'

/**
 * One definition of "what a `slack.*` event looks like", shared by the signed
 * HTTP Events API route (`routes/webhooks.ts`) and the Socket Mode ingester
 * (`ingest/slack-socket.ts`) — the same relationship `github-events.ts` has with
 * the GitHub webhook and its polling ingester. Socket Mode is not a parallel
 * code path; it's a different *transport* for identical event shapes.
 *
 * Both transports deliver Slack's own `event_id`, so both derive the same
 * `dedupeKey` (`slack:<event_id>`). Running Socket Mode and a tunnelled webhook
 * at the same time therefore processes each event exactly once, not twice.
 */

export interface SlackEventOpts {
  dedupeKey?: string
  via?: Via
  /** The bot's own user id (`auth.test` → `user_id`). Messages authored by it
   * are dropped: Relay posts drafts into threads, and ingesting its own post as
   * a `slack.message` is how you build an infinite loop. */
  botUserId?: string
}

/** Message subtypes that are still a real human message. Everything else
 * (`channel_join`, `message_changed`, `message_deleted`, `bot_message`, …) is
 * either noise or an edit Relay has no reducer for. */
const KEPT_MESSAGE_SUBTYPES = new Set(['thread_broadcast', 'file_share'])

interface RawSlackEvent {
  type?: string
  subtype?: string
  channel?: string
  channel_type?: string
  ts?: string
  thread_ts?: string
  user?: string
  bot_id?: string
  text?: string
  reaction?: string
  item?: { channel?: string; ts?: string; type?: string }
  item_user?: string
  actions?: unknown[]
}

interface SlackWireBody {
  type?: string
  event?: RawSlackEvent
  event_id?: string
  team_id?: string
  actions?: unknown[]
  [k: string]: unknown
}

/**
 * Translates one Slack wire body (an Events API POST body, or the `payload` of a
 * Socket Mode `events_api` envelope — they are the same shape) into an
 * `EventInput`, or `null` for anything Relay has no use for. A `null` is not an
 * error: the caller 200s / acks and moves on, exactly as the GitHub route does
 * for a PR action it ignores.
 */
export function slackEventInput(body: SlackWireBody, opts: SlackEventOpts = {}): EventInput | null {
  const e: RawSlackEvent = (body.event ?? (body as RawSlackEvent)) as RawSlackEvent
  const kind = e.type ?? body.type
  const via: Via = opts.via ?? 'live'
  const dedupeKey = opts.dedupeKey ?? (body.event_id ? `slack:${body.event_id}` : undefined)

  const base = { source: 'slack' as const, via, dedupeKey }

  // 🎫 on a message — the trigger for the F2 draft pipeline.
  if (kind === 'reaction_added') {
    return {
      ...base,
      type: 'slack.reaction_added',
      actorType: 'human',
      actorId: e.user ?? 'unknown',
      payload: {
        channel: e.item?.channel,
        ts: e.item?.ts,
        reaction: e.reaction,
        userId: e.user,
      },
    }
  }

  // Interactive components (the draft's Confirm/Edit/Discard buttons).
  if (kind === 'block_actions' || Array.isArray(body.actions) || Array.isArray(e.actions)) {
    return {
      ...base,
      type: 'slack.interactive',
      actorType: 'human',
      actorId: (body as { user?: { id?: string } }).user?.id ?? e.user ?? 'unknown',
      payload: body,
    }
  }

  if (kind === 'app_mention') {
    return {
      ...base,
      type: 'slack.app_mention',
      actorType: 'human',
      actorId: e.user ?? 'unknown',
      payload: {
        channel: e.channel,
        ts: e.ts,
        threadTs: e.thread_ts,
        userId: e.user,
        text: e.text ?? '',
      },
    }
  }

  // A plain channel/thread message. Relay records these as context; nothing
  // reacts to them yet, which is exactly why the echo filter matters — a
  // feedback loop here would be silent.
  if (kind === 'message' || (kind === undefined && typeof e.text === 'string' && e.channel)) {
    if (e.bot_id) return null
    if (opts.botUserId && e.user === opts.botUserId) return null
    if (e.subtype && !KEPT_MESSAGE_SUBTYPES.has(e.subtype)) return null
    return {
      ...base,
      type: 'slack.message',
      actorType: 'human',
      actorId: e.user ?? 'unknown',
      payload: {
        channel: e.channel,
        ts: e.ts,
        threadTs: e.thread_ts,
        userId: e.user,
        text: e.text ?? '',
      },
    }
  }

  return null
}
