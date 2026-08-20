/**
 * Making a generated ticket independently actionable.
 *
 * This is the difference between the feature working and not. A task Relay
 * hands to a coding agent is read by a session that has **never seen the
 * spec** — it gets the ticket through MCP's `get_work_item` and nothing else.
 * So every generated task carries, in its own description:
 *
 *   - what it is and why (one or two lines)
 *   - **acceptance criteria** — how anyone can tell it is finished
 *   - the **verbatim excerpt** from the source spec that specifies it, quoted
 *   - the files and areas it likely touches
 *   - where it sits in the tree, what it blocks, what blocks it
 *   - a link back to the source document
 *
 * The document itself is stored **once** (`source_documents`) and referenced
 * from `work_items.source`. Copying the whole spec into forty descriptions
 * would make the ledger unreadable and blow up every later prompt that reads a
 * ticket; copying *nothing* makes the ticket useless on its own. The excerpt is
 * the middle, and it is why the LLM is asked to quote rather than summarise.
 *
 * Pure functions only — no DB, no adapters, no clock.
 */

import type { SpecPlanOutput, SpecStoryNode, SpecTaskNode } from '@relay/shared'

export interface SpecSection {
  title: string
  /** Markdown heading depth, 1-6. 0 for the preamble above the first heading. */
  depth: number
  body: string
}

