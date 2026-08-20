import { useEffect, useRef, useState } from 'react'
import { apiGet, apiPost, demoGet, demoPost, getDemoKey, setDemoKey } from '../lib/api'
import { useBootstrap } from '../lib/bootstrap'
import { DelegateToClaudeCode } from '../components/DelegateToClaudeCode'
import { Band, Micro, PageHead } from '../components/primitives'

interface SimStateRow {
  kind: 'slack_channel' | 'github_pr'
  key: string
  state: any
  updated_at: string
}

interface EventRow {
  seq: string | number
  source: string
  type: string
  actor_type: string
  actor_id: string | null
  payload: any
  via: string
  created_at: string
}

function summarize(e: EventRow): string {
  const p = e.payload ?? {}
  switch (e.type) {
    case 'slack.reaction_added':
      return `:${p.reaction}: on ${p.channel} (${p.ts})`
    case 'pipeline.draft.created':
      return `draft "${p.proposed?.title}" → attention`
    case 'ui.draft.confirmed':
      return `confirmed → ${p.identifier}`
    case 'github.pr.opened':
      return `PR #${p.number} "${p.title}" opened (${(p.files ?? []).length} files)`
    case 'github.pr.merged':
      return `PR #${p.number} merged`
    case 'github.pr.closed':
      return `PR #${p.number} closed`
    case 'pipeline.decomposition.completed':
      return `decomposed into ${p.units?.length ?? '?'} review units`
    case 'mcp.dependency.raised':
      return `dependency raised on ${p.teamKey}: ${p.reason}`
    case 'ui.review_unit.approved':
      return `review unit approved`
    case 'alert.fired':
      return `alert fired: ${p.title ?? p.summary ?? ''}`
    default:
      return JSON.stringify(p).slice(0, 140)
  }
}

/**
 * The demo control panel. Not in the mockup, so it extends the same grammar —
 * bands and hairlines rather than cards — while staying dense and fully
 * usable, because this is the screen that gets clicked through live.
 */
