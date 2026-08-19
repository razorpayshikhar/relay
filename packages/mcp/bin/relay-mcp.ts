#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createDb } from '@relay/db'
import { resolveAgent } from '../src/auth'
import { createRelayMcpServer } from '../src/server'

async function main() {
  const databaseUrl = process.env.DATABASE_URL ?? 'postgres://relay:relay@localhost:5433/relay'
  const apiKey = process.env.RELAY_AGENT_KEY
  if (!apiKey) {
    console.error('RELAY_AGENT_KEY is required (per-agent API key, rk_agent_…)')
    process.exit(1)
  }
  const db = createDb(databaseUrl)
  const agent = await resolveAgent(db, apiKey)
  if (!agent) {
    console.error('invalid or disabled agent key')
    process.exit(1)
  }
  const server = createRelayMcpServer(db, agent)
  const transport = new StdioServerTransport()
  await server.connect(transport)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
