import { sql } from 'drizzle-orm'
import type { Db } from '@relay/db'

/**
 * What an inbox decision is *about*.
 *
 * `attention_items` carries a `kind`, a free-form `ref` and a free-form
 * `context`, both shaped by whichever reducer filed the item
 * (packages/core/src/reducers/{pipeline,mcp}.ts). None of those shapes is
 * enough on its own to show a human what they are being asked to approve:
 *
 * - `review_unit`'s ref is `{reviewUnitId, prId}` — no work item, so the Inbox
 *   could not name the issue, the PR or the repo. Its context does carry
 *   `files`, but the file list is empty whenever the classifier named paths
 *   that weren't in the changed set.
 * - `dependency_request` and `incident_triage` file a literally empty `{}`
 *   context, so the "why is this here" line rendered nothing at all.
 * - `agent_blocker`/`handoff` carry the agent's reasoning but never say which
 *   agent, and only `ref.workItemId` hints at the issue.
 *
 * So the subject is *resolved at read time* from the rows the reducers already
 * wrote — no schema change, no new event, nothing to rebuild. Every field here
 * is traceable to a real row; nothing is invented, and a missing value stays
 * null so the UI can say so plainly rather than imply data it doesn't have.
 */

export interface FileSummary {
  path: string
  additions: number
  deletions: number
  /** Whether a patch for this path exists anywhere Relay already stores one. */
  hasPatch: boolean
}

export interface PatchedFile extends FileSummary {
  /** Escaped-and-rendered by the client as plain text — never as HTML. */
  patch: string | null
  /** Where the patch came from: the unit's own recorded files, or the PR row. */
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
      unit: {
        id: string
        name: string
        risk: string
        verdict: string
        status: string
        reasoning: string
        hasFindings: boolean
      }
      pr: PrRef | null
      issue: IssueRef | null
      files: FileSummary[]
      totals: { files: number; additions: number; deletions: number }
      /** The other units the same PR decomposed into — context for "is this all of it?". */
      siblings: { id: string; name: string; risk: string; verdict: string; status: string; files: number }[]
    }
  | {
      kind: 'draft_confirm'
      draft: { id: string; title: string; description: string; priority: number | null; status: string } | null
      team: { key: string; name: string } | null
      slack: { channel: string; threadTs: string } | null
      similar: { identifier: string; title: string; similarity: number | null } | null
    }
  | {
      kind: 'dependency_request'
      issue: IssueRef | null
      source: IssueRef | null
      reason: string | null
    }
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

export interface AttentionRow {
  id: string
  kind: string
  ref: Record<string, unknown> | null
  title: string
  context: Record<string, unknown> | null
  created_at: string | Date
}

/* ------------------------------------------------------------------ pure ---- */

/** Ids here are always server-generated uuids, but they still go through an
 * explicit `ARRAY[...]::uuid[]` literal — binding a bare JS array as a drizzle
 * `sql` parameter produces "malformed array literal" against node-postgres in
 * this codebase (same workaround as `uuidArray` in routes/api.ts). */
export function uuidArray(ids: string[]) {
  if (ids.length === 0) return sql.raw(`ARRAY[]::uuid[]`)
  return sql.raw(`ARRAY[${ids.map((id) => `'${id.replace(/'/g, "''")}'`).join(',')}]::uuid[]`)
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null
}

function strArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

/** A stored PR/unit file entry, as the reducers wrote it into jsonb. */
interface StoredFile {
  path?: unknown
  additions?: unknown
  deletions?: unknown
  patch?: unknown
}

export function summarizeFiles(files: unknown): FileSummary[] {
  if (!Array.isArray(files)) return []
  return files
    .map((f) => {
      const file = (f ?? {}) as StoredFile
      const path = str(file.path)
      if (!path) return null
      return {
        path,
        additions: Number(file.additions ?? 0) || 0,
        deletions: Number(file.deletions ?? 0) || 0,
        hasPatch: typeof file.patch === 'string' && file.patch.length > 0,
      }
    })
    .filter((f): f is FileSummary => f !== null)
}

