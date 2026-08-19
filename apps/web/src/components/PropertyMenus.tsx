import type { ReactNode } from 'react'
import { PropertyMenu } from './PropertyMenu'
import { StateIcon, PriorityIcon } from './icons'
import { Avatar, AgentDiamond } from './Avatar'
import { PRIORITY_LABELS, type BootstrapData } from '../lib/bootstrap'

interface MenuWiring {
  trigger: ReactNode
  open?: boolean
  onOpenChange?: (open: boolean) => void
  align?: 'start' | 'end' | 'center'
}

export function StatusMenu({
  states,
  currentStateId,
  onChange,
  ...wiring
}: MenuWiring & { states: BootstrapData['states']; currentStateId: string; onChange: (stateId: string) => void }) {
  const items = states.map((s) => ({ id: s.id, label: s.name, icon: <StateIcon category={s.category} color={s.color} /> }))
  return (
    <PropertyMenu
      {...wiring}
      items={items}
      selectedIds={[currentStateId]}
      onSelect={onChange}
      placeholder="Set status…"
    />
  )
}

export function PriorityMenu({
  currentPriority,
  onChange,
  ...wiring
}: MenuWiring & { currentPriority: number; onChange: (priority: number) => void }) {
  const items = PRIORITY_LABELS.map((label, i) => ({ id: String(i), label, icon: <PriorityIcon priority={i} /> }))
  return (
    <PropertyMenu
      {...wiring}
      items={items}
      selectedIds={[String(currentPriority)]}
      onSelect={(id) => onChange(Number(id))}
      placeholder="Set priority…"
    />
  )
}

/** Assignee is always human (Linear's 2026 delegation model — spec §3, top
 * of file) — this menu only ever lists `users`, never `agents`. */
export function AssigneeMenu({
  users,
  currentUserId,
  onChange,
  ...wiring
}: MenuWiring & { users: BootstrapData['users']; currentUserId: string | null; onChange: (userId: string | null) => void }) {
  const items = users.map((u) => ({
    id: u.id,
    label: u.name,
    icon: <Avatar name={u.name} color={u.avatar_color} size={16} />,
  }))
  return (
    <PropertyMenu
      {...wiring}
      items={items}
      selectedIds={currentUserId ? [currentUserId] : []}
      onSelect={onChange}
      clearable
      clearLabel="Unassigned"
      onClear={() => onChange(null)}
      placeholder="Assign to…"
    />
  )
}

/** Delegate is always an agent, kept in `delegate_agent_id` — a separate
 * field from `assignee_user_id` so an agent can never be "the accountable
 * human". Every row here carries the diamond glyph + "Agent" chip so the
 * picker itself reflects the human/agent distinction, not just the result. */
export function DelegateMenu({
  agents,
  currentAgentId,
  onChange,
  ...wiring
}: MenuWiring & { agents: BootstrapData['agents']; currentAgentId: string | null; onChange: (agentId: string | null) => void }) {
  const items = agents.map((a) => ({
    id: a.id,
    label: a.display_name,
    icon: <AgentDiamond color={a.avatar_color} size={16} label={a.display_name} />,
    meta: (
      <span className="pill" style={{ background: 'var(--agent)', color: '#fff', fontSize: 9, padding: '0 5px' }}>
        Agent
      </span>
    ),
  }))
  return (
    <PropertyMenu
      {...wiring}
      items={items}
      selectedIds={currentAgentId ? [currentAgentId] : []}
      onSelect={onChange}
      clearable
      clearLabel="No delegate"
      onClear={() => onChange(null)}
      placeholder="Delegate to agent…"
    />
  )
}

export function LabelMenu({
  labels,
  selectedIds,
  onToggle,
  ...wiring
}: MenuWiring & { labels: BootstrapData['labels']; selectedIds: string[]; onToggle: (labelId: string) => void }) {
  const items = labels.map((l) => ({
    id: l.id,
    label: l.name,
    icon: <span style={{ width: 8, height: 8, borderRadius: '50%', background: l.color, display: 'inline-block' }} />,
  }))
  return (
    <PropertyMenu
      {...wiring}
      items={items}
      multi
      selectedIds={selectedIds}
      onToggle={onToggle}
      placeholder="Add label…"
      emptyLabel="No labels"
    />
  )
}
