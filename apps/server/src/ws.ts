import type { FastifyInstance } from 'fastify'
import websocketPlugin from '@fastify/websocket'
import type { RelayEvent, Touched, WsMessage } from '@relay/shared'
import { onCommitted } from '@relay/core'

/**
 * GET /ws — fans out `{seq, type, entities}` (spec §5.11) to connected clients
 * on every committed event, via the in-process `onCommitted` hook (same-process
 * fast path; the bus's LISTEN/NOTIFY path is what cross-process writers — the
 * stdio MCP bin, replay CLI hitting the HTTP API — rely on to reach this
 * process at all, since onCommitted only fires for appends made in-process).
 */
export function registerWsRoute(app: FastifyInstance) {
  // Registered as a Fastify plugin (not awaited here) so avvio's own boot
  // sequencing delays .listen()/.inject() until this — and the nested
  // websocketPlugin registration inside it — has actually completed, instead
  // of racing the outer buildApp() return against an unawaited async call.
  app.register(async (instance) => {
    await instance.register(websocketPlugin)
    attachWsRoute(instance)
  })
}

function attachWsRoute(app: FastifyInstance) {

  const clients = new Set<{ send: (data: string) => void }>()

  onCommitted((event: RelayEvent, touched: Touched[]) => {
    const msg: WsMessage = { seq: event.seq, type: event.type, entities: touched }
    const payload = JSON.stringify(msg)
    for (const client of clients) {
      try {
        client.send(payload)
      } catch {
        clients.delete(client)
      }
    }
  })

  app.get('/ws', { websocket: true }, (socket) => {
    clients.add(socket)
    socket.on('close', () => clients.delete(socket))
  })
}
