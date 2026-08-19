export function GroupHeader({
  color,
  label,
  count,
  onCreate,
}: {
  color: string
  label: string
  count: number
  onCreate?: () => void
}) {
  return (
    <div className="group-header" style={{ justifyContent: 'space-between' }}>
      <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ width: 8, height: 8, borderRadius: '50%', background: color, display: 'inline-block' }} />
        {label} <span style={{ color: 'var(--text-faint)', fontWeight: 400 }}>{count}</span>
      </span>
      {onCreate && (
        <button
          className="icon-btn"
          title="New issue in this state"
          onClick={(e) => {
            e.stopPropagation()
            onCreate()
          }}
        >
          +
        </button>
      )}
    </div>
  )
}
