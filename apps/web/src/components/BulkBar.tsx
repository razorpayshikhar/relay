import { useState } from 'react'
import { StatusMenu, PriorityMenu, LabelMenu } from './PropertyMenus'
import { Kbd } from './primitives'
import type { BootstrapData } from '../lib/bootstrap'

type BulkMenu = 'status' | 'priority' | 'label' | null

/** Selection summary bar (spec §5.4: "bottom-center with bulk actions").
 * Status is only offered when every selected item shares one team (workflow
 * states are per-team) — otherwise the button is disabled with a tooltip
 * rather than silently applying a foreign team's state id. */
export function BulkBar({
  count,
  statusOptions,
  labels,
  onSetStatus,
  onSetPriority,
  onAddLabel,
  onClear,
}: {
  count: number
  statusOptions: BootstrapData['states'] | null
  labels: BootstrapData['labels']
  onSetStatus: (stateId: string) => void
  onSetPriority: (priority: number) => void
  onAddLabel: (labelId: string) => void
  onClear: () => void
}) {
  const [menu, setMenu] = useState<BulkMenu>(null)
  if (count === 0) return null

  return (
    <div
      className="card"
      style={{
        position: 'fixed',
        bottom: 20,
        left: '50%',
        transform: 'translateX(-50%)',
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: '8px 12px',
        zIndex: 900,
        boxShadow: 'var(--shadow-popover)',
      }}
    >
      <span style={{ fontSize: 12, fontWeight: 590, color: 'var(--text-primary)' }}>{count} selected</span>
      <StatusMenu
        trigger={
          <button className="btn" disabled={!statusOptions} title={statusOptions ? undefined : 'Select issues from a single team to bulk-change status'}>
            Status <Kbd>s</Kbd>
          </button>
        }
        states={statusOptions ?? []}
        currentStateId=""
        onChange={onSetStatus}
        open={menu === 'status'}
        onOpenChange={(o) => setMenu(o ? 'status' : null)}
      />
      <PriorityMenu
        trigger={
          <button className="btn">
            Priority <Kbd>p</Kbd>
          </button>
        }
        currentPriority={-1}
        onChange={onSetPriority}
        open={menu === 'priority'}
        onOpenChange={(o) => setMenu(o ? 'priority' : null)}
      />
      <LabelMenu
        trigger={
          <button className="btn">
            Label <Kbd>l</Kbd>
          </button>
        }
        labels={labels}
        selectedIds={[]}
        onToggle={onAddLabel}
        open={menu === 'label'}
        onOpenChange={(o) => setMenu(o ? 'label' : null)}
      />
      <button className="btn" onClick={onClear}>
        Clear <Kbd>esc</Kbd>
      </button>
    </div>
  )
}
