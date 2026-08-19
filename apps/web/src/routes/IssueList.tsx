import { useEffect, useState } from 'react'
import { apiGet } from '../lib/api'
import { useBootstrap, CATEGORY_ORDER, PRIORITY_LABELS, initials, parseTimestamp } from '../lib/bootstrap'
import { navigate } from '../lib/router'

interface Item {
  id: string
  identifier: string
  title: string
  state_id: string
  priority: number
  assignee_user_id: string | null
  delegate_agent_id: string | null
  team_id: string
  updated_at: string
}

export function IssueList() {
  const { data: boot } = useBootstrap()
  const [items, setItems] = useState<Item[]>([])
  const [loading, setLoading] = useState(true)

  const load = () => {
    setLoading(true)
    apiGet<{ items: Item[] }>('/api/items')
      .then((r) => setItems(r.items ?? []))
      .finally(() => setLoading(false))
  }

  useEffect(() => {
    load()
    const t = setInterval(load, 4000)
    return () => clearInterval(t)
  }, [])

  const stateById = new Map(boot.states.map((s) => [s.id, s]))
  const userById = new Map(boot.users.map((u) => [u.id, u]))
  const agentById = new Map(boot.agents.map((a) => [a.id, a]))
  const teamById = new Map(boot.teams.map((t) => [t.id, t]))

  const groups = new Map<string, Item[]>()
  for (const item of items) {
    const key = item.state_id
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(item)
  }
  const sortedGroupKeys = [...groups.keys()].sort((a, b) => {
    const sa = stateById.get(a)
    const sb = stateById.get(b)
    const ca = CATEGORY_ORDER[sa?.category ?? 'backlog'] ?? 9
    const cb = CATEGORY_ORDER[sb?.category ?? 'backlog'] ?? 9
    if (ca !== cb) return ca - cb
    return (sa?.name ?? '').localeCompare(sb?.name ?? '')
  })

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 16px 8px' }}>
        <h1 style={{ fontSize: 15, fontWeight: 590, margin: 0, color: 'var(--text-primary)' }}>Issues</h1>
        {loading && <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>refreshing…</span>}
      </div>
      {items.length === 0 && !loading && (
        <div style={{ padding: 24, color: 'var(--text-muted)', fontSize: 13 }}>No issues yet.</div>
      )}
      {sortedGroupKeys.map((stateId) => {
        const state = stateById.get(stateId)
        const team = state ? teamById.get(state.team_id) : undefined
        const rows = groups.get(stateId)!
        return (
          <div key={stateId}>
            <div className="group-header">
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: state?.color ?? 'var(--gray)', display: 'inline-block' }} />
              {team ? `${team.key} · ` : ''}
              {state?.name ?? 'Unknown'} ({rows.length})
            </div>
            {rows.map((item) => {
              const assignee = item.assignee_user_id ? userById.get(item.assignee_user_id) : undefined
              const delegate = item.delegate_agent_id ? agentById.get(item.delegate_agent_id) : undefined
              return (
                <div key={item.id} className="issue-row" onClick={() => navigate(`/items/${item.identifier}`)}>
                  <span className="identifier">{item.identifier}</span>
                  <span style={{ color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {item.title}
                  </span>
                  <span className="pill" title={PRIORITY_LABELS[item.priority] ?? ''}>
                    {PRIORITY_LABELS[item.priority] ?? '—'}
                  </span>
                  {delegate ? (
                    <span
                      className="avatar agent"
                      title={`Delegated: ${delegate.display_name}`}
                      style={{ background: delegate.avatar_color }}
                    >
                      {initials(delegate.display_name)}
                    </span>
                  ) : assignee ? (
                    <span className="avatar" title={assignee.name} style={{ background: assignee.avatar_color }}>
                      {initials(assignee.name)}
                    </span>
                  ) : (
                    <span className="avatar" style={{ background: 'var(--bg-active)', color: 'var(--text-faint)' }}>
                      —
                    </span>
                  )}
                  <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>
                    {parseTimestamp(item.updated_at).toLocaleTimeString()}
                  </span>
                </div>
              )
            })}
          </div>
        )
      })}
    </div>
  )
}
