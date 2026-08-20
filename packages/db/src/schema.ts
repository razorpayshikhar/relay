import { sql } from 'drizzle-orm'
import {
  pgTable,
  pgEnum,
  uuid,
  text,
  timestamp,
  jsonb,
  boolean,
  integer,
  smallint,
  doublePrecision,
  numeric,
  bigserial,
  date,
  uniqueIndex,
  index,
} from 'drizzle-orm/pg-core'

export const sourceEnum = pgEnum('source', ['github', 'slack', 'mcp', 'ui', 'cron', 'alert', 'system'])
export const actorTypeEnum = pgEnum('actor_type', ['human', 'agent', 'system'])
export const viaEnum = pgEnum('via', ['live', 'replay'])
export const workflowCategoryEnum = pgEnum('workflow_category', [
  'triage',
  'backlog',
  'unstarted',
  'started',
  'completed',
  'canceled',
])
export const projectStatusEnum = pgEnum('project_status', [
  'backlog',
  'planned',
  'in_progress',
  'paused',
  'completed',
  'canceled',
])
export const workItemTypeEnum = pgEnum('work_item_type', ['issue', 'incident', 'dependency'])
export const linkKindEnum = pgEnum('link_kind', [
  'pr',
  'slack_thread',
  'blocks',
  'blocked_by',
  'related',
  'duplicate_of',
])
export const prStateEnum = pgEnum('pr_state', ['open', 'merged', 'closed'])
export const riskEnum = pgEnum('risk', ['low', 'medium', 'high'])
export const verdictEnum = pgEnum('verdict', ['auto_cleared', 'agent_review', 'needs_human'])
export const reviewUnitStatusEnum = pgEnum('review_unit_status', [
  'pending',
  'approved',
  'changes_requested',
  'cleared',
])
export const draftStatusEnum = pgEnum('draft_status', ['pending', 'confirmed', 'discarded', 'linked'])
export const agentStatusEnum = pgEnum('agent_status', ['active', 'disabled'])
export const sessionStateEnum = pgEnum('session_state', ['active', 'blocked', 'handed_off', 'completed'])
export const capabilitySignalEnum = pgEnum('capability_signal', [
  'merged',
  'reverted',
  'accepted',
  'override',
  'handoff',
])
export const attentionKindEnum = pgEnum('attention_kind', [
  'review_unit',
  'draft_confirm',
  'agent_blocker',
  'handoff',
  'dependency_request',
  'incident_triage',
])
export const attentionStatusEnum = pgEnum('attention_status', ['pending', 'resolved', 'dismissed'])
export const simKindEnum = pgEnum('sim_kind', ['slack_channel', 'github_pr'])

