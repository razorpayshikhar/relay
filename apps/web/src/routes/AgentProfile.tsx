import { useEffect, useState } from 'react'
import { apiGet } from '../lib/api'
import { useLiveRefresh } from '../lib/ws'
import { Link } from '../lib/router'
import { EmptyState, Micro, Rule, ScreenSkeleton } from '../components/primitives'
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
  sessions: {
    id: string
    work_item_id: string
    identifier: string
    title: string
    state: string
    started_at: string
    last_activity_at: string
    ended_at: string | null
  }[]
  capabilityEvents: { id: string; category: string; signal: string; created_at: string; notes: string | null }[]
  history: { at: string; score: number }[]
}

const TAXONOMY = ['codegen', 'refactor', 'test-writing', 'migration', 'review', 'triage', 'docs']

/**
 * "Trust over time" — the mockup's approach exactly: a bare polyline with two
 * faint reference gridlines at 50 and 80 and a dot on the latest point. No
 * axes, no fill, no per-point markers. `vectorEffect: non-scaling-stroke`
 * keeps hairlines hairline while the viewBox stretches to the column.
 */
function TrustChart({ points }: { points: number[] }) {
  if (points.length < 2) {
    return (
      <div style={{ fontSize: 12, color: 'var(--ink-faint)', padding: '10px 0' }}>
        Not enough history yet for a trend line.
      </div>
    )
  }
  const w = 340
  const h = 96
  const step = w / (points.length - 1)
  const y = (p: number) => h - 6 - (p / 100) * (h - 12)
  return (
    <svg width="100%" height={h} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" style={{ display: 'block' }}>
      {[50, 80].map((g) => (
        <line key={g} x1={0} y1={y(g)} x2={w} y2={y(g)} stroke="var(--rule)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
      ))}
      <polyline
        points={points.map((p, i) => `${i * step},${y(p)}`).join(' ')}
        fill="none"
        stroke="var(--ink)"
        strokeWidth={1.5}
        vectorEffect="non-scaling-stroke"
      />
      <circle cx={(points.length - 1) * step} cy={y(points[points.length - 1])} r={3} fill="var(--ink)" />
    </svg>
  )
}

