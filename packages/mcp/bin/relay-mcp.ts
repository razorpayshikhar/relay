#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { sql } from 'drizzle-orm'
import { createDb } from '@relay/db'
import { resolveAgent } from '../src/auth'
import { createRelayMcpServer } from '../src/server'

/**
 * Relay's stdio MCP entrypoint. Launched by an MCP client (Claude Code, Claude
 * Desktop, …), so **stdout is the protocol channel** — every diagnostic here
 * goes to stderr, never stdout, or the client's JSON-RPC parser breaks.
 *
 * Env:
 *   RELAY_AGENT_KEY  (required) per-agent API key, `rk_agent_…`
 *   DATABASE_URL     (optional) defaults to the local dev Postgres
 *
 * Run it directly with the repo's tsx, or via the `relay-mcp` shell wrapper
 * next to this file (which finds tsx for you) — see docs/AGENT_SETUP.md.
 */
async function main() {
  const databaseUrl = process.env.DATABASE_URL ?? 'postgres://relay:relay@localhost:5433/relay'
  const apiKey = process.env.RELAY_AGENT_KEY
  if (!apiKey) {
    console.error(
      'relay-mcp: RELAY_AGENT_KEY is required (per-agent API key, rk_agent_…).\n' +
        'Seeded dev keys are listed in .env.example; the Claude Code agent uses rk_agent_dev_claude_code.',
    )
    process.exit(1)
  }

  const db = createDb(databaseUrl)

  // Fail with a human-readable reason instead of an opaque MCP "server exited".
  try {
    await db.execute(sql`select 1`)
  } catch (err) {
    console.error(
      `relay-mcp: cannot reach Postgres at ${redact(databaseUrl)} — is \`pnpm db:up\` running?\n` +
        `  ${err instanceof Error ? err.message : String(err)}`,
    )
    process.exit(1)
  }

  const agent = await resolveAgent(db, apiKey)
  if (!agent) {
    console.error(
      'relay-mcp: RELAY_AGENT_KEY did not match any active agent.\n' +
        'Run `pnpm --filter @relay/server reset` (wipe + reseed) so the seeded agent key hashes exist.',
    )
    process.exit(1)
  }

  const server = createRelayMcpServer(db, agent)
  await server.connect(new StdioServerTransport())
  console.error(`relay-mcp: ready as agent "${agent.name}" (tools: ${agent.scopes.tools.join(', ')})`)
}

function redact(url: string): string {
  return url.replace(/\/\/[^@/]*@/, '//***@')
}

main().catch((err) => {
  console.error('relay-mcp: fatal', err)
  process.exit(1)
})
