import { useEffect, useState } from 'react'
import { apiGet } from '../lib/api'
import { useBootstrap, CATEGORY_ORDER } from '../lib/bootstrap'
import { useLiveRefresh } from '../lib/ws'
import { Link } from '../lib/router'
import { StateIcon } from '../components/icons'
import { AgentDiamond } from '../components/Avatar'
import { EmptyState, ListSkeleton } from '../components/primitives'
import type { WorkItem } from '../lib/types'

interface ProjectDetailResponse {
  project: { id: string; name: string; description: string; status: string; target_date: string | null; lead_user_id: string | null }
  items: WorkItem[]
  links: { id: string; work_item_id: string; kind: 'blocks' | 'blocked_by'; target: { workItemId: string } }[]
  relatedItems: { id: string; identifier: string; title: string; state_id: string; team_id: string }[]
  agentSessions: { id: string; agent_id: string; work_item_id: string; agent_name: string; agent_display_name: string; state: string }[]
}

export function ProjectDetail({ id }: { id: string }) {
  const { data: boot } = useBootstrap()
  const [data, setData] = useState<ProjectDetailResponse | null>(null)
  const [loading, setLoading] = useState(true)

  const load = () => {
    apiGet<ProjectDetailResponse>(`/api/projects/${id}`)
      .then(setData)
      .finally(() => setLoading(false))
  }
  useEffect(() => {
    setLoading(true)
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])
  useLiveRefresh(['project', 'work_item'], load)

  if (loading && !data) return <div style={{ padding: 16 }}><ListSkeleton /></div>
  if (!data) return <EmptyState title="Project not found" />

  const { project, items, links, relatedItems, agentSessions } = data
  const stateById = new Map(boot.states.map((s) => [s.id, s]))
  const itemByIdent = new Map([...items, ...relatedItems].map((i) => [i.id, i]))

  const total = items.length
  const completed = items.filter((i) => stateById.get(i.state_id)?.category === 'completed').length
  const canceled = items.filter((i) => stateById.get(i.state_id)?.category === 'canceled').length
  const denom = total - canceled
  const pct = denom > 0 ? Math.round((completed / denom) * 100) : 0
  const blockedItems = items.filter((i) => i.blocked)
  const health = blockedItems.length > 0 ? 'at risk' : 'on track'

  const countsByCategory = new Map<string, number>()
  for (const it of items) {
    const cat = stateById.get(it.state_id)?.category ?? 'backlog'
    countsByCategory.set(cat, (countsByCategory.get(cat) ?? 0) + 1)
  }

  const linksByItem = new Map<string, typeof links>()
  for (const l of links) {
    const list = linksByItem.get(l.work_item_id) ?? []
    list.push(l)
    linksByItem.set(l.work_item_id, list)
  }

  return (
    <div style={{ padding: 16, maxWidth: 900 }}>
      <Link to="/projects" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
        ← Back to projects
      </Link>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '10px 0' }}>
        <h1 style={{ fontSize: 20, margin: 0, color: 'var(--text-primary)' }}>{project.name}</h1>
        <span className="pill" style={{ color: health === 'at risk' ? 'var(--red)' : 'var(--green)' }}>{health}</span>
        <span className="pill">{project.status.replace('_', ' ')}</span>
        {project.target_date && <span className="pill">🎯 {project.target_date}</span>}
      </div>
      {project.description && <p style={{ color: 'var(--text-secondary)', fontSize: 13 }}>{project.description}</p>}

      <div className="card" style={{ marginBottom: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 10 }}>
          <div style={{ width: 160, height: 8, borderRadius: 999, background: 'var(--bg-active)', overflow: 'hidden' }}>
            <div style={{ width: `${pct}%`, height: '100%', background: 'var(--accent)' }} />
          </div>
          <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
            {completed}/{denom < 0 ? 0 : denom} done · {pct}%
          </span>
        </div>
        <div style={{ display: 'flex', gap: 14, fontSize: 12, color: 'var(--text-muted)' }}>
          {Object.keys(CATEGORY_ORDER).map((cat) =>
            countsByCategory.get(cat) ? (
              <span key={cat}>
                {cat}: <strong style={{ color: 'var(--text-secondary)' }}>{countsByCategory.get(cat)}</strong>
              </span>
            ) : null,
          )}
        </div>
      </div>

      {agentSessions.length > 0 && (
        <div style={{ marginBottom: 16 }}>
          <div className="group-header" style={{ padding: '0 0 6px' }}>Active agents</div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            {agentSessions.map((s) => {
              const item = itemByIdent.get(s.work_item_id)
              return (
                <div key={s.id} className="card" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px' }}>
                  <AgentDiamond color="var(--agent)" label={s.agent_display_name} size={16} />
                  <span style={{ fontSize: 12 }}>{s.agent_display_name}</span>
                  {item && (
                    <Link to={`/issue/${(item as any).identifier}`} style={{ fontSize: 11, color: 'var(--text-faint)' }}>
                      {(item as any).identifier}
                    </Link>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      <div className="group-header" style={{ padding: '0 0 6px' }}>Dependency chain</div>
      {links.length === 0 ? (
        <div style={{ color: 'var(--text-faint)', fontSize: 12, marginBottom: 16 }}>No blocking relationships in this project.</div>
      ) : (
        <div className="card" style={{ marginBottom: 16, fontFamily: "'JetBrains Mono', ui-monospace, monospace", fontSize: 12 }}>
          {items
            .filter((it) => linksByItem.has(it.id))
            .map((it) => (
              <div key={it.id} style={{ marginBottom: 8 }}>
                <Link to={`/issue/${it.identifier}`} style={{ color: it.blocked ? 'var(--red)' : 'var(--text-primary)' }}>
                  {it.identifier} — {it.title}
                </Link>
                {(linksByItem.get(it.id) ?? []).map((l) => {
                  const target = itemByIdent.get(l.target.workItemId)
                  return (
                    <div key={l.id} style={{ paddingLeft: 20, color: l.kind === 'blocked_by' ? 'var(--red)' : 'var(--text-muted)' }}>
                      {l.kind === 'blocked_by' ? '⛔ blocked by → ' : '🚧 blocks → '}
                      {target ? (
                        <Link to={`/issue/${(target as any).identifier}`} style={{ color: 'inherit', textDecoration: 'underline' }}>
                          {(target as any).identifier}
                        </Link>
                      ) : (
                        '?'
                      )}
                    </div>
                  )
                })}
              </div>
            ))}
        </div>
      )}

      <div className="group-header" style={{ padding: '0 0 6px' }}>Items ({items.length})</div>
      {items.length === 0 ? (
        <EmptyState title="No items in this project" description="Assign an issue's Project field from its detail page to see it here." />
      ) : (
        items.map((it) => {
          const state = stateById.get(it.state_id)
          return (
            <Link key={it.id} to={`/issue/${it.identifier}`} className="issue-row" style={{ display: 'grid', gridTemplateColumns: '64px 1fr auto', padding: '8px 4px', borderBottom: '1px solid var(--border-subtle)' }}>
              <span className="identifier">{it.identifier}</span>
              <span style={{ color: 'var(--text-primary)' }}>{it.title}</span>
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <StateIcon category={state?.category ?? 'backlog'} color={state?.color ?? 'var(--gray)'} />
                {state?.name}
              </span>
            </Link>
          )
        })
      )}
    </div>
  )
}