/** Splits a markdown document into heading-delimited sections. */
export function splitSections(text: string): SpecSection[] {
  const lines = text.split('\n')
  const sections: SpecSection[] = []
  let current: SpecSection = { title: '', depth: 0, body: '' }
  const buffer: string[] = []

  const flush = () => {
    current.body = buffer.join('\n').trim()
    if (current.body || current.title) sections.push({ ...current })
    buffer.length = 0
  }

  for (const line of lines) {
    const h = /^(#{1,6})\s+(.+?)\s*$/.exec(line)
    if (h) {
      flush()
      current = { title: h[2]!.trim(), depth: h[1]!.length, body: '' }
    } else {
      buffer.push(line)
    }
  }
  flush()
  return sections
}

function squash(s: string): string {
  return s.replace(/\s+/g, ' ').trim().toLowerCase()
}

export type ExcerptProvenance = 'quoted' | 'repaired' | 'missing'

export interface ResolvedExcerpt {
  text: string
  provenance: ExcerptProvenance
  sectionTitle: string
}

/**
 * Verifies the model actually quoted the spec, and repairs it when it didn't.
 *
 * The model is asked for a verbatim passage. It is not trusted to comply: an
 * excerpt that turns out to be a paraphrase is silently wrong in the worst way
 * — the ticket looks well-sourced and cites something the spec never said. So:
 *
 *   `quoted`   the excerpt occurs in the document (whitespace-insensitive)
 *   `repaired` it doesn't, but the named section does exist → use the real
 *              section text, truncated, and label it as such
 *   `missing`  neither → carry no excerpt rather than a fabricated one
 */
export function resolveExcerpt(
  specText: string,
  claimed: string,
  sectionTitle: string,
  opts: { maxChars?: number } = {},
): ResolvedExcerpt {
  const maxChars = opts.maxChars ?? 900
  const haystack = squash(specText)
  const needle = squash(claimed)

  if (needle.length >= 24 && haystack.includes(needle)) {
    return { text: clip(claimed.trim(), maxChars), provenance: 'quoted', sectionTitle }
  }

  const sections = splitSections(specText)
  const target = sectionTitle.trim()
    ? sections.find((s) => squash(s.title) === squash(sectionTitle)) ??
      sections.find((s) => s.title && squash(s.title).includes(squash(sectionTitle)))
    : undefined

  if (target?.body) {
    return { text: clip(target.body, maxChars), provenance: 'repaired', sectionTitle: target.title }
  }
  return { text: '', provenance: 'missing', sectionTitle }
}

function clip(s: string, n: number): string {
  const trimmed = s.trim()
  if (trimmed.length <= n) return trimmed
  // Cut at a sentence or line boundary so a quote never ends mid-word.
  const window = trimmed.slice(0, n)
  const cut = Math.max(window.lastIndexOf('. '), window.lastIndexOf('\n'))
  return `${(cut > n * 0.5 ? window.slice(0, cut + 1) : window).trim()} […]`
}

export interface SpecRef {
  id: string
  title: string
  kind: string
  ref: string
}

export interface TicketBodyInput {
  type: 'epic' | 'story' | 'task'
  title: string
  summary: string
  acceptanceCriteria: string[]
  excerpt: ResolvedExcerpt
  files: string[]
  spec: SpecRef
  /** Parent's title, for the one line of tree context a task needs. */
  parentTitle?: string
  /** Human-readable identifiers this node blocks / is blocked by, once known. */
  blocks?: string[]
  blockedBy?: string[]
  /** Titles of the children, for an epic/story. */
  childTitles?: string[]
}

/**
 * The ticket body. Markdown, but only what Relay's own renderer supports
 * (`**bold**`, `` `code` ``, and plain lines) — `apps/web/src/components/
 * Markdown.tsx` escapes everything else, so headings and links would render as
 * literal characters on screen.
 */
export function assembleTicketBody(input: TicketBodyInput): string {
  const out: string[] = []

  if (input.summary.trim()) out.push(input.summary.trim(), '')

  if (input.parentTitle) {
    out.push(`**Part of** ${input.parentTitle}`, '')
  }

  if (input.childTitles?.length) {
    out.push(`**Breaks down into**`, ...input.childTitles.map((t) => `- ${t}`), '')
  }

  if (input.acceptanceCriteria.length > 0) {
    out.push('**Acceptance criteria**')
    for (const c of input.acceptanceCriteria) out.push(`- [ ] ${c.replace(/^[-*]\s*/, '').trim()}`)
    out.push('')
  }

  if (input.blockedBy?.length) out.push(`**Blocked by** ${input.blockedBy.join(', ')}`)
  if (input.blocks?.length) out.push(`**Blocks** ${input.blocks.join(', ')}`)
  if (input.blockedBy?.length || input.blocks?.length) out.push('')

  if (input.files.length > 0) {
    out.push(`**Likely to touch** ${input.files.map((f) => `\`${f}\``).join(', ')}`, '')
  }

  if (input.excerpt.text) {
    const where = input.excerpt.sectionTitle ? ` — ${input.excerpt.sectionTitle}` : ''
    const label =
      input.excerpt.provenance === 'repaired'
        ? `**From the spec${where}** (section text; the quoted passage could not be verified)`
        : `**From the spec${where}**`
    out.push(label)
    for (const line of input.excerpt.text.split('\n')) out.push(`> ${line}`)
    out.push('')
  } else {
    out.push(
      `**From the spec** — no passage in "${input.spec.title}" could be matched to this item. Read the source before starting.`,
      '',
    )
  }

  out.push(`**Source** ${input.spec.title}${input.spec.ref ? ` — \`${input.spec.ref}\`` : ' (pasted into Relay)'}`)
  out.push(`Decomposed by Relay from one specification. Every sibling ticket references the same document.`)

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** `work_items.source` — a pointer to the document, never a copy of it. */
export function buildItemSource(input: {
  spec: SpecRef
  planId: string
  nodeKey: string
  type: 'epic' | 'story' | 'task'
  sectionTitle: string
  excerptProvenance: ExcerptProvenance
}): Record<string, unknown> {
  return {
    kind: 'spec',
    specId: input.spec.id,
    specTitle: input.spec.title,
    specKind: input.spec.kind,
    specRef: input.spec.ref,
    planId: input.planId,
    nodeKey: input.nodeKey,
    nodeType: input.type,
    sectionTitle: input.sectionTitle,
    excerpt: input.excerptProvenance,
  }
}

/* --------------------------------------------------------------- plan shape -- */

export interface FlatNode {
  key: string
  type: 'epic' | 'story' | 'task'
  parentKey: string | null
  title: string
  summary: string
  acceptanceCriteria: string[]
  specExcerpt: string
  sectionTitle: string
  files: string[]
  teamKey?: string
  estimate?: number
  blocks: string[]
  blockedBy: string[]
}

/** Walks the plan into a flat, ordered list. One traversal, used by the counts,
 * the review UI's tree, and the acceptance step, so all three agree. */
export function flattenPlan(plan: SpecPlanOutput): FlatNode[] {
  const out: FlatNode[] = []
  const push = (
    n: SpecStoryNode | SpecTaskNode | SpecPlanOutput['epic'],
    type: FlatNode['type'],
    parentKey: string | null,
  ) => {
    out.push({
      key: n.key,
      type,
      parentKey,
      title: n.title,
      summary: n.summary ?? '',
      acceptanceCriteria: n.acceptanceCriteria ?? [],
      specExcerpt: n.specExcerpt ?? '',
      sectionTitle: n.sectionTitle ?? '',
      files: n.files ?? [],
      teamKey: n.teamKey,
      estimate: (n as SpecTaskNode).estimate,
      blocks: n.blocks ?? [],
      blockedBy: n.blockedBy ?? [],
    })
  }
  push(plan.epic, 'epic', null)
  for (const story of plan.epic.stories ?? []) {
    push(story, 'story', plan.epic.key)
    for (const task of story.tasks ?? []) push(task, 'task', story.key)
  }
  return out
}

export interface PlanEdge {
  fromKey: string
  toKey: string
}

/**
 * Normalises `blocks`/`blockedBy` into one canonical edge set: `from` blocks
 * `to`, i.e. `to` waits for `from`. Both directions in the model's output
 * collapse to the same edge, unknown keys are dropped, self-edges are dropped,
 * and duplicates are deduped — so the tree the human reviews and the DAG the
 * scheduler builds are derived from exactly the same list.
 */
export function normalizeEdges(nodes: FlatNode[]): { edges: PlanEdge[]; dropped: string[] } {
  const known = new Set(nodes.map((n) => n.key))
  const seen = new Set<string>()
  const edges: PlanEdge[] = []
  const dropped: string[] = []

  const add = (fromKey: string, toKey: string, raw: string) => {
    if (!known.has(fromKey) || !known.has(toKey)) return dropped.push(raw)
    if (fromKey === toKey) return dropped.push(raw)
    const id = `${fromKey}→${toKey}`
    if (seen.has(id)) return
    seen.add(id)
    edges.push({ fromKey, toKey })
  }

  for (const n of nodes) {
    for (const b of n.blocks) add(n.key, b, `${n.key} blocks ${b}`)
    for (const b of n.blockedBy) add(b, n.key, `${n.key} blocked by ${b}`)
  }
  return { edges, dropped }
}

export function planCounts(nodes: FlatNode[], edges: PlanEdge[]) {
  return {
    epics: nodes.filter((n) => n.type === 'epic').length,
    stories: nodes.filter((n) => n.type === 'story').length,
    tasks: nodes.filter((n) => n.type === 'task').length,
    edges: edges.length,
  }
}
