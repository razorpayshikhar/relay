import * as Dialog from '@radix-ui/react-dialog'
import { useStore } from '../lib/store'
import { useKeymap, KEYMAP } from '../lib/keymap'
import { Kbd } from './primitives'

const CATEGORY_ORDER = ['General', 'Navigation', 'Create', 'Issue', 'View', 'List']

function displayKey(k: string): string {
  return k
    .replace('cmd+', '⌘')
    .replace('shift+', '⇧')
    .replace('alt+', '⌥')
    .replace(' ', ' then ')
}

/** `?` (spec §5.10) — categorized grid of every binding in KEYMAP, so this
 * can never drift from what the engine actually matches. */
export function ShortcutOverlay() {
  const { shortcutsOpen, setShortcutsOpen } = useStore()

  useKeymap('shortcuts-overlay', { escape: shortcutsOpen ? () => setShortcutsOpen(false) : undefined }, { blockLower: shortcutsOpen })

  const byCategory = new Map<string, typeof KEYMAP>()
  for (const b of KEYMAP) {
    const list = byCategory.get(b.category) ?? []
    list.push(b)
    byCategory.set(b.category, list)
  }

  return (
    <Dialog.Root open={shortcutsOpen} onOpenChange={setShortcutsOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content" style={{ width: 680, top: 60 }} aria-describedby={undefined}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
            <Dialog.Title style={{ fontSize: 15, fontWeight: 590, color: 'var(--text-primary)' }}>Keyboard shortcuts</Dialog.Title>
            <button className="btn" onClick={() => setShortcutsOpen(false)}>
              Close
            </button>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 20, maxHeight: '65vh', overflowY: 'auto' }}>
            {CATEGORY_ORDER.filter((c) => byCategory.has(c)).map((cat) => (
              <div key={cat}>
                <div style={{ fontSize: 11, color: 'var(--text-faint)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 6 }}>
                  {cat}
                </div>
                {byCategory.get(cat)!.map((b) => (
                  <div key={b.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '4px 0' }}>
                    <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{b.description}</span>
                    <span style={{ display: 'flex', gap: 4 }}>
                      {b.keys.map((k, i) => (
                        <Kbd key={i}>{displayKey(k)}</Kbd>
                      ))}
                    </span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
