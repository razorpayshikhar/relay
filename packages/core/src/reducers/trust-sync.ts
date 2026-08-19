import { sql } from 'drizzle-orm'
import type { DbTx } from '@relay/db'
import { trustScore } from '../trust'

/**
 * Recomputes and persists `agents.trust_score` from the agent's current
 * `stats` + its `agent_sessions` count, using the pure `trustScore()` formula
 * (spec §F9). Call this from any reducer that just changed `agents.stats` so
 * the score shown in the Agents UI is always derived from the same signals
 * as the capability ledger — never a static default.
 *
 * Deterministic + DB-only (no adapters, no wall clock): replay reproduces
 * identical scores. `pnpm rebuild` resets `trust_score`/`stats` to defaults
 * before replay (packages/db/src/rebuild.ts), so this stays byte-identical
 * across rebuilds.
 */
export async function syncAgentTrustScore(tx: DbTx, agentId: string): Promise<void> {
  const statsRows = await tx.execute(sql`select stats from agents where id = ${agentId}`)
  const stats = ((statsRows.rows[0] as any)?.stats ?? {}) as Record<string, number>
  const sessionRows = await tx.execute(
    sql`select count(*)::int as c from agent_sessions where agent_id = ${agentId}`,
  )
  const sessions = Number((sessionRows.rows[0] as any)?.c ?? 0)
  const score = trustScore({
    merged: Number(stats.prs_merged ?? 0),
    reverted: Number(stats.prs_reverted ?? 0),
    accepted: Number(stats.reviews_accepted ?? 0),
    overrides: Number(stats.overrides ?? 0),
    handoffs: Number(stats.handoffs ?? 0),
    sessions,
  })
  await tx.execute(sql`update agents set trust_score = ${score} where id = ${agentId}`)
}
