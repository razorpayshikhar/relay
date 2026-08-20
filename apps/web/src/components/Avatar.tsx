import { initials } from '../lib/bootstrap'

/**
 * Atelier is a text-first design — the mockup identifies people and delegates
 * by name in the ledger, not by a circle of initials. So these glyphs are
 * reserved for the property pickers and rails, where a list of names needs a
 * fast visual anchor.
 *
 * Two shape rules carry over unchanged, because they are semantic, not
 * decorative: a human is a 2px square, a delegate is a rotated square
 * (diamond). Nothing in this design is a circle.
 */
export function Avatar({ name, color, size = 16, title }: { name: string; color: string; size?: number; title?: string }) {
  return (
    <span
      className="avatar"
      title={title ?? name}
      style={{ width: size, height: size, background: color, fontSize: Math.round(size * 0.48) }}
    >
      {initials(name)}
    </span>
  )
}

export interface AgentLike {
  id: string
  display_name: string
  avatar_color: string
}

/** The bare diamond glyph, reused by AgentChip, the Delegate property menu,
 * and the rails — one visual definition of "this is a delegate, not a human"
 * everywhere in the product. */
export function AgentDiamond({ color, size = 16, label }: { color: string; size?: number; label: string }) {
  return (
    <span
      aria-label="Delegate"
      title={label}
      style={{
        width: size * 0.74,
        height: size * 0.74,
        background: color || 'var(--accent)',
        transform: 'rotate(45deg)',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 'var(--radius)',
        flexShrink: 0,
      }}
    >
      <span style={{ transform: 'rotate(-45deg)', fontSize: Math.round(size * 0.3), fontWeight: 600, color: 'var(--paper)' }}>
        {initials(label)}
      </span>
    </span>
  )
}

/**
 * Diamond + name + an explicit tag. A delegate must never be visually
 * confusable with a human, and that is enforced at runtime, not by
 * convention: passing something shaped like a user (`handle` present, no
 * `display_name`) throws instead of silently rendering a person with delegate
 * styling.
 *
 * The tag reads "Agent" because that is the literal word the guard is about —
 * see `Chip tone="accent"` for the indigo that marks delegate-authored writes
 * elsewhere.
 */
export function AgentChip({ agent, size = 16, showTag = true }: { agent: AgentLike; size?: number; showTag?: boolean }) {
  if (!agent || typeof (agent as any).display_name !== 'string' || 'handle' in (agent as any)) {
    throw new Error('AgentChip: expected an agent (display_name), got something shaped like a user — refusing to render a human with agent styling')
  }
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
      <AgentDiamond color={agent.avatar_color} size={size} label={agent.display_name} />
      <span style={{ fontSize: 12.5, color: 'var(--ink)' }}>{agent.display_name}</span>
      {showTag && <span className="chip chip-accent">Agent</span>}
    </span>
  )
}

/** Read-only provenance line for the rail — who wrote this, and through what.
 * Delegate-authored writes are indigo; people and the pipeline are not. */
export function ProvenanceBadge({
  actorType,
  actorId,
  via,
}: {
  actorType: 'human' | 'agent' | 'system'
  actorId: string | null
  via?: string
}) {
  const tone =
    actorType === 'agent' ? 'var(--accent)' : actorType === 'system' ? 'var(--ink-faint)' : 'var(--ink-2)'
  return (
    <span style={{ fontSize: 12.5, color: tone, display: 'inline-flex', alignItems: 'baseline', gap: 8 }}>
      <span className="micro-tight" style={{ color: 'var(--ink-faint)' }}>
        {actorType === 'agent' ? 'delegate' : actorType === 'system' ? 'pipeline' : 'human'}
      </span>
      <span>
        {actorId ?? 'system'}
        {via ? ` · via ${via}` : ''}
      </span>
    </span>
  )
}
