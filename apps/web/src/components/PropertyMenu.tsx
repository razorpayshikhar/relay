import * as Popover from '@radix-ui/react-popover'
import { useMemo, useState, type ReactNode } from 'react'

export interface PropertyMenuItem {
  id: string
  label: string
  icon?: ReactNode
  meta?: ReactNode
}

export interface PropertyMenuProps {
  trigger: ReactNode
  items: PropertyMenuItem[]
  selectedIds?: string[]
  multi?: boolean
  onSelect?: (id: string) => void
  onToggle?: (id: string) => void
  placeholder?: string
  emptyLabel?: string
  clearable?: boolean
  clearLabel?: string
  onClear?: () => void
  open?: boolean
  onOpenChange?: (open: boolean) => void
  align?: 'start' | 'end' | 'center'
}

/**
 * The one generic searchable popover menu behind every property picker
 * (status/assignee/delegate/priority/labels) — spec §5.6: "every property
 * edit = keyboard-driven popover (same component as palette list)". Radix
 * Popover gives focus trapping, outside-click, and Escape-to-close for
 * free; the filtering/list is hand-rolled (cmdk is reserved for the command
 * palette itself, which needs its richer scoring).
 */
export function PropertyMenu({
  trigger,
  items,
  selectedIds = [],
  multi = false,
  onSelect,
  onToggle,
  placeholder = 'Search…',
  emptyLabel = 'No matches',
  clearable,
  clearLabel = '— No selection —',
  onClear,
  open,
  onOpenChange,
  align = 'start',
}: PropertyMenuProps) {
  const [query, setQuery] = useState('')
  const [internalOpen, setInternalOpen] = useState(false)
  const isOpen = open ?? internalOpen
  const setOpen = onOpenChange ?? setInternalOpen

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return items
    return items.filter((i) => i.label.toLowerCase().includes(q))
  }, [items, query])

  return (
    <Popover.Root
      open={isOpen}
      onOpenChange={(o) => {
        setOpen(o)
        if (!o) setQuery('')
      }}
    >
      <Popover.Trigger asChild>{trigger}</Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align={align}
          sideOffset={6}
          className="popover-menu"
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <div style={{ padding: '4px 16px 12px', borderBottom: '1px solid var(--rule)' }}>
            <input
              autoFocus
              className="input-bare"
              style={{ fontSize: 13 }}
              placeholder={placeholder}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setOpen(false)
                e.stopPropagation() // don't let global keymap react to typed letters
              }}
            />
          </div>
          <div style={{ maxHeight: 260, overflowY: 'auto', paddingTop: 6 }}>
            {clearable && (
              <div
                className="menu-item"
                role="button"
                tabIndex={0}
                onClick={() => {
                  onClear?.()
                  setOpen(false)
                }}
              >
                <span style={{ flex: 1, color: 'var(--ink-faint)' }}>{clearLabel}</span>
              </div>
            )}
            {filtered.length === 0 && (
              <div style={{ padding: '8px 16px', fontSize: 12, color: 'var(--ink-faint)' }}>{emptyLabel}</div>
            )}
            {filtered.map((item) => {
              const selected = selectedIds.includes(item.id)
              return (
                <div
                  key={item.id}
                  className="menu-item"
                  role="button"
                  tabIndex={0}
                  data-selected={selected}
                  onClick={() => {
                    if (multi) onToggle?.(item.id)
                    else {
                      onSelect?.(item.id)
                      setOpen(false)
                    }
                  }}
                >
                  {multi && <span style={{ width: 14, textAlign: 'center', color: 'var(--accent-text)' }}>{selected ? '✓' : ''}</span>}
                  {item.icon}
                  <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.label}</span>
                  {item.meta}
                </div>
              )
            })}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
