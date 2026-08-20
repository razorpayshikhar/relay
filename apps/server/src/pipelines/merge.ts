import { sql } from 'drizzle-orm'
import { appendEvent } from '@relay/core'
import { claimOnce, type PipelineCtx } from '../bus'
import { MergeRefusedError } from '../agent-run/guards'
import {
  clearPrStatusCache,
  findPrById,
  findPrForItem,
  loadPrReadiness,
  type PrReadiness,
  type PrRowShape,
} from '../pr-status/load'

/**
 * Merging, as the last step of the loop the user found stopped one short:
 * *"You just gave me a way to approve the code, but no PR is created for it
 * right? So what is the point."* The pull request did already exist — the agent
 * run opens it — but clearing every review unit led nowhere, and there was no
 * way to merge from Relay at all.
 *
 * Everything hard about this is a guard, and none of it is inline:
 *
 *  - `canMerge()` (apps/server/src/agent-run/guards.ts) is re-run **here**,
 *    against a *freshly* read GitHub status, immediately before the adapter
 *    call. The UI's copy of the verdict decides only whether a button is drawn;
 *    it is never trusted as permission.
 *  - The caller must pass `confirm: true`. The route requires it and the UI
 *    makes the user click twice, because a stray click must not merge anything.
 *  - Claim-first (`claimOnce`), anchored on the `ui.pr.merge_requested` event,
 *    so a restart mid-flight cannot merge twice.
 *  - The ticket's transition to Done is **not** written here. The merge shows up
 *    as a `github.pr.merged` event through the existing ingester, whose reducer
 *    owns that transition — this only nudges the poller so it happens in a
 *    second rather than in fifteen.
 */

export class MergeUnconfirmedError extends Error {
  readonly code = 'merge_unconfirmed'
  constructor() {
    super('a merge needs an explicit confirmation — send { "confirm": true }')
    this.name = 'MergeUnconfirmedError'
  }
}

export class PrNotFoundError extends Error {
  readonly code = 'pr_not_found'
  constructor(what: string) {
    super(`no pull request linked to ${what}`)
    this.name = 'PrNotFoundError'
  }
}

export type MergeMethod = 'merge' | 'squash' | 'rebase'

export interface MergeOutcome {
  ok: true
  repo: string
  number: number
  url: string
  method: MergeMethod
  /** False when a previous attempt already claimed this merge (replay/retry). */
  performed: boolean
  /** The ticket, after the ingester tick — how the caller learns it reached Done. */
  item: { identifier: string; state: string; category: string } | null
  /** Whether the poller was nudged, and what it saw. */
  ingested: { emitted: number } | null
  readiness: PrReadiness
}

/** The work item a merged PR should carry to Done, via the same `links` row the
 * `github.pr.opened` reducer wrote. */
async function linkedItem(
  ctx: PipelineCtx,
  pr: PrRowShape,
): Promise<{ id: string; identifier: string } | null> {
  const rows = await ctx.db.execute(sql`
    select w.id, w.identifier from links l join work_items w on w.id = l.work_item_id
    where l.kind = 'pr' and l.target->>'repo' = ${pr.repo} and l.target->>'number' = ${String(pr.number)}
    order by l.created_at asc limit 1
  `)
  const r = rows.rows[0] as { id: string; identifier: string } | undefined
  return r ?? null
}

async function itemState(
  ctx: PipelineCtx,
  itemId: string,
): Promise<{ identifier: string; state: string; category: string } | null> {
  const rows = await ctx.db.execute(sql`
    select w.identifier, s.name as state, s.category from work_items w
    left join workflow_states s on s.id = w.state_id where w.id = ${itemId}
  `)
  const r = rows.rows[0] as { identifier: string; state: string | null; category: string | null } | undefined
  return r ? { identifier: r.identifier, state: r.state ?? 'unknown', category: r.category ?? 'unknown' } : null
}

export interface MergeInput {
  /** A `TEAM-N` identifier or a work item uuid. */
  item?: string
  /** Or the PR row id directly. */
  prId?: string
  actor: string
  method?: MergeMethod
  /** Must be `true`. See `MergeUnconfirmedError`. */
  confirm: boolean
}

export async function mergePullRequest(ctx: PipelineCtx, input: MergeInput): Promise<MergeOutcome> {
  const pr = input.prId
    ? await findPrById(ctx.db, input.prId)
    : input.item
      ? await findPrForItem(ctx.db, input.item)
      : null
  if (!pr) throw new PrNotFoundError(input.prId ?? input.item ?? 'that')

  // `fresh: true` bypasses the read cache: `mergeable` and the unit tally decide
  // whether code lands on a base branch, and a 15-second-old answer is not good
  // enough for that.
  const readiness = await loadPrReadiness(
    { db: ctx.db, github: ctx.adapters.github, config: ctx.config },
    pr,
    { fresh: true },
  )
  if (!readiness.merge.available) throw new MergeRefusedError(readiness.merge.refusals)
  if (input.confirm !== true) throw new MergeUnconfirmedError()

  const method: MergeMethod = input.method ?? 'squash'
  const item = await linkedItem(ctx, pr)

  // The audit event, appended before the side-effect and used as its claim
  // anchor. No reducer is registered for it: it exists to be read, and a replay
  // must never re-merge anything.
  const { event } = await appendEvent(ctx.db, {
    source: 'ui',
    type: 'ui.pr.merge_requested',
    actorType: 'human',
    actorId: input.actor,
    payload: {
      repo: pr.repo,
      number: pr.number,
      prId: pr.id,
      workItemId: item?.id ?? null,
      method,
      mode: ctx.config.modes.github,
      // The verdict as it stood at the moment of the click, so the record shows
      // what the guard actually saw.
      unitsResolved: readiness.tally.resolved,
      unitsTotal: readiness.tally.total,
      mergeable: readiness.live?.mergeable ?? null,
    },
  })

  let performed = false
  await claimOnce(ctx.db, 'github-merge', event.id, async () => {
    await ctx.adapters.github.mergePR(pr.repo, pr.number, method)
    performed = true
    await appendEvent(ctx.db, {
      source: 'system',
      type: 'pipeline.merge.submitted',
      actorType: 'system',
      payload: {
        repo: pr.repo,
        number: pr.number,
        prId: pr.id,
        workItemId: item?.id ?? null,
        method,
        mode: ctx.config.modes.github,
      },
    })
  })

  // The cached status now says `open` for a pull request that is merged.
  clearPrStatusCache()

  // Reuse the ingester rather than writing the transition here: it emits
  // `github.pr.merged` with its own dedupe key, whose reducer moves the ticket
  // to Done and bumps the agent's trust ledger. Without the nudge this still
  // happens — just on the next 15s tick.
  let ingested: { emitted: number } | null = null
  if (ctx.ingesterTick) {
    try {
      const result = await ctx.ingesterTick()
      ingested = { emitted: result.emitted.length }
    } catch (err) {
      ctx.config.logger?.error?.({ err }, 'merge: ingester nudge failed (the poll loop will catch it)')
    }
  }

  const after = await loadPrReadiness(
    { db: ctx.db, github: ctx.adapters.github, config: ctx.config },
    pr,
    { fresh: true },
  )

  return {
    ok: true,
    repo: pr.repo,
    number: pr.number,
    url: pr.url,
    method,
    performed,
    item: item ? await itemState(ctx, item.id) : null,
    ingested,
    readiness: after,
  }
}
