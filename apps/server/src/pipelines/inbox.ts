import { sql } from 'drizzle-orm'
import { appendEvent } from '@relay/core'
import { onEvent, claimOnce } from '../bus'

/**
 * F5 · Attention Queue action wiring. Approving/requesting-changes on a review
 * unit from a decision card is optimistic in the reducer (ui.review_unit.*
 * already flipped review_units.status); this pipeline performs the actual
 * GitHub side-effect (claim-first, so retries never double-submit a review).
 *
 * It then records **where the review went**, which is the part that was missing.
 * With `GITHUB_MODE=sim` the adapter behind this call writes to `sim_state` and
 * the review never reaches GitHub — that was true before and is still true, but
 * it was invisible: the UI said "review submitted on the pull request" either
 * way, and the user quite reasonably concluded that approving did nothing. The
 * `pipeline.review.submitted` event is the durable record of the destination
 * (`mode` is the mode the submit actually happened in, not the mode the server
 * happens to be in when someone later looks), and its reducer puts a line in the
 * ticket's Provenance feed saying so in words.
 */
onEvent(['ui.review_unit.approved', 'ui.review_unit.changes_requested'], async (event, ctx) => {
  const p = event.payload as { reviewUnitId: string }
  const row = await ctx.db.execute(sql`
    select ru.reasoning, ru.name, ru.work_item_id, pr.repo, pr.number, pr.url
    from review_units ru join prs pr on pr.id = ru.pr_id
    where ru.id = ${p.reviewUnitId}
  `)
  const unit = row.rows[0] as
    | { reasoning: string; name: string; work_item_id: string | null; repo: string; number: number; url: string | null }
    | undefined
  if (!unit) return

  const verdict = event.type === 'ui.review_unit.approved' ? 'approve' : 'request_changes'
  const mode = ctx.config.modes.github
  await claimOnce(ctx.db, 'review-submit', event.id, async () => {
    await ctx.adapters.github.submitReview(unit.repo, unit.number, verdict, `Unit "${unit.name}": ${unit.reasoning}`)
    // Appended *after* the adapter returned, so a row here means the submit
    // really happened. Inside the claim, so it can't be double-recorded either.
    await appendEvent(ctx.db, {
      source: 'system',
      type: 'pipeline.review.submitted',
      actorType: 'system',
      payload: {
        reviewUnitId: p.reviewUnitId,
        workItemId: unit.work_item_id,
        unitName: unit.name,
        repo: unit.repo,
        number: unit.number,
        url: unit.url ?? null,
        verdict,
        mode,
      },
    })
  })
})
