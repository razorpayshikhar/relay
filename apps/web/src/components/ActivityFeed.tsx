import { AgentChip } from './Avatar'
import { Markdown } from './Markdown'
import { parseTimestamp, resolveActorName } from '../lib/bootstrap'
import type { IssueDetailResponse } from '../lib/useIssueDetail'
import type { useBootstrap } from '../lib/bootstrap'

type Boot = ReturnType<typeof useBootstrap>['data']

function fmtTime(iso: string): string {
  return parseTimestamp(iso).toLocaleString()
}

const ACTIVITY_LABEL: Record<string, (body: any) => string> = {
  created: () => 'created the issue',
  state_changed: () => 'changed status',
  assigned: (b) => (b.assigneeUserId ? 'assigned this issue' : 'unassigned this issue'),
  delegated: (b) => (b.agentId ? 'delegated this to an agent' : 'removed the delegate'),
  priority_changed: () => 'changed priority',
  labeled: () => 'updated labels',
  retitled: (b) => `renamed to "${b.title}"`,
  description_changed: () => 'edited the description',
  blocked: () => 'marked this blocked',
  unblocked: () => 'cleared the blocked flag',
  project_changed: (b) => (b.projectId ? 'added this to a project' : 'removed this from its project'),
  commented: () => 'commented',
  pr_opened: (b) => `opened PR ${b.repo}#${b.number}`,
  pr_merged: () => 'PR merged',
  review_unit: (b) => `review unit "${b.name}" → ${b.verdict}${b.driftWarnings?.length ? ` — drift: ${b.driftWarnings.join('; ')}` : ''}`,
  pipeline_failed: (b) => `pipeline failed (${b.kind}): ${b.reason}`,
  progress: (b) => `${b.note}${b.pct != null ? ` (${b.pct}%)` : ''}`,
  blocked_by_dependency: () => 'blocked by a new dependency',
  handoff: (b) => `handed off — attempted: ${(b.attempted ?? []).join(', ') || '—'}; hypothesis: ${b.hypothesis ?? '—'}`,
}

function describeActivity(kind: string, body: any): string {
  const fn = ACTIVITY_LABEL[kind]
  if (fn) {
    try {
      return fn(body ?? {})
    } catch {
      /* fall through */
    }
  }
  return kind.replace(/_/g, ' ')
}

export function ActivityFeed({ detail, boot }: { detail: IssueDetailResponse; boot: Boot }) {
  const { activities, comments } = detail
  const agentByIdOrName = (v: string | null) => (v ? boot.agents.find((a) => a.id === v || a.name === v) : undefined)

  type FeedEntry = { ts: string; node: React.ReactNode }
  const feed: FeedEntry[] = [
    ...activities.map((a) => {
      const isAgentNarration = a.actor_type === 'agent' && (a.kind === 'progress' || a.kind === 'handoff' || a.kind === 'blocked')
      const agent = a.actor_type === 'agent' ? agentByIdOrName(a.actor_id) : undefined
      return {
        ts: a.created_at,
        node: (
          <div
            key={`a-${a.id}`}
            style={{
              display: 'flex',
              gap: 8,
              padding: '6px 0',
              fontSize: 12,
              color: 'var(--text-muted)',
              borderLeft: isAgentNarration ? '2px solid var(--agent)' : 'none',
              paddingLeft: isAgentNarration ? 8 : 0,
            }}
          >
            <span style={{ flexShrink: 0 }}>{a.actor_type === 'agent' ? '🤖' : a.actor_type === 'system' ? '⚙️' : '👤'}</span>
            <span>
              <strong style={{ color: 'var(--text-secondary)' }}>{agent?.display_name ?? resolveActorName(a.actor_type, a.actor_id, boot)}</strong>{' '}
              {describeActivity(a.kind, a.body)}
              {typeof a.body?.pct === 'number' && (
                <span className="pill" style={{ marginLeft: 6, background: 'var(--agent)', color: '#fff' }}>
                  {a.body.pct}%
                </span>
              )}
            </span>
            <span style={{ marginLeft: 'auto', color: 'var(--text-faint)', flexShrink: 0 }}>{fmtTime(a.created_at)}</span>
          </div>
        ),
      }
    }),
    ...comments.map((c) => {
      const agent = c.author_type === 'agent' ? agentByIdOrName(c.author_id) : undefined
      return {
        ts: c.created_at,
        node: (
          <div key={`c-${c.id}`} className="card" style={{ marginBottom: 8, marginTop: 4 }}>
            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4, display: 'flex', alignItems: 'center', gap: 6 }}>
              {agent ? (
                <AgentChip agent={agent} size={14} />
              ) : (
                <>
                  {c.author_type === 'agent' ? '🤖' : '👤'} {resolveActorName(c.author_type, c.author_id, boot)}
                </>
              )}
              <span className="ts">· {fmtTime(c.created_at)}</span>
            </div>
            <Markdown text={c.body} style={{ fontSize: 13 }} />
          </div>
        ),
      }
    }),
  ].sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime())

  return (
    <div>
      {feed.length === 0 && <div style={{ color: 'var(--text-faint)', fontSize: 12 }}>No activity yet.</div>}
      {feed.map((f) => f.node)}
    </div>
  )
}
