/**
 * Inline SVG state/priority glyphs. Deliberately simple shapes, no icon font.
 *
 * Atelier has almost no colour: the mockup's lists and board carry no state
 * dots at all, and hue is reserved for `--flag` (needs a human), `--good`
 * (cleared) and `--accent` (delegate). So these glyphs are drawn from the
 * *category*, in palette tokens — the seeded per-state/per-team hex values
 * from the database are no longer used for chrome. They survive where they
 * mean something as data (label swatches, avatar fills).
 *
 * The glyphs are kept for the property pickers and the properties rail, where
 * a shape genuinely disambiguates a list of state names.
 */

/** Category → palette token. The only place workflow state becomes colour. */
export function categoryColor(category: string): string {
  switch (category) {
    case 'started':
      return 'var(--accent)'
    case 'completed':
      return 'var(--good)'
    case 'triage':
      return 'var(--flag)'
    case 'canceled':
      return 'var(--ink-faint)'
    case 'unstarted':
      return 'var(--ink-mute)'
    default:
      return 'var(--ink-faint)'
  }
}

export function StateIcon({ category, size = 12 }: { category: string; color?: string; size?: number }) {
  const color = categoryColor(category)
  const common = { width: size, height: size, viewBox: '0 0 14 14', 'aria-hidden': true } as const
  switch (category) {
    case 'triage':
    case 'backlog':
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="5.25" fill="none" stroke={color} strokeWidth="1.4" strokeDasharray="2.4 2.1" />
        </svg>
      )
    case 'unstarted':
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="5.25" fill="none" stroke={color} strokeWidth="1.4" />
        </svg>
      )
    case 'started':
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="5.25" fill="none" stroke={color} strokeWidth="1.4" />
          <path d="M7 1.75 A5.25 5.25 0 0 1 7 12.25 Z" fill={color} />
        </svg>
      )
    case 'completed':
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="5.25" fill={color} />
          <path d="M4.2 7.1 L6.1 9 L9.9 5" stroke="var(--paper)" strokeWidth="1.3" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )
    case 'canceled':
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="5.25" fill="none" stroke={color} strokeWidth="1.4" />
          <path d="M4.6 4.6 L9.4 9.4 M9.4 4.6 L4.6 9.4" stroke={color} strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      )
    default:
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="5.25" fill="none" stroke={color} strokeWidth="1.4" />
        </svg>
      )
  }
}

/**
 * 0 none (dashed), 1 urgent, 2 high (3 bars), 3 medium (2), 4 low (1).
 * Urgent is the one priority that means "a human should look now", so it is
 * the one priority that gets `--flag`.
 */
export function PriorityIcon({ priority, size = 12 }: { priority: number; size?: number }) {
  if (priority === 1) {
    return (
      <svg width={size} height={size} viewBox="0 0 14 14" aria-hidden>
        <rect x="1" y="1" width="12" height="12" rx="1" fill="var(--flag)" />
        <rect x="6.1" y="3.3" width="1.8" height="5" rx="0.5" fill="var(--paper)" />
        <rect x="6.1" y="9.3" width="1.8" height="1.8" rx="0.5" fill="var(--paper)" />
      </svg>
    )
  }
  if (priority === 0) {
    return (
      <svg width={size} height={size} viewBox="0 0 14 14" aria-hidden>
        {[0, 1, 2].map((i) => (
          <rect
            key={i}
            x={1.5 + i * 4.2}
            y={10 - (i + 1) * 3}
            width="3"
            height={(i + 1) * 3}
            fill="none"
            stroke="var(--ink-faint)"
            strokeDasharray="1.4 1.4"
          />
        ))}
      </svg>
    )
  }
  const filled = priority === 2 ? 3 : priority === 3 ? 2 : 1
  return (
    <svg width={size} height={size} viewBox="0 0 14 14" aria-hidden>
      {[0, 1, 2].map((i) => (
        <rect
          key={i}
          x={1.5 + i * 4.2}
          y={10 - (i + 1) * 3}
          width="3"
          height={(i + 1) * 3}
          fill={i < filled ? 'var(--ink-2)' : 'var(--rule-strong)'}
        />
      ))}
    </svg>
  )
}
