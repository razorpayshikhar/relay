import { useEffect, useState } from 'react'
import { apiGet } from '../lib/api'
import { useLiveRefresh } from '../lib/ws'
import { Link } from '../lib/router'
import { AgentDiamond } from '../components/Avatar'
import { EmptyState, ListSkeleton } from '../components/primitives'
import { timeAgo } from '../lib/bootstrap'

interface AgentRow {
  id: string
  name: string
  display_name: string
  avatar_color: string
  trust_score: string
  stats: { prs_merged: number; prs_reverted: number; reviews_accepted: number; handoffs: number; overrides: number }
  status: string
  last_seen_at: string | null
  active_sessions: number
  sessions_count: number
}

function trustColor(score: number): string {
  if (score >= 70) return 'var(--green)'
  if (score >= 40) return 'var(--yellow)'
  return 'var(--red)'
}

/** Agents directory (spec §5.8) — diamond avatars, status dot from open
 * sessions, mono trust score colored by band, stat chips, last seen. */
export function Agents() {
  const [agents, setAgents] = useState<AgentRow[]>([])
  const [firstLoad, setFirstLoad] = useState(true)

  const load = () => {
    apiGet<{ agents: AgentRow[] }>('/api/agents')
      .then((r) => setAgents(r.agents ?? []))
      .finally(() => setFirstLoad(false))
  }
  useEffect(load, [])
  useLiveRefresh(['agent'], load)

  if (firstLoad) return <div style={{ padding: 16 }}><ListSkeleton /></div>

  return (
    <div style={{ padding: 16 }}>
      <h1 style={{ fontSize: 15, fontWeight: 590, margin: '0 0 12px', color: 'var(--text-primary)' }}>Agents</h1>

      {agents.length === 0 ? (
        <EmptyState
          title="No agents registered"
          description="Agents connect over MCP with a per-agent API key and show up here once they've run — see packages/mcp."
        />
      ) : (
        agents.map((a) => {
          const score = Math.round(Number(a.trust_score))
          return (
            <Link key={a.id} to={`/agents/${a.name}`} style={{ display: 'block' }}>
              <div className="issue-row" style={{ gridTemplateColumns: '24px 1fr auto auto auto auto', cursor: 'pointer' }}>
                <AgentDiamond color={a.avatar_color} label={a.display_name} size={20} />
                <span style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--text-primary)', fontWeight: 510 }}>
                  {a.display_name}
                  <span
                    className="ws-dot"
                    style={{ background: a.active_sessions > 0 ? 'var(--green)' : 'var(--text-faint)' }}
                    title={a.active_sessions > 0 ? `${a.active_sessions} active session(s)` : 'idle'}
                  />
                </span>
                <span style={{ fontFamily: "'JetBrains Mono', monospace", fontWeight: 700, color: trustColor(score) }}>{score}</span>
                <span style={{ display: 'flex', gap: 4 }}>
                  <span className="pill" title="PRs merged">✓ {a.stats.prs_merged}</span>
                  <span className="pill" title="PRs reverted">↩ {a.stats.prs_reverted}</span>
                  <span className="pill" title="Human overrides">⚠ {a.stats.overrides}</span>
                </span>
                <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>{a.sessions_count} sessions</span>
                <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>
                  {a.last_seen_at ? `seen ${timeAgo(a.last_seen_at)}` : 'never seen'}
                </span>
              </div>
            </Link>
          )
        })
      )}

      <div className="card" style={{ marginTop: 16, fontSize: 12, color: 'var(--text-muted)' }}>
        <strong style={{ color: 'var(--text-secondary)' }}>Roadmap (spec §F9):</strong> trust-gated auto-merge lane — coming ·
        shadow-mode onboarding — coming.
      </div>
    </div>
  )
}
