/**
 * The shapes and the prose for an inbox decision.
 *
 * `GET /api/inbox` returns each attention item with a `subject` — what the
 * decision is actually *about*, resolved server-side from the rows the reducers
 * wrote (apps/server/src/inbox/subjects.ts). Everything in here is pure so the
 * wording and the reference-resolution are unit-tested rather than eyeballed.
 */

export interface FileSummary {
  path: string
  additions: number
  deletions: number
  hasPatch: boolean
}

export interface PatchedFile extends FileSummary {
  patch: string | null
  patchSource: 'unit' | 'pr' | null
  truncated: boolean
}

export interface IssueRef {
  id: string
  identifier: string
  title: string
  description?: string
  teamKey?: string | null
  priority?: number
  delegateAgentId?: string | null
}

export interface PrRef {
  id: string
  repo: string
  number: number
  title: string
  url: string
  state: string
  headBranch: string
  baseBranch: string
  additions: number
  deletions: number
  authorType: string
  authorId: string
  fileCount: number
}

export interface AgentRef {
  id: string
  name: string
  displayName: string
}

export type AttentionSubject =
  | {
      kind: 'review_unit'
      unit: { id: string; name: string; risk: string; verdict: string; status: string; reasoning: string; hasFindings: boolean }
      pr: PrRef | null
      issue: IssueRef | null
      files: FileSummary[]
      totals: { files: number; additions: number; deletions: number }
      siblings: { id: string; name: string; risk: string; verdict: string; status: string; files: number }[]
    }
  | {
      kind: 'draft_confirm'
      draft: { id: string; title: string; description: string; priority: number | null; status: string } | null
      team: { key: string; name: string } | null
      slack: { channel: string; threadTs: string } | null
      similar: { identifier: string; title: string; similarity: number | null } | null
    }
  | { kind: 'dependency_request'; issue: IssueRef | null; source: IssueRef | null; reason: string | null }
  | { kind: 'agent_blocker'; issue: IssueRef | null; agent: AgentRef | null; reason: string | null }
  | {
      kind: 'handoff'
      issue: IssueRef | null
      agent: AgentRef | null
      attempted: string[]
      ruledOut: string[]
      hypothesis: string | null
    }
  | { kind: 'incident_triage'; issue: IssueRef | null; alert: Record<string, unknown> | null }
  | { kind: 'other' }

export interface AttentionDetail {
  files?: PatchedFile[]
  prFiles?: (FileSummary | PatchedFile)[]
  findings?: unknown
  patchNote?: string | null
  thread?: { userId: string; text: string; ts: string }[]
  threadNote?: string | null
  trail?: { kind: string; actorId: string | null; note: string | null; pct: number | null; at: string }[]
  description?: string | null
}

export interface AttentionItem {
  id: string
  kind: string
  ref: Record<string, any> | null
  title: string
  context: Record<string, any> | null
  score: string
  score_components?: { risk?: number; staleness?: number; blastRadius?: number; blast_radius?: number }
  status: string
  created_at: string
  subject?: AttentionSubject
}

/** The kind, as a tracked gold micro-label. */
export const KIND_LABEL: Record<string, string> = {
  review_unit: 'Review',
  draft_confirm: 'Draft ticket',
  dependency_request: 'Dependency',
  incident_triage: 'Incident',
  agent_blocker: 'Blocked',
  handoff: 'Handoff',
}

export function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? kind.replace(/_/g, ' ')
}

/** Actions read as sentences, per kind. */
export const ACTIONS: Record<string, { primary: string; secondary: string }> = {
  review_unit: { primary: 'Approve', secondary: 'Request changes' },
  draft_confirm: { primary: 'Confirm the ticket', secondary: 'Discard' },
  dependency_request: { primary: 'Assign an owner', secondary: 'Dismiss' },
  incident_triage: { primary: 'Take it myself', secondary: 'Dismiss' },
  agent_blocker: { primary: 'Unblock it', secondary: 'Dismiss' },
  handoff: { primary: 'Widen the scope', secondary: 'Take it myself' },
}
export const DEFAULT_ACTIONS = { primary: 'Clear it', secondary: 'Dismiss' }

export function actionsFor(kind: string): { primary: string; secondary: string } {
  return ACTIONS[kind] ?? DEFAULT_ACTIONS
}

/**
 * What actually happened, said out loud after a decision is actioned.
 *
 * The user's complaint about these buttons was that they "do not do anything" —
 * the only feedback was the card vanishing. A review unit really does submit a
 * GitHub review through the pipeline, so say so; everything else only flips
 * `attention_items.status`, so say *that* rather than implying the issue itself
 * moved.
 */
export function actionOutcome(kind: string, which: 'primary' | 'secondary'): string {
  if (kind === 'review_unit') {
    return which === 'primary'
      ? 'Approved — the review is submitted on the pull request.'
      : 'Sent back — changes requested on the pull request.'
  }
  if (kind === 'draft_confirm') {
    return which === 'primary' ? 'Confirmed — the ticket is in the ledger.' : 'Discarded — nothing was filed.'
  }
  return which === 'primary'
    ? 'Cleared from your queue — the issue itself is unchanged.'
    : 'Dismissed from your queue — the issue itself is unchanged.'
}

