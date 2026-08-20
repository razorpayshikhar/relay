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
import { PropertyMenu } from '../components/PropertyMenu'
import { getStorageItem, setStorageItem } from '../lib/safeStorage'

/**
 * Board — a column per workflow state, drag-and-drop to change status.
 *
 * Each column is a vertical band separated by a hairline, headed by a tracked
 * uppercase state name and a serif count, with items stacked as hairline-topped
 * rows. Drop sends the drop point's *neighbour* sort_orders; the server
 * computes the fractional value via `orderBetween()`
 * (packages/core/src/ordering.ts), reused rather than reimplemented here.
 *
 * Columns are configurable: any workflow state can be shown or hidden, and the
 * choice persists per team. Because a board's columns *are* its statuses, the
 * Columns control is also how you filter by status; Filter narrows the cards
 * within whatever columns are showing (owner, priority, blocked).
 */

/** Hidden-column state is stored per team, so switching teams doesn't carry a
 * hidden set over to states that don't exist there. */
function hiddenKey(teamKey: string): string {
  return `relay:board:hidden:${teamKey}`
}

function readHidden(teamKey: string): Set<string> {
  if (!teamKey) return new Set()
  const raw = getStorageItem(hiddenKey(teamKey))
  if (!raw) return new Set()
  try {
    const parsed = JSON.parse(raw)
    return new Set(Array.isArray(parsed) ? (parsed as string[]) : [])
  } catch {
    return new Set()
  }
}

