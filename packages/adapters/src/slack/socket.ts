import { createSlackWeb, slackAppToken, type SlackFetcher, type SlackEnvelope, type SlackWebOptions } from './web'

/**
 * Slack **Socket Mode** client — Relay's primary inbound path.
 *
 * Why this and not the HTTP Events API: Socket Mode needs no public URL and no
 * tunnel. Relay's demo runs on a laptop against localhost, which nothing on the
 * internet can reach, so a webhook would need ngrok/cloudflared running and
 * re-registered every restart. Here the laptop dials *out* over WSS and Slack
 * pushes events down that socket. The signed HTTP route still exists and still
 * works (see `apps/server/src/routes/webhooks.ts`) for anyone who prefers a
 * tunnel — same translator, same events, documented as the alternative.
 *
 * Protocol, in the order this file implements it:
 *
 * 1. `apps.connections.open` with the **app-level** token (`xapp-…`,
 *    `connections:write`) returns a single-use `wss://` URL.
 * 2. Connect. Slack sends `{"type":"hello"}` once the socket is live.
 * 3. Every event arrives as an envelope with an `envelope_id`, and Slack expects
 *    `{"envelope_id":…}` back **within 3 seconds** or it redelivers. So we ack
 *    *before* doing any work, never after.
 * 4. Slack proactively sends `{"type":"disconnect"}` (reason `warning` before a
 *    deploy, or `refresh_requested`) and expects the client to reconnect. Any
 *    unexpected close is treated the same way, with exponential backoff + jitter
 *    so a Slack-side outage doesn't turn into a reconnect storm.
 *
 * This module is transport only: it hands raw envelopes to `onEnvelope` and
 * knows nothing about Relay's event log. Translation to `appendEvent()` lives in
 * `apps/server/src/ingest/slack-socket.ts`, sharing one translator with the HTTP
 * route so the two paths can never drift.
 */

/** The slice of the WebSocket API this client uses — lets tests pass a double,
 * and keeps us off a `ws` dependency (Node 22+ ships a global `WebSocket`). */
