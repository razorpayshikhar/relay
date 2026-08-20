import { useEffect, useState } from 'react'
import { apiGet } from '../lib/api'
import { useBootstrap } from '../lib/bootstrap'
import { useLiveRefresh } from '../lib/ws'
import { patchItem } from '../lib/queries'
import { navigate } from '../lib/router'
import { useStore } from '../lib/store'
import type { WorkItem } from '../lib/types'
import { sortOrderNum } from '../lib/types'
import { EmptyState, Micro, ScreenSkeleton } from '../components/primitives'

/**
 * "The board" — columns per workflow state, drag-and-drop to change status.
 *
 * Atelier's board has no cards: each column is a vertical band separated by a
 * hairline, headed by a tracked uppercase state name and a serif count, with
 * items stacked as hairline-topped rows. Drop sends the drop point's
 * *neighbour* sort_orders; the server computes the fractional value via
 * `orderBetween()` (packages/core/src/ordering.ts), reused rather than
 * reimplemented client-side.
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

  if (firstLoad) return <ScreenSkeleton />

  if (!teamObj) {
    return (
      <div className="screen">
        <EmptyState
          eyebrow="The board"
          title="No teams yet."
          description="Seed the workspace and the board will draw a column per workflow state."
        />
      </div>
    )
  }

  return (
    <div style={{ padding: '38px 0 0', height: '100%', display: 'flex', flexDirection: 'column' }}>
      <div style={{ padding: '0 56px 26px', display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 30 }}>
        <div>
          <Micro style={{ marginBottom: 12 }}>
            {teamObj.name} · {teamObj.key}
          </Micro>
          <h1 className="display" style={{ fontSize: 40 }}>
            The board
          </h1>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {boot.teams.map((t) => (
            <button
              key={t.id}
              onClick={() => navigate(`/board?team=${t.key}`)}
              style={{
                appearance: 'none',
                background: 'transparent',
                fontFamily: 'inherit',
                fontSize: 11,
                letterSpacing: '0.11em',
                textTransform: 'uppercase',
                padding: '6px 12px',
                borderRadius: 'var(--radius)',
                cursor: 'pointer',
                color: t.key === teamKey ? 'var(--ink)' : 'var(--ink-faint)',
                border: `1px solid ${t.key === teamKey ? 'var(--rule-strong)' : 'transparent'}`,
              }}
            >
              {t.key}
            </button>
          ))}
          <button className="btn-quiet" style={{ marginLeft: 10 }} onClick={() => openCreateDialog({ teamId: teamObj.id })}>
            + New thread
          </button>
        </div>
      </div>
      <div className="rule-strong" style={{ margin: '0 56px' }} />

      <div
        style={{
          flex: 1,
          display: 'grid',
          gridTemplateColumns: `repeat(${Math.max(states.length, 1)}, 1fr)`,
          minHeight: 0,
          margin: '0 56px',
        }}
      >
        {states.map((s) => {
          const colItems = byState.get(s.id) ?? []
          return (
            <div key={s.id} className="board-col">
              <div className="board-col-head">
                <span style={{ fontSize: 10.5, letterSpacing: '0.13em', textTransform: 'uppercase', color: 'var(--ink-mute)' }}>
                  {s.name}
                </span>
                <span className="num" style={{ fontSize: 22, color: 'var(--ink-faint)' }}>
                  {colItems.length}
                </span>
              </div>
              <div
                className={`board-drop${dragOverState === s.id ? ' drag-over' : ''}`}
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
                  const owner = delegate?.display_name ?? assignee?.name ?? 'Unassigned'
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
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') navigate(`/issue/${item.identifier}`)
                      }}
                      tabIndex={0}
                    >
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 6 }}>
                        <span style={{ fontSize: 11, letterSpacing: '0.06em', color: 'var(--ink-faint)' }}>{item.identifier}</span>
                        {item.blocked ? (
                          <span style={{ fontSize: 9.5, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'var(--flag)' }}>
                            blocked
                          </span>
                        ) : item.priority === 1 ? (
                          <span style={{ fontSize: 9.5, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'var(--flag)' }}>
                            urgent
                          </span>
                        ) : null}
                      </div>
                      <div className="board-card-title">{item.title}</div>
                      <div style={{ fontSize: 11, color: delegate ? 'var(--accent)' : 'var(--ink-faint)' }}>{owner}</div>
                    </div>
                  )
                })}
                {colItems.length === 0 && (
                  <div style={{ borderTop: '1px solid var(--rule)', padding: '14px 0', fontSize: 11, color: 'var(--ink-faint)' }}>
                    Empty
                  </div>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
