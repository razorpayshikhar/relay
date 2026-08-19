import { sql } from 'drizzle-orm'
import type { Db } from '@relay/db'
import type { EmbeddingsPort } from '../types'

/** pg_trgm similarity() >= threshold ~= the spec's "80% embedding cosine" intent
 * (default implementation; EmbeddingsPort interface leaves room for a real
 * vector API later). */
export function createTrgmEmbeddings(db: Db): EmbeddingsPort {
  return {
    async similarItems(text, opts) {
      const threshold = opts?.threshold ?? 0.55
      const rows = await db.execute(sql`
        select id as "workItemId", similarity(title || ' ' || description, ${text}) as score
        from work_items
        where (${opts?.teamId ?? null}::uuid is null or team_id = ${opts?.teamId ?? null}::uuid)
          and similarity(title || ' ' || description, ${text}) >= ${threshold}
        order by score desc
        limit 5
      `)
      return rows.rows.map((r: any) => ({ workItemId: r.workItemId, score: Number(r.score) }))
    },
  }
}
