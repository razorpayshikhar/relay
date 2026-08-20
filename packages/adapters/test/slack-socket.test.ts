import { describe, expect, it, vi } from 'vitest'
import { startSocketMode, openConnection, type MinimalSocket, type SocketModeEnvelope } from '../src/slack/socket'
import { SlackApiError } from '../src/slack/web'

/** A WebSocket double: records everything sent, and lets a test push frames in. */
class FakeSocket implements MinimalSocket {
  sent: string[] = []
  closed = false
  onopen: ((ev?: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev?: unknown) => void) | null = null
  onerror: ((ev?: unknown) => void) | null = null

  constructor(readonly url: string) {}

  send(data: string) {
    this.sent.push(data)
  }
  close() {
    this.closed = true
    this.onclose?.()
  }
  /** Simulates Slack pushing a frame down the socket. */
  push(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }
  acks(): string[] {
    return this.sent.map((s) => JSON.parse(s).envelope_id)
  }
}

function fakeOpen(responses: { ok: boolean; url?: string; error?: string }[]) {
  const calls: { authorization: string | undefined }[] = []
  let i = 0
  const impl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    calls.push({ authorization: headers.authorization })
    const body = responses[Math.min(i, responses.length - 1)]!
    i++
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { impl, calls }
}

/** One macrotask turn — `connect()` is async and fire-and-forget. */
const tick = () => new Promise<void>((r) => setTimeout(r, 0))
const settle = async () => {
  await tick()
  await tick()
}
/** Polls a condition across turns rather than guessing how many ticks a
 * reconnect (fetch → socket → hello) needs. */
async function waitFor(what: string, fn: () => boolean, tries = 300): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if (fn()) return
    await tick()
  }
  throw new Error(`waitFor timed out: ${what}`)
}

describe('apps.connections.open', () => {
  it('authenticates with the app-level token and returns the wss url', async () => {
    const { impl, calls } = fakeOpen([{ ok: true, url: 'wss://wss-primary.slack.com/link/?ticket=abc' }])
    const url = await openConnection({ appToken: 'xapp-1-A', fetchImpl: impl })
    expect(url).toContain('wss://')
    expect(calls[0]!.authorization).toBe('Bearer xapp-1-A')
  })

  it('surfaces Slack\'s error string when the app token is wrong', async () => {
    const { impl } = fakeOpen([{ ok: false, error: 'invalid_auth' }])
    const err = (await openConnection({ appToken: 'xapp-bad', fetchImpl: impl }).catch((e: unknown) => e)) as SlackApiError
    expect(err).toBeInstanceOf(SlackApiError)
    expect(err.slackError).toBe('invalid_auth')
  })
})

