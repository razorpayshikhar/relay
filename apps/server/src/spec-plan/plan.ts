import { sql } from 'drizzle-orm'
import { appendEvent } from '@relay/core'
import { newId, specPlanOutputSchema, type SpecPlanOutput } from '@relay/shared'
import type { Db } from '@relay/db'
import type { Adapters } from '@relay/adapters'
import {
  flattenPlan,
  normalizeEdges,
  planCounts,
  resolveExcerpt,
  type FlatNode,
  type PlanEdge,
  type ResolvedExcerpt,
} from './context'
import { buildDag, topoLayers, PlanCycleError } from './scheduler'
import type { IngestedSpec } from './ingest'

/**
 * Spec → proposed plan.
 *
 * One LLM call, zod-validated, then everything the model returned is checked
 * against the source document before a human ever sees it:
 *
 *  - **keys are made unique and non-empty** (edges reference keys, so a
 *    duplicate key silently merges two nodes' dependencies)
 *  - **excerpts are verified** against the spec text and repaired from the
 *    named section when the model paraphrased instead of quoting
 *  - **edges are normalised** into one canonical direction, with unknown and
 *    self-referential ones dropped and reported
 *  - **the task DAG is topologically sorted here**, at proposal time, so a
 *    cycle is visible in the review UI rather than discovered when someone
 *    presses Run
 *
 * Nothing is created in the work graph. This emits `spec.ingested` and
 * `spec.plan.proposed`; `accept.ts` is the only path that makes tickets.
 */

export interface ProposedNode extends FlatNode {
  excerpt: ResolvedExcerpt
}

export interface ProposedPlan {
  /** Canonical, zod-valid tree — keys deduped, excerpts as returned. */
  plan: SpecPlanOutput
  nodes: ProposedNode[]
  edges: PlanEdge[]
  /** Edges the model asked for that could not be honoured, in its own words. */
  dropped: string[]
  notes: string[]
  /** Non-null when the task graph has a loop. Blocks Run, not creation. */
  cycle: string[] | null
  /** Task layers: layer 0 all runs at once, layer 1 waits for it, and so on. */
  layers: string[][]
  counts: { epics: number; stories: number; tasks: number; edges: number }
  excerpts: { quoted: number; repaired: number; missing: number }
}

/** Makes every key present, slug-shaped and unique, rewriting edge references
 * to match. A duplicate key is not cosmetic: two nodes sharing one key make
 * every edge to that key ambiguous. */
export function dedupeKeys(plan: SpecPlanOutput): SpecPlanOutput {
  const used = new Set<string>()
  const rename = new Map<string, string>()

  const take = (raw: string, fallback: string): string => {
    const base =
      (raw || fallback)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || fallback
    let key = base
    let n = 2
    while (used.has(key)) key = `${base}-${n++}`
    used.add(key)
    // Only the first claimant of a name keeps the plain mapping; a later
    // duplicate maps to its suffixed form, so existing edges still resolve to
    // *something* real rather than to nothing.
    if (!rename.has(raw)) rename.set(raw, key)
    return key
  }

  const epicKey = take(plan.epic.key, 'epic')
  const stories = (plan.epic.stories ?? []).map((s, i) => {
    const storyKey = take(s.key, `story-${i + 1}`)
    const tasks = (s.tasks ?? []).map((t, j) => ({ ...t, key: take(t.key, `task-${i + 1}-${j + 1}`) }))
    return { ...s, key: storyKey, tasks }
  })

  const remap = (keys: string[]) => keys.map((k) => rename.get(k) ?? k)
  const fixNode = <T extends { blocks: string[]; blockedBy: string[] }>(n: T): T => ({
    ...n,
    blocks: remap(n.blocks ?? []),
    blockedBy: remap(n.blockedBy ?? []),
  })

  return {
    ...plan,
    epic: {
      ...fixNode(plan.epic),
      key: epicKey,
      stories: stories.map((s) => ({
        ...fixNode(s),
        tasks: s.tasks.map((t) => fixNode(t)),
      })),
    },
  }
}