export interface MinimalSocket {
  send(data: string): void
  close(code?: number, reason?: string): void
  onopen: ((ev?: unknown) => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: ((ev?: unknown) => void) | null
  onerror: ((ev?: unknown) => void) | null
}

export interface SocketModeEnvelope {
  type: string
  envelope_id?: string
  /** For `events_api`, the same body the HTTP Events API would POST. */
  payload?: unknown
  accepts_response_payload?: boolean
  /** `disconnect` only: `warning` | `refresh_requested` | `link_disabled`. */
  reason?: string
  /** `hello` only. */
  num_connections?: number
}

export interface SocketModeOptions {
  /** App-level token. Default: `SLACK_APP_TOKEN` (read lazily, env only). */
  appToken?: string
  /** Called once per envelope, *after* it has been acked. Throwing is logged
   * and swallowed — one bad event must not kill the connection. */
  onEnvelope: (env: SocketModeEnvelope) => void | Promise<void>
  fetchImpl?: SlackFetcher
  /** Test seam. Default: the global `WebSocket`. */
  createSocket?: (url: string) => MinimalSocket
  /** Test seam for backoff waits. */
  sleep?: (ms: number) => Promise<void>
  baseBackoffMs?: number
  maxBackoffMs?: number
  logger?: { info?: (o: unknown, m?: string) => void; error?: (o: unknown, m?: string) => void }
}

export interface SocketModeHandle {
  /** Closes the socket and stops reconnecting. */
  stop: () => Promise<void>
  /** Resolves when the socket is live (`hello` received). Rejects if `stop()`
   * is called first, or if the very first `apps.connections.open` fails. */
  ready: () => Promise<void>
  connections: () => number
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

interface ConnectionsOpen extends SlackEnvelope {
  url: string
}

/** `apps.connections.open` — the only Web API call that takes the app token. */
export async function openConnection(opts: { appToken: string; fetchImpl?: SlackFetcher; webOpts?: SlackWebOptions }): Promise<string> {
  const web = createSlackWeb({ ...opts.webOpts, fetchImpl: opts.fetchImpl, token: () => opts.appToken })
  const res = await web.call<ConnectionsOpen>('apps.connections.open')
  if (!res.url) throw new Error('apps.connections.open returned ok:true with no url')
  return res.url
}

export function startSocketMode(opts: SocketModeOptions): SocketModeHandle {
  const appToken = opts.appToken ?? slackAppToken()
  const sleep = opts.sleep ?? defaultSleep
  const base = opts.baseBackoffMs ?? 1000
  const max = opts.maxBackoffMs ?? 30_000
  const makeSocket =
    opts.createSocket ??
    ((url: string) => new (globalThis as unknown as { WebSocket: new (u: string) => MinimalSocket }).WebSocket(url))

  let stopped = false
  let socket: MinimalSocket | null = null
  let attempt = 0
  let connections = 0
  let readyResolve: (() => void) | null = null
  let readyReject: ((e: unknown) => void) | null = null
  const readyPromise = new Promise<void>((res, rej) => {
    readyResolve = res
    readyReject = rej
  })
  // Nothing may await `ready()` — don't let an unhandled rejection escape.
  readyPromise.catch(() => {})

  function backoffMs(): number {
    const capped = Math.min(max, base * 2 ** attempt)
    // Full jitter: a workspace-wide Slack blip must not resynchronise every
    // client onto the same reconnect instant.
    return Math.round(capped / 2 + Math.random() * (capped / 2))
  }

  function ack(env: SocketModeEnvelope) {
    if (!env.envelope_id || !socket) return
    try {
      socket.send(JSON.stringify({ envelope_id: env.envelope_id }))
    } catch (err) {
      opts.logger?.error?.({ err, envelopeId: env.envelope_id }, 'slack(socket): ack failed')
    }
  }

  function onMessage(raw: unknown) {
    let env: SocketModeEnvelope
    try {
      env = JSON.parse(typeof raw === 'string' ? raw : String(raw)) as SocketModeEnvelope
    } catch (err) {
      opts.logger?.error?.({ err }, 'slack(socket): unparseable frame')
      return
    }

    if (env.type === 'hello') {
      attempt = 0
      connections = env.num_connections ?? 1
      opts.logger?.info?.({ connections }, 'slack(socket): connected')
      readyResolve?.()
      return
    }

    if (env.type === 'disconnect') {
      // Slack asked us to go away and come back. Ack nothing; just cycle.
      opts.logger?.info?.({ reason: env.reason }, 'slack(socket): server asked to disconnect, reconnecting')
      try {
        socket?.close()
      } catch {
        /* already closing — the close handler drives the reconnect */
      }
      return
    }

    // Ack FIRST. Slack redelivers anything unacked after 3s, and Relay's own
    // work (DB append, pipeline dispatch) can easily outlive that budget.
    ack(env)
    void (async () => {
      try {
        await opts.onEnvelope(env)
      } catch (err) {
        opts.logger?.error?.({ err, type: env.type }, 'slack(socket): envelope handler failed')
      }
    })()
  }

  async function connect(): Promise<void> {
    if (stopped) return
    try {
      const url = await openConnection({ appToken, fetchImpl: opts.fetchImpl })
      if (stopped) return
      const s = makeSocket(url)
      socket = s
      s.onmessage = (ev) => onMessage((ev as { data: unknown }).data)
      s.onerror = (err) => opts.logger?.error?.({ err }, 'slack(socket): socket error')
      s.onclose = () => {
        if (socket === s) socket = null
        if (stopped) return
        void reconnect()
      }
    } catch (err) {
      if (stopped) return
      // A bad app token fails here every time; surface it once loudly, and to
      // the first `ready()` caller, then keep retrying (a transient network
      // failure looks identical from here).
      opts.logger?.error?.({ err }, 'slack(socket): apps.connections.open failed')
      if (attempt === 0) readyReject?.(err)
      void reconnect()
    }
  }

  async function reconnect(): Promise<void> {
    if (stopped) return
    const waitMs = backoffMs()
    attempt++
    opts.logger?.info?.({ attempt, waitMs }, 'slack(socket): reconnecting after backoff')
    await sleep(waitMs)
    if (stopped) return
    await connect()
  }

  void connect()

  return {
    async stop() {
      stopped = true
      readyReject?.(new Error('socket mode stopped before it connected'))
      try {
        socket?.close()
      } catch {
        /* nothing to close */
      }
      socket = null
    },
    ready: () => readyPromise,
    connections: () => connections,
  }
}
