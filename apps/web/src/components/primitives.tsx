import type { CSSProperties, ReactNode } from 'react'

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd
      style={{
        fontFamily: "'JetBrains Mono', ui-monospace, monospace",
        fontSize: 11,
        background: 'var(--bg-active)',
        border: '1px solid var(--border-strong)',
        borderRadius: 4,
        padding: '1px 6px',
        color: 'var(--text-secondary)',
        lineHeight: '16px',
      }}
    >
      {children}
    </kbd>
  )
}

export function LabelPill({ label }: { label: { name: string; color: string } }) {
  return (
    <span className="pill">
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: label.color, display: 'inline-block', flexShrink: 0 }} />
      {label.name}
    </span>
  )
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: ReactNode
  title: string
  description?: string
  action?: ReactNode
}) {
  return (
    <div style={{ padding: '56px 24px', textAlign: 'center' }}>
      {icon && <div style={{ fontSize: 28, marginBottom: 10, opacity: 0.7 }}>{icon}</div>}
      <div style={{ fontSize: 13, color: 'var(--text-secondary)', fontWeight: 510 }}>{title}</div>
      {description && <div style={{ fontSize: 12, color: 'var(--text-faint)', marginTop: 6, maxWidth: 360, marginInline: 'auto' }}>{description}</div>}
      {action && <div style={{ marginTop: 14 }}>{action}</div>}
    </div>
  )
}

export function Skeleton({ width = '100%', height = 14, style }: { width?: number | string; height?: number | string; style?: CSSProperties }) {
  return <div className="skeleton" style={{ width, height, ...style }} />
}

/** A row of skeletons shaped like an issue-list row, shown instead of a
 * blank flash while the first fetch resolves (spec §5.11: "skeletons, never
 * spinners"). */
export function IssueRowSkeleton() {
  return (
    <div className="issue-row" style={{ cursor: 'default' }}>
      <Skeleton width={14} height={14} style={{ borderRadius: '50%' }} />
      <Skeleton width={40} height={11} />
      <Skeleton width="60%" height={13} />
      <Skeleton width={18} height={18} style={{ borderRadius: '50%' }} />
      <Skeleton width={28} height={11} />
    </div>
  )
}

export function ListSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div>
      {Array.from({ length: rows }).map((_, i) => (
        <IssueRowSkeleton key={i} />
      ))}
    </div>
  )
}
