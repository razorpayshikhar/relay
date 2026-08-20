import { useEffect, useState } from 'react'
import { apiGet } from '../lib/api'
import { useLiveRefresh } from '../lib/ws'
import { navigate } from '../lib/router'
import { EmptyState, LimitNote, PageHead, ScreenSkeleton, StatNumeral } from '../components/primitives'
import { timeAgo } from '../lib/bootstrap'
import { countWord } from './Inbox'

interface AgentRow {
  id: string
  name: string
  display_name: string
  avatar_color: string
  trust_score: string
  scopes?: { teams: string[]; repos: string[]; tools: string[] }
  stats: { prs_merged: number; prs_reverted: number; reviews_accepted: number; handoffs: number; overrides: number }
  status: string
  last_seen_at: string | null
  active_sessions: number
  sessions_count: number
}

/**
 * "Delegates" — the directory. A hairline table: Delegate (name over its
 * scope) · State · Record · Sessions · Trust, trust set as a 30px serif
 * numeral. The head carries mean trust and total overrides; the foot states
 * plainly what is not built yet.
 */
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

  if (firstLoad) return <ScreenSkeleton />

  const meanTrust = agents.length ? Math.round(agents.reduce((s, a) => s + Number(a.trust_score), 0) / agents.length) : 0
  const overrides = agents.reduce((s, a) => s + (a.stats?.overrides ?? 0), 0)

  const cols = '1fr 150px 210px 92px 78px'

  return (
    <div className="screen">
      <PageHead
        eyebrow="Trust is earned per capability, not per delegate"
        title={`${countWord(agents.length)} delegate${agents.length === 1 ? '' : 's'}.`}
        aside={
          agents.length > 0 ? (
            <>
              <StatNumeral value={meanTrust} label="mean trust" />
              <StatNumeral value={overrides} label="overrides" />
            </>
          ) : undefined
        }
      />

      {agents.length === 0 ? (
        <EmptyState
          eyebrow="Delegates"
          title="No delegates registered."
          description="A delegate connects over MCP with its own API key and appears here once it has run. See packages/mcp."
        />
      ) : (
        <>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: cols,
              gap: 26,
              padding: '16px 22px 12px',
              fontSize: 9.5,
              letterSpacing: '0.13em',
              textTransform: 'uppercase',
              color: 'var(--ink-faint)',
            }}
          >
            <span>Delegate</span>
            <span>State</span>
            <span>Record</span>
            <span style={{ textAlign: 'right' }}>Sessions</span>
            <span style={{ textAlign: 'right' }}>Trust</span>
          </div>

          {agents.map((a) => {
            const scope = a.scopes
              ? [
                  a.scopes.teams?.join(', '),
                  a.scopes.repos?.join(', '),
                  a.scopes.tools?.length ? `${a.scopes.tools.join(', ')} tools` : null,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : ''
            const state =
              a.active_sessions > 0
                ? `Active · ${a.active_sessions} session${a.active_sessions === 1 ? '' : 's'}`
                : a.last_seen_at
                  ? `Idle · seen ${timeAgo(a.last_seen_at)}`
                  : 'Never seen'
            const record = [
              `${a.stats.prs_merged} merged`,
              `${a.stats.prs_reverted} reverted`,
              `${a.stats.overrides} overridden`,
            ].join(' · ')
            return (
              <div
                key={a.id}
                className="table-row"
                role="button"
                tabIndex={0}
                onClick={() => navigate(`/agents/${a.name}`)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') navigate(`/agents/${a.name}`)
                }}
                style={{ display: 'grid', gridTemplateColumns: cols, gap: 26, alignItems: 'center', padding: '20px 22px', cursor: 'pointer' }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 16, color: 'var(--ink)', letterSpacing: '-0.006em' }}>{a.display_name}</div>
                  <div
                    style={{
                      fontSize: 11.5,
                      color: 'var(--ink-faint)',
                      marginTop: 3,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {scope || a.name}
                  </div>
                </div>
                <span style={{ fontSize: 12.5, color: a.active_sessions > 0 ? 'var(--good)' : 'var(--ink-mute)' }}>{state}</span>
                <span style={{ fontSize: 12.5, color: 'var(--ink-2)' }}>{record}</span>
                <span style={{ fontSize: 12.5, color: 'var(--ink-mute)', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                  {a.sessions_count}
                </span>
                <span className="num" style={{ fontSize: 30, textAlign: 'right' }}>
                  {Math.round(Number(a.trust_score))}
                </span>
              </div>
            )
          })}

          <LimitNote>
            Trust-gated auto-merge and shadow-mode onboarding are not built yet. Until they are, every delegate write lands
            in the ledger as a proposal a human clears.
          </LimitNote>
        </>
      )}
    </div>
  )
}
