import { useStore } from '../lib/store'

/** Bottom-left toast stack — used for optimistic-write rollbacks (spec
 * §5.11) and bulk-action confirmations, each with an optional undo action. */
export function ToastStack() {
  const { toasts, dismissToast } = useStore()
  if (toasts.length === 0) return null
  return (
    <div className="toast-stack">
      {toasts.map((t) => (
        <div key={t.id} className="card toast">
          <span>{t.message}</span>
          {t.onAction && (
            <button
              className="btn"
              style={{ padding: '2px 8px' }}
              onClick={() => {
                t.onAction!()
                dismissToast(t.id)
              }}
            >
              {t.actionLabel ?? 'Undo'}
            </button>
          )}
        </div>
      ))}
    </div>
  )
}
