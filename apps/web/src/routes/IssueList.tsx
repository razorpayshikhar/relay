import { useEffect, useMemo, useRef, useState } from 'react'
import { apiGet } from '../lib/api'
import { useBootstrap, CATEGORY_ORDER } from '../lib/bootstrap'
import { navigate } from '../lib/router'
import { useSelection } from '../lib/selection'
import { useKeymap } from '../lib/keymap'
import { useLiveRefresh } from '../lib/ws'
import { useOptimisticPatch, patchItem } from '../lib/queries'
import { useStore } from '../lib/store'
import type { WorkItem } from '../lib/types'
import { IssueRow, type ActiveMenu } from '../components/IssueRow'
import { GroupHeader } from '../components/GroupHeader'
import { BulkBar } from '../components/BulkBar'
import { EmptyState, ListSkeleton } from '../components/primitives'

export type IssueScope = 'all' | 'active' | 'backlog' | 'mine' | 'triage'

const SCOPE_TITLE: Record<IssueScope, string> = {
  all: 'All issues',
  active: 'Active issues',
  backlog: 'Backlog',
  mine: 'My Issues',
  triage: 'Triage',
}

export function IssueList({ scope = 'all', team }: { scope?: IssueScope; team?: string }) {
  const { data: boot } = useBootstrap()
  const { currentUser, openCreateDialog, pushToast } = useStore()
  const [items, setItems] = useState<WorkItem[]>([])
  const [loading, setLoading] = useState(true)
  const [firstLoad, setFirstLoad] = useState(true)
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const [activeMenu, setActiveMenu] = useState<{ itemId: string; menu: ActiveMenu } | null>(null)
  const selection = useSelection()
  const containerRef = useRef<HTMLDivElement>(null)

  const load = () => {
    setLoading(true)
    const qs = team ? `?team=${encodeURIComponent(team)}` : ''
    apiGet<{ items: WorkItem[] }>(`/api/items${qs}`)
      .then((r) => setItems(r.items ?? []))
      .finally(() => {
        setLoading(false)
        setFirstLoad(false)
      })
  }

  useEffect(() => {
    setFirstLoad(true)
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [team])
  useLiveRefresh(['work_item'], load)

  const currentUserId = boot.users.find((u) => u.handle === currentUser)?.id

  const scoped = useMemo(() => {
    const stateById = new Map(boot.states.map((s) => [s.id, s]))
    return items.filter((item) => {
      const st = stateById.get(item.state_id)
      if (scope === 'triage') return st?.category === 'triage'
      if (scope === 'backlog') return st?.category === 'backlog'
      if (scope === 'active') return st?.category === 'started'
      if (scope === 'mine') return item.assignee_user_id === currentUserId
      return true
    })
  }, [items, boot.states, scope, currentUserId])

  const stateById = new Map(boot.states.map((s) => [s.id, s]))
  const teamById = new Map(boot.teams.map((t) => [t.id, t]))

  const groups = new Map<string, WorkItem[]>()
  for (const item of scoped) {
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
    return (sa?.position ?? 0) - (sb?.position ?? 0)
  })

  const orderedIds = useMemo(() => sortedGroupKeys.flatMap((k) => groups.get(k)!.map((i) => i.id)), [sortedGroupKeys, groups])
  const itemsById = useMemo(() => new Map(scoped.map((i) => [i.id, i])), [scoped])

  const applyPatch = useOptimisticPatch(items, setItems as any)

  // --- keyboard: list navigation, selection, peek/open, property menus ---
  const { setPeekIdentifier } = useStore()
  useKeymap('issue-list', {
    'list.moveDown': () => {
      const idx = focusedId ? orderedIds.indexOf(focusedId) : -1
      setFocusedId(orderedIds[Math.min(idx + 1, orderedIds.length - 1)] ?? orderedIds[0] ?? null)
    },
    'list.moveUp': () => {
      const idx = focusedId ? orderedIds.indexOf(focusedId) : -1
      setFocusedId(orderedIds[Math.max(idx - 1, 0)] ?? null)
    },
    'list.extendDown': () => {
      const idx = focusedId ? orderedIds.indexOf(focusedId) : -1
      const next = orderedIds[Math.min(idx + 1, orderedIds.length - 1)]
      if (next) {
        selection.extendTo(next, orderedIds)
        setFocusedId(next)
      }
    },
    'list.extendUp': () => {
      const idx = focusedId ? orderedIds.indexOf(focusedId) : -1
      const prev = orderedIds[Math.max(idx - 1, 0)]
      if (prev) {
        selection.extendTo(prev, orderedIds)
        setFocusedId(prev)
      }
    },
    'list.select': () => focusedId && selection.toggle(focusedId),
    'list.peek': () => focusedId && setPeekIdentifier(itemsById.get(focusedId)?.identifier ?? null),
    'list.open': () => {
      const item = focusedId ? itemsById.get(focusedId) : undefined
      if (item) navigate(`/issue/${item.identifier}`)
    },
    escape: () => {
      if (activeMenu) setActiveMenu(null)
      else if (selection.count > 0) selection.clear()
    },
    'issue.status': () => focusedId && !activeMenu && setActiveMenu({ itemId: focusedId, menu: 'status' }),
    'issue.priority': () => focusedId && !activeMenu && setActiveMenu({ itemId: focusedId, menu: 'priority' }),
    'issue.assignee': () => focusedId && !activeMenu && setActiveMenu({ itemId: focusedId, menu: 'assignee' }),
    'issue.delegate': () => focusedId && !activeMenu && setActiveMenu({ itemId: focusedId, menu: 'delegate' }),
    'issue.labelAdd': () => focusedId && !activeMenu && setActiveMenu({ itemId: focusedId, menu: 'label' }),
    'issue.assignToMe': () => {
      if (!focusedId || !currentUserId) return
      applyPatch(focusedId, { assignee_user_id: currentUserId } as any, { assigneeUserId: currentUserId })
    },
  })

  if (firstLoad) {
    return (
      <div>
        <div style={{ padding: '16px 16px 8px' }}>
          <h1 style={{ fontSize: 15, fontWeight: 590, margin: 0, color: 'var(--text-primary)' }}>{SCOPE_TITLE[scope]}</h1>
        </div>
        <ListSkeleton />
      </div>
    )
  }

  const selectedItems = [...selection.selected].map((id) => itemsById.get(id)).filter(Boolean) as WorkItem[]
  const commonTeamId = selectedItems.length > 0 && selectedItems.every((i) => i.team_id === selectedItems[0].team_id) ? selectedItems[0].team_id : null
  const bulkStatusOptions = commonTeamId ? boot.states.filter((s) => s.team_id === commonTeamId) : null

  return (
    <div ref={containerRef}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 16px 8px' }}>
        <h1 style={{ fontSize: 15, fontWeight: 590, margin: 0, color: 'var(--text-primary)' }}>
          {SCOPE_TITLE[scope]}
          {team && <span style={{ color: 'var(--text-faint)', fontWeight: 400 }}> · {team}</span>}
        </h1>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {loading && <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>syncing…</span>}
          <button className="btn btn-primary" onClick={() => openCreateDialog({ teamId: team ? boot.teams.find((t) => t.key === team)?.id : undefined })}>
            New issue
          </button>
        </div>
      </div>

      {scoped.length === 0 && (
        <EmptyState
          icon="✓"
          title={scope === 'triage' ? 'Triage is empty' : 'No issues here'}
          description={
            scope === 'triage'
              ? 'New tickets from Slack drafts and incidents will show up here for review.'
              : 'Nothing matches this view yet — create one, or check back once agents start filing work.'
          }
          action={<button className="btn btn-primary" onClick={() => openCreateDialog({})}>New issue</button>}
        />
      )}

      {sortedGroupKeys.map((stateId) => {
        const state = stateById.get(stateId)
        const t = state ? teamById.get(state.team_id) : undefined
        const rows = groups.get(stateId)!
        return (
          <div key={stateId}>
            <GroupHeader
              color={state?.color ?? 'var(--gray)'}
              label={`${t ? `${t.key} · ` : ''}${state?.name ?? 'Unknown'}`}
              count={rows.length}
              onCreate={() => openCreateDialog({ teamId: state?.team_id })}
            />
            {rows.map((item) => (
              <IssueRow
                key={item.id}
                item={item}
                boot={boot}
                focused={focusedId === item.id}
                selected={selection.isSelected(item.id)}
                activeMenu={activeMenu?.itemId === item.id ? activeMenu.menu : null}
                onSetActiveMenu={(m) => setActiveMenu(m ? { itemId: item.id, menu: m } : null)}
                onOpen={() => navigate(`/issue/${item.identifier}`)}
                onClick={(e) => {
                  if (e.shiftKey) {
                    selection.extendTo(item.id, orderedIds)
                    setFocusedId(item.id)
                    return
                  }
                  if (e.metaKey || e.ctrlKey) {
                    selection.toggle(item.id)
                    setFocusedId(item.id)
                    return
                  }
                  setFocusedId(item.id)
                  navigate(`/issue/${item.identifier}`)
                }}
                onChangeState={(stateId) => {
                  const s = boot.states.find((x) => x.id === stateId)
                  applyPatch(item.id, { state_id: stateId } as any, { stateId, category: s?.category })
                }}
                onChangePriority={(priority) => applyPatch(item.id, { priority } as any, { priority })}
                onChangeAssignee={(assigneeUserId) => applyPatch(item.id, { assignee_user_id: assigneeUserId } as any, { assigneeUserId })}
                onChangeDelegate={(delegateAgentId) => applyPatch(item.id, { delegate_agent_id: delegateAgentId } as any, { delegateAgentId })}
                onChangeLabels={(labelIds) => {
                  const nextLabels = boot.labels.filter((l) => labelIds.includes(l.id))
                  applyPatch(item.id, { labels: nextLabels } as any, { labelIds })
                }}
              />
            ))}
          </div>
        )
      })}

      <BulkBar
        count={selection.count}
        statusOptions={bulkStatusOptions}
        labels={boot.labels}
        onSetStatus={async (stateId) => {
          const s = boot.states.find((x) => x.id === stateId)
          await Promise.all(selectedItems.map((i) => patchItem(i.id, { stateId, category: s?.category })))
          pushToast(`Updated status for ${selectedItems.length} issue${selectedItems.length === 1 ? '' : 's'}`)
          load()
        }}
        onSetPriority={async (priority) => {
          await Promise.all(selectedItems.map((i) => patchItem(i.id, { priority })))
          pushToast(`Updated priority for ${selectedItems.length} issue${selectedItems.length === 1 ? '' : 's'}`)
          load()
        }}
        onAddLabel={async (labelId) => {
          await Promise.all(
            selectedItems.map((i) => patchItem(i.id, { labelIds: [...new Set([...i.labels.map((l) => l.id), labelId])] })),
          )
          pushToast(`Added label to ${selectedItems.length} issue${selectedItems.length === 1 ? '' : 's'}`)
          load()
        }}
        onClear={selection.clear}
      />
    </div>
  )
}
