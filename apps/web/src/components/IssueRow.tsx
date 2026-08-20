import { Micro, LabelChip } from './primitives'
import { StatusMenu, PriorityMenu, AssigneeMenu, DelegateMenu, LabelMenu } from './PropertyMenus'
import { StateIcon, PriorityIcon } from './icons'
import type { WorkItem } from '../lib/types'
import type { BootstrapData } from '../lib/bootstrap'
import { parseTimestamp, timeAgo, PRIORITY_LABELS } from '../lib/bootstrap'

export type ActiveMenu = 'status' | 'priority' | 'assignee' | 'delegate' | 'label' | null

/**
 * A sentence about where a thread stands, from the fields the list payload
 * actually carries. The design's register: declarative, no filler.
 */
function summarize(f: {
  team?: string
  state?: string
  priority: number
  delegate?: string
  assignee?: string
  blocked: boolean
}): string {
  const parts: string[] = []
  if (f.state && f.team) parts.push(`${f.state} on ${f.team}`)
  else if (f.state) parts.push(f.state)
  if (f.priority > 0) parts.push(`${(PRIORITY_LABELS[f.priority] ?? '').toLowerCase()} priority`)
  const first = parts.length ? `${parts.join(', ')}.` : ''

  let who: string
  if (f.delegate && f.assignee) who = `${f.delegate} is working it; ${f.assignee} is accountable.`
  else if (f.delegate) who = `${f.delegate} is working it, with nobody accountable yet.`
  else if (f.assignee) who = `${f.assignee} owns it, no delegate.`
  else who = 'Nobody owns it yet.'

  const blocked = f.blocked ? ' It is blocked.' : ''
  return `${first} ${who}${blocked}`.trim()
}

export interface IssueRowProps {
  item: WorkItem
  boot: BootstrapData
  focused: boolean
  selected: boolean
  expanded: boolean
  flag?: string | null
  activeMenu: ActiveMenu
  onSetActiveMenu: (m: ActiveMenu) => void
  onOpen: () => void
  onToggleExpand: () => void
  onClick: (e: React.MouseEvent) => void
  onChangeState: (stateId: string) => void
  onChangePriority: (priority: number) => void
  onChangeAssignee: (userId: string | null) => void
  onChangeDelegate: (agentId: string | null) => void
  onChangeLabels: (labelIds: string[]) => void
}

/**
 * A ledger row, per the mockup: identifier (74px) · title with an optional
 * gold flag · owner · age. No status dot, no priority glyph, no avatar in the
 * row itself — the design carries hierarchy typographically and reserves
 * colour for `--flag`.
 *
 * Expanding a row inline (caret in the identifier cell) reveals the same
 * anatomy the mockup shows: the description, the Provenance trail, actions,
 * and a properties column with Delegate confidence. Clicking anywhere else
 * still opens the thread, so nothing about the existing interaction changed.
 */
