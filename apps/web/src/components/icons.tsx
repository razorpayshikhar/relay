/** Inline SVG state/priority icons — spec §5.4. Deliberately simple shapes
 * (no icon font/library) so they inherit `state.color`/priority exactly. */

export function StateIcon({ category, color, size = 14 }: { category: string; color: string; size?: number }) {
  const common = { width: size, height: size, viewBox: '0 0 14 14', 'aria-hidden': true } as const
  switch (category) {
    case 'triage':
    case 'backlog':
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="5.25" fill="none" stroke={color} strokeWidth="1.5" strokeDasharray="2.4 2.1" />
        </svg>
      )
    case 'unstarted':
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="5.25" fill="none" stroke={color} strokeWidth="1.5" />
        </svg>
      )
    case 'started':
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="5.25" fill="none" stroke={color} strokeWidth="1.5" />
          <path d="M7 1.75 A5.25 5.25 0 0 1 7 12.25 Z" fill={color} />
        </svg>
      )
    case 'completed':
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="5.25" fill={color} />
          <path d="M4.2 7.1 L6.1 9 L9.9 5" stroke="#08090a" strokeWidth="1.3" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )
    case 'canceled':
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="5.25" fill="none" stroke={color} strokeWidth="1.5" />
          <path d="M4.6 4.6 L9.4 9.4 M9.4 4.6 L4.6 9.4" stroke={color} strokeWidth="1.3" strokeLinecap="round" />
        </svg>
      )
    default:
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="5.25" fill="none" stroke={color} strokeWidth="1.5" />
        </svg>
      )
  }
}

const PRIORITY_COLOR_ACTIVE = 'var(--text-secondary)'
const PRIORITY_COLOR_INACTIVE = 'var(--bg-active)'

/** 0 none (dashed), 1 urgent (filled orange square + !), 2 high (3 bars),
 * 3 medium (2 bars), 4 low (1 bar) — Linear ordering, spec §5.4. */
export function PriorityIcon({ priority, size = 14 }: { priority: number; size?: number }) {
  if (priority === 1) {
    return (
      <svg width={size} height={size} viewBox="0 0 14 14" aria-hidden>
        <rect x="1" y="1" width="12" height="12" rx="2.5" fill="var(--orange)" />
        <rect x="6.1" y="3.3" width="1.8" height="5" rx="0.9" fill="#08090a" />
        <rect x="6.1" y="9.3" width="1.8" height="1.8" rx="0.9" fill="#08090a" />
      </svg>
    )
  }
  if (priority === 0) {
    return (
      <svg width={size} height={size} viewBox="0 0 14 14" aria-hidden>
        {[0, 1, 2].map((i) => (
          <rect key={i} x={1.5 + i * 4.2} y={10 - (i + 1) * 3} width="3" height={(i + 1) * 3} rx="0.75" fill="none" stroke="var(--text-faint)" strokeDasharray="1.4 1.4" />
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
          rx="0.75"
          fill={i < filled ? PRIORITY_COLOR_ACTIVE : PRIORITY_COLOR_INACTIVE}
        />
      ))}
    </svg>
  )
}
