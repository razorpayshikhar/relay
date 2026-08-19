import { sql } from 'drizzle-orm'
import type { DbTx } from '@relay/db'

/** Extracts `KEY-n` ticket refs from free text (branch names, titles, PR bodies). */
export function extractRefs(text: string): string[] {
  const matches = text.match(/\b[A-Z]{2,5}-\d+\b/g) ?? []
  return [...new Set(matches)]
}

/**
 * Atomically allocates the next issue number for a team and returns the
 * identifier (`TEAMKEY-n`). Must run inside the same transaction as the
 * event append so allocation is exactly-once even under concurrent appends.
 * This is the ONE place allowed to increment `teams.next_issue_number` —
 * called from emitters (routes/pipelines/MCP tools) before appendEvent, so
 * the identifier is already in the payload by the time the reducer runs
 * (reducers never allocate — see eventstore.ts determinism rule).
 */
export async function allocateIdentifier(
  tx: DbTx,
  teamId: string,
): Promise<{ number: number; identifier: string }> {
  const rows = await tx.execute(
    sql`update teams set next_issue_number = next_issue_number + 1
        where id = ${teamId}
        returning key, next_issue_number - 1 as number`,
  )
  const row = rows.rows[0] as { key: string; number: number } | undefined
  if (!row) throw new Error(`allocateIdentifier: team ${teamId} not found`)
  return { number: row.number, identifier: `${row.key}-${row.number}` }
}
