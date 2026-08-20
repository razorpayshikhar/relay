import { sql } from 'drizzle-orm'
import type { Db } from '@relay/db'

/**
 * Context assembly for "Ask Relay" (`POST /api/ask`).
 *
 * The model gets a *bounded, selected slice* of the real work graph — never the
 * whole database and never a free-text dump. Three rules shape it:
 *
 * 1. **No uuids.** Everything is referred to by the handle a human would use:
 *    `PAY-3`, `ridham`, `claude-platform`, `A2`. That keeps the prompt small,
 *    keeps ids out of model output, and means a proposed action can only ever
 *    name something the server already resolved (see `./actions.ts`).
 * 2. **Selection, not truncation.** Issues are scored against the question
 *    (mentioned identifier ≫ focused project/team ≫ blocked ≫ wants-a-human ≫
 *    open ≫ priority ≫ recency) and the top slice is included, then anything
 *    those issues link to is pulled in so "blocked by X" always resolves.
 * 3. **Say what was left out.** `context.notes` carries the honest limits
 *    ("28 of 41 issues included") into the prompt, and `included` is returned
 *    to the caller and logged, so an answer can always be traced to its inputs.
 */

const MAX_ISSUES = 28
const MAX_EVENTS_TODAY = 70
const MAX_EVENTS_RECENT = 30
const MAX_ATTENTION = 15
const MAX_REVIEW_UNITS = 12
const MAX_COMMENT_ISSUES = 8
const MAX_COMMENTS_PER_ISSUE = 3
const MAX_DESCRIPTION_CHARS = 420
const MAX_COMMENT_CHARS = 320

const PRIORITY_WORD: Record<number, string> = { 0: 'none', 1: 'urgent', 2: 'high', 3: 'medium', 4: 'low' }

export interface AskIssue {
  identifier: string
  title: string
  team: string
  state: string
  category: string
  priority: string
  assignee: string | null
  delegate: string | null
  project: string | null
  blocked: boolean
  type?: string
  labels?: string[]
  updated: string
  description?: string
  comments?: { by: string; text: string }[]
}

export interface AskAgent {
  name: string
  trust: number
  status: string
  lastSeen: string
  sessions: { active: number; total: number }
  signals: { merged: number; reverted: number; accepted: number; overrides: number; handoffs: number }
  capabilities: { category: string; merged?: number; reverted?: number; accepted?: number; overrides?: number; handoffs?: number }[]
  scopedTeams: string[]
  workingOn: string[]
}

export interface AskAttention {
  ref: string
  kind: string
  title: string
  waitingOn: string
  score: number
  about: string | null
  why?: string
}

export interface AskContext {
  asOf: string
  today: string
  question: string
  focus: {
    identifiers: string[]
    teams: string[]
    projects: string[]
    agents: string[]
    people: string[]
    timeframe: 'today' | 'recent'
  }
  workspace: {
    teams: { key: string; name: string; lead: string | null; channel: string }[]
    people: { handle: string; name: string; oncall: boolean }[]
    workflowStates: Record<string, string[]>
  }
  projects: {
    name: string
    status: string
    target: string | null
    lead: string | null
    issues: { total: number; completed: number; canceled: number; blocked: number }
  }[]
  issues: AskIssue[]
  dependencies: { issue: string; kind: string; other: string; otherTitle?: string }[]
  attention: AskAttention[]
  agents: AskAgent[]
  reviewUnits: { issue: string | null; pr: string | null; name: string; risk: string; verdict: string; status: string; files: string[] }[]
  recentDeploys: { service: string; sha: string; title: string; at: string }[]
  events: { at: string; actor: string; actorType: string; what: string; about: string | null }[]
  notes: string[]
}

/** Server-only lookups: everything needed to turn a validated name back into a
 * real row id. Never sent to the model. */
export interface AskIndex {
  byIdentifier: Map<string, { workItemId: string; teamKey: string; teamId: string }>
  teams: Map<
    string,
    {
      teamId: string
      /** lowercased state name → the row the UI must PATCH with. `category` rides
       * along because `PATCH /api/items/:id` needs it to stamp
       * completed_at/canceled_at/started_at. */
      states: Map<string, { id: string; category: string }>
      defaultStateId: string | null
    }
  >
  users: Map<string, string>
  agents: Map<string, string>
  attention: Map<string, string>
}

