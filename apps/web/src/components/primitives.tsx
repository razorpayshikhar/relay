import type { CSSProperties, ReactNode } from 'react'

/* Relay · Atelier primitives — the pieces every screen composes from.
 * Grammar per docs/design/relay-atelier-reference.html: micro-labels, rules,
 * serif display numerals, hairline chips, no cards. */

/** A 10.5px / 0.14em uppercase micro-label — the most common element in the
 * design. `lead` steps it up to the 11px / --ink-mute section-label tier. */
export function Micro({
  children,
  lead,
  tight,
  color,
  style,
}: {
  children: ReactNode
  lead?: boolean
  tight?: boolean
  color?: string
  style?: CSSProperties
}) {
  return (
    <div className={lead ? 'micro-lead' : tight ? 'micro-tight' : 'micro'} style={{ ...(color ? { color } : null), ...style }}>
      {children}
    </div>
  )
}

/** Hairline separator. `strong` is the heavier rule that sits under a page
 * headline; plain is the everyday row/section divider. */
export function Rule({ strong, style }: { strong?: boolean; style?: CSSProperties }) {
  return <div className={strong ? 'rule-strong' : 'rule'} style={style} />
}

/**
 * A section band: tracked label · count · a rule that consumes the remaining
 * width · an optional note on the right. The mockup's group header.
 */
export function Band({ label, count, note }: { label: ReactNode; count?: ReactNode; note?: ReactNode }) {
  return (
    <div className="band">
      <span className="micro-lead">{label}</span>
      {count != null && <span style={{ fontSize: 11, color: 'var(--ink-faint)', fontVariantNumeric: 'tabular-nums' }}>{count}</span>}
      <div className="rule" style={{ flex: 1 }} />
      {note && <span className="band-note">{note}</span>}
    </div>
  )
}

/**
 * A large serif display numeral over a tracked caption — the stat row on the
 * issue list, mean trust on Agents, attention scores in the inbox.
 */
export function StatNumeral({
  value,
  label,
  size = 34,
  color,
  align = 'right',
}: {
  value: ReactNode
  label?: ReactNode
  size?: number
  color?: string
  align?: 'left' | 'right'
}) {
  return (
    <div style={{ textAlign: align }}>
      <div className="num" style={{ fontSize: size, color: color ?? 'var(--ink)' }}>
        {value}
      </div>
      {label && (
        <div
          style={{
            fontSize: 10.5,
            letterSpacing: '0.11em',
            textTransform: 'uppercase',
            color: 'var(--ink-faint)',
            marginTop: 7,
          }}
        >
          {label}
        </div>
      )}
    </div>
  )
}

/** A page headline: tracked eyebrow above a large serif declarative line, with
 * an optional right-hand stat row. Declarative and counted, per the design. */
export function PageHead({
  eyebrow,
  title,
  aside,
  size = 44,
  pad = 28,
}: {
  eyebrow?: ReactNode
  title: ReactNode
  aside?: ReactNode
  size?: number
  pad?: number
}) {
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 40, paddingBottom: pad }}>
        <div style={{ minWidth: 0 }}>
          {eyebrow && <Micro style={{ marginBottom: 12 }}>{eyebrow}</Micro>}
          <h1 className="display" style={{ fontSize: size }}>
            {title}
          </h1>
        </div>
        {aside && (
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 38, paddingBottom: 6, flexShrink: 0 }}>{aside}</div>
        )}
      </div>
      <Rule strong />
    </>
  )
}

/** Tracked uppercase micro-chip. No pills — `--flag` gold means a human is
 * needed, `--good` sage means cleared, `--accent` indigo means delegate. */
