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
import { EmptyState, PageHead, ScreenSkeleton, StatNumeral } from '../components/primitives'
import { countWord } from './Inbox'

export type IssueScope = 'all' | 'active' | 'backlog' | 'mine' | 'triage'

interface AttentionRow {
  id: string
  kind: string
  ref: any
  score: string
}

/** Gold flags on a ledger row — the kinds that mean a human is needed. */
const FLAG_LABEL: Record<string, string> = {
  handoff: 'handoff',
  review_unit: 'review',
  draft_confirm: 'draft',
  dependency_request: 'dependency',
  agent_blocker: 'blocked',
  incident_triage: 'incident',
}

/** "Ten open threads, three want you." — declarative, counted, derived. The
 * `\n` is a deliberate line break: the mockup sets the headline over two
 * lines and the rhythm depends on it. */
function headline(scope: IssueScope, open: number, wanting: number): string {
  switch (scope) {
    case 'mine':
      return open === 1 ? 'One thread is yours.' : `${countWord(open)} threads are yours.`
    case 'triage':
      return open === 1 ? 'One thread wants triage.' : `${countWord(open)} threads want triage.`
    case 'backlog':
      return `${countWord(open)} in the backlog.`
    case 'active':
      return `${countWord(open)} in flight.`
    default: {
      const threads = `${countWord(open)} open thread${open === 1 ? '' : 's'},`
      if (wanting === 0) return `${threads}\nnothing wants you.`
      return `${threads}\n${countWord(wanting).toLowerCase()} want${wanting === 1 ? 's' : ''} you.`
    }
  }
}

const SCOPE_EYEBROW: Record<IssueScope, string> = {
  all: '',
  active: 'In flight',
  backlog: 'The backlog',
  mine: 'Assigned to you',
  triage: 'Waiting on triage',
}

/**
 * "The ledger" — every thread, grouped by workflow state, on hairlines.
 *
 * Head: today's date as a tracked micro-label, a declarative counted
 * headline, and a stat row (top score · delegated · mean trust) in serif
 * numerals. Rows carry identifier · title · gold flag · owner · age, and
 * expand inline via the caret on the identifier.
 */
