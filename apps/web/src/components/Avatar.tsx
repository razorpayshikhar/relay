import { initials } from '../lib/bootstrap'

export function Avatar({ name, color, size = 18, title }: { name: string; color: string; size?: number; title?: string }) {
  return (
    <span
      className="avatar"
      title={title ?? name}
      style={{ width: size, height: size, background: color, fontSize: Math.round(size * 0.5) }}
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
 * and board/list delegate badges — one visual definition of "this is an
 * agent" everywhere in the product (spec §5.8 AIG compliance). */
export function AgentDiamond({ color, size = 18, label }: { color: string; size?: number; label: string }) {
  return (
    <span
      aria-label="Agent"
      title={label}
      style={{
        width: size * 0.72,
        height: size * 0.72,
        background: color || 'var(--agent)',
        transform: 'rotate(45deg)',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 3,
        flexShrink: 0,
      }}
    >
      <span style={{ transform: 'rotate(-45deg)', fontSize: Math.round(size * 0.32), fontWeight: 700, color: '#fff' }}>
        {initials(label)}
      </span>
    </span>
  )
}

/**
 * Diamond (rotated-square) avatar + name + an explicit "Agent" tag — spec
 * §5.8's AIG compliance rule: agents must never be visually confusable with
 * humans. Enforced at runtime, not just by convention: passing something
 * shaped like a user (`handle` present, no `display_name`) throws instead of
 * silently rendering a human as an agent.
 */
export function AgentChip({ agent, size = 18, showTag = true }: { agent: AgentLike; size?: number; showTag?: boolean }) {
  if (!agent || typeof (agent as any).display_name !== 'string' || 'handle' in (agent as any)) {
    throw new Error('AgentChip: expected an agent (display_name), got something shaped like a user — refusing to render a human with agent styling')
  }
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <span
        aria-label="Agent"
        style={{
          width: size * 0.72,
          height: size * 0.72,
          background: agent.avatar_color || 'var(--agent)',
          transform: 'rotate(45deg)',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: 3,
          flexShrink: 0,
        }}
      >
        <span style={{ transform: 'rotate(-45deg)', fontSize: Math.round(size * 0.32), fontWeight: 700, color: '#fff' }}>
          {initials(agent.display_name)}
        </span>
      </span>
      <span style={{ fontSize: 12, color: 'var(--text-primary)' }}>{agent.display_name}</span>
      {showTag && (
        <span className="pill" style={{ background: 'var(--agent)', color: '#fff', fontSize: 10, padding: '1px 6px' }}>
          Agent
        </span>
      )}
    </span>
  )
}

/** Read-only provenance line — spec §5.6 rail ("Created by 🤖 claude-payments
 * via MCP" / "👤 Ridham via Slack"). */
export function ProvenanceBadge({
  actorType,
  actorId,
  via,
}: {
  actorType: 'human' | 'agent' | 'system'
  actorId: string | null
  via?: string
}) {
  const icon = actorType === 'agent' ? '🤖' : actorType === 'system' ? '⚙️' : '👤'
  return (
    <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
      {icon} {actorId ?? 'system'}
      {via ? ` via ${via}` : ''}
    </span>
  )
}
