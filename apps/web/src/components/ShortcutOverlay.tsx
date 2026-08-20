import * as Dialog from '@radix-ui/react-dialog'
import { useStore } from '../lib/store'
import { useKeymap, KEYMAP } from '../lib/keymap'
import { Kbd, Micro, Rule } from './primitives'

const CATEGORY_ORDER = ['General', 'Navigation', 'Create', 'Issue', 'View', 'List', 'Inbox']

function displayKey(k: string): string {
  return k.replace('cmd+', '⌘').replace('shift+', '⇧').replace('alt+', '⌥').replace(' ', ' then ')
}

/** `?` — every binding in KEYMAP, categorised, so this can never drift from
 * what the engine actually matches. */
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
        <Dialog.Content className="dialog-content" style={{ width: 720, top: 70 }} aria-describedby={undefined}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', gap: 20 }}>
            <div>
              <Micro style={{ marginBottom: 10 }}>Everything is reachable without a mouse</Micro>
              <Dialog.Title asChild>
                <h2 className="display" style={{ fontSize: 32 }}>
                  The keys
                </h2>
              </Dialog.Title>
            </div>
            <button className="btn-quiet" onClick={() => setShortcutsOpen(false)}>
              Close esc
            </button>
          </div>
          <Rule strong style={{ margin: '22px 0 6px' }} />

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 48px', maxHeight: '62vh', overflowY: 'auto' }}>
            {CATEGORY_ORDER.filter((c) => byCategory.has(c)).map((cat) => (
              <div key={cat} style={{ paddingTop: 24 }}>
                <Micro style={{ marginBottom: 10 }}>{cat}</Micro>
                {byCategory.get(cat)!.map((b) => (
                  <div
                    key={b.id}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'baseline',
                      gap: 16,
                      padding: '8px 0',
                      borderBottom: '1px solid var(--rule)',
                    }}
                  >
                    <span style={{ fontSize: 12.5, color: 'var(--ink-2)' }}>{b.description}</span>
                    <span style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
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