export function IssueList({ scope = 'all', team }: { scope?: IssueScope; team?: string }) {
  const { data: boot } = useBootstrap()
  const { currentUser, openCreateDialog, pushToast } = useStore()
  const [items, setItems] = useState<WorkItem[]>([])
  const [attention, setAttention] = useState<AttentionRow[]>([])
  const [loading, setLoading] = useState(true)
  const [firstLoad, setFirstLoad] = useState(true)
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const [expandedId, setExpandedId] = useState<string | null>(null)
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
    apiGet<{ items: AttentionRow[] }>('/api/inbox')
      .then((r) => setAttention(r.items ?? []))
      .catch(() => {})
  }

  useEffect(() => {
    setFirstLoad(true)
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [team])
  useLiveRefresh(['work_item', 'attention'], load)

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

  // A thread's gold flag: `blocked` wins, otherwise the kind of the
  // highest-scoring attention item pointing at it.
  const flagByItemId = useMemo(() => {
    const m = new Map<string, string>()
    for (const a of [...attention].sort((x, y) => Number(x.score) - Number(y.score))) {
      const wid = a.ref?.workItemId
      if (wid && FLAG_LABEL[a.kind]) m.set(wid, FLAG_LABEL[a.kind])
    }
    return m
  }, [attention])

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
      else if (expandedId) setExpandedId(null)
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

  if (firstLoad) return <ScreenSkeleton />

  const selectedItems = [...selection.selected].map((id) => itemsById.get(id)).filter(Boolean) as WorkItem[]
  const commonTeamId = selectedItems.length > 0 && selectedItems.every((i) => i.team_id === selectedItems[0].team_id) ? selectedItems[0].team_id : null
  const bulkStatusOptions = commonTeamId ? boot.states.filter((s) => s.team_id === commonTeamId) : null

  const closed = new Set(['completed', 'canceled'])
  const openCount = scoped.filter((i) => !closed.has(stateById.get(i.state_id)?.category ?? '')).length
  const wantingCount = [...flagByItemId.keys()].filter((id) => itemsById.has(id)).length
  const delegatedCount = scoped.filter((i) => i.delegate_agent_id).length
  const topScore = attention.length ? Math.max(...attention.map((a) => Number(a.score))) : null
  const meanTrust = boot.agents.length
    ? Math.round(boot.agents.reduce((s, a) => s + Number(a.trust_score), 0) / boot.agents.length)
    : null

  const today = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })
  const eyebrow = [SCOPE_EYEBROW[scope], team, today].filter(Boolean).join(' · ')

  return (
    <div ref={containerRef} className="screen">
      <PageHead
        eyebrow={eyebrow}
        size={46}
        pad={30}
        title={headline(scope, openCount, wantingCount)
          .split('\n')
          .map((line, i, all) => (
            <span key={i}>
              {line}
              {i < all.length - 1 && <br />}
            </span>
          ))}
        aside={
          <>
            {topScore != null && <StatNumeral value={topScore.toFixed(1)} label="top score" />}
            <StatNumeral value={delegatedCount} label="delegated" />
            {meanTrust != null && <StatNumeral value={meanTrust} label="mean trust" />}
          </>
        }
      />

      {loading && <div className="micro" style={{ paddingTop: 16 }}>Syncing…</div>}

      {scoped.length === 0 && (
        <EmptyState
          eyebrow={scope === 'triage' ? 'Triage' : 'The ledger'}
          title={scope === 'triage' ? 'Nothing waiting on triage.' : 'No threads here yet.'}
          description={
            scope === 'triage'
              ? 'Tickets drafted from Slack threads and incidents land here for a human to sort before anyone works them.'
              : 'Nothing matches this view. Open one yourself, or wait for a delegate to file work into the ledger.'
          }
          action={
            <button className="btn btn-primary" onClick={() => openCreateDialog({})}>
              New thread
            </button>
          }
        />
      )}

      {sortedGroupKeys.map((stateId) => {
        const state = stateById.get(stateId)
        const t = state ? teamById.get(state.team_id) : undefined
        const rows = groups.get(stateId)!
        return (
          <section key={stateId}>
            <GroupHeader
              label={`${t ? `${t.key} · ` : ''}${state?.name ?? 'Unknown'}`}
              count={rows.length}
              category={state?.category}
              onCreate={() => openCreateDialog({ teamId: state?.team_id })}
            />
            {rows.map((item) => (
              <IssueRow
                key={item.id}
                item={item}
                boot={boot}
                focused={focusedId === item.id}
                selected={selection.isSelected(item.id)}
                expanded={expandedId === item.id}
                flag={item.blocked ? 'blocked' : (flagByItemId.get(item.id) ?? null)}
                activeMenu={activeMenu?.itemId === item.id ? activeMenu.menu : null}
                onSetActiveMenu={(m) => setActiveMenu(m ? { itemId: item.id, menu: m } : null)}
                onOpen={() => navigate(`/issue/${item.identifier}`)}
                onToggleExpand={() => setExpandedId((cur) => (cur === item.id ? null : item.id))}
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
                onChangeState={(nextStateId) => {
                  const s = boot.states.find((x) => x.id === nextStateId)
                  applyPatch(item.id, { state_id: nextStateId } as any, { stateId: nextStateId, category: s?.category })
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
          </section>
        )
      })}

      <BulkBar
        count={selection.count}
        statusOptions={bulkStatusOptions}
        labels={boot.labels}
        onSetStatus={async (stateId) => {
          const s = boot.states.find((x) => x.id === stateId)
          await Promise.all(selectedItems.map((i) => patchItem(i.id, { stateId, category: s?.category })))
          pushToast(`Moved ${selectedItems.length} thread${selectedItems.length === 1 ? '' : 's'}`)
          load()
        }}
        onSetPriority={async (priority) => {
          await Promise.all(selectedItems.map((i) => patchItem(i.id, { priority })))
          pushToast(`Repriced ${selectedItems.length} thread${selectedItems.length === 1 ? '' : 's'}`)
          load()
        }}
        onAddLabel={async (labelId) => {
          await Promise.all(
            selectedItems.map((i) => patchItem(i.id, { labelIds: [...new Set([...i.labels.map((l) => l.id), labelId])] })),
          )
          pushToast(`Labelled ${selectedItems.length} thread${selectedItems.length === 1 ? '' : 's'}`)
          load()
        }}
        onClear={selection.clear}
      />
    </div>
  )
}