export function fileTotals(files: FileSummary[]): { files: number; additions: number; deletions: number } {
  return {
    files: files.length,
    additions: files.reduce((s, f) => s + f.additions, 0),
    deletions: files.reduce((s, f) => s + f.deletions, 0),
  }
}

/** A patch is big; a runaway one shouldn't be able to wedge the browser. */
export const PATCH_CHAR_CAP = 20_000

export function capPatch(patch: string, cap = PATCH_CHAR_CAP): { text: string; truncated: boolean } {
  if (patch.length <= cap) return { text: patch, truncated: false }
  return { text: patch.slice(0, cap), truncated: true }
}

/**
 * Resolves the diff for one file of a review unit, preferring the patch the
 * decomposition recorded on the unit itself and falling back to the PR row's
 * copy of the same path. Both are already in Postgres — real mode stores the
 * patch GitHub returned with `/pulls/:n/files`, sim mode stores whatever the
 * fixture PR carried. Nothing is fabricated: with neither source the patch is
 * null and the caller says so.
 */
export function resolvePatch(
  unitFile: { path: string; patch?: unknown },
  prFilesByPath: Map<string, StoredFile>,
  cap = PATCH_CHAR_CAP,
): { patch: string | null; patchSource: 'unit' | 'pr' | null; truncated: boolean } {
  const own = str(unitFile.patch)
  if (own) {
    const { text, truncated } = capPatch(own, cap)
    return { patch: text, patchSource: 'unit', truncated }
  }
  const fromPr = str(prFilesByPath.get(unitFile.path)?.patch)
  if (fromPr) {
    const { text, truncated } = capPatch(fromPr, cap)
    return { patch: text, patchSource: 'pr', truncated }
  }
  return { patch: null, patchSource: null, truncated: false }
}

/**
 * The honest sentence under a diff when Relay has no patch to show. Sim mode's
 * fixture PRs often carry only a file list, and real mode is the only way to
 * fetch the actual hunks — say that instead of rendering an empty code block or,
 * worse, a plausible-looking fake.
 */
export function patchNote(
  githubMode: 'sim' | 'real',
  counts: { withPatch: number; total: number },
): string | null {
  if (counts.total === 0) {
    return 'Relay recorded no files for this unit — the classifier named paths that were not in the PR’s changed set. Everything the PR touched is listed below instead.'
  }
  if (counts.withPatch === counts.total) return null
  const missing = counts.total - counts.withPatch
  const which = counts.withPatch === 0 ? 'No patch was' : `${missing} of ${counts.total} patches were`
  return githubMode === 'real'
    ? `${which} recorded for this unit. Relay stores the hunks GitHub returned when the PR was ingested; re-open or push to the PR to have them fetched again.`
    : `${which} recorded for this unit. Sim mode stores the file list, not the hunks — start the server with GITHUB_MODE=real to read the real patch from GitHub.`
}

/** `[sev1] Checkout 5xx spike` → `Checkout 5xx spike`. `pipeline.incident.triaged`
 * builds the incident title as `[${severity}] ${alert.title}`, so stripping the
 * bracketed severity recovers the alert's own title — which is how the
 * originating `alert.fired` event is found again (nothing links them directly). */
export function alertTitleFromIncidentTitle(title: string): string {
  return title.replace(/^\s*\[[^\]]*\]\s*/, '').trim()
}

/* ------------------------------------------------------------------- sql ---- */

function refStr(row: AttentionRow, key: string): string | null {
  return str(row.ref?.[key])
}

/** The delegate is carried alongside so `agent_blocker`/`handoff` can name the
 * agent — `attention_items` never records which one it was. */
interface IssueRefWithDelegate extends IssueRef {
  delegateAgentId: string | null
}

