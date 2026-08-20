import { useState } from 'react'
import { StateIcon, PriorityIcon } from './icons'
import { Micro, LabelChip } from './primitives'
import { StatusMenu, PriorityMenu, AssigneeMenu, DelegateMenu, LabelMenu } from './PropertyMenus'
import { PropertyMenu } from './PropertyMenu'
import { DelegateToClaudeCode } from './DelegateToClaudeCode'
import { resolveActorName, PRIORITY_LABELS, type useBootstrap } from '../lib/bootstrap'
import type { IssueDetailResponse } from '../lib/useIssueDetail'
import { Link } from '../lib/router'

type Boot = ReturnType<typeof useBootstrap>['data']
type ActiveMenu = 'status' | 'priority' | 'assignee' | 'delegate' | 'label' | 'project' | null

/**
 * The thread's right rail, per the mockup: a Properties block of hairline
 * key/value rows, then Delegate confidence as a 52px serif numeral against
 * the delegate's record, then Attached.
 *
 * Every value is a button that opens the same keyboard-driven popover the
 * ledger uses — the rail reads as a list, not a form. Estimate/due-date
 * pickers stay cut, as before (noted in BUILDLOG).
 */
export function PropertiesRail({
  detail,
  boot,
  onPatch,
}: {
  detail: IssueDetailResponse
  boot: Boot
  onPatch: (body: Record<string, unknown>) => void
}) {
  const { item, labels, links, linkedItems, reviewUnits } = detail
  const [activeMenu, setActiveMenu] = useState<ActiveMenu>(null)
  const teamStates = boot.states.filter((s) => s.team_id === item.team_id)
  const team = boot.teams.find((t) => t.id === item.team_id)
  const state = boot.states.find((s) => s.id === item.state_id)
  const assignee = item.assignee_user_id ? boot.users.find((u) => u.id === item.assignee_user_id) : undefined
  const delegate = item.delegate_agent_id ? boot.agents.find((a) => a.id === item.delegate_agent_id) : undefined
  const project = item.project_id ? boot.projects.find((p) => p.id === item.project_id) : undefined
  const labelIds = labels.map((l) => l.id)
  const linkedById = new Map(linkedItems.map((li) => [li.id, li]))

  const prLinks = links.filter((l) => l.kind === 'pr')
  const threadLinks = links.filter((l) => l.kind === 'slack_thread')
  const blockLinks = links.filter((l) => l.kind === 'blocks' || l.kind === 'blocked_by')
  const hasAttached = prLinks.length > 0 || threadLinks.length > 0 || blockLinks.length > 0 || reviewUnits.length > 0

  /** A rail row: tracked uppercase key, right-aligned value, on a hairline. */
  const row = (label: string, content: React.ReactNode) => (
    <div className="prop-row">
      <span className="k">{label}</span>
      <span className="v">{content}</span>
    </div>
  )

  /** Values are quiet buttons — no borders, inheriting the rail's type. */
  const valueBtn = (content: React.ReactNode) => (
    <button
      className="btn-quiet"
      style={{
        fontSize: 12.5,
        letterSpacing: 0,
        textTransform: 'none',
        color: 'var(--ink-2)',
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
      }}
    >
      {content}
    </button>
  )

  return (
    <div style={{ width: 300, flexShrink: 0, borderLeft: '1px solid var(--rule)', padding: '38px 28px' }}>
      <Micro style={{ marginBottom: 14 }}>Properties</Micro>

      {row(
        'Status',
        <StatusMenu
          trigger={valueBtn(
            <>
              <StateIcon category={state?.category ?? 'backlog'} /> {state?.name ?? '—'}
            </>,
          )}
          states={teamStates}
          currentStateId={item.state_id}
          onChange={(stateId) => {
            const s = boot.states.find((x) => x.id === stateId)
            onPatch({ stateId, category: s?.category })
          }}
          open={activeMenu === 'status'}
          onOpenChange={(o) => setActiveMenu(o ? 'status' : null)}
          align="end"
        />,
      )}
      {row(
        'Priority',
        <PriorityMenu
          trigger={valueBtn(
            <>
              <PriorityIcon priority={item.priority} /> {PRIORITY_LABELS[item.priority] ?? '—'}
            </>,
          )}
          currentPriority={item.priority}
          onChange={(priority) => onPatch({ priority })}
          open={activeMenu === 'priority'}
          onOpenChange={(o) => setActiveMenu(o ? 'priority' : null)}
          align="end"
        />,
      )}
      {row(
        'Assignee',
        <AssigneeMenu
          trigger={valueBtn(assignee?.name ?? 'Unassigned')}
          users={boot.users}
          currentUserId={item.assignee_user_id}
          onChange={(assigneeUserId) => onPatch({ assigneeUserId })}
          open={activeMenu === 'assignee'}
          onOpenChange={(o) => setActiveMenu(o ? 'assignee' : null)}
          align="end"
        />,
      )}
      {row(
        'Delegate',
        <DelegateMenu
          trigger={valueBtn(
            <span style={{ color: delegate ? 'var(--accent)' : undefined }}>{delegate?.display_name ?? 'No delegate'}</span>,
          )}
          agents={boot.agents}
          currentAgentId={item.delegate_agent_id}
          onChange={(delegateAgentId) => onPatch({ delegateAgentId })}
          open={activeMenu === 'delegate'}
          onOpenChange={(o) => setActiveMenu(o ? 'delegate' : null)}
          align="end"
        />,
      )}
      {row('Team', team ? `${team.key} · ${team.name}` : '—')}
      {row(
        'Project',
        <PropertyMenu
          trigger={valueBtn(project?.name ?? 'None')}
          items={boot.projects.map((p) => ({ id: p.id, label: p.name }))}
          selectedIds={item.project_id ? [item.project_id] : []}
          onSelect={(projectId) => onPatch({ projectId })}
          clearable
          clearLabel="No project"
          onClear={() => onPatch({ projectId: null })}
          placeholder="Add to a project…"
          open={activeMenu === 'project'}
          onOpenChange={(o) => setActiveMenu(o ? 'project' : null)}
          align="end"
        />,
      )}
      {row(
        'Labels',
        <LabelMenu
          trigger={
            <button
              className="btn-quiet"
              style={{
                display: 'inline-flex',
                gap: 5,
                flexWrap: 'wrap',
                justifyContent: 'flex-end',
                textTransform: 'none',
                letterSpacing: 0,
                fontSize: 12.5,
                color: 'var(--ink-2)',
              }}
            >
              {labels.length ? labels.map((l) => <LabelChip key={l.id} label={l} />) : 'None'}
            </button>
          }
          labels={boot.labels}
          selectedIds={labelIds}
          onToggle={(labelId) => {
            const next = labelIds.includes(labelId) ? labelIds.filter((id) => id !== labelId) : [...labelIds, labelId]
            onPatch({ labelIds: next })
          }}
          open={activeMenu === 'label'}
          onOpenChange={(o) => setActiveMenu(o ? 'label' : null)}
          align="end"
        />,
      )}
      {row(
        'Created',
        `${resolveActorName(item.created_by_type, item.created_by_id, boot)}${item.created_by_type === 'agent' ? ' via MCP' : ''}`,
      )}

      {delegate && (
        <div style={{ marginTop: 32 }}>
          <Micro style={{ marginBottom: 12 }}>Delegate confidence</Micro>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 12 }}>
            <span className="num" style={{ fontSize: 52, lineHeight: 0.9 }}>
              {Math.round(Number(delegate.trust_score))}
            </span>
            <span style={{ fontSize: 11.5, color: 'var(--ink-faint)', lineHeight: 1.5 }}>
              {delegate.display_name}
              <br />
              {delegate.status}
              <br />
              <Link to={`/agents/${delegate.name}`} style={{ color: 'var(--accent)' }}>
                the record
              </Link>
            </span>
          </div>
        </div>
      )}

      {hasAttached && (
        <div style={{ marginTop: 32 }}>
          <Micro style={{ marginBottom: 12 }}>Attached</Micro>
          {prLinks.map((l) => (
            <div key={l.id} style={{ fontSize: 12.5, color: 'var(--ink-2)', padding: '6px 0' }}>
              {l.target.repo}#{l.target.number}
            </div>
          ))}
          {threadLinks.map((l) => (
            <div key={l.id} style={{ fontSize: 12.5, color: 'var(--ink-2)', padding: '6px 0' }}>
              {l.target.channel} thread
            </div>
          ))}
          {blockLinks.map((l) => {
            const target = l.target?.workItemId ? linkedById.get(l.target.workItemId) : undefined
            return (
              <div key={l.id} style={{ fontSize: 12.5, padding: '6px 0' }}>
                <Link
                  to={target ? `/issue/${target.identifier}` : '#'}
                  style={{ color: l.kind === 'blocked_by' ? 'var(--flag)' : 'var(--ink-2)' }}
                >
                  {l.kind === 'blocked_by' ? 'Blocked by ' : 'Blocks '}
                  {target?.identifier ?? '?'}
                </Link>
              </div>
            )
          })}
          {reviewUnits.length > 0 && (
            <div style={{ fontSize: 12.5, color: 'var(--ink-2)', padding: '6px 0' }}>
              {reviewUnits.length} review unit{reviewUnits.length === 1 ? '' : 's'}
            </div>
          )}
        </div>
      )}

      <div style={{ marginTop: 32 }}>
        <Micro style={{ marginBottom: 12 }}>Hand to a session</Micro>
        <DelegateToClaudeCode itemId={item.id} identifier={item.identifier} onDelegated={() => onPatch({})} />
      </div>
    </div>
  )
}
