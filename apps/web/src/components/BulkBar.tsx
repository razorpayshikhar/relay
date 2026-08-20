import { useState } from 'react'
import { StatusMenu, PriorityMenu, LabelMenu } from './PropertyMenus'
import type { BootstrapData } from '../lib/bootstrap'

type BulkMenu = 'status' | 'priority' | 'label' | null

/**
 * The selection bar — bottom-centre, on the paper-2 surface with a hairline,
 * counted in the display serif so it reads as part of the same design rather
 * than a floating toolbar.
 *
 * Status is only offered when every selected thread shares one team (workflow
 * states are per-team) — otherwise the control is disabled with a tooltip
 * rather than silently applying a foreign team's state id.
 */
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
      style={{
        position: 'fixed',
        bottom: 24,
        left: '50%',
        transform: 'translateX(-50%)',
        display: 'flex',
        alignItems: 'center',
        gap: 22,
        padding: '14px 24px',
        background: 'var(--paper-2)',
        border: '1px solid var(--rule-strong)',
        borderRadius: 'var(--radius)',
        boxShadow: 'var(--lift)',
        zIndex: 900,
      }}
    >
      <span style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
        <span className="num" style={{ fontSize: 22 }}>
          {count}
        </span>
        <span className="micro">selected</span>
      </span>

      <div style={{ width: 1, height: 22, background: 'var(--rule)' }} />

      <StatusMenu
        trigger={
          <button
            className="btn-quiet"
            disabled={!statusOptions}
            title={statusOptions ? undefined : 'Select threads from a single team to move them together'}
            style={{ opacity: statusOptions ? 1 : 0.45 }}
          >
            Move s
          </button>
        }
        states={statusOptions ?? []}
        currentStateId=""
        onChange={onSetStatus}
        open={menu === 'status'}
        onOpenChange={(o) => setMenu(o ? 'status' : null)}
      />
      <PriorityMenu
        trigger={<button className="btn-quiet">Reprice p</button>}
        currentPriority={-1}
        onChange={onSetPriority}
        open={menu === 'priority'}
        onOpenChange={(o) => setMenu(o ? 'priority' : null)}
      />
      <LabelMenu
        trigger={<button className="btn-quiet">Label l</button>}
        labels={labels}
        selectedIds={[]}
        onToggle={onAddLabel}
        open={menu === 'label'}
        onOpenChange={(o) => setMenu(o ? 'label' : null)}
      />
      <button className="btn-quiet" onClick={onClear}>
        Clear esc
      </button>
    </div>
  )
}