async function loadIssues(db: Db, ids: string[]): Promise<Map<string, IssueRefWithDelegate>> {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return new Map()
  const rows = await db.execute(sql`
    select w.id, w.identifier, w.title, w.description, w.priority, w.delegate_agent_id, t.key as team_key
    from work_items w left join teams t on t.id = w.team_id
    where w.id = any(${uuidArray(unique)})
  `)
  const out = new Map<string, IssueRefWithDelegate>()
  for (const r of rows.rows as any[]) {
    out.set(r.id, {
      id: r.id,
      identifier: r.identifier,
      title: r.title,
      description: r.description ?? '',
      teamKey: r.team_key ?? null,
      priority: r.priority ?? undefined,
      delegateAgentId: r.delegate_agent_id ?? null,
    })
  }
  return out
}

async function loadAgents(db: Db, ids: string[]): Promise<Map<string, AgentRef>> {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return new Map()
  const rows = await db.execute(sql`select id, name, display_name from agents where id = any(${uuidArray(unique)})`)
  const out = new Map<string, AgentRef>()
  for (const r of rows.rows as any[]) out.set(r.id, { id: r.id, name: r.name, displayName: r.display_name })
  return out
}

/**
 * Resolves the subject of every attention item in one batch per kind — the
 * Inbox renders the whole queue at once, so this must not be N+1.
 */
