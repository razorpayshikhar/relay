import Fastify, { type FastifyInstance } from 'fastify'
import type { RelayConfig } from './config'

export function buildApp(_cfg: RelayConfig): FastifyInstance {
  const app = Fastify({ logger: true })

  app.get('/healthz', async () => ({ ok: true }))

  return app
}
