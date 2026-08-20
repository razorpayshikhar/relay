import { useEffect, useState } from 'react'
import { apiGet } from '../lib/api'
import { useBootstrap } from '../lib/bootstrap'
import { useLiveRefresh } from '../lib/ws'
import { patchItem } from '../lib/queries'
import { navigate } from '../lib/router'
import { useStore } from '../lib/store'
import type { WorkItem } from '../lib/types'
import { sortOrderNum } from '../lib/types'
import { StateIcon, PriorityIcon } from '../components/icons'
import { Avatar, AgentDiamond } from '../components/Avatar'
import { LabelChip } from '../components/primitives'
import { EmptyState, ListSkeleton } from '../components/primitives'

/**
 * Board view (spec §5.5): columns per workflow state, drag-and-drop to
 * change status. Drop sends the drop point's *neighbor* sort_orders — the
 * server computes the actual fractional value via `orderBetween()`
 * (packages/core/src/ordering.ts), reused rather than reimplemented
 * client-side (task brief's explicit instruction).
 */
export function Board({ team }: { team?: string }) {
  const { data: boot } = useBootstrap()
  const { openCreateDialog } = useStore()
  const [teamKey, setTeamKey] = useState(team ?? '')
  const [items, setItems] = useState<WorkItem[]>([])
  const [firstLoad, setFirstLoad] = useState(true)
  const [dragId, setDragId] = useState<string | null>(null)
  const [dragOverState, setDragOverState] = useState<string | null>(null)

  useEffect(() => {
    if (team) setTeamKey(team)
  }, [team])
  useEffect(() => {
    if (!teamKey && boot.teams[0]) setTeamKey(boot.teams[0].key)
  }, [boot.teams, teamKey])

  const load = () => {
    if (!teamKey) return
    apiGet<{ items: WorkItem[] }>(`/api/items?team=${encodeURIComponent(teamKey)}`)
      .then((r) => setItems(r.items ?? []))
      .finally(() => setFirstLoad(false))
  }
  useEffect(() => {
    setFirstLoad(true)
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [teamKey])
  useLiveRefresh(['work_item'], load)

  const teamObj = boot.teams.find((t) => t.key === teamKey)
  const states = boot.states.filter((s) => s.team_id === teamObj?.id).sort((a, b) => a.position - b.position)

  const byState = new Map<string, WorkItem[]>()
  for (const s of states) byState.set(s.id, [])
  for (const it of items) {
    if (byState.has(it.state_id)) byState.get(it.state_id)!.push(it)
  }
  for (const list of byState.values()) list.sort((a, b) => sortOrderNum(a) - sortOrderNum(b))

  async function moveTo(stateId: string, dropIndex: number) {
    if (!dragId) return
    const item = items.find((i) => i.id === dragId)
    setDragOverState(null)
    if (!item) return
    const colItems = (byState.get(stateId) ?? []).filter((i) => i.id !== dragId)
    const before = colItems[dropIndex - 1]
    const after = colItems[dropIndex]
    const body: Record<string, unknown> = {
      beforeSortOrder: before ? sortOrderNum(before) : null,
      afterSortOrder: after ? sortOrderNum(after) : null,
    }
    if (item.state_id !== stateId) {
      const s = states.find((x) => x.id === stateId)
      body.stateId = stateId
      body.category = s?.category
    }
    setItems((prev) => prev.map((i) => (i.id === dragId ? { ...i, state_id: stateId } : i)))
    setDragId(null)
    try {
      await patchItem(dragId, body)
      load()
    } catch {
      load()
    }
  }

  if (firstLoad) {
    return (
      <div style={{ padding: 16 }}>
        <ListSkeleton />
      </div>
    )
  }

  if (!teamObj) {
    return <EmptyState title="No teams yet" description="Seed the workspace to see a board." />
  }

  return (
    <div style={{ padding: 16, height: '100%', display: 'flex', flexDirection: 'column' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
        <h1 style={{ fontSize: 15, fontWeight: 590, margin: 0, color: 'var(--text-primary)' }}>Board</h1>
        <div style={{ display: 'flex', gap: 8 }}>
          <select className="input" style={{ width: 160 }} value={teamKey} onChange={(e) => setTeamKey(e.target.value)}>
            {boot.teams.map((t) => (
              <option key={t.id} value={t.key}>
                {t.key} — {t.name}
              </option>
            ))}
          </select>
          <button className="btn btn-primary" onClick={() => openCreateDialog({ teamId: teamObj.id })}>
            New issue
          </button>
        </div>
      </div>

      <div style={{ display: 'flex', gap: 12, overflowX: 'auto', flex: 1 }}>
        {states.map((s) => {
          const colItems = byState.get(s.id) ?? []
          return (
            <div key={s.id} className="board-column">
              <div className="board-column-header">
                <StateIcon category={s.category} color={s.color} />
                {s.name} <span style={{ color: 'var(--text-faint)' }}>{colItems.length}</span>
              </div>
              <div
                className={`board-column-drop${dragOverState === s.id ? ' drag-over' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault()
                  setDragOverState(s.id)
                }}
                onDragLeave={() => setDragOverState((cur) => (cur === s.id ? null : cur))}
                onDrop={(e) => {
                  e.preventDefault()
                  moveTo(s.id, colItems.length)
                }}
              >
                {colItems.map((item, idx) => {
                  const assignee = item.assignee_user_id ? boot.users.find((u) => u.id === item.assignee_user_id) : undefined
                  const delegate = item.delegate_agent_id ? boot.agents.find((a) => a.id === item.delegate_agent_id) : undefined
                  return (
                    <div
                      key={item.id}
                      className={`board-card${dragId === item.id ? ' dragging' : ''}`}
                      draggable
                      onDragStart={() => setDragId(item.id)}
                      onDragEnd={() => setDragId(null)}
                      onDragOver={(e) => {
                        e.preventDefault()
                        e.stopPropagation()
                      }}
                      onDrop={(e) => {
                        e.preventDefault()
                        e.stopPropagation()
                        moveTo(s.id, idx)
                      }}
                      onClick={() => navigate(`/issue/${item.identifier}`)}
                      tabIndex={0}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span className="identifier">{item.identifier}</span>
                        {delegate ? (
                          <AgentDiamond color={delegate.avatar_color} label={delegate.display_name} size={18} />
                        ) : assignee ? (
                          <Avatar name={assignee.name} color={assignee.avatar_color} />
                        ) : null}
                      </div>
                      <div className="board-card-title">{item.title}</div>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                        <PriorityIcon priority={item.priority} />
                        {item.labels.map((l) => (
                          <LabelChip key={l.id} label={l} />
                        ))}
                        {item.blocked && (
                          <span className="pill" style={{ color: 'var(--red)' }}>
                            blocked
                          </span>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