export async function loadInboxSubjects(db: Db, rows: AttentionRow[]): Promise<Map<string, AttentionSubject>> {
  const out = new Map<string, AttentionSubject>()
  if (rows.length === 0) return out

  const byKind = (kind: string) => rows.filter((r) => r.kind === kind)

  // --- review_unit: unit → PR → issue, plus the PR's other units ------------
  const reviewRows = byKind('review_unit')
  if (reviewRows.length > 0) {
    const unitIds = reviewRows.map((r) => refStr(r, 'reviewUnitId')).filter((v): v is string => v !== null)
    const units = unitIds.length
      ? await db.execute(sql`
          select ru.id, ru.name, ru.risk, ru.verdict, ru.status, ru.reasoning, ru.files,
            ru.findings is not null as has_findings, ru.work_item_id,
            p.id as pr_id, p.repo, p.number, p.title as pr_title, p.url, p.state as pr_state,
            p.head_branch, p.base_branch, p.additions, p.deletions, p.author_type, p.author_id,
            jsonb_array_length(coalesce(p.files, '[]'::jsonb)) as pr_file_count
          from review_units ru left join prs p on p.id = ru.pr_id
          where ru.id = any(${uuidArray(unitIds)})
        `)
      : { rows: [] as any[] }
    const unitById = new Map<string, any>((units.rows as any[]).map((r) => [r.id, r]))

    const prIds = [...new Set((units.rows as any[]).map((r) => r.pr_id).filter(Boolean))]
    const siblings = prIds.length
      ? await db.execute(sql`
          select id, pr_id, name, risk, verdict, status, jsonb_array_length(coalesce(files, '[]'::jsonb)) as file_count
          from review_units where pr_id = any(${uuidArray(prIds)}) order by created_at, name
        `)
      : { rows: [] as any[] }
    const siblingsByPr = new Map<string, any[]>()
    for (const s of siblings.rows as any[]) {
      const list = siblingsByPr.get(s.pr_id) ?? []
      list.push(s)
      siblingsByPr.set(s.pr_id, list)
    }

    const issues = await loadIssues(
      db,
      (units.rows as any[]).map((r) => r.work_item_id).filter((v): v is string => typeof v === 'string'),
    )

    for (const row of reviewRows) {
      const unitId = refStr(row, 'reviewUnitId')
      const u = unitId ? unitById.get(unitId) : undefined
      if (!u) {
        // The unit row is gone (a reset mid-session, a hand-written fixture) —
        // fall back to whatever the reducer put in `context` rather than 500.
        const files = summarizeFiles(row.context?.files)
        out.set(row.id, {
          kind: 'review_unit',
          unit: {
            id: unitId ?? row.id,
            name: row.title,
            risk: str(row.context?.risk) ?? 'unknown',
            verdict: 'needs_human',
            status: 'pending',
            reasoning: str(row.context?.reasoning) ?? '',
            hasFindings: false,
          },
          pr: null,
          issue: null,
          files,
          totals: fileTotals(files),
          siblings: [],
        })
        continue
      }
      const files = summarizeFiles(u.files)
      out.set(row.id, {
        kind: 'review_unit',
        unit: {
          id: u.id,
          name: u.name,
          risk: u.risk,
          verdict: u.verdict,
          status: u.status,
          reasoning: u.reasoning ?? '',
          hasFindings: Boolean(u.has_findings),
        },
        pr: u.pr_id
          ? {
              id: u.pr_id,
              repo: u.repo,
              number: u.number,
              title: u.pr_title,
              url: u.url,
              state: u.pr_state,
              headBranch: u.head_branch,
              baseBranch: u.base_branch,
              additions: u.additions ?? 0,
              deletions: u.deletions ?? 0,
              authorType: u.author_type,
              authorId: u.author_id,
              fileCount: Number(u.pr_file_count ?? 0),
            }
          : null,
        issue: u.work_item_id ? (issues.get(u.work_item_id) ?? null) : null,
        files,
        totals: fileTotals(files),
        siblings: (siblingsByPr.get(u.pr_id) ?? [])
          .filter((s) => s.id !== u.id)
          .map((s) => ({
            id: s.id,
            name: s.name,
            risk: s.risk,
            verdict: s.verdict,
            status: s.status,
            files: Number(s.file_count ?? 0),
          })),
      })
    }
  }

  // --- draft_confirm: the drafted ticket + the Slack thread it came from ----
  const draftRows = byKind('draft_confirm')
  if (draftRows.length > 0) {
    const draftIds = draftRows.map((r) => refStr(r, 'draftId')).filter((v): v is string => v !== null)
    const drafts = draftIds.length
      ? await db.execute(sql`
          select d.id, d.slack_channel, d.slack_thread_ts, d.proposed, d.similarity, d.status,
            d.similar_item_id, w.identifier as similar_identifier, w.title as similar_title,
            t.key as team_key, t.name as team_name
          from drafts d
          left join work_items w on w.id = d.similar_item_id
          left join teams t on t.id::text = d.proposed->>'teamId'
          where d.id = any(${uuidArray(draftIds)})
        `)
      : { rows: [] as any[] }
    const byId = new Map<string, any>((drafts.rows as any[]).map((r) => [r.id, r]))

    for (const row of draftRows) {
      const id = refStr(row, 'draftId')
      const d = id ? byId.get(id) : undefined
      const proposed = (d?.proposed ?? row.context ?? {}) as Record<string, unknown>
      out.set(row.id, {
        kind: 'draft_confirm',
        draft: {
          id: id ?? row.id,
          title: str(proposed.title) ?? row.title,
          description: str(proposed.description) ?? '',
          priority: typeof proposed.priority === 'number' ? proposed.priority : null,
          status: d?.status ?? 'pending',
        },
        team: d?.team_key ? { key: d.team_key, name: d.team_name } : null,
        slack: d ? { channel: d.slack_channel, threadTs: d.slack_thread_ts } : null,
        similar: d?.similar_identifier
          ? {
              identifier: d.similar_identifier,
              title: d.similar_title,
              similarity: d.similarity != null ? Number(d.similarity) : null,
            }
          : null,
      })
    }
  }

  // --- dependency_request: both ends of the dependency, and the reason ------
  const depRows = byKind('dependency_request')
  if (depRows.length > 0) {
    const ids = depRows.flatMap((r) => [refStr(r, 'workItemId'), refStr(r, 'sourceItemId')]).filter((v): v is string => v !== null)
    const issues = await loadIssues(db, ids)
    for (const row of depRows) {
      const issue = refStr(row, 'workItemId')
      const source = refStr(row, 'sourceItemId')
      const dep = issue ? (issues.get(issue) ?? null) : null
      out.set(row.id, {
        kind: 'dependency_request',
        issue: dep,
        source: source ? (issues.get(source) ?? null) : null,
        // The reducer files an empty `{}` context, so the stated reason lives in
        // the dependency issue's own description ("Raised by PAY-2 (…): <reason>",
        // written by pipelines/dependency.ts).
        reason: str(row.context?.reason) ?? dep?.description ?? null,
      })
    }
  }

  // --- agent_blocker / handoff: the issue, the agent, and its reasoning -----
  const agentRows = [...byKind('agent_blocker'), ...byKind('handoff')]
  if (agentRows.length > 0) {
    const ids = agentRows.map((r) => refStr(r, 'workItemId')).filter((v): v is string => v !== null)
    const issues = await loadIssues(db, ids)
    const delegateIds = [...issues.values()]
      .map((i) => i.delegateAgentId)
      .filter((v): v is string => typeof v === 'string')
    const agents = await loadAgents(db, delegateIds)
    for (const row of agentRows) {
      const itemId = refStr(row, 'workItemId')
      const issue = itemId ? (issues.get(itemId) ?? null) : null
      const agent = issue?.delegateAgentId ? (agents.get(issue.delegateAgentId) ?? null) : null
      if (row.kind === 'agent_blocker') {
        out.set(row.id, { kind: 'agent_blocker', issue, agent, reason: str(row.context?.reason) })
      } else {
        out.set(row.id, {
          kind: 'handoff',
          issue,
          agent,
          attempted: strArray(row.context?.attempted),
          ruledOut: strArray(row.context?.ruledOut),
          hypothesis: str(row.context?.hypothesis),
        })
      }
    }
  }

  // --- incident_triage: the incident issue and the alert that fired ---------
  const incidentRows = byKind('incident_triage')
  if (incidentRows.length > 0) {
    const ids = incidentRows.map((r) => refStr(r, 'workItemId')).filter((v): v is string => v !== null)
    const issues = await loadIssues(db, ids)
    const titles = [...new Set(incidentRows.map((r) => alertTitleFromIncidentTitle(r.title)))].filter((t) => t.length > 0)
    const alerts = titles.length
      ? await db.execute(sql`
          select payload from events
          where type = 'alert.fired' and payload->>'title' = any(${sql.raw(
            `ARRAY[${titles.map((t) => `'${t.replace(/'/g, "''")}'`).join(',')}]::text[]`,
          )})
          order by seq desc
        `)
      : { rows: [] as any[] }
    const alertByTitle = new Map<string, Record<string, unknown>>()
    for (const a of alerts.rows as any[]) {
      const t = str(a.payload?.title)
      if (t && !alertByTitle.has(t)) alertByTitle.set(t, a.payload)
    }
    for (const row of incidentRows) {
      const itemId = refStr(row, 'workItemId')
      out.set(row.id, {
        kind: 'incident_triage',
        issue: itemId ? (issues.get(itemId) ?? null) : null,
        alert: alertByTitle.get(alertTitleFromIncidentTitle(row.title)) ?? null,
      })
    }
  }

  for (const row of rows) if (!out.has(row.id)) out.set(row.id, { kind: 'other' })
  return out
}