export function IssueRow({
  item,
  boot,
  focused,
  selected,
  expanded,
  flag,
  activeMenu,
  onSetActiveMenu,
  onOpen,
  onToggleExpand,
  onClick,
  onChangeState,
  onChangePriority,
  onChangeAssignee,
  onChangeDelegate,
  onChangeLabels,
}: IssueRowProps) {
  const state = boot.states.find((s) => s.id === item.state_id)
  const teamStates = boot.states.filter((s) => s.team_id === item.team_id)
  const team = boot.teams.find((t) => t.id === item.team_id)
  const assignee = item.assignee_user_id ? boot.users.find((u) => u.id === item.assignee_user_id) : undefined
  const delegate = item.delegate_agent_id ? boot.agents.find((a) => a.id === item.delegate_agent_id) : undefined
  const project = item.project_id ? boot.projects.find((p) => p.id === item.project_id) : undefined
  const labelIds = item.labels.map((l) => l.id)

  // "oncall-bot → you" when a delegate is working something a human owns.
  const owner = delegate
    ? assignee
      ? `${delegate.display_name} → ${assignee.name}`
      : delegate.display_name
    : (assignee?.name ?? 'Unassigned')

  return (
    <div
      className={`ledger-row${focused ? ' focused' : ''}${selected ? ' selected' : ''}${expanded ? ' open' : ''}`}
      onClick={onClick}
      onDoubleClick={onOpen}
      tabIndex={-1}
      data-identifier={item.identifier}
    >
      <div className="ledger-row-grid">
        <span
          role="button"
          tabIndex={0}
          className="identifier"
          title={expanded ? 'Collapse' : 'Expand inline'}
          onClick={(e) => {
            e.stopPropagation()
            onToggleExpand()
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.stopPropagation()
              e.preventDefault()
              onToggleExpand()
            }
          }}
          style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'baseline', gap: 5 }}
        >
          <span
            aria-hidden
            style={{
              display: 'inline-block',
              fontSize: 8,
              transform: expanded ? 'rotate(90deg)' : 'none',
              transition: 'transform 200ms var(--ease)',
              color: 'var(--ink-faint)',
            }}
          >
            ▶
          </span>
          {item.identifier}
        </span>

        <span style={{ display: 'flex', alignItems: 'baseline', gap: 12, minWidth: 0 }}>
          <span className="ledger-title">{item.title}</span>
          {flag && (
            <span style={{ fontSize: 10, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'var(--flag)', whiteSpace: 'nowrap' }}>
              {flag}
            </span>
          )}
          {item.labels.slice(0, 2).map((l) => (
            <LabelChip key={l.id} label={l} />
          ))}
        </span>

        <span style={{ display: 'flex', alignItems: 'baseline', gap: 22, whiteSpace: 'nowrap' }}>
          <span style={{ fontSize: 12, color: delegate ? 'var(--accent)' : 'var(--ink-mute)' }}>{owner}</span>
          <span
            style={{ fontSize: 12, color: 'var(--ink-faint)', fontVariantNumeric: 'tabular-nums', width: 34, textAlign: 'right' }}
            title={parseTimestamp(item.updated_at).toLocaleString()}
          >
            {timeAgo(item.updated_at)}
          </span>
        </span>
      </div>

      {expanded && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{ padding: '6px 22px 30px 122px', display: 'grid', gridTemplateColumns: '1fr 232px', gap: 52 }}
        >
          <div style={{ minWidth: 0 }}>
            {/* GET /api/items deliberately doesn't carry descriptions, so the
                inline expand states what the ledger actually knows rather
                than fetching prose per row. The thread has the full text. */}
            <p style={{ margin: '0 0 18px', fontSize: 14, lineHeight: 1.62, color: 'var(--ink-2)', maxWidth: '60ch', textWrap: 'pretty' }}>
              {summarize({ team: team?.name, state: state?.name, priority: item.priority, delegate: delegate?.display_name, assignee: assignee?.name, blocked: item.blocked })}
            </p>
            <div className="rule" style={{ marginBottom: 16 }} />
            <Micro style={{ marginBottom: 12 }}>Properties</Micro>
            <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', alignItems: 'center' }}>
              <StatusMenu
                trigger={
                  <button className="btn btn-small" onClick={(e) => e.stopPropagation()}>
                    <StateIcon category={state?.category ?? 'backlog'} /> {state?.name ?? '—'}
                  </button>
                }
                states={teamStates}
                currentStateId={item.state_id}
                onChange={onChangeState}
                open={activeMenu === 'status'}
                onOpenChange={(o) => onSetActiveMenu(o ? 'status' : null)}
              />
              <PriorityMenu
                trigger={
                  <button className="btn btn-small" onClick={(e) => e.stopPropagation()}>
                    <PriorityIcon priority={item.priority} /> {PRIORITY_LABELS[item.priority] ?? '—'}
                  </button>
                }
                currentPriority={item.priority}
                onChange={onChangePriority}
                open={activeMenu === 'priority'}
                onOpenChange={(o) => onSetActiveMenu(o ? 'priority' : null)}
              />
              <AssigneeMenu
                trigger={
                  <button className="btn btn-small" onClick={(e) => e.stopPropagation()}>
                    {assignee?.name ?? 'Unassigned'}
                  </button>
                }
                users={boot.users}
                currentUserId={item.assignee_user_id}
                onChange={onChangeAssignee}
                open={activeMenu === 'assignee'}
                onOpenChange={(o) => onSetActiveMenu(o ? 'assignee' : null)}
              />
              <DelegateMenu
                trigger={
                  <button className="btn btn-small" onClick={(e) => e.stopPropagation()}>
                    {delegate?.display_name ?? 'No delegate'}
                  </button>
                }
                agents={boot.agents}
                currentAgentId={item.delegate_agent_id}
                onChange={onChangeDelegate}
                open={activeMenu === 'delegate'}
                onOpenChange={(o) => onSetActiveMenu(o ? 'delegate' : null)}
              />
              <LabelMenu
                trigger={
                  <button className="btn btn-small" onClick={(e) => e.stopPropagation()}>
                    {item.labels.length ? item.labels.map((l) => l.name).join(', ') : 'No labels'}
                  </button>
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
            </div>
            <div style={{ display: 'flex', gap: 10, marginTop: 22 }}>
              <button className="btn btn-primary" onClick={onOpen}>
                Open the thread
              </button>
            </div>
          </div>

          <div>
            <div className="prop-row">
              <span className="k">Team</span>
              <span className="v">{team ? `${team.key} · ${team.name}` : '—'}</span>
            </div>
            <div className="prop-row">
              <span className="k">Status</span>
              <span className="v">{state?.name ?? '—'}</span>
            </div>
            <div className="prop-row">
              <span className="k">Priority</span>
              <span className="v">{PRIORITY_LABELS[item.priority] ?? '—'}</span>
            </div>
            <div className="prop-row">
              <span className="k">Assignee</span>
              <span className="v">{assignee?.name ?? 'Unassigned'}</span>
            </div>
            <div className="prop-row">
              <span className="k">Delegate</span>
              <span className="v">{delegate?.display_name ?? 'None'}</span>
            </div>
            <div className="prop-row">
              <span className="k">Project</span>
              <span className="v">{project?.name ?? 'None'}</span>
            </div>

            {delegate && (
              <div style={{ marginTop: 22 }}>
                <Micro style={{ marginBottom: 10 }}>Delegate confidence</Micro>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
                  <span className="num" style={{ fontSize: 40 }}>
                    {Math.round(Number(delegate.trust_score))}
                  </span>
                  <span style={{ fontSize: 11.5, color: 'var(--ink-faint)', lineHeight: 1.4 }}>
                    {delegate.display_name}
                    <br />
                    {delegate.status}
                  </span>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
