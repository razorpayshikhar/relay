import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../lib/api'
import { useBootstrap, PRIORITY_LABELS, initials, parseTimestamp } from '../lib/bootstrap'
import { Link } from '../lib/router'

interface DetailResponse {
  item: any
  links: any[]
  activities: any[]
  comments: any[]
  reviewUnits: any[]
}

function fmtTime(iso: string): string {
  return parseTimestamp(iso).toLocaleString()
}

function activityLine(a: any): string {
  const body = a.body ?? {}
  switch (a.kind) {
    case 'delegated':
      return `delegated to agent`
    case 'blocked':
      return `blocked: ${body.reason ?? ''}`
    case 'handoff':
      return `handoff — attempted: ${(body.attempted ?? []).join(', ')}; ruled out: ${(body.ruledOut ?? []).join(', ')}`
    default:
      return `${a.kind} ${Object.keys(body).length ? JSON.stringify(body) : ''}`.trim()
  }
}

export function IssueDetail({ identifier }: { identifier: string }) {
  const { data: boot } = useBootstrap()
  const [detail, setDetail] = useState<DetailResponse | null>(null)
  const [commentText, setCommentText] = useState('')
  const [posting, setPosting] = useState(false)

  const load = () => {
    apiGet<DetailResponse>(`/api/items/${identifier}`).then(setDetail)
  }

  useEffect(() => {
    load()
    const t = setInterval(load, 3000)
    return () => clearInterval(t)
  }, [identifier])

  if (!detail) return <div style={{ padding: 24, color: 'var(--text-muted)' }}>Loading…</div>

  const { item, activities, comments, reviewUnits, links } = detail
  const state = boot.states.find((s) => s.id === item.state_id)
  const assignee = item.assignee_user_id ? boot.users.find((u) => u.id === item.assignee_user_id) : undefined
  const delegate = item.delegate_agent_id ? boot.agents.find((a) => a.id === item.delegate_agent_id) : undefined

  const feed = [
    ...activities.map((a) => ({ ts: a.created_at, node: (
      <div key={`a-${a.id}`} className="feed-line" style={{ fontFamily: 'inherit' }}>
        <span className="src">[{a.actor_type === 'agent' ? a.actor_id ?? 'agent' : a.actor_id ?? 'system'}]</span>{' '}
        {activityLine(a)}
        <span className="ts" style={{ marginLeft: 8 }}>{fmtTime(a.created_at)}</span>
      </div>
    ) })),
    ...comments.map((c) => ({ ts: c.created_at, node: (
      <div key={`c-${c.id}`} className="card" style={{ marginBottom: 8 }}>
        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>
          {c.author_id} <span className="ts">· {fmtTime(c.created_at)}</span>
        </div>
        <div style={{ fontSize: 13 }}>{c.body}</div>
      </div>
    ) })),
  ].sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime())

  return (
    <div style={{ padding: 16, maxWidth: 760 }}>
      <Link to="/" style={{ fontSize: 12, color: 'var(--text-muted)' }}>← Back to issues</Link>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 12 }}>
        <span className="identifier">{item.identifier}</span>
        <span className="pill" style={{ background: state?.color ? `${state.color}22` : undefined }}>{state?.name ?? item.state_id}</span>
        <span className="pill">{PRIORITY_LABELS[item.priority] ?? '—'}</span>
        {item.blocked && <span className="pill" style={{ color: 'var(--red)' }}>blocked</span>}
      </div>
      <h1 style={{ fontSize: 20, margin: '10px 0', color: 'var(--text-primary)' }}>{item.title}</h1>
      <p style={{ color: 'var(--text-secondary)', fontSize: 13, whiteSpace: 'pre-wrap' }}>{item.description || 'No description.'}</p>

      <div style={{ display: 'flex', gap: 16, margin: '12px 0', fontSize: 12, color: 'var(--text-muted)' }}>
        <span>
          Assignee:{' '}
          {delegate ? (
            <span className="avatar agent" style={{ background: delegate.avatar_color, display: 'inline-flex' }}>{initials(delegate.display_name)}</span>
          ) : assignee ? (
            <span className="avatar" style={{ background: assignee.avatar_color, display: 'inline-flex' }}>{initials(assignee.name)}</span>
          ) : (
            'Unassigned'
          )}
        </span>
      </div>

      {links.length > 0 && (
        <div style={{ marginBottom: 12 }}>
          <div className="group-header" style={{ padding: '0 0 6px' }}>Links</div>
          {links.map((l) => (
            <div key={l.id} className="pill" style={{ marginRight: 6, marginBottom: 6 }}>{l.kind}: {JSON.stringify(l.target)}</div>
          ))}
        </div>
      )}

      {reviewUnits.length > 0 && (
        <div style={{ marginBottom: 16 }}>
          <div className="group-header" style={{ padding: '0 0 6px' }}>Review units</div>
          {reviewUnits.map((ru) => (
            <div key={ru.id} className="card" style={{ marginBottom: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 }}>
                <strong>{ru.name}</strong>
                <span>
                  <span className="pill">{ru.risk}</span>{' '}
                  <span className="pill" style={{ color: ru.verdict === 'needs_human' ? 'var(--orange)' : 'var(--green)' }}>{ru.verdict}</span>{' '}
                  <span className="pill">{ru.status}</span>
                </span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>{ru.reasoning}</div>
            </div>
          ))}
        </div>
      )}

      <div className="group-header" style={{ padding: '0 0 6px' }}>Activity</div>
      <div style={{ marginBottom: 16 }}>
        {feed.length === 0 && <div style={{ color: 'var(--text-faint)', fontSize: 12 }}>No activity yet.</div>}
        {feed.map((f) => f.node)}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (!commentText.trim()) return
          setPosting(true)
          apiPost(`/api/items/${item.id}/comments`, { body: commentText })
            .then(() => {
              setCommentText('')
              load()
            })
            .finally(() => setPosting(false))
        }}
      >
        <textarea
          className="textarea input"
          rows={2}
          placeholder="Leave a comment…"
          value={commentText}
          onChange={(e) => setCommentText(e.target.value)}
        />
        <div style={{ marginTop: 8 }}>
          <button className="btn btn-primary" disabled={posting || !commentText.trim()}>
            Comment
          </button>
        </div>
      </form>
    </div>
  )
}
