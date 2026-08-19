import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { Db } from '@relay/db'

export interface AgentIdentity {
  id: string
  name: string
  scopes: { teams: string[]; repos: string[]; tools: string[] }
}

/** Hashes an `rk_agent_…` key (sha256) and resolves it to the agent identity +
 * scope envelope. No destructive tools exist, so scopes only gate read/write
 * tool access — never delete/merge (there's nothing to gate there). */
export async function resolveAgent(db: Db, apiKey: string): Promise<AgentIdentity | null> {
  const hash = 'sha256:' + createHash('sha256').update(apiKey).digest('hex')
  const rows = await db.execute(sql`select id, name, scopes from agents where api_key_hash = ${hash} and status = 'active'`)
  const row = rows.rows[0] as { id: string; name: string; scopes: unknown } | undefined
  if (!row) return null
  return { id: row.id, name: row.name, scopes: row.scopes as AgentIdentity['scopes'] }
}

export function scopeAllows(identity: AgentIdentity, tool: string): boolean {
  return identity.scopes.tools.includes('*') || identity.scopes.tools.includes(tool)
}