export interface AskIncluded {
  issues: number
  issuesTotal: number
  attention: number
  agents: number
  projects: number
  events: number
  reviewUnits: number
  dependencies: number
  chars: number
  timeframe: 'today' | 'recent'
}

/* ------------------------------------------------------------------ *
 * Pure helpers (unit-tested directly)
 * ------------------------------------------------------------------ */

const IDENTIFIER_RE = /\b([A-Za-z]{2,6})-(\d{1,6})\b/g

/** Pulls `PAY-3`-shaped references out of a question, case-insensitively, and
 * keeps only the ones that name a real issue. */
export function extractIdentifiers(question: string, known: Iterable<string>): string[] {
  const knownSet = new Set([...known].map((k) => k.toUpperCase()))
  const out: string[] = []
  for (const m of question.matchAll(IDENTIFIER_RE)) {
    const candidate = `${m[1].toUpperCase()}-${Number(m[2])}`
    if (knownSet.has(candidate) && !out.includes(candidate)) out.push(candidate)
  }
  return out
}

/** Does `question` mention `phrase` (word-ish, case-insensitive)? Multi-word
 * phrases match as a substring; single words must match a whole word so
 * "pay" doesn't fire on "payments". */
export function mentions(question: string, phrase: string): boolean {
  const q = question.toLowerCase()
  const p = phrase.toLowerCase().trim()
  if (p.length < 2) return false
  if (/\s/.test(p)) return q.includes(p)
  return new RegExp(`(^|[^a-z0-9])${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(s|es)?([^a-z0-9]|$)`).test(q)
}

const TODAY_WORDS = ['today', 'so far today', 'this morning', 'since this morning', 'last 24', 'past day', 'overnight']

export function detectTimeframe(question: string): 'today' | 'recent' {
  return TODAY_WORDS.some((w) => question.toLowerCase().includes(w)) ? 'today' : 'recent'
}

export interface ScorableIssue {
  identifier: string
  teamKey: string
  project: string | null
  category: string
  priority: number
  blocked: boolean
  wantsHuman: boolean
  updatedAt: Date | null
  delegate: string | null
  assignee: string | null
}

export interface IssueFocus {
  identifiers: string[]
  teams: string[]
  projects: string[]
  agents: string[]
  people: string[]
}

/**
 * Relevance of one issue to one question. Deliberately explainable — an
 * explicitly named issue always wins, then the project/team the question is
 * about, then the signals that make an issue worth mentioning at all.
 */
export function scoreIssue(issue: ScorableIssue, focus: IssueFocus, now: Date): number {
  let score = 0
  if (focus.identifiers.includes(issue.identifier)) score += 1000
  if (issue.project && focus.projects.includes(issue.project)) score += 60
  if (focus.teams.includes(issue.teamKey)) score += 40
  if (issue.delegate && focus.agents.includes(issue.delegate)) score += 50
  if (issue.assignee && focus.people.includes(issue.assignee)) score += 50

  const open = issue.category !== 'completed' && issue.category !== 'canceled'
  if (open) score += 10
  if (issue.blocked) score += 18
  if (issue.wantsHuman) score += 14
  if (issue.category === 'started') score += 8
  if (issue.priority === 1) score += 9
  else if (issue.priority === 2) score += 5

  if (issue.updatedAt) {
    const days = (now.getTime() - issue.updatedAt.getTime()) / 86_400_000
    score += Math.max(0, 6 - days)
  }
  return score
}

function toDate(v: unknown): Date | null {
  if (!v) return null
  if (v instanceof Date) return v
  // Postgres hands back `2026-08-19 16:53:47.551+00` over the wire when the
  // driver doesn't parse it — same normalisation the web client needs.
  const s = String(v)
  const normalized = /[zZ]|[+-]\d\d(:?\d\d)?$/.test(s)
    ? s.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00')
    : `${s.replace(' ', 'T')}Z`
  const d = new Date(normalized)
  return Number.isNaN(d.getTime()) ? null : d
}

