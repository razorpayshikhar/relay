import { sql } from 'drizzle-orm'
import { allocateIdentifier, appendEvent, type AcceptedEdge, type AcceptedNode } from '@relay/core'
import { newId } from '@relay/shared'
import type { Db } from '@relay/db'
import { assembleTicketBody, buildItemSource, resolveExcerpt, type SpecRef } from './context'
import type { ProposedPlan } from './plan'

/**
 * "Create these" — the only path from a proposal to real tickets.
 *
 * Everything volatile is resolved **here**, emitter-side, and travels in the
 * event payload: uuids, per-team issue numbers and identifiers, workflow state
 * ids, link-row ids, the assembled description. The reducer then writes the
 * whole tree in one transaction with no randomness and no clock, which is what
 * makes `pnpm rebuild` reproduce it byte-for-byte.
 *
 * The excerpt on every ticket is re-resolved against the **stored** document,
 * not against whatever the browser posted back: the review UI lets a human edit
 * titles, criteria and excerpts, and an edited excerpt must not be able to
 * present itself as a verified quote from the spec.
 */

export interface AcceptOptions {
  actorId: string
  /** Team every node lands in unless its own `teamKey` resolves. */
  defaultTeamId: string
  projectId?: string | null
  /** Assignee for the epic — the accountable human. Tasks stay unassigned
   * until someone picks them up or delegates them. */
  assigneeUserId?: string | null
}

export interface AcceptResult {
  planId: string
  epic: { id: string; identifier: string; title: string }
  created: { id: string; identifier: string; title: string; type: string; parentId: string | null }[]
  edges: number
  skippedKeys: string[]
}

interface TeamRow {
  id: string
  key: string
}