/**
 * A delegate's record. The trust score is the page's largest element — 76px
 * serif — because the whole product turns on whether this number is earned.
 * Capability is per category with a verdict; sage means reliable, gold means
 * it needs supervision, and "no signal yet" is stated rather than implied.
 */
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

  if (loading && !data) return <ScreenSkeleton rows={5} />
  if (!data) {
    return (
      <div className="screen">
        <Link to="/agents" className="back-link">
          ← Delegates
        </Link>
        <EmptyState eyebrow="Delegates" title="No delegate by that name." />
      </div>
    )
  }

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
  const activeSessions = sessions.filter((s) => !s.ended_at).length

  const eyebrow = [
    activeSessions > 0 ? 'Active' : 'Idle',
    `${sessions.length} session${sessions.length === 1 ? '' : 's'}`,
    agent.last_seen_at ? `last seen ${timeAgo(agent.last_seen_at)}` : 'never seen',
  ].join(' · ')

  return (
    <div className="screen" style={{ maxWidth: 1100 }}>
      <Link to="/agents" className="back-link">
        ← Delegates
      </Link>

      <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 40, paddingBottom: 28 }}>
        <div style={{ minWidth: 0 }}>
          <Micro style={{ marginBottom: 12 }}>{eyebrow}</Micro>
          <h1 className="display" style={{ fontSize: 44, lineHeight: 1.02 }}>
            {agent.display_name}
          </h1>
        </div>
        <div style={{ textAlign: 'right', flexShrink: 0 }}>
          <div className="num" style={{ fontSize: 76, lineHeight: 0.86 }}>
            {score}
          </div>
          <div style={{ fontSize: 10.5, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'var(--ink-faint)', marginTop: 9 }}>
            trust
          </div>
        </div>
      </div>
      <Rule strong style={{ marginBottom: 32 }} />

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 340px', gap: 56 }}>
        <div style={{ minWidth: 0 }}>
          <Micro style={{ marginBottom: 16 }}>Capability</Micro>
          {TAXONOMY.map((cat) => {
            const entry = byCategory.get(cat)
            const total = entry ? entry.accepted + entry.override : 0
            const ratio = total > 0 ? entry!.accepted / total : null
            const verdict = ratio === null ? '—' : ratio >= 0.8 ? 'Reliable' : ratio >= 0.5 ? 'Needs supervision' : 'Not yet'
            const color =
              ratio === null ? 'var(--ink-faint)' : ratio >= 0.8 ? 'var(--good)' : ratio >= 0.5 ? 'var(--flag)' : 'var(--flag)'
            return (
              <div
                key={cat}
                style={{
                  display: 'grid',
                  gridTemplateColumns: '1fr 210px 130px',
                  gap: 20,
                  alignItems: 'baseline',
                  padding: '13px 0',
                  borderBottom: '1px solid var(--rule)',
                }}
              >
                <span style={{ fontSize: 14, color: 'var(--ink)' }}>{cat}</span>
                <span style={{ fontSize: 12, color: 'var(--ink-faint)' }}>
                  {entry ? `${entry.accepted} accepted · ${entry.override} overridden` : 'no signal yet'}
                </span>
                <span style={{ fontSize: 12, color, textAlign: 'right', letterSpacing: '0.03em' }}>{verdict}</span>
              </div>
            )
          })}

          <Micro style={{ margin: '38px 0 14px' }}>Sessions</Micro>
          {sessions.length === 0 ? (
            <div style={{ fontSize: 13, color: 'var(--ink-faint)' }}>No sessions yet.</div>
          ) : (
            sessions.map((s) => {
              const started = parseTimestamp(s.started_at).getTime()
              const ended = s.ended_at ? parseTimestamp(s.ended_at).getTime() : parseTimestamp(s.last_activity_at).getTime()
              const mins = Math.max(0, Math.round((ended - started) / 60000))
              return (
                <div
                  key={s.id}
                  style={{
                    display: 'flex',
                    alignItems: 'baseline',
                    justifyContent: 'space-between',
                    gap: 20,
                    padding: '11px 0',
                    borderBottom: '1px solid var(--rule)',
                  }}
                >
                  <Link
                    to={`/issue/${s.identifier}`}
                    style={{
                      fontSize: 13.5,
                      color: 'var(--ink-2)',
                      minWidth: 0,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {s.identifier} — {s.title}
                  </Link>
                  <span style={{ fontSize: 12, color: 'var(--ink-faint)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                    {mins}m · {s.state}
                  </span>
                </div>
              )
            })
          )}

          <Micro style={{ margin: '38px 0 14px' }}>Overrides</Micro>
          {overrideLog.length === 0 ? (
            <div style={{ fontSize: 13, color: 'var(--ink-faint)' }}>
              None recorded. Every write this delegate has made was cleared as proposed.
            </div>
          ) : (
            overrideLog.map((e) => (
              <div key={e.id} className="trail-row" style={{ gridTemplateColumns: '52px 140px 1fr' }}>
                <span className="ago">{timeAgo(e.created_at)}</span>
                <span className="actor">{e.category}</span>
                <span className="what">{e.notes ?? 'a human took a different decision'}</span>
              </div>
            ))
          )}
        </div>

        <div>
          <Micro style={{ marginBottom: 16 }}>Trust over time</Micro>
          <TrustChart points={history.map((h) => h.score)} />
          {history.length >= 2 && (
            <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 8, fontSize: 10.5, color: 'var(--ink-faint)' }}>
              <span>{history.length} points ago</span>
              <span>now</span>
            </div>
          )}

          <Micro style={{ margin: '34px 0 14px' }}>Scope</Micro>
          <div className="prop-row">
            <span className="k">Teams</span>
            <span className="v">{agent.scopes.teams?.length ? agent.scopes.teams.join(', ') : 'none'}</span>
          </div>
          <div className="prop-row">
            <span className="k">Repos</span>
            <span className="v">{agent.scopes.repos?.length ? agent.scopes.repos.join(', ') : 'none'}</span>
          </div>
          <div className="prop-row">
            <span className="k">Tools</span>
            <span className="v">{agent.scopes.tools?.length ? agent.scopes.tools.join(', ') : 'none'}</span>
          </div>

          <Micro style={{ margin: '34px 0 14px' }}>Record</Micro>
          <div className="prop-row">
            <span className="k">Merged</span>
            <span className="v">{agent.stats.prs_merged}</span>
          </div>
          <div className="prop-row">
            <span className="k">Reverted</span>
            <span className="v">{agent.stats.prs_reverted}</span>
          </div>
          <div className="prop-row">
            <span className="k">Reviews accepted</span>
            <span className="v">{agent.stats.reviews_accepted}</span>
          </div>
          <div className="prop-row">
            <span className="k">Handoffs</span>
            <span className="v">{agent.stats.handoffs}</span>
          </div>
          <div className="prop-row">
            <span className="k">Overrides</span>
            <span className="v">{agent.stats.overrides}</span>
          </div>
        </div>
      </div>
    </div>
  )
}
