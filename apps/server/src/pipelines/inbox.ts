import { sql } from 'drizzle-orm'
import { onEvent, claimOnce } from '../bus'

/**
 * F5 · Attention Queue action wiring. Approving/requesting-changes on a review
 * unit from a decision card is optimistic in the reducer (ui.review_unit.*
 * already flipped review_units.status); this pipeline performs the actual
 * GitHub side-effect (claim-first, so retries never double-submit a review).
 */
onEvent(['ui.review_unit.approved', 'ui.review_unit.changes_requested'], async (event, ctx) => {
  const p = event.payload as { reviewUnitId: string }
  const row = await ctx.db.execute(sql`
    select ru.reasoning, ru.name, pr.repo, pr.number
    from review_units ru join prs pr on pr.id = ru.pr_id
    where ru.id = ${p.reviewUnitId}
  `)
  const unit = row.rows[0] as { reasoning: string; name: string; repo: string; number: number } | undefined
  if (!unit) return

  const verdict = event.type === 'ui.review_unit.approved' ? 'approve' : 'request_changes'
  await claimOnce(ctx.db, 'review-submit', event.id, async () => {
    await ctx.adapters.github.submitReview(unit.repo, unit.number, verdict, `Unit "${unit.name}": ${unit.reasoning}`)
  })
})
