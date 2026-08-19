import { sql } from 'drizzle-orm'
import type { Db } from '@relay/db'
import type { GitHubPort, PRData } from '../types'

/** In-memory-via-sim_state GitHub: PR store seeded by fixtures/replay, comment/review
 * side-effects are visible in `/demo`'s GitHub tab via WS (sim_state row updates). */
export function createSimGitHub(db: Db): GitHubPort {
  return {
    async getPR(repo, n) {
      const row = await db.execute(
        sql`select state from sim_state where kind = 'github_pr' and key = ${`${repo}#${n}`}`,
      )
      if (!row.rows[0]) throw new Error(`sim github: PR ${repo}#${n} not found — replay github.pr.opened first`)
      return row.rows[0].state as PRData
    },

    async upsertComment(repo, n, marker, body) {
      const key = `${repo}#${n}`
      const row = await db.execute(sql`select state from sim_state where kind = 'github_pr' and key = ${key}`)
      const state = (row.rows[0]?.state as any) ?? {}
      const comments = (state.comments as Record<string, string>) ?? {}
      comments[marker] = body
      await upsert(db, key, { ...state, comments })
    },

    async submitReview(repo, n, verdict, body) {
      const key = `${repo}#${n}`
      const row = await db.execute(sql`select state from sim_state where kind = 'github_pr' and key = ${key}`)
      const state = (row.rows[0]?.state as any) ?? {}
      const reviews = (state.reviews as { verdict: string; body: string }[]) ?? []
      reviews.push({ verdict, body })
      await upsert(db, key, { ...state, reviews })
    },

    async mergePR(repo, n, method = 'squash') {
      const key = `${repo}#${n}`
      const row = await db.execute(sql`select state from sim_state where kind = 'github_pr' and key = ${key}`)
      const state = (row.rows[0]?.state as any) ?? {}
      await upsert(db, key, { ...state, state: 'merged', mergeMethod: method })
    },
  }
}

async function upsert(db: Db, key: string, state: unknown) {
  await db.execute(sql`
    insert into sim_state (id, kind, key, state, updated_at)
    values (gen_random_uuid(), 'github_pr', ${key}, ${JSON.stringify(state)}::jsonb, now())
    on conflict (kind, key) do update set state = excluded.state, updated_at = now()
  `)
}

/** Seeds/updates a PR's sim state directly from webhook payload data — called by
 * the github.pr.* reducers/pipeline, not a GitHubPort method (ports are for
 * OUTBOUND side-effects only; inbound PR data arrives via webhook payload). */
export async function seedSimPR(db: Db, pr: PRData): Promise<void> {
  const key = `${pr.repo}#${pr.number}`
  const row = await db.execute(sql`select state from sim_state where kind = 'github_pr' and key = ${key}`)
  const existing = (row.rows[0]?.state as any) ?? {}
  await upsert(db, key, { ...existing, ...pr })
}