describe('socket mode client', () => {
  function start(
    opts: {
      responses?: { ok: boolean; url?: string; error?: string }[]
      onEnvelope?: (e: SocketModeEnvelope) => void | Promise<void>
    } = {},
  ) {
    const sockets: FakeSocket[] = []
    const waits: number[] = []
    const { impl, calls } = fakeOpen(opts.responses ?? [{ ok: true, url: 'wss://slack/1' }])
    const seen: SocketModeEnvelope[] = []
    const handle = startSocketMode({
      appToken: 'xapp-test',
      fetchImpl: impl,
      createSocket: (url) => {
        const s = new FakeSocket(url)
        sockets.push(s)
        return s
      },
      // Records the wait instead of serving it, but still yields a turn so a
      // permanently-failing reconnect loop can't starve the test's own timers.
      sleep: async (ms) => {
        waits.push(ms)
        await tick()
      },
      baseBackoffMs: 1000,
      maxBackoffMs: 8000,
      onEnvelope: opts.onEnvelope ?? ((e) => void seen.push(e)),
    })
    return { handle, sockets, waits, opens: calls, seen }
  }

  it('opens a connection and reports ready on hello', async () => {
    const { handle, sockets } = start()
    await settle()
    expect(sockets).toHaveLength(1)
    sockets[0]!.push({ type: 'hello', num_connections: 1 })
    await expect(handle.ready()).resolves.toBeUndefined()
    expect(handle.connections()).toBe(1)
    await handle.stop()
  })

  it('acknowledges every envelope by envelope_id, before doing the work', async () => {
    const order: string[] = []
    const { handle, sockets } = start({
      onEnvelope: async () => {
        order.push('handled')
      },
    })
    await settle()
    const s = sockets[0]!
    s.send = (data: string) => {
      order.push('acked')
      s.sent.push(data)
    }
    s.push({ type: 'events_api', envelope_id: 'env-1', payload: { event: { type: 'reaction_added' } } })
    await settle()
    expect(s.acks()).toEqual(['env-1'])
    // Slack redelivers anything unacked after 3s, and the append+pipeline work
    // can outlive that — so the ack must come first.
    expect(order).toEqual(['acked', 'handled'])
    await handle.stop()
  })

  it('forwards each envelope to the handler', async () => {
    const { handle, sockets, seen } = start()
    await settle()
    sockets[0]!.push({ type: 'hello' })
    sockets[0]!.push({ type: 'events_api', envelope_id: 'e1', payload: { event: { type: 'app_mention' } } })
    sockets[0]!.push({ type: 'events_api', envelope_id: 'e2', payload: { event: { type: 'message' } } })
    await settle()
    expect(seen.map((e) => e.envelope_id)).toEqual(['e1', 'e2'])
    // `hello` is protocol, not an event — it must not reach the handler.
    expect(seen.every((e) => e.type === 'events_api')).toBe(true)
    await handle.stop()
  })

  it('a handler that throws does not kill the connection', async () => {
    let n = 0
    const { handle, sockets } = start({
      onEnvelope: () => {
        n++
        throw new Error('reducer blew up')
      },
    })
    await settle()
    sockets[0]!.push({ type: 'events_api', envelope_id: 'e1', payload: {} })
    await settle()
    sockets[0]!.push({ type: 'events_api', envelope_id: 'e2', payload: {} })
    await settle()
    expect(n).toBe(2)
    expect(sockets[0]!.closed).toBe(false)
    expect(sockets).toHaveLength(1)
    await handle.stop()
  })

  it('reconnects when Slack sends a disconnect envelope', async () => {
    const { handle, sockets, opens } = start({
      responses: [
        { ok: true, url: 'wss://slack/1' },
        { ok: true, url: 'wss://slack/2' },
      ],
    })
    await settle()
    sockets[0]!.push({ type: 'hello' })
    sockets[0]!.push({ type: 'disconnect', reason: 'refresh_requested' })
    await waitFor('a second socket', () => sockets.length === 2)
    expect(sockets).toHaveLength(2)
    expect(sockets[1]!.url).toBe('wss://slack/2')
    expect(opens).toHaveLength(2)
    // A disconnect is not an event; it is never acked.
    expect(sockets[0]!.sent).toEqual([])
    await handle.stop()
  })

  it('reconnects with exponential backoff on an unexpected close, and resets it on hello', async () => {
    const { handle, sockets, waits } = start({
      responses: [{ ok: true, url: 'wss://slack/1' }],
    })
    await settle()
    sockets[0]!.close()
    await waitFor('reconnect #1', () => sockets.length === 2)
    sockets[1]!.close()
    await waitFor('reconnect #2', () => sockets.length === 3)
    expect(waits).toHaveLength(2)
    // Full jitter: each wait sits in [capped/2, capped], and the cap doubles.
    expect(waits[0]).toBeGreaterThanOrEqual(500)
    expect(waits[0]).toBeLessThanOrEqual(1000)
    expect(waits[1]).toBeGreaterThanOrEqual(1000)
    expect(waits[1]).toBeLessThanOrEqual(2000)

    // A successful hello resets the ladder, so a flaky hour doesn't leave the
    // client waiting 30s after a clean reconnect.
    sockets[sockets.length - 1]!.push({ type: 'hello' })
    const before = sockets.length
    sockets[before - 1]!.close()
    await waitFor('reconnect after hello', () => sockets.length > before)
    expect(waits[2]).toBeLessThanOrEqual(1000)
    await handle.stop()
  })

  it('caps the backoff at maxBackoffMs', async () => {
    const { handle, sockets, waits } = start()
    await settle()
    for (let i = 0; i < 8; i++) {
      const before = sockets.length
      sockets[before - 1]!.close()
      await waitFor(`reconnect #${i + 1}`, () => sockets.length > before)
    }
    expect(Math.max(...waits)).toBeLessThanOrEqual(8000)
    await handle.stop()
  })

  it('keeps retrying after a failed apps.connections.open, and rejects the first ready()', async () => {
    const { handle, opens, waits } = start({ responses: [{ ok: false, error: 'invalid_auth' }] })
    await expect(handle.ready()).rejects.toThrow(/invalid_auth/)
    await waitFor('a retried apps.connections.open', () => opens.length >= 2)
    expect(opens.length).toBeGreaterThanOrEqual(2)
    expect(waits.length).toBeGreaterThanOrEqual(1)
    await handle.stop()
  })

  it('stop() closes the socket and stops reconnecting', async () => {
    const { handle, sockets, opens } = start()
    await settle()
    sockets[0]!.push({ type: 'hello' })
    await handle.stop()
    expect(sockets[0]!.closed).toBe(true)
    await settle()
    await settle()
    expect(sockets).toHaveLength(1)
    expect(opens).toHaveLength(1)
  })

  it('ignores an unparseable frame instead of crashing', async () => {
    const errors: unknown[] = []
    const sockets: FakeSocket[] = []
    const { impl } = fakeOpen([{ ok: true, url: 'wss://slack/1' }])
    const handle = startSocketMode({
      appToken: 'xapp-test',
      fetchImpl: impl,
      createSocket: (url) => {
        const s = new FakeSocket(url)
        sockets.push(s)
        return s
      },
      sleep: async () => {},
      onEnvelope: vi.fn(),
      logger: { error: (o) => void errors.push(o) },
    })
    await settle()
    sockets[0]!.onmessage?.({ data: 'not json at all' })
    expect(errors).toHaveLength(1)
    expect(sockets[0]!.closed).toBe(false)
    await handle.stop()
  })
})
