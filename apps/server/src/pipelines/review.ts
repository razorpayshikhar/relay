import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import { appendEvent } from '@relay/core'
import { loadPolicy, bucketFiles, applyPolicy, extractRefs } from '@relay/core'
import { newId } from '@relay/shared'
import type { PRFile, PRData } from '@relay/adapters'
import { onEvent, claimOnce } from '../bus'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')

function readPolicy() {
  const text = readFileSync(join(REPO_ROOT, 'policy', 'risk.yaml'), 'utf-8')
  return loadPolicy(text)
}

/**
 * F3 · Risk-tiered PR decomposition (spec §F3, the headline feature).
 * On github.pr.opened/synchronize: bucket files heuristically, decompose the
 * rest via one LLM call, apply the policy engine (unknown/parse-failure →
 * needs_human, never auto-clear on error), review agent-review units, drift
 * check against the linked ticket, then emit one `pipeline.review.completed`
 * event (reducer inserts review_units + attention items) and upsert one
 * GitHub comment (claim-first — never double-post on retry).
 */
onEvent(['github.pr.opened', 'github.pr.synchronize'], async (event, ctx) => {
  const p = event.payload as {
    id: string
    repo: string
    number: number
    title: string
    body: string
    headBranch: string
    baseBranch: string
    authorType: 'human' | 'agent'
    authorId: string
    additions: number
    deletions: number
    files: PRFile[]
    url: string
  }

  const policy = readPolicy()
  const { bucketed, rest } = bucketFiles(policy, p.files)

  const prRow = await ctx.db.execute(sql`select id from prs where repo = ${p.repo} and number = ${p.number}`)
  const prId = prRow.rows[0]?.id as string | undefined
  if (!prId) return // reducer hasn't landed the PR row yet — shouldn't happen (same tx as this event)

  const refs = extractRefs(`${p.headBranch} ${p.title} ${p.body}`)
  const ticketRows = refs.length
    ? await ctx.db.execute(
        sql`select id, identifier, title, description, team_id from work_items where identifier = any(${sql.raw(
          `ARRAY[${refs.map((r) => `'${r.replace(/'/g, "''")}'`).join(',')}]`,
        )})`,
      )
    : { rows: [] }
  const ticket = ticketRows.rows[0] as
    | { id: string; identifier: string; title: string; description: string; team_id: string }
    | undefined

  const pr: PRData = {
    repo: p.repo,
    number: p.number,
    title: p.title,
    body: p.body,
    headBranch: p.headBranch,
    baseBranch: p.baseBranch,
    authorType: p.authorType,
    authorId: p.authorId,
    additions: p.additions,
    deletions: p.deletions,
    files: p.files,
    url: p.url,
    state: 'open',
  }

  const units: {
    id: string
    prId: string
    workItemId: string | null
    name: string
    files: PRFile[]
    risk: 'low' | 'medium' | 'high'
    verdict: 'auto_cleared' | 'agent_review' | 'needs_human'
    reasoning: string
    findings?: unknown
  }[] = []

  for (const [name, files] of Object.entries(bucketed)) {
    const verdict = applyPolicy(policy, { name, files, risk: 'low' })
    units.push({ id: newId(), prId, workItemId: ticket?.id ?? null, name, files, risk: 'low', verdict, reasoning: `matched policy bucket "${name}"` })
  }

  let decomposeWarnings: string[] = []
  if (rest.length > 0) {
    try {
      const decomposed = await ctx.adapters.llm.decomposeDiff({ pr, rest })
      for (const u of decomposed.units) {
        const files = rest.filter((f) => u.files.includes(f.path))
        const verdict = applyPolicy(policy, { name: u.name, files, risk: u.risk })
        let findings: unknown
        if (verdict === 'agent_review') {
          const review = await ctx.adapters.llm.reviewUnit({ pr, unit: { name: u.name, files } })
          findings = review.findings
        }
        units.push({ id: newId(), prId, workItemId: ticket?.id ?? null, name: u.name, files, risk: u.risk, verdict, reasoning: u.reasoning, findings })
      }
    } catch (err) {
      // LLM fail-safe: parse/schema failure degrades every remaining-file unit
      // to needs_human — false-block beats false-clear (spec §7).
      units.push({
        id: newId(), prId, workItemId: ticket?.id ?? null, name: 'unclassified (LLM error)', files: rest,
        risk: 'high', verdict: 'needs_human', reasoning: `decomposeDiff failed: ${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }

  if (ticket) {
    try {
      const drift = await ctx.adapters.llm.driftCheck({
        ticket: { identifier: ticket.identifier, title: ticket.title, description: ticket.description },
        units: units.map((u) => ({ name: u.name, reasoning: u.reasoning })),
      })
      decomposeWarnings = drift.warnings
    } catch {
      decomposeWarnings = []
    }
  }

  const reviewerRow = ticket
    ? await ctx.db.execute(sql`select lead_user_id from teams where id = ${ticket.team_id}`)
    : { rows: [] }
  const reviewerUserId = (reviewerRow.rows[0]?.lead_user_id as string | undefined) ?? undefined

  await appendEvent(ctx.db, {
    source: 'system',
    type: 'pipeline.review.completed',
    actorType: 'system',
    payload: { units, reviewerUserId, driftWarnings: decomposeWarnings },
  })

  const totalLines = units.reduce((s, u) => s + u.files.reduce((s2, f) => s2 + f.additions + f.deletions, 0), 0)
  const clearedLines = units
    .filter((u) => u.verdict === 'auto_cleared')
    .reduce((s, u) => s + u.files.reduce((s2, f) => s2 + f.additions + f.deletions, 0), 0)

  const commentBody = renderComment(units, decomposeWarnings, totalLines, clearedLines)

  // Same treatment as a review verdict: the analysis comment either lands on the
  // pull request or lands in `sim_state`, and which one it was is recorded rather
  // than left to be inferred from the server's current mode.
  await claimOnce(ctx.db, 'github-comment', event.id, async () => {
    await ctx.adapters.github.upsertComment(p.repo, p.number, 'relay-analysis', commentBody)
    await appendEvent(ctx.db, {
      source: 'system',
      type: 'pipeline.comment.posted',
      actorType: 'system',
      payload: {
        repo: p.repo,
        number: p.number,
        marker: 'relay-analysis',
        url: p.url ?? null,
        workItemId: ticket?.id ?? null,
        mode: ctx.config.modes.github,
      },
    })
  })
})

function renderComment(
  units: { name: string; files: PRFile[]; risk: string; verdict: string; reasoning: string }[],
  warnings: string[],
  totalLines: number,
  clearedLines: number,
) {
  const pct = totalLines > 0 ? Math.round((clearedLines / totalLines) * 100) : 0
  const rows = units
    .map((u) => `| ${u.name} | ${u.files.map((f) => f.path).join(', ')} | ${u.risk} | ${u.verdict} | ${u.reasoning} |`)
    .join('\n')
  const driftBlock = warnings.length ? `\n\n**Drift warnings**\n${warnings.map((w) => `- ${w}`).join('\n')}` : ''
  return `## Relay analysis\n\n${pct}% of changed lines auto-cleared.\n\n| Unit | Files | Risk | Verdict | Reasoning |\n|---|---|---|---|---|\n${rows}${driftBlock}`
}