/** Two decimals, trailing zeros trimmed — `1.0076…` reads as `1.01`, `3` as `3`. */
export function round2(n: number): string {
  return String(Number(n.toFixed(2)))
}

/** Spelled-out small counts, for prose in empty states and notes. */
const COUNT_WORD = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten']
export function countWord(n: number): string {
  return COUNT_WORD[n] ?? String(n)
}

/** `risk 3 · 1.03× stale · blast 1.05`, rounded — the raw floats are live
 * per-request values and render as `1.0076295138888889 stale` unrounded. */
export function scoreBreakdown(c: AttentionItem['score_components']): string | null {
  if (!c) return null
  const blast = c.blastRadius ?? c.blast_radius
  return (
    [
      c.risk != null ? `risk ${round2(c.risk)}` : null,
      c.staleness != null ? `${round2(c.staleness)}× stale` : null,
      blast != null ? `blast ${round2(blast)}` : null,
    ]
      .filter(Boolean)
      .join(' · ') || null
  )
}

/**
 * The "why is this here" line. Reads the resolved `subject` when the server
 * provided one, and falls back to the raw reducer-shaped `context` so an item
 * filed by a shape this doesn't know still says something.
 */
export function describeDecision(item: AttentionItem): string | null {
  const s = item.subject
  const c = item.context ?? {}
  switch (s?.kind) {
    case 'review_unit':
      return s.unit.reasoning || null
    case 'draft_confirm':
      return s.draft?.description || null
    case 'dependency_request':
      return s.reason || null
    case 'agent_blocker':
      return s.reason ? `It stopped because: ${s.reason}` : null
    case 'handoff': {
      const attempted = s.attempted.length ? `Tried ${s.attempted.join(', ')}.` : null
      const ruledOut = s.ruledOut.length ? `Ruled out ${s.ruledOut.join(', ')}.` : null
      const hypothesis = s.hypothesis ? `Its hypothesis: ${s.hypothesis}` : null
      return [attempted, ruledOut, hypothesis].filter(Boolean).join(' ') || null
    }
    case 'incident_triage':
      return s.issue?.description || null
    default:
      return (c.description as string) ?? (c.reasoning as string) ?? (c.summary as string) ?? null
  }
}

/**
 * Whether the card's evidence rows already say everything `describeDecision`
 * would. A handoff lists Tried / Ruled out / Hypothesis as its own labelled
 * rows, so also rendering them as a prose paragraph says it twice.
 */
export function evidenceCoversProse(item: AttentionItem): boolean {
  const s = item.subject
  if (s?.kind !== 'handoff') return false
  return s.attempted.length > 0 || s.ruledOut.length > 0 || Boolean(s.hypothesis)
}

/** The issue this decision hangs off, if the graph knows one. */
export function subjectIssue(item: AttentionItem): IssueRef | null {
  const s = item.subject
  if (!s) return null
  if (s.kind === 'review_unit' || s.kind === 'dependency_request' || s.kind === 'agent_blocker') return s.issue
  if (s.kind === 'handoff' || s.kind === 'incident_triage') return s.issue
  return null
}

/** `razorpayshikhar/relay-agent-sandbox#2` — the label for the PR link. */
export function prLabel(pr: PrRef): string {
  return `${pr.repo}#${pr.number}`
}

/** `3 files · +12 −4`. Never says "0 files" — the caller says that in prose. */
export function fileLine(totals: { files: number; additions: number; deletions: number }): string | null {
  if (totals.files === 0) return null
  const plural = totals.files === 1 ? 'file' : 'files'
  return `${totals.files} ${plural} · +${totals.additions} −${totals.deletions}`
}

/** Gold means a human is still needed; sage means it cleared. */
export function verdictTone(verdict: string, status: string): 'flag' | 'good' | 'mute' {
  if (status === 'approved' || status === 'cleared') return 'good'
  if (verdict === 'needs_human') return 'flag'
  if (verdict === 'auto_cleared') return 'good'
  return 'mute'
}

export function humanize(value: string): string {
  return value.replace(/_/g, ' ')
}

/** One diff line's role, for colouring without parsing the patch as markup. */
export type DiffLineKind = 'hunk' | 'add' | 'del' | 'meta' | 'context'

export function diffLineKind(line: string): DiffLineKind {
  if (line.startsWith('@@')) return 'hunk'
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) return 'meta'
  if (line.startsWith('+')) return 'add'
  if (line.startsWith('-')) return 'del'
  return 'context'
}

/** Splits a unified patch into lines, dropping a single trailing blank so a
 * patch ending in `\n` doesn't render an empty final row. */
export function diffLines(patch: string): { text: string; kind: DiffLineKind }[] {
  const lines = patch.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines.map((text) => ({ text, kind: diffLineKind(text) }))
}
