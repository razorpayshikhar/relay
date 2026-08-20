import { appendEvent } from '@relay/core'
import { startSocketMode, type SocketModeEnvelope, type SocketModeHandle, type SocketModeOptions } from '@relay/adapters'
import type { Db } from '@relay/db'
import type { RelayConfig } from '../config'
import { slackEventInput } from '../slack-events'

/**
 * Real-mode Slack ingester: Socket Mode envelope → `appendEvent()`.
 *
 * This is the inbound twin of `ingest/github-poll.ts`, and the same reasoning
 * applies — nothing public can reach localhost, so instead of waiting for a
 * webhook Relay establishes an outbound connection and appends the *same*
 * `slack.*` events the signed HTTP route produces. `../slack-events.ts` is the
 * single translator for both, so reducers, the LISTEN/NOTIFY bus and the F2
 * draft pipeline are untouched and unaware of which transport delivered the 🎫.
 *
 * Idempotency needs no cursor table, for the same reason the GitHub poller
 * needs none: the dedupe key is Slack's own `event_id`, so the event log *is*
 * the cursor. A redelivery (unacked envelope, reconnect, or the HTTP route
 * running in parallel behind a tunnel) appends nothing the second time.
 *
 * This module never calls a `SlackPort` method. It only appends. Outbound Slack
 * traffic stays where it belongs: in pipelines, behind `claimOnce`.
 */

export interface SlackIngesterDeps {
  db: Db
  config: RelayConfig
  /** Test seams, forwarded to the Socket Mode client. */
  socket?: Pick<SocketModeOptions, 'fetchImpl' | 'createSocket' | 'sleep' | 'baseBackoffMs' | 'maxBackoffMs'>
}

export interface IngestResult {
  type: string
  seq: number
  duplicate: boolean
}

/**
 * Handles one envelope. Exported so a test can drive the translation +
 * `appendEvent` path without a socket, and so the socket client stays a dumb
 * transport.
 */
export async function ingestEnvelope(
  deps: { db: Db; config: RelayConfig },
  env: SocketModeEnvelope,
): Promise<IngestResult | null> {
  // `events_api` is the only envelope type Relay consumes. Slash commands and
  // interactive payloads arrive as their own types; `interactive` is translated
  // too, since the draft's Confirm/Discard buttons ride on it.
  if (env.type !== 'events_api' && env.type !== 'interactive') return null

  const payload = env.payload as Record<string, unknown> | undefined
  if (!payload) return null

  const input = slackEventInput(payload as never, {
    via: 'live',
    botUserId: deps.config.slack.botUserId,
  })
  if (!input) return null

  const { event, duplicate } = await appendEvent(deps.db, input)
  deps.config.logger?.info?.(
    { type: input.type, seq: event.seq, duplicate, envelopeId: env.envelope_id },
    'slack socket ingested',
  )
  return { type: input.type, seq: event.seq, duplicate }
}

export interface SlackIngesterHandle {
  stop: () => Promise<void>
  ready: () => Promise<void>
}

/** Starts the Socket Mode connection. Callers only start this in real mode. */
export function startSlackIngester(deps: SlackIngesterDeps): SlackIngesterHandle {
  const handle: SocketModeHandle = startSocketMode({
    appToken: deps.config.slack.appToken || undefined,
    onEnvelope: async (env) => {
      await ingestEnvelope(deps, env)
    },
    logger: {
      info: (o, m) => deps.config.logger?.info?.(o, m),
      error: (o, m) => deps.config.logger?.error?.(o, m),
    },
    ...deps.socket,
  })

  return {
    stop: () => handle.stop(),
    ready: () => handle.ready(),
  }
}