type OwnerFilter = 'all' | 'unassigned' | 'agents' | string
type PriorityFilter = 'all' | '1' | '2' | '3' | '4'
export function Board({ team }: { team?: string }) {
  const { data: boot } = useBootstrap()
  const { openCreateDialog } = useStore()
  const [teamKey, setTeamKey] = useState(team ?? '')
  const [items, setItems] = useState<WorkItem[]>([])
  const [firstLoad, setFirstLoad] = useState(true)
  const [dragId, setDragId] = useState<string | null>(null)
  const [dragOverState, setDragOverState] = useState<string | null>(null)
  const [hidden, setHidden] = useState<Set<string>>(new Set())
  const [owner, setOwner] = useState<OwnerFilter>('all')
  const [priority, setPriority] = useState<PriorityFilter>('all')
  const [blockedOnly, setBlockedOnly] = useState(false)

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

  // Reload the hidden set whenever the team changes.
  useEffect(() => setHidden(readHidden(teamKey)), [teamKey])

  const teamObj = boot.teams.find((t) => t.key === teamKey)
  const allStates = boot.states.filter((s) => s.team_id === teamObj?.id).sort((a, b) => a.position - b.position)
  const states = allStates.filter((s) => !hidden.has(s.id))

  function toggleState(stateId: string) {
    setHidden((prev) => {
      const next = new Set(prev)
      if (next.has(stateId)) next.delete(stateId)
      else next.add(stateId)
      setStorageItem(hiddenKey(teamKey), JSON.stringify([...next]))
      return next
    })
  }

  function showAllStates() {
    setHidden(new Set())
    setStorageItem(hiddenKey(teamKey), '[]')
  }

  /** Card-level filters. Status is not among them by design — on a board that
   * is what the columns express. */
  const visible = items.filter((it) => {
    if (blockedOnly && !it.blocked) return false
    if (priority !== 'all' && String(it.priority ?? '') !== priority) return false
    if (owner === 'unassigned') return !it.assignee_user_id && !it.delegate_agent_id
    if (owner === 'agents') return Boolean(it.delegate_agent_id)
    if (owner !== 'all') return it.assignee_user_id === owner
    return true
  })
  const filterCount = (owner !== 'all' ? 1 : 0) + (priority !== 'all' ? 1 : 0) + (blockedOnly ? 1 : 0)

  const byState = new Map<string, WorkItem[]>()
  for (const s of states) byState.set(s.id, [])
  for (const it of visible) {
    if (byState.has(it.state_id)) byState.get(it.state_id)!.push(it)
  }
  for (const list of byState.values()) list.sort((a, b) => sortOrderNum(a) - sortOrderNum(b))

  /**
   * `movedId` comes from the drop event's dataTransfer, not from React state.
   * `dragId` is set in `dragstart`, and a drop handler can run before React has
   * re-rendered with it — and in WebKit `dragend` sometimes fires *before*
   * `drop`, clearing it outright. Either way `moveTo` saw null and silently did
   * nothing, which is why the board looked broken while every handler was
   * firing correctly. The dataTransfer payload is the one value guaranteed to
   * survive the whole gesture; state is only a fallback.
   */
  async function moveTo(stateId: string, dropIndex: number, movedId?: string) {
    const id = movedId || dragId
    if (!id) return
    const item = items.find((i) => i.id === id)
    setDragOverState(null)
    setDragId(null)
    if (!item) return
    if (item.state_id === stateId && dropIndex < 0) return
    const colItems = (byState.get(stateId) ?? []).filter((i) => i.id !== id)
    const before = colItems[dropIndex - 1]
    const after = colItems[dropIndex]
    const body: Record<string, unknown> = {
      beforeSortOrder: before ? sortOrderNum(before) : null,
      afterSortOrder: after ? sortOrderNum(after) : null,
    }
    if (item.state_id !== stateId) {
      const s = allStates.find((x) => x.id === stateId)
      body.stateId = stateId
      body.category = s?.category
    }
    setItems((prev) => prev.map((i) => (i.id === id ? { ...i, state_id: stateId } : i)))
    try {
      await patchItem(id, body)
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
          eyebrow="Board"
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
            Board
          </h1>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 18, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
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
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
          <PropertyMenu
            align="end"
            placeholder="Find a status…"
            multi
            items={allStates.map((s) => ({
              id: s.id,
              label: s.name,
              meta: <span className="num">{items.filter((i) => i.state_id === s.id).length}</span>,
            }))}
            selectedIds={allStates.filter((s) => !hidden.has(s.id)).map((s) => s.id)}
            onToggle={toggleState}
            clearable={hidden.size > 0}
            clearLabel="Show every column"
            onClear={showAllStates}
            trigger={
              <button className="btn-quiet" title="Choose which statuses appear as columns">
                Columns{hidden.size > 0 ? ` ${states.length}/${allStates.length}` : ''}
              </button>
            }
          />

          <PropertyMenu
            align="end"
            placeholder="Filter cards…"
            items={[
              { id: 'owner:all', label: 'Anyone' },
              { id: 'owner:unassigned', label: 'Unassigned' },
              { id: 'owner:agents', label: 'Delegated to an agent' },
              ...boot.users.map((u) => ({ id: `owner:${u.id}`, label: u.name })),
              { id: 'prio:all', label: 'Any priority' },
              { id: 'prio:1', label: 'Urgent' },
              { id: 'prio:2', label: 'High' },
              { id: 'prio:3', label: 'Medium' },
              { id: 'prio:4', label: 'Low' },
              { id: 'blocked', label: blockedOnly ? 'Blocked only ✓' : 'Blocked only' },
            ]}
            selectedIds={[`owner:${owner}`, `prio:${priority}`, ...(blockedOnly ? ['blocked'] : [])]}
            onSelect={(id) => {
              if (id === 'blocked') return setBlockedOnly((b) => !b)
              if (id.startsWith('owner:')) return setOwner(id.slice(6) as OwnerFilter)
              if (id.startsWith('prio:')) return setPriority(id.slice(5) as PriorityFilter)
            }}
            clearable={filterCount > 0}
            clearLabel="Clear filters"
            onClear={() => {
              setOwner('all')
              setPriority('all')
              setBlockedOnly(false)
            }}
            trigger={
              <button className="btn-quiet" title="Narrow the cards inside these columns">
                Filter{filterCount > 0 ? ` · ${filterCount}` : ''}
              </button>
            }
          />

          <button className="btn-quiet" onClick={() => openCreateDialog({ teamId: teamObj.id })}>
            + New issue
          </button>
          </div>
        </div>
      </div>
      <div className="rule-strong" style={{ margin: '0 56px' }} />

      {states.length === 0 && (
        <div className="screen" style={{ paddingTop: 0 }}>
          <EmptyState
            eyebrow="Board"
            title="Every column is hidden."
            description="Use Columns to bring a workflow state back onto the board."
          />
        </div>
      )}

      <div className="board-scroll" style={{ margin: '0 56px' }}>
        {states.map((s) => {
          const colItems = byState.get(s.id) ?? []
          return (
            <div key={s.id} className="board-col">
              <div className="board-col-head">
                <span className="state" title={s.name}>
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
                  e.dataTransfer.dropEffect = 'move'
                  setDragOverState(s.id)
                }}
                onDragLeave={() => setDragOverState((cur) => (cur === s.id ? null : cur))}
                onDrop={(e) => {
                  e.preventDefault()
                  moveTo(s.id, colItems.length, e.dataTransfer.getData('text/plain'))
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
                      onDragStart={(e) => {
                        // WebKit refuses to start a drag unless dragstart puts
                        // something on the dataTransfer. Chrome is lenient, so
                        // this looked fine in the browser and did nothing at all
                        // in the Tauri desktop shell (WKWebView).
                        e.dataTransfer.setData('text/plain', item.id)
                        e.dataTransfer.effectAllowed = 'move'
                        setDragId(item.id)
                      }}
                      onDragEnd={() => {
                        setDragId(null)
                        setDragOverState(null)
                      }}
                      onDragOver={(e) => {
                        e.preventDefault()
                        e.stopPropagation()
                        e.dataTransfer.dropEffect = 'move'
                      }}
                      onDrop={(e) => {
                        e.preventDefault()
                        e.stopPropagation()
                        moveTo(s.id, idx, e.dataTransfer.getData('text/plain'))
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