export const events = pgTable(
  'events',
  {
    id: uuid('id').primaryKey(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    source: sourceEnum('source').notNull(),
    type: text('type').notNull(),
    actorType: actorTypeEnum('actor_type').notNull(),
    actorId: text('actor_id'),
    payload: jsonb('payload').notNull(),
    touched: jsonb('touched').$type<{ kind: string; id: string }[]>().default([]),
    dedupeKey: text('dedupe_key'),
    via: viaEnum('via').notNull().default('live'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    seqUq: uniqueIndex('events_seq_uq').on(t.seq),
    dedupeUq: uniqueIndex('events_dedupe_key_uq').on(t.dedupeKey),
    typeSeqIdx: index('events_type_seq_idx').on(t.type, t.seq),
  }),
)

export const users = pgTable('users', {
  id: uuid('id').primaryKey(),
  handle: text('handle').notNull(),
  name: text('name').notNull(),
  avatarColor: text('avatar_color').notNull(),
  teamId: uuid('team_id'),
  isOncall: boolean('is_oncall').notNull().default(false),
}, (t) => ({ handleUq: uniqueIndex('users_handle_uq').on(t.handle) }))

export const teams = pgTable('teams', {
  id: uuid('id').primaryKey(),
  key: text('key').notNull(),
  name: text('name').notNull(),
  color: text('color').notNull(),
  icon: text('icon').notNull().default(''),
  slackChannel: text('slack_channel').notNull(),
  leadUserId: uuid('lead_user_id'),
  nextIssueNumber: integer('next_issue_number').notNull().default(1),
}, (t) => ({ keyUq: uniqueIndex('teams_key_uq').on(t.key) }))

export const workflowStates = pgTable('workflow_states', {
  id: uuid('id').primaryKey(),
  teamId: uuid('team_id').notNull(),
  name: text('name').notNull(),
  category: workflowCategoryEnum('category').notNull(),
  color: text('color').notNull(),
  position: integer('position').notNull(),
})

export const projects = pgTable('projects', {
  id: uuid('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  leadUserId: uuid('lead_user_id'),
  status: projectStatusEnum('status').notNull().default('backlog'),
  targetDate: date('target_date'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const labels = pgTable('labels', {
  id: uuid('id').primaryKey(),
  name: text('name').notNull(),
  color: text('color').notNull(),
  teamId: uuid('team_id'),
})

export const workItems = pgTable(
  'work_items',
  {
    id: uuid('id').primaryKey(),
    teamId: uuid('team_id').notNull(),
    number: integer('number').notNull(),
    identifier: text('identifier').notNull(),
    type: workItemTypeEnum('type').notNull().default('issue'),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    stateId: uuid('state_id').notNull(),
    priority: smallint('priority').notNull().default(0),
    assigneeUserId: uuid('assignee_user_id'),
    delegateAgentId: uuid('delegate_agent_id'),
    projectId: uuid('project_id'),
    parentId: uuid('parent_id'),
    estimate: smallint('estimate'),
    dueDate: date('due_date'),
    createdByType: actorTypeEnum('created_by_type').notNull(),
    createdById: text('created_by_id').notNull(),
    source: jsonb('source'),
    sortOrder: doublePrecision('sort_order').notNull().default(0),
    blocked: boolean('blocked').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    canceledAt: timestamp('canceled_at', { withTimezone: true }),
  },
  (t) => ({
    identifierUq: uniqueIndex('work_items_identifier_uq').on(t.identifier),
    teamStateIdx: index('work_items_team_state_idx').on(t.teamId, t.stateId),
  }),
)

export const workItemLabels = pgTable('work_item_labels', {
  workItemId: uuid('work_item_id').notNull(),
  labelId: uuid('label_id').notNull(),
})

export const links = pgTable('links', {
  id: uuid('id').primaryKey(),
  workItemId: uuid('work_item_id').notNull(),
  kind: linkKindEnum('kind').notNull(),
  target: jsonb('target').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const prs = pgTable(
  'prs',
  {
    id: uuid('id').primaryKey(),
    repo: text('repo').notNull(),
    number: integer('number').notNull(),
    title: text('title').notNull(),
    authorType: actorTypeEnum('author_type').notNull(),
    authorId: text('author_id').notNull(),
    headBranch: text('head_branch').notNull(),
    baseBranch: text('base_branch').notNull(),
    state: prStateEnum('state').notNull().default('open'),
    additions: integer('additions').notNull().default(0),
    deletions: integer('deletions').notNull().default(0),
    files: jsonb('files').notNull().default([]),
    url: text('url').notNull(),
    body: text('body').notNull().default(''),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull(),
    mergedAt: timestamp('merged_at', { withTimezone: true }),
  },
  (t) => ({ repoNumberUq: uniqueIndex('prs_repo_number_uq').on(t.repo, t.number) }),
)

export const reviewUnits = pgTable('review_units', {
  id: uuid('id').primaryKey(),
  prId: uuid('pr_id').notNull(),
  workItemId: uuid('work_item_id'),
  name: text('name').notNull(),
  files: jsonb('files').notNull().default([]),
  risk: riskEnum('risk').notNull(),
  verdict: verdictEnum('verdict').notNull(),
  reasoning: text('reasoning').notNull().default(''),
  findings: jsonb('findings'),
  reviewerUserId: uuid('reviewer_user_id'),
  status: reviewUnitStatusEnum('status').notNull().default('pending'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const drafts = pgTable('drafts', {
  id: uuid('id').primaryKey(),
  slackChannel: text('slack_channel').notNull(),
  slackThreadTs: text('slack_thread_ts').notNull(),
  proposed: jsonb('proposed').notNull(),
  similarItemId: uuid('similar_item_id'),
  similarity: numeric('similarity'),
  clarifications: jsonb('clarifications'),
  status: draftStatusEnum('status').notNull().default('pending'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const agents = pgTable(
  'agents',
  {
    id: uuid('id').primaryKey(),
    name: text('name').notNull(),
    displayName: text('display_name').notNull(),
    apiKeyHash: text('api_key_hash').notNull(),
    avatarColor: text('avatar_color').notNull(),
    scopes: jsonb('scopes').notNull().default({ teams: [], repos: [], tools: [] }),
    trustScore: numeric('trust_score').notNull().default('50'),
    stats: jsonb('stats')
      .notNull()
      .default({ prs_merged: 0, prs_reverted: 0, reviews_accepted: 0, handoffs: 0, overrides: 0 }),
    status: agentStatusEnum('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  },
  (t) => ({ nameUq: uniqueIndex('agents_name_uq').on(t.name) }),
)

export const agentSessions = pgTable('agent_sessions', {
  id: uuid('id').primaryKey(),
  agentId: uuid('agent_id').notNull(),
  workItemId: uuid('work_item_id').notNull(),
  state: sessionStateEnum('state').notNull().default('active'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  lastActivityAt: timestamp('last_activity_at', { withTimezone: true }).notNull(),
  endedAt: timestamp('ended_at', { withTimezone: true }),
})

export const agentRunStatusEnum = pgEnum('agent_run_status', [
  'running',
  'committed',
  'pushed',
  'pr_opened',
  'failed',
])

/**
 * One autonomous coding-agent run: Relay spawned a real headless session, it
 * worked in the sandbox checkout, and Relay committed / pushed / opened the PR
 * on its behalf.
 *
 * Purely derived — every column is written by the `agent.run.*` reducer
 * (packages/core/src/reducers/agent-run.ts) from the event log, never by a route
 * or an adapter. `oneLivePerItem` is the concurrency guard: a partial unique
 * index means "two live runs on the same issue" fails inside the reducer's
 * transaction, so the `spawned` append rolls back instead of racing.
 */
export const agentRuns = pgTable(
  'agent_runs',
  {
    id: uuid('id').primaryKey(),
    workItemId: uuid('work_item_id').notNull(),
    agentId: uuid('agent_id').notNull(),
    status: agentRunStatusEnum('status').notNull().default('running'),
    /** Last stage reached — mirrors the `agent.run.<stage>` event type. */
    stage: text('stage').notNull().default('spawned'),
    /** 'simulated' | 'local' | 'pr' — see agent-run/guards.ts. */
    autonomy: text('autonomy').notNull(),
    /** 'sim' | 'real' — which GitHub adapter was behind the run. */
    mode: text('mode').notNull(),
    repo: text('repo').notNull(),
    branch: text('branch').notNull(),
    baseBranch: text('base_branch').notNull().default('main'),
    cwd: text('cwd').notNull().default(''),
    /** True when the autonomy gate stopped the run at a local commit. */
    held: boolean('held').notNull().default(false),
    commitSha: text('commit_sha'),
    /** Files committed, or (when held) the files that would have been pushed. */
    files: jsonb('files').notNull().default([]),
    skipped: jsonb('skipped').notNull().default([]),
    prNumber: integer('pr_number'),
    prUrl: text('pr_url'),
    /** Append-only narration: [{ at, kind, note, pct }]. */
    progress: jsonb('progress').notNull().default([]),
    summary: text('summary'),
    /** Failure reason, verbatim, including 'cancelled' and timeout text. */
    reason: text('reason'),
    costUsd: numeric('cost_usd'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => ({
    workItemIdx: index('agent_runs_work_item_idx').on(t.workItemId, t.startedAt),
    oneLivePerItem: uniqueIndex('agent_runs_one_live_per_item')
      .on(t.workItemId)
      .where(sql`status = 'running'`),
  }),
)

export const capabilityEvents = pgTable('capability_events', {
  id: uuid('id').primaryKey(),
  agentId: uuid('agent_id').notNull(),
  category: text('category').notNull(),
  signal: capabilitySignalEnum('signal').notNull(),
  workItemId: uuid('work_item_id'),
  reviewUnitId: uuid('review_unit_id'),
  notes: text('notes'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const activities = pgTable(
  'activities',
  {
    id: uuid('id').primaryKey(),
    workItemId: uuid('work_item_id').notNull(),
    eventId: uuid('event_id').notNull(),
    kind: text('kind').notNull(),
    actorType: actorTypeEnum('actor_type').notNull(),
    actorId: text('actor_id'),
    body: jsonb('body').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ workItemCreatedIdx: index('activities_work_item_created_idx').on(t.workItemId, t.createdAt) }),
)

export const comments = pgTable('comments', {
  id: uuid('id').primaryKey(),
  workItemId: uuid('work_item_id').notNull(),
  authorType: actorTypeEnum('author_type').notNull(),
  authorId: text('author_id').notNull(),
  body: text('body').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const attentionItems = pgTable(
  'attention_items',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id').notNull(),
    kind: attentionKindEnum('kind').notNull(),
    ref: jsonb('ref').notNull(),
    title: text('title').notNull(),
    context: jsonb('context').notNull().default({}),
    score: numeric('score').notNull().default('0'),
    scoreComponents: jsonb('score_components').notNull().default({}),
    status: attentionStatusEnum('status').notNull().default('pending'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (t) => ({ userStatusIdx: index('attention_items_user_status_idx').on(t.userId, t.status) }),
)

export const standups = pgTable('standups', {
  id: uuid('id').primaryKey(),
  teamId: uuid('team_id').notNull(),
  date: date('date').notNull(),
  body: text('body').notNull(),
  postedToSlack: boolean('posted_to_slack').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const deploys = pgTable('deploys', {
  id: uuid('id').primaryKey(),
  service: text('service').notNull(),
  sha: text('sha').notNull(),
  title: text('title').notNull(),
  deployedAt: timestamp('deployed_at', { withTimezone: true }).notNull(),
  prRef: jsonb('pr_ref'),
})

export const simState = pgTable(
  'sim_state',
  {
    id: uuid('id').primaryKey(),
    kind: simKindEnum('kind').notNull(),
    key: text('key').notNull(),
    state: jsonb('state').notNull().default({}),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ kindKeyUq: uniqueIndex('sim_state_kind_key_uq').on(t.kind, t.key) }),
)