export function Chip({
  children,
  tone = 'mute',
  bordered,
  swatch,
  title,
}: {
  children: ReactNode
  tone?: 'mute' | 'flag' | 'good' | 'accent' | 'ink'
  bordered?: boolean
  swatch?: string
  title?: string
}) {
  const toneClass =
    tone === 'flag' ? ' chip-flag' : tone === 'good' ? ' chip-good' : tone === 'accent' ? ' chip-accent' : ''
  return (
    <span className={`chip${toneClass}${bordered ? ' chip-bordered' : ''}`} title={title} style={tone === 'ink' ? { color: 'var(--ink)' } : undefined}>
      {swatch && <span className="chip-swatch" style={{ background: swatch }} />}
      {children}
    </span>
  )
}

/** Keyboard hint. Set as a tracked micro-label rather than a keycap box —
 * the design has no raised surfaces. */
export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd
      style={{
        fontFamily: 'inherit',
        fontSize: 10.5,
        letterSpacing: '0.1em',
        textTransform: 'uppercase',
        color: 'var(--ink-faint)',
        whiteSpace: 'nowrap',
      }}
    >
      {children}
    </kbd>
  )
}

/** A label reads as a tracked micro-chip carrying its own hue as a 5px
 * square — colour identity without a pill. */
export function LabelChip({ label }: { label: { name: string; color: string } }) {
  return (
    <Chip bordered swatch={label.color}>
      {label.name}
    </Chip>
  )
}

/**
 * Empty state. Set as an editorial aside — a tracked micro-label above a
 * declarative serif line, on a rule. Never a centered illustration.
 */
export function EmptyState({
  eyebrow = 'Nothing here',
  title,
  description,
  action,
}: {
  eyebrow?: ReactNode
  icon?: ReactNode
  title: string
  description?: string
  action?: ReactNode
}) {
  return (
    <div style={{ padding: '46px 0 40px', maxWidth: 560 }}>
      <Micro style={{ marginBottom: 12 }}>{eyebrow}</Micro>
      <div className="serif" style={{ fontSize: 30, lineHeight: 1.1, color: 'var(--ink)', letterSpacing: '-0.015em' }}>
        {title}
      </div>
      {description && (
        <p style={{ margin: '14px 0 0', fontSize: 13.5, lineHeight: 1.62, color: 'var(--ink-mute)', maxWidth: '58ch', textWrap: 'pretty' }}>
          {description}
        </p>
      )}
      {action && <div style={{ marginTop: 22 }}>{action}</div>}
    </div>
  )
}

/** An in-product note that states a limit plainly — the register the mockup
 * uses for unbuilt capability and for who is accountable for a write. */
export function LimitNote({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return (
    <div
      style={{
        marginTop: 36,
        paddingTop: 22,
        borderTop: '1px solid var(--rule)',
        fontSize: 12.5,
        color: 'var(--ink-faint)',
        maxWidth: '58ch',
        lineHeight: 1.6,
        ...style,
      }}
    >
      {children}
    </div>
  )
}

export function Skeleton({ width = '100%', height = 12, style }: { width?: number | string; height?: number | string; style?: CSSProperties }) {
  return <div className="skeleton" style={{ width, height, ...style }} />
}

/** A loading row shaped like a ledger row, on the same hairline grid, so a
 * loading list still reads as ruled paper rather than a grey blur. */
export function IssueRowSkeleton() {
  return (
    <div style={{ borderBottom: '1px solid var(--rule)' }}>
      <div className="ledger-row-grid">
        <Skeleton width={44} height={10} />
        <Skeleton width="46%" height={13} />
        <Skeleton width={64} height={10} />
      </div>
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

/** Full-screen first-paint skeleton: an eyebrow, a headline-sized bar, the
 * strong rule, then rows — the shape of every screen in this design. */
export function ScreenSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div className="screen">
      <Skeleton width={160} height={9} />
      <Skeleton width={360} height={40} style={{ margin: '14px 0 28px' }} />
      <Rule strong />
      <div style={{ paddingTop: 20 }}>
        <ListSkeleton rows={rows} />
      </div>
    </div>
  )
}