export function ago(from: unknown, now: Date): string {
  const d = toDate(from)
  if (!d) return 'never'
  const minutes = Math.round((now.getTime() - d.getTime()) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

const EVENT_PHRASE: Record<string, string> = {
  'ui.item.created': 'filed the issue',
  'ui.item.state_changed': 'moved it',
  'ui.item.assigned': 'assigned it',
  'ui.item.delegated': 'delegated it to an agent',
  'ui.item.priority_changed': 'changed its priority',
  'ui.item.labels_set': 'set its labels',
  'ui.item.retitled': 'retitled it',
  'ui.item.description_changed': 'rewrote its description',
  'ui.item.blocked_changed': 'changed its blocked flag',
  'ui.item.project_changed': 'moved it between projects',
  'ui.item.commented': 'commented',
  'ui.item.reordered': 'reordered it',
  'ui.draft.confirmed': 'confirmed a drafted ticket',
  'ui.draft.discarded': 'discarded a drafted ticket',
  'ui.review_unit.approved': 'approved a review unit',
  'ui.review_unit.changes_requested': 'requested changes on a review unit',
  'ui.attention.resolved': 'cleared a decision',
  'ui.attention.dismissed': 'dismissed a decision',
  'ui.standup.posted': 'posted a digest',
  'mcp.session.started': 'started a session',
  'mcp.progress.updated': 'reported progress',
  'mcp.blocker.flagged': 'flagged a blocker',
  'mcp.handoff': 'handed the issue back to a human',
  'mcp.pr.linked': 'linked a PR',
  'mcp.ticket.created': 'filed the issue',
  'github.pr.opened': 'opened a PR',
  'github.pr.synchronize': 'pushed to a PR',
  'github.pr.merged': 'merged a PR',
  'github.pr.closed': 'closed a PR',
  'github.pr.review_submitted': 'submitted a review',
  'pipeline.review.completed': 'decomposed a PR into review units',
  'pipeline.draft.created': 'drafted a ticket from a Slack thread',
  'pipeline.dependency.created': 'raised a cross-team dependency',
  'pipeline.standup.generated': 'generated a standup digest',
  'pipeline.incident.triaged': 'triaged an incident',
  'seed.capability.recorded': 'recorded a capability signal',
}

/** One human-readable clause per event, with the payload's own detail appended
 * where it carries meaning (a progress note, a new state, a blocker reason). */
export function describeEvent(
  type: string,
  payload: Record<string, unknown>,
  lookup: { state?: (id: string) => string | undefined },
): string {
  const base = EVENT_PHRASE[type] ?? type
  if (type === 'ui.item.state_changed' && typeof payload.stateId === 'string') {
    const name = lookup.state?.(payload.stateId)
    if (name) return `moved it to ${name}`
  }
  if (type === 'mcp.progress.updated' && typeof payload.note === 'string') {
    return `reported progress: ${String(payload.note).slice(0, 180)}`
  }
  if (type === 'ui.item.commented' && typeof payload.body === 'string') {
    return `commented: ${String(payload.body).slice(0, 180)}`
  }
  if (type === 'mcp.handoff' && typeof payload.hypothesis === 'string') {
    return `handed the issue back to a human: ${String(payload.hypothesis).slice(0, 200)}`
  }
  if (type === 'pipeline.dependency.created' && typeof payload.title === 'string') {
    return `raised a cross-team dependency: ${payload.title}`
  }
  if (type === 'ui.item.priority_changed' && typeof payload.priority === 'number') {
    return `changed its priority to ${PRIORITY_WORD[payload.priority] ?? payload.priority}`
  }
  return base
}

/* ------------------------------------------------------------------ *
 * Assembly
 * ------------------------------------------------------------------ */

export async function assembleAskContext(
  db: Db,
  question: string,
  opts: { now?: Date } = {},
): Promise<{ context: AskContext; index: AskIndex; included: AskIncluded }> {
  const now = opts.now ?? new Date()
  const timeframe = detectTimeframe(question)

  const [teamRows, stateRows, userRows, projectRows, itemRows, linkRows, attentionRows, agentRows, capRows, unitRows, deployRows] =
    await Promise.all([
      db.execute(sql`select t.id, t.key, t.name, t.slack_channel, u.handle as lead
                     from teams t left join users u on u.id = t.lead_user_id order by t.key`),
      db.execute(sql`select id, team_id, name, category, position from workflow_states order by team_id, position`),
      db.execute(sql`select id, handle, name, is_oncall from users order by handle`),
      db.execute(sql`
        select p.id, p.name, p.description, p.status, p.target_date, u.handle as lead,
          count(w.id)::int as total,
          count(w.id) filter (where ws.category = 'completed')::int as completed,
          count(w.id) filter (where ws.category = 'canceled')::int as canceled,
          count(w.id) filter (where w.blocked)::int as blocked
        from projects p
        left join users u on u.id = p.lead_user_id
        left join work_items w on w.project_id = p.id
        left join workflow_states ws on ws.id = w.state_id
        group by p.id, u.handle order by p.name`),
      db.execute(sql`
        select w.id, w.identifier, w.title, w.description, w.type, w.priority, w.blocked, w.updated_at,
          t.key as team_key, ws.name as state, ws.category,
          u.handle as assignee, a.name as delegate, p.name as project
        from work_items w
        join teams t on t.id = w.team_id
        left join workflow_states ws on ws.id = w.state_id
        left join users u on u.id = w.assignee_user_id
        left join agents a on a.id = w.delegate_agent_id
        left join projects p on p.id = w.project_id
        order by w.identifier limit 400`),
      db.execute(sql`select work_item_id, kind, target from links`),
      db.execute(sql`
        select at.id, at.kind, at.title, at.score, at.ref, at.context, u.handle as waiting_on, at.created_at
        from attention_items at join users u on u.id = at.user_id
        where at.status = 'pending'
        order by at.score desc, at.created_at desc limit ${MAX_ATTENTION}`),
      db.execute(sql`
        select a.id, a.name, a.trust_score, a.status, a.stats, a.scopes, a.last_seen_at,
          (select count(*) from agent_sessions s where s.agent_id = a.id and s.state = 'active')::int as active_sessions,
          (select count(*) from agent_sessions s where s.agent_id = a.id)::int as total_sessions
        from agents a order by a.name`),
      db.execute(sql`select agent_id, category, signal, count(*)::int as n from capability_events group by 1, 2, 3`),
      db.execute(sql`
        select ru.name, ru.risk, ru.verdict, ru.status, ru.files, w.identifier, p.repo, p.number
        from review_units ru
        left join work_items w on w.id = ru.work_item_id
        left join prs p on p.id = ru.pr_id
        order by ru.created_at desc limit ${MAX_REVIEW_UNITS}`),
      db.execute(sql`select service, sha, title, deployed_at from deploys order by deployed_at desc limit 5`),
    ])

  // --- lookups ---
  const teams = teamRows.rows as { id: string; key: string; name: string; slack_channel: string; lead: string | null }[]
  const states = stateRows.rows as { id: string; team_id: string; name: string; category: string }[]
  const users = userRows.rows as { id: string; handle: string; name: string; is_oncall: boolean }[]
  const items = itemRows.rows as {
    id: string; identifier: string; title: string; description: string; type: string; priority: number
    blocked: boolean; updated_at: unknown; team_key: string; state: string; category: string
    assignee: string | null; delegate: string | null; project: string | null
  }[]
  const agents = agentRows.rows as {
    id: string; name: string; trust_score: string; status: string; stats: Record<string, number>
    scopes: { teams?: string[] }; last_seen_at: unknown; active_sessions: number; total_sessions: number
  }[]
  const projects = projectRows.rows as {
    id: string; name: string; description: string; status: string; target_date: string | null
    lead: string | null; total: number; completed: number; canceled: number; blocked: number
  }[]

  const stateNameById = new Map(states.map((s) => [s.id, s.name]))
  const itemById = new Map(items.map((i) => [i.id, i]))
  const itemByIdentifier = new Map(items.map((i) => [i.identifier, i]))
  const agentIdToName = new Map(agents.map((a) => [a.id, a.name]))

  const index: AskIndex = {
    byIdentifier: new Map(
      items.map((i) => [
        i.identifier,
        {
          workItemId: i.id,
          teamKey: i.team_key,
          teamId: teams.find((t) => t.key === i.team_key)?.id ?? '',
        },
      ]),
    ),
    teams: new Map(
      teams.map((t) => {
        const own = states.filter((s) => s.team_id === t.id)
        return [
          t.key,
          {
            teamId: t.id,
            states: new Map(own.map((s) => [s.name.toLowerCase(), { id: s.id, category: s.category }])),
            defaultStateId: (own.find((s) => s.category === 'triage') ?? own[0])?.id ?? null,
          },
        ]
      }),
    ),
    users: new Map(users.map((u) => [u.handle.toLowerCase(), u.id])),
    agents: new Map(agents.map((a) => [a.name.toLowerCase(), a.id])),
    attention: new Map(),
  }

  // --- focus ---
  const focus: IssueFocus = {
    identifiers: extractIdentifiers(question, items.map((i) => i.identifier)),
    teams: teams.filter((t) => mentions(question, t.key) || mentions(question, t.name)).map((t) => t.key),
    projects: projects.filter((p) => projectMentioned(question, p.name)).map((p) => p.name),
    agents: agents.filter((a) => mentions(question, a.name)).map((a) => a.name),
    people: users.filter((u) => mentions(question, u.handle) || mentions(question, u.name)).map((u) => u.handle),
  }
  // An issue named explicitly also focuses its team and project.
  for (const id of focus.identifiers) {
    const it = itemByIdentifier.get(id)
    if (!it) continue
    if (!focus.teams.includes(it.team_key)) focus.teams.push(it.team_key)
    if (it.project && !focus.projects.includes(it.project)) focus.projects.push(it.project)
  }

  // --- attention items (needed before scoring: "wants a human" is a signal) ---
  const attentionRaw = attentionRows.rows as {
    id: string; kind: string; title: string; score: string; ref: Record<string, unknown>
    context: Record<string, unknown>; waiting_on: string; created_at: unknown
  }[]
  const wantsHuman = new Set<string>()
  const attention: AskAttention[] = attentionRaw.map((a, i) => {
    const ref = `A${i + 1}`
    index.attention.set(ref, a.id)
    const aboutId = typeof a.ref?.workItemId === 'string' ? (a.ref.workItemId as string) : null
    const about = aboutId ? (itemById.get(aboutId)?.identifier ?? null) : null
    if (about) wantsHuman.add(about)
    const why =
      firstString(a.context, ['hypothesis', 'reason', 'reasoning']) ??
      (typeof a.context?.risk === 'string' ? `risk: ${a.context.risk}` : undefined)
    return {
      ref,
      kind: a.kind,
      title: a.title,
      waitingOn: a.waiting_on,
      score: Number(a.score),
      about,
      ...(why ? { why: why.slice(0, 320) } : null),
    }
  })

  // --- issue selection ---
  const scored = items
    .map((i) => ({
      item: i,
      score: scoreIssue(
        {
          identifier: i.identifier,
          teamKey: i.team_key,
          project: i.project,
          category: i.category,
          priority: i.priority,
          blocked: i.blocked,
          wantsHuman: wantsHuman.has(i.identifier),
          updatedAt: toDate(i.updated_at),
          delegate: i.delegate,
          assignee: i.assignee,
        },
        focus,
        now,
      ),
    }))
    .sort((a, b) => b.score - a.score || a.item.identifier.localeCompare(b.item.identifier))

  const selected = new Map(scored.slice(0, MAX_ISSUES).map((s) => [s.item.identifier, s.item]))

  // --- dependency links, and the issues they point at ---
  const dependencies: AskContext['dependencies'] = []
  for (const l of linkRows.rows as { work_item_id: string; kind: string; target: Record<string, unknown> }[]) {
    const from = itemById.get(l.work_item_id)
    if (!from) continue
    if (l.kind === 'pr') {
      if (selected.has(from.identifier) && typeof l.target?.number === 'number') {
        dependencies.push({ issue: from.identifier, kind: 'pr', other: `${l.target.repo}#${l.target.number}` })
      }
      continue
    }
    const targetId = typeof l.target?.workItemId === 'string' ? (l.target.workItemId as string) : null
    const to = targetId ? itemById.get(targetId) : undefined
    if (!to) continue
    if (!selected.has(from.identifier) && !selected.has(to.identifier)) continue
    dependencies.push({ issue: from.identifier, kind: l.kind, other: to.identifier, otherTitle: to.title })
    // Pull the other end in so "blocked by PLT-4" always resolves to a real row.
    if (!selected.has(to.identifier)) selected.set(to.identifier, to)
    if (!selected.has(from.identifier)) selected.set(from.identifier, from)
  }

  // --- comments, for the most relevant issues only ---
  const commentTargets = [...selected.values()]
    .sort(
      (a, b) =>
        (focus.identifiers.includes(b.identifier) ? 1 : 0) - (focus.identifiers.includes(a.identifier) ? 1 : 0) ||
        a.identifier.localeCompare(b.identifier),
    )
    .slice(0, MAX_COMMENT_ISSUES)
  const commentsByItem = new Map<string, { by: string; text: string }[]>()
  if (commentTargets.length > 0) {
    const rows = await db.execute(sql`
      select c.work_item_id, c.author_type, c.author_id, c.body, c.created_at
      from comments c
      where c.work_item_id = any(${uuidArray(commentTargets.map((c) => c.id))})
      order by c.created_at desc limit 40`)
    for (const c of rows.rows as { work_item_id: string; author_type: string; author_id: string; body: string }[]) {
      const list = commentsByItem.get(c.work_item_id) ?? []
      if (list.length >= MAX_COMMENTS_PER_ISSUE) continue
      const by =
        c.author_type === 'agent' ? (agentIdToName.get(c.author_id) ?? c.author_id) : resolveHandle(users, c.author_id)
      list.push({ by, text: c.body.slice(0, MAX_COMMENT_CHARS) })
      commentsByItem.set(c.work_item_id, list)
    }
  }

  const issues: AskIssue[] = [...selected.values()]
    .sort((a, b) => a.identifier.localeCompare(b.identifier))
    .map((i) => ({
      identifier: i.identifier,
      title: i.title,
      team: i.team_key,
      state: i.state,
      category: i.category,
      priority: PRIORITY_WORD[i.priority] ?? String(i.priority),
      assignee: i.assignee,
      delegate: i.delegate,
      project: i.project,
      blocked: i.blocked,
      ...(i.type !== 'issue' ? { type: i.type } : null),
      updated: ago(i.updated_at, now),
      ...(i.description ? { description: i.description.slice(0, MAX_DESCRIPTION_CHARS) } : null),
      ...(commentsByItem.get(i.id)?.length ? { comments: commentsByItem.get(i.id) } : null),
    }))

  // --- agents + capability rollup ---
  const capsByAgent = new Map<string, Map<string, Record<string, number>>>()
  for (const c of capRows.rows as { agent_id: string; category: string; signal: string; n: number }[]) {
    const byCategory = capsByAgent.get(c.agent_id) ?? new Map<string, Record<string, number>>()
    const bucket = byCategory.get(c.category) ?? {}
    const key = c.signal === 'override' ? 'overrides' : c.signal === 'handoff' ? 'handoffs' : c.signal
    bucket[key] = c.n
    byCategory.set(c.category, bucket)
    capsByAgent.set(c.agent_id, byCategory)
  }
  const workingOn = new Map<string, string[]>()
  for (const i of items) {
    if (!i.delegate) continue
    const list = workingOn.get(i.delegate) ?? []
    if (i.category !== 'completed' && i.category !== 'canceled') list.push(i.identifier)
    workingOn.set(i.delegate, list)
  }
  const askAgents: AskAgent[] = agents.map((a) => ({
    name: a.name,
    trust: Math.round(Number(a.trust_score)),
    status: a.status,
    lastSeen: ago(a.last_seen_at, now),
    sessions: { active: a.active_sessions, total: a.total_sessions },
    signals: {
      merged: Number(a.stats?.prs_merged ?? 0),
      reverted: Number(a.stats?.prs_reverted ?? 0),
      accepted: Number(a.stats?.reviews_accepted ?? 0),
      overrides: Number(a.stats?.overrides ?? 0),
      handoffs: Number(a.stats?.handoffs ?? 0),
    },
    capabilities: [...(capsByAgent.get(a.id) ?? new Map())].map(([category, counts]) => ({ category, ...counts })),
    scopedTeams: a.scopes?.teams ?? [],
    workingOn: workingOn.get(a.name) ?? [],
  }))

  // --- events ---
  const startOfDay = new Date(now)
  startOfDay.setHours(0, 0, 0, 0)
  const eventRows =
    timeframe === 'today'
      ? await db.execute(sql`
          select type, actor_type, actor_id, payload, created_at from events
          where created_at >= ${startOfDay.toISOString()} and type <> 'seed.capability.recorded'
          order by seq desc limit ${MAX_EVENTS_TODAY}`)
      : await db.execute(sql`
          select type, actor_type, actor_id, payload, created_at from events
          where type <> 'seed.capability.recorded'
          order by seq desc limit ${MAX_EVENTS_RECENT}`)

  const events: AskContext['events'] = (
    eventRows.rows as { type: string; actor_type: string; actor_id: string | null; payload: Record<string, unknown>; created_at: unknown }[]
  ).map((e) => {
    const aboutId =
      (typeof e.payload?.workItemId === 'string' && e.payload.workItemId) ||
      (typeof e.payload?.id === 'string' && itemById.has(e.payload.id) ? (e.payload.id as string) : null)
    return {
      at: ago(e.created_at, now),
      actor:
        e.actor_type === 'agent'
          ? (agentIdToName.get(e.actor_id ?? '') ?? e.actor_id ?? 'agent')
          : e.actor_type === 'system'
            ? 'relay'
            : resolveHandle(users, e.actor_id ?? ''),
      actorType: e.actor_type,
      what: describeEvent(e.type, e.payload ?? {}, { state: (id) => stateNameById.get(id) }),
      about: aboutId ? (itemById.get(aboutId)?.identifier ?? null) : null,
    }
  })

  const reviewUnits = (
    unitRows.rows as { name: string; risk: string; verdict: string; status: string; files: { path: string }[]; identifier: string | null; repo: string | null; number: number | null }[]
  ).map((u) => ({
    issue: u.identifier,
    pr: u.repo && u.number ? `${u.repo}#${u.number}` : null,
    name: u.name,
    risk: u.risk,
    verdict: u.verdict,
    status: u.status,
    files: (u.files ?? []).map((f) => f.path),
  }))

  const notes: string[] = []
  if (issues.length < items.length) {
    notes.push(
      `${issues.length} of ${items.length} issues included — selected by relevance to the question, not truncated arbitrarily.`,
    )
  }
  notes.push(
    timeframe === 'today'
      ? `Events cover today only (since ${startOfDay.toISOString().slice(0, 10)} 00:00 local), newest first, capped at ${MAX_EVENTS_TODAY}.`
      : `Events are the ${events.length} most recent, newest first — not the full log.`,
  )
  notes.push('Attention items are ranked by risk x staleness x blast radius. Scores currently read 0 because the ranking function is not yet wired into the reducers that insert them.')
  notes.push('Relay has no CODEOWNERS, git-blame or calendar ingestion. Ownership and review suggestions can only be inferred from this graph.')

  const context: AskContext = {
    asOf: now.toISOString(),
    today: now.toISOString().slice(0, 10),
    question,
    focus: { ...focus, timeframe },
    workspace: {
      teams: teams.map((t) => ({ key: t.key, name: t.name, lead: t.lead, channel: t.slack_channel })),
      people: users.map((u) => ({ handle: u.handle, name: u.name, oncall: u.is_oncall })),
      workflowStates: Object.fromEntries(
        teams.map((t) => [t.key, states.filter((s) => s.team_id === t.id).map((s) => s.name)]),
      ),
    },
    projects: projects.map((p) => ({
      name: p.name,
      status: p.status,
      target: p.target_date,
      lead: p.lead,
      issues: { total: p.total, completed: p.completed, canceled: p.canceled, blocked: p.blocked },
    })),
    issues,
    dependencies,
    attention,
    agents: askAgents,
    reviewUnits,
    recentDeploys: (deployRows.rows as { service: string; sha: string; title: string; deployed_at: unknown }[]).map((d) => ({
      service: d.service,
      sha: d.sha,
      title: d.title,
      at: ago(d.deployed_at, now),
    })),
    events,
    notes,
  }

  const included: AskIncluded = {
    issues: issues.length,
    issuesTotal: items.length,
    attention: attention.length,
    agents: askAgents.length,
    projects: projects.length,
    events: events.length,
    reviewUnits: reviewUnits.length,
    dependencies: dependencies.length,
    chars: JSON.stringify(context).length,
    timeframe,
  }

  return { context, index, included }
}

/** A project is "mentioned" if its name matches, or if every significant word
 * in its name appears in the question ("the payments launch" → Payments Launch). */
function projectMentioned(question: string, name: string): boolean {
  if (mentions(question, name)) return true
  const words = name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 3)
  return words.length > 0 && words.every((w) => mentions(question, w))
}

function resolveHandle(users: { id: string; handle: string }[], actorId: string): string {
  return users.find((u) => u.id === actorId)?.handle ?? actorId
}

function firstString(obj: Record<string, unknown> | null | undefined, keys: string[]): string | undefined {
  if (!obj) return undefined
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === 'string' && v.trim()) return v
  }
  return undefined
}

/** Same `ARRAY[...]::uuid[]` workaround as routes/api.ts — a bare JS array bound
 * as a drizzle template parameter produces "malformed array literal" here. */
function uuidArray(ids: string[]) {
  if (ids.length === 0) return sql.raw(`ARRAY[]::uuid[]`)
  return sql.raw(`ARRAY[${ids.map((id) => `'${id.replace(/'/g, "''")}'`).join(',')}]::uuid[]`)
}
