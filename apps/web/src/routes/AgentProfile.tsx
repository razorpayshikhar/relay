import { useEffect, useState } from 'react'
import { apiGet } from '../lib/api'
import { useLiveRefresh } from '../lib/ws'
import { Link } from '../lib/router'
import { AgentDiamond } from '../components/Avatar'
import { EmptyState, ListSkeleton } from '../components/primitives'
import { parseTimestamp, timeAgo } from '../lib/bootstrap'

interface AgentDetailResponse {
  agent: {
    id: string
    name: string
    display_name: string
    avatar_color: string
    trust_score: string
    scopes: { teams: string[]; repos: string[]; tools: string[] }
    stats: { prs_merged: number; prs_reverted: number; reviews_accepted: number; handoffs: number; overrides: number }
    status: string
    last_seen_at: string | null
  }
  sessions: { id: string; work_item_id: string; identifier: string; title: string; state: string; started_at: string; last_activity_at: string; ended_at: string | null }[]
  capabilityEvents: { id: string; category: string; signal: string; created_at: string; notes: string | null }[]
  history: { at: string; score: number }[]
}

const TAXONOMY = ['codegen', 'refactor', 'test-writing', 'migration', 'review', 'triage', 'docs']

function trustColor(score: number): string {
  if (score >= 70) return 'var(--green)'
  if (score >= 40) return 'var(--yellow)'
  return 'var(--red)'
}

