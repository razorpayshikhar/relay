import * as Dialog from '@radix-ui/react-dialog'
import { useStore } from '../lib/store'
import { useKeymap } from '../lib/keymap'
import { navigate } from '../lib/router'
import { IssueDetailContent } from './IssueDetailContent'

/** Slide-over/quick-view (spec §5.6): `space` on a focused list row opens
 * this instead of navigating away; `enter`/`o` opens the full page. Same
 * data hook + same content component as the full route — only the chrome
 * (centered modal vs. page) differs. */
export function PeekModal() {
  const { peekIdentifier, setPeekIdentifier } = useStore()
  const open = !!peekIdentifier

  useKeymap(
    'peek',
    {
      escape: open ? () => setPeekIdentifier(null) : undefined,
      'list.open': open ? () => { navigate(`/issue/${peekIdentifier}`); setPeekIdentifier(null) } : undefined,
    },
    { blockLower: open },
  )

  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && setPeekIdentifier(null)}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content peek" aria-describedby={undefined}>
          {peekIdentifier && (
            <IssueDetailContent
              identifier={peekIdentifier}
              headerExtra={
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Dialog.Title style={{ fontSize: 12, color: 'var(--text-muted)' }}>Peek</Dialog.Title>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      className="btn"
                      onClick={() => {
                        navigate(`/issue/${peekIdentifier}`)
                        setPeekIdentifier(null)
                      }}
                    >
                      Open full ↗
                    </button>
                    <button className="btn" onClick={() => setPeekIdentifier(null)}>
                      Close
                    </button>
                  </div>
                </div>
              }
            />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
