import { useStore } from '../lib/store'

/** Bottom-left toasts — optimistic-write rollbacks and bulk confirmations,
 * each with an optional undo. A hairlined surface on paper-2, no icon. */
export function ToastStack() {
  const { toasts, dismissToast } = useStore()
  if (toasts.length === 0) return null
  return (
    <div className="toast-stack">
      {toasts.map((t) => (
        <div key={t.id} className="toast">
          <span>{t.message}</span>
          {t.onAction && (
            <button
              className="btn-quiet"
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
