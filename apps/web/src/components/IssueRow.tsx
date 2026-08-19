import { StateIcon, PriorityIcon } from './icons'
import { Avatar, AgentDiamond } from './Avatar'
import { LabelPill } from './primitives'
import { StatusMenu, PriorityMenu, AssigneeMenu, DelegateMenu, LabelMenu } from './PropertyMenus'
import type { WorkItem } from '../lib/types'
import type { BootstrapData } from '../lib/bootstrap'
import { parseTimestamp, timeAgo } from '../lib/bootstrap'

export type ActiveMenu = 'status' | 'priority' | 'assignee' | 'delegate' | 'label' | null

export interface IssueRowProps {
  item: WorkItem
  boot: BootstrapData
  focused: boolean
  selected: boolean
  activeMenu: ActiveMenu
  onSetActiveMenu: (m: ActiveMenu) => void
  onOpen: () => void
  onClick: (e: React.MouseEvent) => void
  onChangeState: (stateId: string) => void
  onChangePriority: (priority: number) => void
  onChangeAssignee: (userId: string | null) => void
  onChangeDelegate: (agentId: string | null) => void
  onChangeLabels: (labelIds: string[]) => void
}

/** Row anatomy exactly per spec §5.4: priority icon · mono identifier ·
 * state icon · title · blocked/labels · delegate-or-assignee · updated. */
export function IssueRow({
  item,
  boot,
  focused,
  selected,
  activeMenu,
  onSetActiveMenu,
  onOpen,
  onClick,
  onChangeState,
  onChangePriority,
  onChangeAssignee,
  onChangeDelegate,
  onChangeLabels,
}: IssueRowProps) {
  const state = boot.states.find((s) => s.id === item.state_id)
  const teamStates = boot.states.filter((s) => s.team_id === item.team_id)
  const assignee = item.assignee_user_id ? boot.users.find((u) => u.id === item.assignee_user_id) : undefined
  const delegate = item.delegate_agent_id ? boot.agents.find((a) => a.id === item.delegate_agent_id) : undefined
  const labelIds = item.labels.map((l) => l.id)

  return (
    <div
      className={`issue-row${focused ? ' focused' : ''}${selected ? ' selected' : ''}`}
      style={{ gridTemplateColumns: '18px 60px 18px 1fr auto auto auto auto' }}
      onClick={onClick}
      onDoubleClick={onOpen}
      tabIndex={-1}
      data-identifier={item.identifier}
    >
      <PriorityMenu
        trigger={
          <span onClick={(e) => e.stopPropagation()} style={{ display: 'inline-flex', cursor: 'pointer' }}>
            <PriorityIcon priority={item.priority} />
          </span>
        }
        currentPriority={item.priority}
        onChange={onChangePriority}
        open={activeMenu === 'priority'}
        onOpenChange={(o) => onSetActiveMenu(o ? 'priority' : null)}
      />
      <span className="identifier">{item.identifier}</span>
      <StatusMenu
        trigger={
          <span onClick={(e) => e.stopPropagation()} style={{ display: 'inline-flex', cursor: 'pointer' }}>
            <StateIcon category={state?.category ?? 'backlog'} color={state?.color ?? 'var(--gray)'} />
          </span>
        }
        states={teamStates}
        currentStateId={item.state_id}
        onChange={onChangeState}
        open={activeMenu === 'status'}
        onOpenChange={(o) => onSetActiveMenu(o ? 'status' : null)}
      />
      <span
        style={{
          color: 'var(--text-primary)',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          fontWeight: 510,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
        }}
      >
        {item.title}
        {item.blocked && (
          <span className="pill" style={{ color: 'var(--red)', flexShrink: 0 }}>
            blocked
          </span>
        )}
      </span>
      <LabelMenu
        trigger={
          <span onClick={(e) => e.stopPropagation()} style={{ display: 'inline-flex', gap: 4, cursor: 'pointer' }}>
            {item.labels.slice(0, 3).map((l) => (
              <LabelPill key={l.id} label={l} />
            ))}
          </span>
        }
        labels={boot.labels}
        selectedIds={labelIds}
        onToggle={(labelId) => {
          const next = labelIds.includes(labelId) ? labelIds.filter((id) => id !== labelId) : [...labelIds, labelId]
          onChangeLabels(next)
        }}
        open={activeMenu === 'label'}
        onOpenChange={(o) => onSetActiveMenu(o ? 'label' : null)}
      />
      {delegate ? (
        <DelegateMenu
          trigger={
            <span onClick={(e) => e.stopPropagation()} style={{ cursor: 'pointer', display: 'inline-flex' }}>
              <AgentDiamond color={delegate.avatar_color} label={delegate.display_name} />
            </span>
          }
          agents={boot.agents}
          currentAgentId={item.delegate_agent_id}
          onChange={onChangeDelegate}
          open={activeMenu === 'delegate'}
          onOpenChange={(o) => onSetActiveMenu(o ? 'delegate' : null)}
        />
      ) : (
        <AssigneeMenu
          trigger={
            <span onClick={(e) => e.stopPropagation()} style={{ cursor: 'pointer', display: 'inline-flex' }}>
              {assignee ? (
                <Avatar name={assignee.name} color={assignee.avatar_color} />
              ) : (
                <span className="avatar" style={{ background: 'var(--bg-active)', color: 'var(--text-faint)' }}>
                  —
                </span>
              )}
            </span>
          }
          users={boot.users}
          currentUserId={item.assignee_user_id}
          onChange={onChangeAssignee}
          open={activeMenu === 'assignee'}
          onOpenChange={(o) => onSetActiveMenu(o ? 'assignee' : null)}
        />
      )}
      <span style={{ fontSize: 11, color: 'var(--text-faint)', minWidth: 28, textAlign: 'right' }} title={parseTimestamp(item.updated_at).toLocaleString()}>
        {timeAgo(item.updated_at)}
      </span>
    </div>
  )
}