export async function acceptPlan(
  db: Db,
  input: {
    planId: string
    /** The plan as reviewed — possibly edited/pruned in the UI. */
    proposal: ProposedPlan
    spec: SpecRef & { text: string }
  },
  opts: AcceptOptions,
): Promise<AcceptResult> {
  const teams = (await db.execute(sql`select id, key from teams`)).rows as never as TeamRow[]
  const teamByKey = new Map(teams.map((t) => [t.key, t.id]))

  // Prune to a consistent tree: a node whose parent was removed in review
  // cannot be created, and neither can its children.
  const nodes = pruneOrphans(input.proposal.nodes)
  const keptKeys = new Set(nodes.map((n) => n.key))
  const skippedKeys = input.proposal.nodes.filter((n) => !keptKeys.has(n.key)).map((n) => n.key)

  const teamIdFor = (key?: string) => (key && teamByKey.get(key)) || opts.defaultTeamId

  // Identifier allocation is the one thing that must be atomic against
  // concurrent writers, and `allocateIdentifier` is the only place allowed to
  // bump `teams.next_issue_number`. One transaction for the whole batch, so a
  // 40-node plan takes one contiguous block of numbers per team.
  const allocated = await db.transaction(async (tx) => {
    const out: { key: string; id: string; identifier: string; number: number; teamId: string }[] = []
    for (const n of nodes) {
      const teamId = teamIdFor(n.teamKey)
      const { number, identifier } = await allocateIdentifier(tx, teamId)
      out.push({ key: n.key, id: newId(), identifier, number, teamId })
    }
    return out
  })
  const byKey = new Map(allocated.map((a) => [a.key, a]))

  const stateIds = await resolveStartStates(db, [...new Set(allocated.map((a) => a.teamId))])

  // Only edges whose *both* ends survived review.
  const edges = input.proposal.edges.filter((e) => byKey.has(e.fromKey) && byKey.has(e.toKey))
  const blocksByKey = new Map<string, string[]>()
  const blockedByKey = new Map<string, string[]>()
  for (const e of edges) {
    const from = byKey.get(e.fromKey)!
    const to = byKey.get(e.toKey)!
    blocksByKey.set(e.fromKey, [...(blocksByKey.get(e.fromKey) ?? []), to.identifier])
    blockedByKey.set(e.toKey, [...(blockedByKey.get(e.toKey) ?? []), from.identifier])
  }

  const childTitles = new Map<string, string[]>()
  for (const n of nodes) {
    if (!n.parentKey) continue
    childTitles.set(n.parentKey, [...(childTitles.get(n.parentKey) ?? []), n.title])
  }
  const titleByKey = new Map(nodes.map((n) => [n.key, n.title]))

  const payloadNodes: AcceptedNode[] = nodes.map((n, i) => {
    const a = byKey.get(n.key)!
    // Re-resolved against the stored document — the browser's copy of the
    // excerpt is advisory, the spec is authoritative.
    const excerpt = resolveExcerpt(input.spec.text, n.specExcerpt, n.sectionTitle)
    const description = assembleTicketBody({
      type: n.type,
      title: n.title,
      summary: n.summary,
      acceptanceCriteria: n.acceptanceCriteria,
      excerpt,
      files: n.files,
      spec: input.spec,
      parentTitle: n.parentKey ? titleByKey.get(n.parentKey) : undefined,
      blocks: blocksByKey.get(n.key),
      blockedBy: blockedByKey.get(n.key),
      childTitles: childTitles.get(n.key),
    })
    return {
      id: a.id,
      identifier: a.identifier,
      number: a.number,
      teamId: a.teamId,
      stateId: stateIds.get(a.teamId)!,
      type: n.type,
      title: n.title,
      description,
      parentId: n.parentKey ? (byKey.get(n.parentKey)?.id ?? null) : null,
      // Epics carry the priority; a task inherits the default so the ledger
      // isn't forty urgent rows.
      priority: n.type === 'epic' ? 2 : 0,
      estimate: n.estimate ?? null,
      assigneeUserId: n.type === 'epic' ? (opts.assigneeUserId ?? null) : null,
      projectId: opts.projectId ?? null,
      sortOrder: (i + 1) * 100,
      source: buildItemSource({
        spec: input.spec,
        planId: input.planId,
        nodeKey: n.key,
        type: n.type,
        sectionTitle: excerpt.sectionTitle,
        excerptProvenance: excerpt.provenance,
      }),
    }
  })

  const payloadEdges: AcceptedEdge[] = edges.map((e) => ({
    fromId: byKey.get(e.fromKey)!.id,
    toId: byKey.get(e.toKey)!.id,
    blocksLinkId: newId(),
    blockedByLinkId: newId(),
  }))

  const epicNode = payloadNodes.find((n) => n.type === 'epic')
  if (!epicNode) throw new Error('the plan has no epic — nothing to create')

  // ONE append. `appendEvent` runs its reducer inside the insert's transaction,
  // so this is genuinely all-or-nothing: forty separate appends could fail
  // halfway and leave an orphaned half-tree with identifiers already burned,
  // which is exactly the unrecoverable state a bad decomposition must not be
  // able to reach.
  await appendEvent(db, {
    source: 'ui',
    type: 'spec.plan.accepted',
    actorType: 'human',
    actorId: opts.actorId,
    payload: {
      planId: input.planId,
      sourceDocumentId: input.spec.id,
      epicItemId: epicNode.id,
      nodes: payloadNodes,
      edges: payloadEdges,
    },
  })

  return {
    planId: input.planId,
    epic: { id: epicNode.id, identifier: epicNode.identifier, title: epicNode.title },
    created: payloadNodes.map((n) => ({
      id: n.id,
      identifier: n.identifier,
      title: n.title,
      type: n.type,
      parentId: n.parentId,
    })),
    edges: payloadEdges.length,
    skippedKeys,
  }
}

/** Drops any node whose ancestor chain is broken (parent removed in review). */
export function pruneOrphans<T extends { key: string; parentKey: string | null }>(nodes: T[]): T[] {
  const present = new Set(nodes.map((n) => n.key))
  const ok = new Set<string>()
  // One pass per depth level is enough for a three-level tree; loop until stable
  // so it stays correct if the shape ever deepens.
  let grew = true
  while (grew) {
    grew = false
    for (const n of nodes) {
      if (ok.has(n.key)) continue
      if (n.parentKey === null || ok.has(n.parentKey)) {
        if (present.has(n.key)) {
          ok.add(n.key)
          grew = true
        }
      }
    }
  }
  return nodes.filter((n) => ok.has(n.key))
}

/**
 * The state a freshly created ticket lands in: the team's first `unstarted`
 * state (Todo), falling back to `backlog`, then `triage`. Deliberately not
 * Triage-by-default — a plan a human just reviewed and accepted has already
 * been triaged, and burying forty accepted tickets in Triage would be a lie
 * about their status.
 */
async function resolveStartStates(db: Db, teamIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const teamId of teamIds) {
    const rows = await db.execute(sql`
      select id, category::text as category from workflow_states
      where team_id = ${teamId}
      order by case category::text
        when 'unstarted' then 0 when 'backlog' then 1 when 'triage' then 2 else 3 end,
        position asc
      limit 1
    `)
    const row = rows.rows[0] as { id: string } | undefined
    if (!row) throw new Error(`team ${teamId} has no workflow states — cannot create a plan against it`)
    out.set(teamId, row.id)
  }
  return out
}
