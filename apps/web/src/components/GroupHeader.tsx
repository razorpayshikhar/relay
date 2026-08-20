/**
 * A ledger section header: tracked uppercase label · count · a hairline that
 * eats the remaining width · a plain-language note about what the group means.
 * The note is the mockup's grammar ("agents working, nothing needed") applied
 * to the real workflow categories.
 */
const CATEGORY_NOTE: Record<string, string> = {
  triage: 'unsorted — nobody owns these yet',
  backlog: 'agreed, not scheduled',
  unstarted: 'scheduled, not begun',
  started: 'delegates working, nothing needed',
  completed: 'cleared',
  canceled: 'dropped',
}

export function GroupHeader({
  label,
  count,
  category,
  onCreate,
}: {
  color?: string
  label: string
  count: number
  category?: string
  onCreate?: () => void
}) {
  const note = category ? CATEGORY_NOTE[category] : undefined
  return (
    <div className="band" style={{ paddingTop: 34 }}>
      <span className="micro-lead">{label}</span>
      <span style={{ fontSize: 11, color: 'var(--ink-faint)', fontVariantNumeric: 'tabular-nums' }}>{count}</span>
      <div className="rule" style={{ flex: 1 }} />
      {note && <span className="band-note">{note}</span>}
      {onCreate && (
        <button
          className="btn-quiet"
          title="New thread in this state"
          onClick={(e) => {
            e.stopPropagation()
            onCreate()
          }}
        >
          + New
        </button>
      )}
    </div>
  )
}
