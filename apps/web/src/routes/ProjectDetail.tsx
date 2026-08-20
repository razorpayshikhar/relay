import { useEffect, useState } from 'react'
import { apiGet } from '../lib/api'
import { useBootstrap, CATEGORY_ORDER } from '../lib/bootstrap'
import { useLiveRefresh } from '../lib/ws'
import { Link } from '../lib/router'
import { Band, EmptyState, Micro, Rule, ScreenSkeleton, StatNumeral } from '../components/primitives'
import type { WorkItem } from '../lib/types'

interface ProjectDetailResponse {
  project: {
    id: string
    name: string
    description: string
    status: string
    target_date: string | null
    lead_user_id: string | null
  }
  items: WorkItem[]
  links: { id: string; work_item_id: string; kind: 'blocks' | 'blocked_by'; target: { workItemId: string } }[]
  relatedItems: { id: string; identifier: string; title: string; state_id: string; team_id: string }[]
  agentSessions: {
    id: string
    agent_id: string
    work_item_id: string
    agent_name: string
    agent_display_name: string
    state: string
  }[]
}

/**
 * A project. Not in the mockup, so it borrows the delegate profile's shape:
 * the computed percentage as the page's largest numeral, the dependency chain
 * as a Provenance-style trail, and the threads as ledger rows.
 */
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

  if (loading && !data) return <ScreenSkeleton rows={5} />
  if (!data) {
    return (
      <div className="screen">
        <Link to="/projects" className="back-link">
          ← Projects
        </Link>
        <EmptyState eyebrow="Projects" title="No project by that id." />
      </div>
    )
  }

  const { project, items, links, relatedItems, agentSessions } = data
  const stateById = new Map(boot.states.map((s) => [s.id, s]))
  const itemById = new Map([...items, ...relatedItems].map((i) => [i.id, i]))
  const lead = project.lead_user_id ? boot.users.find((u) => u.id === project.lead_user_id) : undefined

  const total = items.length
  const completed = items.filter((i) => stateById.get(i.state_id)?.category === 'completed').length
  const canceled = items.filter((i) => stateById.get(i.state_id)?.category === 'canceled').length
  const denom = Math.max(total - canceled, 0)
  const pct = denom > 0 ? Math.round((completed / denom) * 100) : 0
  const blockedItems = items.filter((i) => i.blocked)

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

  const eyebrow = [
    project.status.replace(/_/g, ' '),
    lead ? `led by ${lead.name}` : 'no lead',
    project.target_date ? `target ${project.target_date}` : 'no target date',
    blockedItems.length > 0 ? `${blockedItems.length} blocked` : 'nothing blocked',
  ].join(' · ')

  return (
    <div className="screen" style={{ maxWidth: 1100 }}>
      <Link to="/projects" className="back-link">
        ← Projects
      </Link>

      <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 40, paddingBottom: 28 }}>
        <div style={{ minWidth: 0 }}>
          <Micro style={{ marginBottom: 12, color: blockedItems.length > 0 ? 'var(--flag)' : undefined }}>{eyebrow}</Micro>
          <h1 className="display" style={{ fontSize: 44, lineHeight: 1.02 }}>
            {project.name}
          </h1>
        </div>
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: 38, flexShrink: 0, paddingBottom: 6 }}>
          <StatNumeral value={`${completed}/${denom}`} label="cleared" size={34} />
          <StatNumeral value={pct} label="percent" size={52} color={pct >= 100 ? 'var(--good)' : undefined} />
        </div>
      </div>
      <Rule strong />

      {project.description && (
        <p style={{ margin: '26px 0 0', fontSize: 15, lineHeight: 1.68, color: 'var(--ink-2)', maxWidth: '64ch', textWrap: 'pretty' }}>
          {project.description}
        </p>
      )}

      <div style={{ display: 'flex', gap: 38, marginTop: 30, flexWrap: 'wrap' }}>
        {Object.keys(CATEGORY_ORDER)
          .filter((cat) => countsByCategory.get(cat))
          .map((cat) => (
            <StatNumeral key={cat} value={countsByCategory.get(cat)!} label={cat} size={26} align="left" />
          ))}
      </div>

      {agentSessions.length > 0 && (
        <div style={{ marginTop: 40 }}>
          <Band label="Delegates at work" count={agentSessions.length} />
          {agentSessions.map((s) => {
            const item = itemById.get(s.work_item_id) as WorkItem | undefined
            return (
              <div key={s.id} className="trail-row by-delegate" style={{ gridTemplateColumns: '140px 1fr auto' }}>
                <span className="actor" style={{ color: 'var(--accent)' }}>
                  {s.agent_display_name}
                </span>
                <span className="what">
                  {item ? (
                    <Link to={`/issue/${item.identifier}`}>
                      {item.identifier} — {item.title}
                    </Link>
                  ) : (
                    'an unlinked thread'
                  )}
                </span>
                <span className="ago">{s.state}</span>
              </div>
            )
          })}
        </div>
      )}

      <div style={{ marginTop: 40 }}>
        <Band label="Dependency chain" count={links.length} note={links.length === 0 ? 'nothing blocks anything here' : undefined} />
        {items
          .filter((it) => linksByItem.has(it.id))
          .map((it) => (
            <div key={it.id} style={{ padding: '11px 0', borderBottom: '1px solid var(--rule)' }}>
              <Link to={`/issue/${it.identifier}`} style={{ fontSize: 13.5, color: it.blocked ? 'var(--flag)' : 'var(--ink)' }}>
                {it.identifier} — {it.title}
              </Link>
              {(linksByItem.get(it.id) ?? []).map((l) => {
                const target = itemById.get(l.target.workItemId)
                return (
                  <div
                    key={l.id}
                    style={{
                      paddingLeft: 22,
                      marginTop: 5,
                      fontSize: 12,
                      color: l.kind === 'blocked_by' ? 'var(--flag)' : 'var(--ink-faint)',
                    }}
                  >
                    {l.kind === 'blocked_by' ? 'blocked by → ' : 'blocks → '}
                    {target ? (
                      <Link to={`/issue/${(target as any).identifier}`} style={{ color: 'inherit' }}>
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

      <div style={{ marginTop: 40 }}>
        <Band label="Threads" count={items.length} />
        {items.length === 0 ? (
          <EmptyState
            eyebrow="Threads"
            title="Nothing in this project."
            description="Set a thread's Project field from its rail and it appears here."
          />
        ) : (
          items.map((it) => {
            const state = stateById.get(it.state_id)
            const delegate = it.delegate_agent_id ? boot.agents.find((a) => a.id === it.delegate_agent_id) : undefined
            const assignee = it.assignee_user_id ? boot.users.find((u) => u.id === it.assignee_user_id) : undefined
            return (
              <Link key={it.id} to={`/issue/${it.identifier}`} className="ledger-row" style={{ display: 'block' }}>
                <div className="ledger-row-grid" style={{ padding: '15px 20px 15px 4px' }}>
                  <span className="identifier">{it.identifier}</span>
                  <span style={{ display: 'flex', alignItems: 'baseline', gap: 12, minWidth: 0 }}>
                    <span className="ledger-title">{it.title}</span>
                    {it.blocked && (
                      <span style={{ fontSize: 10, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'var(--flag)' }}>
                        blocked
                      </span>
                    )}
                  </span>
                  <span style={{ display: 'flex', alignItems: 'baseline', gap: 22, whiteSpace: 'nowrap' }}>
                    <span style={{ fontSize: 12, color: delegate ? 'var(--accent)' : 'var(--ink-mute)' }}>
                      {delegate?.display_name ?? assignee?.name ?? 'Unassigned'}
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--ink-faint)' }}>{state?.name ?? '—'}</span>
                  </span>
                </div>
              </Link>
            )
          })
        )}
      </div>
    </div>
  )
}
