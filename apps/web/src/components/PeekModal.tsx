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
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 26 }}>
                  <Dialog.Title asChild>
                    <span className="micro">A quick look</span>
                  </Dialog.Title>
                  <div style={{ display: 'flex', gap: 18 }}>
                    <button
                      className="btn-quiet"
                      onClick={() => {
                        navigate(`/issue/${peekIdentifier}`)
                        setPeekIdentifier(null)
                      }}
                    >
                      Open the thread
                    </button>
                    <button className="btn-quiet" onClick={() => setPeekIdentifier(null)}>
                      Close esc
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