/* --------------------------------------------------------------- detail ---- */

export interface AttentionDetail {
  /** review_unit: the actual hunks, per file, already length-capped. */
  files?: PatchedFile[]
  /** review_unit: what the PR changed overall, so an empty unit still shows
   * something. Carries patches only when the unit itself recorded no files. */
  prFiles?: (FileSummary | PatchedFile)[]
  /** review_unit: `llm.reviewUnit` findings, as recorded. */
  findings?: unknown
  /** review_unit: honest note when a patch is missing. */
  patchNote?: string | null
  /** draft_confirm: the Slack thread the draft was made from. */
  thread?: { userId: string; text: string; ts: string }[]
  threadNote?: string | null
  /** agent_blocker / handoff: what the agent actually did, from the record. */
  trail?: { kind: string; actorId: string | null; note: string | null; pct: number | null; at: string }[]
  /** dependency_request / incident_triage: the issue body, in full. */
  description?: string | null
}

/**
 * The expensive half of a decision, fetched only when a card is expanded:
 * diffs, the Slack thread, the agent's progress trail. Split from
 * `loadInboxSubjects` so opening the Inbox stays one cheap round trip.
 */
export async function loadAttentionDetail(
  db: Db,
  row: AttentionRow,
  subject: AttentionSubject,
  opts: {
    githubMode: 'sim' | 'real'
    fetchThread?: (channel: string, ts: string) => Promise<{ userId: string; text: string; ts: string }[]>
  },
): Promise<AttentionDetail> {
  if (subject.kind === 'review_unit') {
    const unitId = refStr(row, 'reviewUnitId')
    const unit = unitId
      ? await db.execute(sql`
          select ru.files, ru.findings, p.files as pr_files
          from review_units ru left join prs p on p.id = ru.pr_id where ru.id = ${unitId}
        `)
      : { rows: [] as any[] }
    const u = (unit.rows as any[])[0]
    const storedUnitFiles: StoredFile[] = Array.isArray(u?.files) ? u.files : []
    const storedPrFiles: StoredFile[] = Array.isArray(u?.pr_files) ? u.pr_files : []
    const prByPath = new Map<string, StoredFile>()
    for (const f of storedPrFiles) {
      const p = str(f?.path)
      if (p) prByPath.set(p, f)
    }

    const files: PatchedFile[] = summarizeFiles(storedUnitFiles).map((summary, i) => {
      const raw = storedUnitFiles[i] ?? {}
      const { patch, patchSource, truncated } = resolvePatch({ path: summary.path, patch: raw.patch }, prByPath)
      return { ...summary, hasPatch: patch !== null, patch, patchSource, truncated }
    })

    // A unit with no files of its own is a real case — the classifier can name a
    // path that isn't in the changed set (`rest.filter()` in pipelines/review.ts
    // then matches nothing). Rather than show an empty panel above an Approve
    // button, fall back to the PR's own files *with* their hunks, so there is
    // still something to actually read. When the unit does have files, the PR
    // list stays a summary — no reason to ship a 1500-line lockfile diff too.
    const prSummaries = summarizeFiles(storedPrFiles)
    const prFiles: FileSummary[] | PatchedFile[] =
      files.length === 0
        ? prSummaries.map((summary) => {
            // No `patch` passed in, so this resolves through the PR map and is
            // labelled `pr` — these hunks are the PR's, not the unit's.
            const { patch, patchSource, truncated } = resolvePatch({ path: summary.path }, prByPath)
            return { ...summary, hasPatch: patch !== null, patch, patchSource, truncated }
          })
        : prSummaries

    return {
      files,
      prFiles,
      findings: u?.findings ?? null,
      patchNote: patchNote(opts.githubMode, {
        withPatch: files.filter((f) => f.patch !== null).length,
        total: files.length,
      }),
    }
  }

  if (subject.kind === 'draft_confirm') {
    if (!subject.slack || !opts.fetchThread) return { threadNote: 'Relay did not record which Slack thread this came from.' }
    try {
      const thread = await opts.fetchThread(subject.slack.channel, subject.slack.threadTs)
      return thread.length
        ? { thread }
        : { thread: [], threadNote: 'That thread is no longer readable — nothing came back for it.' }
    } catch (err) {
      return { threadNote: `Couldn't read the thread: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  if (subject.kind === 'agent_blocker' || subject.kind === 'handoff') {
    if (!subject.issue) return {}
    const rows = await db.execute(sql`
      select kind, actor_id, body, created_at from activities
      where work_item_id = ${subject.issue.id} and kind in ('progress', 'handoff', 'blocked')
      order by created_at asc limit 40
    `)
    return {
      description: subject.issue.description ?? null,
      trail: (rows.rows as any[]).map((r) => ({
        kind: r.kind,
        actorId: r.actor_id ?? null,
        note: str(r.body?.note) ?? str(r.body?.reason) ?? str(r.body?.hypothesis),
        pct: typeof r.body?.pct === 'number' ? r.body.pct : null,
        at: String(r.created_at),
      })),
    }
  }

  if (subject.kind === 'dependency_request' || subject.kind === 'incident_triage') {
    return { description: subject.issue?.description ?? null }
  }

  return {}
}