function Sparkline({ points }: { points: number[] }) {
  if (points.length < 2) {
    return <div style={{ fontSize: 11, color: 'var(--text-faint)' }}>Not enough history yet for a trend line.</div>
  }
  const w = 260
  const h = 48
  const max = 100
  const min = 0
  const step = w / (points.length - 1)
  const coords = points.map((p, i) => `${i * step},${h - ((p - min) / (max - min)) * h}`).join(' ')
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`}>
      <polyline points={coords} fill="none" stroke="var(--accent)" strokeWidth={1.5} />
      {points.map((p, i) => (
        <circle key={i} cx={i * step} cy={h - ((p - min) / (max - min)) * h} r={1.6} fill="var(--accent)" />
      ))}
    </svg>
  )
}

export function AgentProfile({ id }: { id: string }) {
  const [data, setData] = useState<AgentDetailResponse | null>(null)
  const [loading, setLoading] = useState(true)

  const load = () => {
    apiGet<AgentDetailResponse>(`/api/agents/${id}`)
      .then(setData)
      .finally(() => setLoading(false))
  }
  useEffect(() => {
    setLoading(true)
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])
  useLiveRefresh(['agent'], load)

  if (loading && !data) return <div style={{ padding: 16 }}><ListSkeleton /></div>
  if (!data) return <EmptyState title="Agent not found" />

  const { agent, sessions, capabilityEvents, history } = data
  const score = Math.round(Number(agent.trust_score))

  const byCategory = new Map<string, { accepted: number; override: number }>()
  for (const ev of capabilityEvents) {
    if (ev.signal !== 'accepted' && ev.signal !== 'override') continue
    const entry = byCategory.get(ev.category) ?? { accepted: 0, override: 0 }
    if (ev.signal === 'accepted') entry.accepted++
    else entry.override++
    byCategory.set(ev.category, entry)
  }
  const overrideLog = capabilityEvents.filter((e) => e.signal === 'override')

  return (
    <div style={{ padding: 16, maxWidth: 860 }}>
      <Link to="/agents" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
        ← Back to agents
      </Link>

      <div style={{ display: 'flex', alignItems: 'center', gap: 16, margin: '14px 0 18px' }}>
        <AgentDiamond color={agent.avatar_color} label={agent.display_name} size={44} />
        <div>
          <div style={{ fontSize: 18, fontWeight: 590, color: 'var(--text-primary)' }}>{agent.display_name}</div>
          <div style={{ fontSize: 12, color: 'var(--text-faint)' }}>
            {agent.status} · {agent.last_seen_at ? `last seen ${timeAgo(agent.last_seen_at)}` : 'never seen'}
          </div>
        </div>
        <div style={{ marginLeft: 'auto', textAlign: 'right' }}>
          <div style={{ fontSize: 30, fontWeight: 700, fontFamily: "'JetBrains Mono', monospace", color: trustColor(score) }}>{score}</div>
          <div style={{ fontSize: 11, color: 'var(--text-faint)' }}>trust score</div>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="group-header" style={{ padding: '0 0 6px' }}>Trust history</div>
        <Sparkline points={history.map((h) => h.score)} />
      </div>

      <div style={{ display: 'flex', gap: 6, marginBottom: 16, flexWrap: 'wrap' }}>
        {agent.scopes.teams.map((t) => (
          <span key={`t-${t}`} className="pill">team: {t}</span>
        ))}
        {agent.scopes.repos.map((r) => (
          <span key={`r-${r}`} className="pill">repo: {r}</span>
        ))}
        {agent.scopes.tools.map((t) => (
          <span key={`tool-${t}`} className="pill">tool: {t}</span>
        ))}
      </div>

      <div className="group-header" style={{ padding: '0 0 6px' }}>Capability table</div>
      <div className="card" style={{ marginBottom: 16 }}>
        {TAXONOMY.map((cat) => {
          const entry = byCategory.get(cat)
          const total = entry ? entry.accepted + entry.override : 0
          const ratio = total > 0 ? entry!.accepted / total : null
          const verdict = ratio === null ? 'no data' : ratio >= 0.8 ? 'reliable' : ratio >= 0.5 ? 'needs supervision' : 'not yet'
          const color = ratio === null ? 'var(--text-faint)' : ratio >= 0.8 ? 'var(--green)' : ratio >= 0.5 ? 'var(--yellow)' : 'var(--red)'
          return (
            <div key={cat} style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px solid var(--border-subtle)', fontSize: 13 }}>
              <span style={{ color: 'var(--text-secondary)' }}>{cat}</span>
              <span style={{ color: 'var(--text-faint)', fontSize: 12 }}>
                {entry ? `${entry.accepted} accepted · ${entry.override} overridden` : '—'}
              </span>
              <span className="pill" style={{ color }}>{verdict}</span>
            </div>
          )
        })}
      </div>

      <div className="group-header" style={{ padding: '0 0 6px' }}>Sessions</div>
      {sessions.length === 0 ? (
        <div style={{ color: 'var(--text-faint)', fontSize: 12, marginBottom: 16 }}>No sessions yet.</div>
      ) : (
        <div style={{ marginBottom: 16 }}>
          {sessions.map((s) => {
            const started = parseTimestamp(s.started_at).getTime()
            const ended = s.ended_at ? parseTimestamp(s.ended_at).getTime() : parseTimestamp(s.last_activity_at).getTime()
            const mins = Math.max(0, Math.round((ended - started) / 60000))
            return (
              <div key={s.id} className="card" style={{ marginBottom: 6, display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                <Link to={`/issue/${s.identifier}`}>{s.identifier} — {s.title}</Link>
                <span style={{ color: 'var(--text-muted)' }}>{mins}m · <span className="pill">{s.state}</span></span>
              </div>
            )
          })}
        </div>
      )}

      <div className="group-header" style={{ padding: '0 0 6px' }}>Override log</div>
      {overrideLog.length === 0 ? (
        <div style={{ color: 'var(--text-faint)', fontSize: 12 }}>No human overrides recorded.</div>
      ) : (
        overrideLog.map((e) => (
          <div key={e.id} className="feed-line">
            <span className="ts">{timeAgo(e.created_at)}</span> — {e.category} {e.notes ? `· ${e.notes}` : ''}
          </div>
        ))
      )}
    </div>
  )
}