/** Builds the reviewable proposal from a raw model reply + the source text. */
export function buildProposal(
  raw: unknown,
  spec: { text: string },
  teams: { key: string; name: string }[],
): ProposedPlan {
  const plan = dedupeKeys(specPlanOutputSchema.parse(raw))
  const teamKeys = new Set(teams.map((t) => t.key))
  const flat = flattenPlan(plan)

  const epicTeam = flat[0]?.teamKey && teamKeys.has(flat[0].teamKey) ? flat[0].teamKey : undefined
  const nodes: ProposedNode[] = flat.map((n) => ({
    ...n,
    // An invented team key would fail the insert; fall back to the epic's, then
    // to the caller's default, resolved in accept.ts.
    teamKey: n.teamKey && teamKeys.has(n.teamKey) ? n.teamKey : epicTeam,
    excerpt: resolveExcerpt(spec.text, n.specExcerpt, n.sectionTitle),
  }))

  const { edges, dropped } = normalizeEdges(flat)

  // Only tasks are runnable, so only task-to-task edges form the schedule. An
  // edge between stories is kept as a real `blocks` link (it is true, and the
  // hierarchy view draws it) but it is not what gates a run.
  const taskKeys = new Set(nodes.filter((n) => n.type === 'task').map((n) => n.key))
  const taskEdges = edges.filter((e) => taskKeys.has(e.fromKey) && taskKeys.has(e.toKey))
  const { dag } = buildDag(
    [...taskKeys].map((key) => ({
      id: key,
      identifier: nodes.find((n) => n.key === key)?.title ?? key,
      blockers: taskEdges.filter((e) => e.toKey === key).map((e) => e.fromKey),
    })),
  )

  let cycle: string[] | null = null
  let layers: string[][] = []
  try {
    layers = topoLayers(dag)
  } catch (err) {
    cycle = err instanceof PlanCycleError ? err.cycle : ['unknown']
  }

  const excerpts = { quoted: 0, repaired: 0, missing: 0 }
  for (const n of nodes) excerpts[n.excerpt.provenance]++

  return {
    plan,
    nodes,
    edges,
    dropped,
    notes: plan.notes ?? [],
    cycle,
    layers,
    counts: planCounts(flat, edges),
    excerpts,
  }
}

export interface ProposeResult {
  specId: string
  planId: string
  proposal: ProposedPlan
  spec: { id: string; title: string; kind: string; ref: string; chars: number }
  reusedSpec: boolean
}

/**
 * The whole propose step: store the document once, ask the model, validate,
 * append `spec.plan.proposed`. The LLM call happens **here**, in a pipeline —
 * never in a reducer.
 */
export async function proposePlan(
  db: Db,
  adapters: Adapters,
  ingested: IngestedSpec,
  opts: { actorId: string; teamId: string; teams: { key: string; name: string }[] },
): Promise<ProposeResult> {
  // Same document twice is the same row: the hash is over the normalized text,
  // so re-importing a file after an edit makes a new one and re-importing it
  // unchanged does not.
  const existing = await db.execute(
    sql`select id, title, kind, ref from source_documents where hash = ${ingested.hash} limit 1`,
  )
  const prior = existing.rows[0] as { id: string; title: string; kind: string; ref: string } | undefined

  const specId = prior?.id ?? newId()
  if (!prior) {
    await appendEvent(db, {
      source: 'ui',
      type: 'spec.ingested',
      actorType: 'human',
      actorId: opts.actorId,
      payload: {
        id: specId,
        title: ingested.title,
        kind: ingested.kind,
        ref: ingested.ref,
        text: ingested.text,
        hash: ingested.hash,
      },
    })
  }

  const raw = await adapters.llm.decomposeSpec({
    title: ingested.title,
    text: ingested.text,
    teams: opts.teams,
  })
  const proposal = buildProposal(raw, { text: ingested.text }, opts.teams)

  const planId = newId()
  await appendEvent(db, {
    source: 'ui',
    type: 'spec.plan.proposed',
    actorType: 'human',
    actorId: opts.actorId,
    payload: {
      id: planId,
      sourceDocumentId: specId,
      teamId: opts.teamId,
      plan: proposal,
      counts: proposal.counts,
    },
  })

  return {
    specId,
    planId,
    proposal,
    spec: {
      id: specId,
      title: prior?.title ?? ingested.title,
      kind: ingested.kind,
      ref: ingested.ref,
      chars: ingested.text.length,
    },
    reusedSpec: Boolean(prior),
  }
}