export function DemoPanel() {
  const { data: boot, reload: reloadBoot } = useBootstrap()
  const [simState, setSimState] = useState<SimStateRow[]>([])
  const [events, setEvents] = useState<EventRow[]>([])
  const [keyInput, setKeyInput] = useState(getDemoKey())
  const [banner, setBanner] = useState<string | null>(null)
  const lastSeq = useRef(0)

  const [slackChannel, setSlackChannel] = useState('#payments-eng')
  const [slackText, setSlackText] = useState('Webhook retries drop after 3 attempts')

  // Title/branch reference PAY-1 (a seeded ticket) on purpose — the F3
  // decomposition pipeline only creates a reviewer attention item when it can
  // resolve a `TEAM-N` ref in the PR title/branch/body to an existing
  // work_items row (for the team lead lookup). A non-existent ref like
  // "PAY-87" silently skips that step. See BUILDLOG.
  const [ghRepo, setGhRepo] = useState('razorpay/pg-router')
  const [ghNumber, setGhNumber] = useState('87')
  const [ghTitle, setGhTitle] = useState('PAY-1 rotate tokens with backoff fix')
  const [ghAuthor, setGhAuthor] = useState('claude-payments')
  const [ticketTeamKey, setTicketTeamKey] = useState('PAY')
  const [ticketTitle, setTicketTitle] = useState('Rotate tokens with backoff fix')
  // Identifier the "Delegate to Claude Code" card acts on — the API resolves
  // either a uuid or a TEAM-N identifier, so typing PAY-3 is enough.
  const [delegateRef, setDelegateRef] = useState('PAY-1')
  const [ghFiles, setGhFiles] = useState(
    JSON.stringify(
      [
        { path: 'pnpm-lock.yaml', additions: 1900, deletions: 0 },
        { path: 'internal/auth/token_validator.go', additions: 40, deletions: 2 },
      ],
      null,
      0,
    ),
  )

  function flash(msg: string) {
    setBanner(msg)
    setTimeout(() => setBanner(null), 3000)
  }

  const loadState = () => {
    demoGet<{ simState: SimStateRow[] }>('/api/demo/state').then((r) => setSimState(r.simState))
  }

  const pollEvents = () => {
    apiGet<{ events: EventRow[] }>(`/api/events?since=${lastSeq.current}`).then((r) => {
      if (r.events.length === 0) return
      // Merge-by-seq into a map rather than blindly appending: React 18 StrictMode
      // double-invokes effects in dev, which double-fires the initial poll and can
      // otherwise interleave two in-flight requests into duplicate/out-of-order
      // entries. Deriving `lastSeq` from the merged result (not just this
      // response) keeps polling monotonic even if responses resolve out of order.
      setEvents((prev) => {
        const byId = new Map(prev.map((e) => [String(e.seq), e]))
        for (const e of r.events) byId.set(String(e.seq), e)
        const merged = [...byId.values()].sort((a, b) => Number(a.seq) - Number(b.seq))
        lastSeq.current = Math.max(lastSeq.current, Number(merged[merged.length - 1]?.seq ?? 0))
        return merged.slice(-200)
      })
    })
  }

  useEffect(() => {
    loadState()
    pollEvents()
    const t1 = setInterval(loadState, 2000)
    const t2 = setInterval(pollEvents, 2000)
    return () => {
      clearInterval(t1)
      clearInterval(t2)
    }
  }, [])

  const slackChannels = simState.filter((s) => s.kind === 'slack_channel')
  const githubPRs = simState.filter((s) => s.kind === 'github_pr')

  async function postSlackMessage() {
    const res = await demoPost<{ ts: string }>('/api/demo/slack/message', {
      channel: slackChannel,
      text: slackText,
    })
    flash(`Posted to ${slackChannel} @ ${res.ts}`)
    loadState()
  }

  async function reactTicket(channel: string, ts: string) {
    await demoPost('/api/demo/emit', {
      endpoint: '/webhooks/slack',
      body: { event: { type: 'reaction_added', item: { channel, ts }, reaction: 'ticket', user: 'ridham' } },
    })
    flash(`🎫 reacted on ${channel}`)
  }

  /**
   * Creates a real ticket via POST /api/items and points the PR form's title
   * at it (`{identifier} {title}`). The F3 decomposition pipeline only files
   * a reviewer attention item when it can resolve a `TEAM-N` ref in the PR
   * title/branch/body to an existing work_items row — after a demo reset
   * there's no such ticket lying around, so this closes that gap.
   */
  async function createTicket() {
    const team = boot.teams.find((t) => t.key === ticketTeamKey)
    if (!team) {
      flash(`Unknown team ${ticketTeamKey}`)
      return
    }
    const state = boot.states.find((s) => s.team_id === team.id && (s.category === 'unstarted' || s.category === 'triage'))
    if (!state) {
      flash(`No workflow state for ${ticketTeamKey}`)
      return
    }
    const res = await apiPost<{ id: string; identifier: string }>('/api/items', {
      teamId: team.id,
      title: ticketTitle,
      stateId: state.id,
    })
    setGhTitle(`${res.identifier} ${ticketTitle}`)
    flash(`Created ${res.identifier}`)
    reloadBoot()
  }

  async function openPR() {
    let files: unknown[] = []
    try {
      files = JSON.parse(ghFiles)
    } catch {
      flash('files JSON invalid')
      return
    }
    await demoPost('/api/demo/emit', {
      endpoint: '/webhooks/github',
      body: {
        action: 'opened',
        repository: { full_name: ghRepo },
        pull_request: {
          number: Number(ghNumber),
          title: ghTitle,
          body: '',
          head: { ref: `demo-${ghNumber}` },
          base: { ref: 'main' },
          user: { login: ghAuthor },
          additions: (files as any[]).reduce((s, f) => s + (f.additions ?? 0), 0),
          deletions: (files as any[]).reduce((s, f) => s + (f.deletions ?? 0), 0),
          html_url: `https://github.com/${ghRepo}/pull/${ghNumber}`,
        },
        files,
      },
    })
    flash(`PR #${ghNumber} opened`)
    loadState()
  }

  async function mergePR(repoNumber: string, merged: boolean) {
    const [repo, numberStr] = repoNumber.split('#')
    await demoPost('/api/demo/emit', {
      endpoint: '/webhooks/github',
      body: {
        action: 'closed',
        repository: { full_name: repo },
        pull_request: { number: Number(numberStr), merged, user: { login: ghAuthor } },
      },
    })
    flash(`PR ${repoNumber} ${merged ? 'merged' : 'closed'}`)
    loadState()
  }

  async function fireAlert() {
    await demoPost('/api/demo/emit', {
      endpoint: '/webhooks/alerts',
      body: { id: `alert-${Date.now()}`, title: 'Elevated 5xx on pg-router', service: 'pg-router', severity: 'high' },
    })
    flash('Incident alert fired')
  }

  async function resetDemo() {
    await demoPost('/api/demo/reset')
    setEvents([])
    lastSeq.current = 0
    loadState()
    flash('Demo state reset')
  }

  return (
    <div className="screen">
      <PageHead
        eyebrow="Drives the real pipelines — nothing here is faked downstream"
        title="The control panel."
        size={40}
        aside={
          <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
            <input
              className="input"
              style={{ width: 150 }}
              value={keyInput}
              onChange={(e) => {
                setKeyInput(e.target.value)
                setDemoKey(e.target.value)
              }}
              placeholder="demo key"
              aria-label="Demo key"
            />
            <button className="btn" onClick={fireAlert}>
              Fire an incident
            </button>
            <button className="btn btn-flag" onClick={resetDemo}>
              Reset everything
            </button>
          </div>
        }
      />

      {banner && (
        <div className="flag-panel" style={{ marginTop: 20, padding: '14px 18px', fontSize: 12.5, color: 'var(--ink-2)' }}>
          {banner}
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 56, marginTop: 34 }}>
        <div style={{ minWidth: 0 }}>
          <Band label="Slack" note="post, then 🎫 to draft a ticket" />
          <div className="field">
            <label>Channel</label>
            <input className="input" value={slackChannel} onChange={(e) => setSlackChannel(e.target.value)} />
          </div>
          <div className="field">
            <label>Message</label>
            <input className="input" value={slackText} onChange={(e) => setSlackText(e.target.value)} />
          </div>
          <button className="btn btn-primary" onClick={postSlackMessage}>
            Post the message
          </button>

          <div style={{ marginTop: 30 }}>
            <Band label="Channels" count={slackChannels.length} />
            <div style={{ maxHeight: 320, overflowY: 'auto' }}>
              {slackChannels.length === 0 && (
                <div style={{ fontSize: 12, color: 'var(--ink-faint)' }}>Nothing posted yet.</div>
              )}
              {slackChannels.map((ch) => (
                <div key={ch.key} style={{ marginBottom: 18 }}>
                  <Micro style={{ marginBottom: 8 }}>{ch.key}</Micro>
                  {(ch.state.messages ?? []).map((m: any, i: number) => (
                    <div key={i} style={{ padding: '10px 0', borderTop: '1px solid var(--rule)' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'baseline' }}>
                        <span style={{ fontSize: 12.5, color: 'var(--ink-2)', minWidth: 0 }}>
                          <span style={{ color: 'var(--ink)' }}>{m.userId}</span> · {m.text}
                        </span>
                        <button className="btn-quiet" style={{ flexShrink: 0 }} onClick={() => reactTicket(ch.key, m.ts)}>
                          🎫 React
                        </button>
                      </div>
                      <div style={{ fontSize: 10.5, color: 'var(--ink-faint)', marginTop: 4, fontVariantNumeric: 'tabular-nums' }}>
                        ts {m.ts}
                      </div>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </div>
        </div>

        <div style={{ minWidth: 0 }}>
          <Band label="GitHub" note="opens PRs against the real webhook" />

          <div className="panel" style={{ marginBottom: 18 }}>
            <Micro style={{ marginBottom: 10 }}>First, a thread for the PR to reference</Micro>
            <div style={{ fontSize: 12, color: 'var(--ink-faint)', marginBottom: 12, lineHeight: 1.6 }}>
              Reviewer routing only fires when the PR title carries a TEAM-N ref that resolves to a real thread.
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <select
                className="input"
                style={{ width: 86 }}
                value={ticketTeamKey}
                onChange={(e) => setTicketTeamKey(e.target.value)}
                aria-label="Team"
              >
                {boot.teams.map((t) => (
                  <option key={t.id} value={t.key}>
                    {t.key}
                  </option>
                ))}
              </select>
              <input className="input" value={ticketTitle} onChange={(e) => setTicketTitle(e.target.value)} aria-label="Thread title" />
              <button className="btn" onClick={createTicket}>
                Create
              </button>
            </div>
          </div>

          <div className="field">
            <label>Repo</label>
            <input className="input" value={ghRepo} onChange={(e) => setGhRepo(e.target.value)} />
          </div>
          <div className="field">
            <label>PR number</label>
            <input className="input" value={ghNumber} onChange={(e) => setGhNumber(e.target.value)} />
          </div>
          <div className="field">
            <label>Title</label>
            <input className="input" value={ghTitle} onChange={(e) => setGhTitle(e.target.value)} />
          </div>
          <div className="field">
            <label>Author</label>
            <input className="input" value={ghAuthor} onChange={(e) => setGhAuthor(e.target.value)} />
          </div>
          <div className="field">
            <label>Files — JSON array of {'{'}path, additions, deletions{'}'}</label>
            <textarea
              className="textarea"
              rows={3}
              value={ghFiles}
              onChange={(e) => setGhFiles(e.target.value)}
              style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5 }}
            />
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <button className="btn btn-primary" onClick={openPR}>
              Open the PR
            </button>
            <button className="btn" onClick={() => mergePR(`${ghRepo}#${ghNumber}`, true)}>
              Merge it
            </button>
            <button className="btn" onClick={() => mergePR(`${ghRepo}#${ghNumber}`, false)}>
              Close it
            </button>
          </div>

          <div style={{ marginTop: 30 }}>
            <Band label="Pull requests" count={githubPRs.length} />
            <div style={{ maxHeight: 320, overflowY: 'auto' }}>
              {githubPRs.length === 0 && <div style={{ fontSize: 12, color: 'var(--ink-faint)' }}>No PRs yet.</div>}
              {githubPRs.map((pr) => (
                <div key={pr.key} style={{ padding: '12px 0', borderTop: '1px solid var(--rule)' }}>
                  <div style={{ fontSize: 12.5, color: 'var(--ink)' }}>
                    {pr.key} — {pr.state.title}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--ink-faint)', marginTop: 4 }}>
                    {pr.state.state ?? 'open'} · {(pr.state.reviews ?? []).length} review
                    {(pr.state.reviews ?? []).length === 1 ? '' : 's'} · {Object.keys(pr.state.comments ?? {}).length} comment
                    {Object.keys(pr.state.comments ?? {}).length === 1 ? '' : 's'}
                  </div>
                  {(pr.state.reviews ?? []).map((r: any, i: number) => (
                    <div key={i} style={{ fontSize: 11.5, color: 'var(--ink-mute)', marginTop: 4 }}>
                      {r.verdict} · {r.body}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div style={{ marginTop: 44 }}>
        <Band label="Hand a thread to a session" note="Relay spawns the session itself" />
        <div style={{ fontSize: 12.5, color: 'var(--ink-mute)', marginBottom: 14, maxWidth: '70ch', lineHeight: 1.6 }}>
          Sets the thread's <strong style={{ color: 'var(--ink)' }}>delegate</strong> to the Claude Code agent — the assignee
          stays the accountable human — then spawns a headless session with Relay's MCP server attached and commits, pushes
          and opens the pull request on its behalf. In sim mode the whole run is simulated and nothing leaves this machine.
        </div>
        <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          <input
            className="input"
            style={{ width: 130 }}
            value={delegateRef}
            onChange={(e) => setDelegateRef(e.target.value.toUpperCase())}
            placeholder="PAY-3"
            aria-label="Thread identifier"
          />
          <div style={{ flex: 1, minWidth: 300 }}>
            {/* Keyed on the identifier so switching threads resets the card. */}
            <DelegateToClaudeCode key={delegateRef} itemId={delegateRef} identifier={delegateRef} compact />
          </div>
        </div>
      </div>

      <div style={{ marginTop: 44 }}>
        <Band label="Provenance" count={events.length} note="the live event log, polled every 2s" />
        <div style={{ maxHeight: 320, overflowY: 'auto' }}>
          {events.length === 0 && (
            <div style={{ fontSize: 12, color: 'var(--ink-faint)' }}>Nothing yet — post a message or open a PR.</div>
          )}
          {events
            .slice()
            .reverse()
            .map((e) => (
              <div key={e.seq} className="feed-line">
                <span className="ts">#{e.seq}</span> <span className="src">{e.source}</span>{' '}
                <span style={{ color: 'var(--ink)' }}>{e.type}</span>
                {e.actor_id && <span style={{ color: 'var(--ink-mute)' }}> by {e.actor_id}</span>} — {summarize(e)}
              </div>
            ))}
        </div>
      </div>
    </div>
  )
}
