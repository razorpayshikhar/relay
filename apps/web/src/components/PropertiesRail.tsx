import { StateIcon, PriorityIcon } from './icons'
import { Avatar, AgentDiamond, ProvenanceBadge } from './Avatar'
import { LabelPill } from './primitives'
import { StatusMenu, PriorityMenu, AssigneeMenu, DelegateMenu, LabelMenu } from './PropertyMenus'
import { PropertyMenu } from './PropertyMenu'
import { DelegateToClaudeCode } from './DelegateToClaudeCode'
import { resolveActorName, type useBootstrap } from '../lib/bootstrap'
import type { IssueDetailResponse } from '../lib/useIssueDetail'
import { Link } from '../lib/router'
import { useState } from 'react'

type Boot = ReturnType<typeof useBootstrap>['data']
type ActiveMenu = 'status' | 'priority' | 'assignee' | 'delegate' | 'label' | 'project' | null

/** Right rail — spec §5.6: Status, Priority, Assignee (human), Delegate
 * (agent), Labels, Project, Provenance (read-only), Links. Estimate/due-date
 * pickers are cut per the task brief's item #4 scope (status/assignee-or-
 * delegate/priority/label only) — noted in BUILDLOG. */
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
  const assignee = item.assignee_user_id ? boot.users.find((u) => u.id === item.assignee_user_id) : undefined
  const delegate = item.delegate_agent_id ? boot.agents.find((a) => a.id === item.delegate_agent_id) : undefined
  const project = item.project_id ? boot.projects.find((p) => p.id === item.project_id) : undefined
  const labelIds = labels.map((l) => l.id)
  const linkedById = new Map(linkedItems.map((li) => [li.id, li]))
  const stateById = new Map(boot.states.map((s) => [s.id, s]))

  const prLinks = links.filter((l) => l.kind === 'pr')
  const threadLinks = links.filter((l) => l.kind === 'slack_thread')
  const blockLinks = links.filter((l) => l.kind === 'blocks' || l.kind === 'blocked_by')

  const row = (label: string, content: React.ReactNode) => (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '7px 0', borderBottom: '1px solid var(--border-subtle)' }}>
      <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{label}</span>
      <span>{content}</span>
    </div>
  )

  return (
    <div style={{ width: 280, flexShrink: 0, borderLeft: '1px solid var(--border-default)', padding: '16px 16px' }}>
      {row(
        'Status',
        <StatusMenu
          trigger={
            <button className="icon-btn">
              <StateIcon category={stateById.get(item.state_id)?.category ?? 'backlog'} color={stateById.get(item.state_id)?.color ?? 'var(--gray)'} />
              {stateById.get(item.state_id)?.name ?? '—'}
            </button>
          }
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
          trigger={
            <button className="icon-btn">
              <PriorityIcon priority={item.priority} />
              {['No priority', 'Urgent', 'High', 'Medium', 'Low'][item.priority] ?? '—'}
            </button>
          }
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
          trigger={
            <button className="icon-btn">
              {assignee ? <Avatar name={assignee.name} color={assignee.avatar_color} size={16} /> : null}
              {assignee?.name ?? 'Unassigned'}
            </button>
          }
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
          trigger={
            <button className="icon-btn">
              {delegate ? <AgentDiamond color={delegate.avatar_color} label={delegate.display_name} size={16} /> : null}
              {delegate?.display_name ?? 'No delegate'}
            </button>
          }
          agents={boot.agents}
          currentAgentId={item.delegate_agent_id}
          onChange={(delegateAgentId) => onPatch({ delegateAgentId })}
          open={activeMenu === 'delegate'}
          onOpenChange={(o) => setActiveMenu(o ? 'delegate' : null)}
          align="end"
        />,
      )}
      {row(
        'Labels',
        <LabelMenu
          trigger={
            <button className="icon-btn" style={{ flexWrap: 'wrap' }}>
              {labels.length ? labels.map((l) => <LabelPill key={l.id} label={l} />) : 'None'}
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
        'Project',
        <PropertyMenu
          trigger={<button className="icon-btn">{project?.name ?? 'None'}</button>}
          items={boot.projects.map((p) => ({ id: p.id, label: p.name }))}
          selectedIds={item.project_id ? [item.project_id] : []}
          onSelect={(projectId) => onPatch({ projectId })}
          clearable
          clearLabel="No project"
          onClear={() => onPatch({ projectId: null })}
          placeholder="Add to project…"
          open={activeMenu === 'project'}
          onOpenChange={(o) => setActiveMenu(o ? 'project' : null)}
          align="end"
        />,
      )}

      <div style={{ marginTop: 14, paddingTop: 10, borderTop: '1px solid var(--border-subtle)' }}>
        <div style={{ fontSize: 11, color: 'var(--text-faint)', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.06em' }}>Agent handoff</div>
        <DelegateToClaudeCode itemId={item.id} identifier={item.identifier} onDelegated={() => onPatch({})} />
      </div>

      <div style={{ marginTop: 14, paddingTop: 10, borderTop: '1px solid var(--border-subtle)' }}>
        <div style={{ fontSize: 11, color: 'var(--text-faint)', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.06em' }}>Provenance</div>
        <ProvenanceBadge actorType={item.created_by_type} actorId={resolveActorName(item.created_by_type, item.created_by_id, boot)} />
      </div>

      {(prLinks.length > 0 || threadLinks.length > 0 || blockLinks.length > 0 || reviewUnits.length > 0) && (
        <div style={{ marginTop: 14, paddingTop: 10, borderTop: '1px solid var(--border-subtle)' }}>
          <div style={{ fontSize: 11, color: 'var(--text-faint)', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.06em' }}>Links</div>
          {prLinks.map((l) => (
            <div key={l.id} className="pill" style={{ marginBottom: 6, display: 'block', width: 'fit-content' }}>
              PR {l.target.repo}#{l.target.number}
            </div>
          ))}
          {threadLinks.map((l) => (
            <div key={l.id} className="pill" style={{ marginBottom: 6, display: 'block', width: 'fit-content' }}>
              💬 {l.target.channel}
            </div>
          ))}
          {blockLinks.map((l) => {
            const target = l.target?.workItemId ? linkedById.get(l.target.workItemId) : undefined
            return (
              <Link key={l.id} to={target ? `/issue/${target.identifier}` : '#'}>
                <div className="pill" style={{ marginBottom: 6, color: l.kind === 'blocked_by' ? 'var(--red)' : 'var(--text-secondary)' }}>
                  {l.kind === 'blocked_by' ? '⛔ blocked by' : '🚧 blocks'} {target?.identifier ?? '?'}
                </div>
              </Link>
            )
          })}
        </div>
      )}
    </div>
  )
}
