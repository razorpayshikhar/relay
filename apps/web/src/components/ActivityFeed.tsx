import { Markdown } from './Markdown'
import { parseTimestamp, resolveActorName, timeAgo } from '../lib/bootstrap'
import type { IssueDetailResponse } from '../lib/useIssueDetail'
import type { useBootstrap } from '../lib/bootstrap'

type Boot = ReturnType<typeof useBootstrap>['data']

/**
 * Provenance — "every write, derived from events".
 *
 * Each line is elapsed · actor · what was written, on a hairline: the
 * mockup's `trail` grid. Event kinds read as dotted verbs
 * (`handoff.raised · out of repo scope`) because that is literally what the
 * event log holds, and the design's honesty about derivation is the point.
 * Delegate-authored lines carry the indigo edge.
 */

const ACTIVITY_LABEL: Record<string, (body: any) => string> = {
  created: () => 'item.created',
  state_changed: () => 'state.changed',
  assigned: (b) => (b.assigneeUserId ? 'assignee.set' : 'assignee.cleared'),
  delegated: (b) => (b.agentId ? 'delegate.set' : 'delegate.cleared'),
  priority_changed: () => 'priority.changed',
  labeled: () => 'labels.updated',
  retitled: (b) => `title.changed · "${b.title}"`,
  description_changed: () => 'description.edited',
  blocked: () => 'blocked.raised',
  unblocked: () => 'blocked.cleared',
  project_changed: (b) => (b.projectId ? 'project.set' : 'project.cleared'),
  commented: () => 'comment.added',
  pr_opened: (b) => `pr.opened · ${b.repo}#${b.number}`,
  pr_merged: () => 'pr.merged',
  // Where the write actually went. `mode` is recorded on the event, so a
  // simulated review stays labelled as one forever — never dressed up as a
  // review that landed on the pull request.
  review_submitted: (b) =>
    `review.${b.verdict === 'request_changes' ? 'changes_requested' : 'approved'} · ${b.unitName} · ${
      b.mode === 'real' ? `submitted on ${b.repo}#${b.number}` : 'recorded in the simulator — not sent to GitHub'
    }`,
  analysis_posted: (b) =>
    `analysis.posted · ${
      b.mode === 'real' ? `on ${b.repo}#${b.number}` : 'in the simulator — not sent to GitHub'
    }`,
  merge_submitted: (b) => `pr.merge_requested · ${b.repo}#${b.number} · ${b.method}`,
  review_unit: (b) =>
    `review_unit.decomposed → ${b.name} · ${b.verdict}${b.driftWarnings?.length ? ` · drift: ${b.driftWarnings.join('; ')}` : ''}`,
  pipeline_failed: (b) => `pipeline.failed · ${b.kind} · ${b.reason}`,
  progress: (b) => `progress.posted · ${b.note}${b.pct != null ? ` · ${b.pct}%` : ''}`,
  agent_run: (b) => {
    if (b.stage === 'spawned') return `run.spawned · ${b.branch} · ${b.autonomy}`
    if (b.stage === 'committed')
      return `run.committed · ${b.sha}${b.held ? ' · held (no push)' : ''} · ${(b.files ?? []).join(', ')}`
    if (b.stage === 'pr_opened') return `run.pr_opened · ${b.repo}#${b.number}`
    if (b.stage === 'failed') return `run.failed · ${b.reason}`
    return `run.${b.stage}`
  },
  blocked_by_dependency: () => 'dependency.raised',
  handoff: (b) =>
    `handoff.raised${b.hypothesis ? ` · ${b.hypothesis}` : ''}${b.attempted?.length ? ` · tried ${b.attempted.join(', ')}` : ''}`,
}

function describeActivity(kind: string, body: any): string {
  const fn = ACTIVITY_LABEL[kind]
  if (fn) {
    try {
      return fn(body ?? {})
    } catch {
      /* fall through to the raw kind */
    }
  }
  return kind.replace(/_/g, '.')
}

export function ActivityFeed({ detail, boot }: { detail: IssueDetailResponse; boot: Boot }) {
  const { activities, comments } = detail
  const agentByIdOrName = (v: string | null) => (v ? boot.agents.find((a) => a.id === v || a.name === v) : undefined)

  type FeedEntry = { ts: string; node: React.ReactNode }
  const feed: FeedEntry[] = [
    ...activities.map((a) => {
      const agent = a.actor_type === 'agent' ? agentByIdOrName(a.actor_id) : undefined
      const isDelegate = a.actor_type === 'agent'
      return {
        ts: a.created_at,
        node: (
          <div key={`a-${a.id}`} className={`trail-row${isDelegate ? ' by-delegate' : ''}`}>
            <span className="ago" title={parseTimestamp(a.created_at).toLocaleString()}>
              {timeAgo(a.created_at)}
            </span>
            <span className="actor" style={isDelegate ? { color: 'var(--accent)' } : undefined}>
              {agent?.display_name ?? resolveActorName(a.actor_type, a.actor_id, boot)}
            </span>
            <span className="what">{describeActivity(a.kind, a.body)}</span>
          </div>
        ),
      }
    }),
    ...comments.map((c) => {
      const agent = c.author_type === 'agent' ? agentByIdOrName(c.author_id) : undefined
      const isDelegate = c.author_type === 'agent'
      return {
        ts: c.created_at,
        node: (
          <div key={`c-${c.id}`} className={`trail-row${isDelegate ? ' by-delegate' : ''}`}>
            <span className="ago" title={parseTimestamp(c.created_at).toLocaleString()}>
              {timeAgo(c.created_at)}
            </span>
            <span className="actor" style={isDelegate ? { color: 'var(--accent)' } : undefined}>
              {agent?.display_name ?? resolveActorName(c.author_type, c.author_id, boot)}
            </span>
            <span className="what">
              <Markdown text={c.body} style={{ fontSize: 13, color: 'var(--ink-2)' }} />
            </span>
          </div>
        ),
      }
    }),
  ].sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime())

  if (feed.length === 0) {
    return <div style={{ fontSize: 12.5, color: 'var(--ink-faint)', padding: '10px 0' }}>Nothing written to this thread yet.</div>
  }
  return <div>{feed.map((f) => f.node)}</div>
}
