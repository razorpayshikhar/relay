import { useEffect, useRef, useState } from 'react'
import { apiGet, apiPost, demoGet, demoPost, getDemoKey, setDemoKey } from '../lib/api'
import { useBootstrap } from '../lib/bootstrap'
import { DelegateToClaudeCode } from '../components/DelegateToClaudeCode'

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
   * there's no such ticket lying around, so this closes that gap without
   * requiring a separate "new issue" view (out of scope — see BUILDLOG).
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
    <div style={{ padding: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <h1 style={{ fontSize: 15, fontWeight: 590, margin: 0, color: 'var(--text-primary)' }}>Demo control panel</h1>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input
            className="input"
            style={{ width: 160 }}
            value={keyInput}
            onChange={(e) => {
              setKeyInput(e.target.value)
              setDemoKey(e.target.value)
            }}
            placeholder="demo key"
          />
          <button className="btn" onClick={fireAlert}>
            Fire incident alert
          </button>
          <button className="btn btn-danger" onClick={resetDemo}>
            Reset demo
          </button>
        </div>
      </div>
      {banner && (
        <div className="card" style={{ marginBottom: 12, borderColor: 'var(--accent)', fontSize: 12 }}>
          {banner}
        </div>
      )}

      <div className="two-col">
        <div className="card">
          <div className="group-header" style={{ padding: '0 0 8px' }}>Slack simulator</div>
          <div className="field">
            <label>Channel</label>
            <input className="input" value={slackChannel} onChange={(e) => setSlackChannel(e.target.value)} />
          </div>
          <div className="field">
            <label>Message text</label>
            <input className="input" value={slackText} onChange={(e) => setSlackText(e.target.value)} />
          </div>
          <button className="btn btn-primary" onClick={postSlackMessage} style={{ marginBottom: 12 }}>
            Post message
          </button>

          <div className="group-header" style={{ padding: '8px 0' }}>Channels</div>
          <div className="scroll-panel">
            {slackChannels.length === 0 && <div style={{ fontSize: 12, color: 'var(--text-faint)' }}>No sim messages yet.</div>}
            {slackChannels.map((ch) => (
              <div key={ch.key} style={{ marginBottom: 10 }}>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 4 }}>{ch.key}</div>
                {(ch.state.messages ?? []).map((m: any, i: number) => (
                  <div key={i} className="sim-message">
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span>
                        <strong>{m.userId}</strong>: {m.text}
                      </span>
                      <button className="btn" style={{ padding: '2px 8px' }} onClick={() => reactTicket(ch.key, m.ts)}>
                        🎫 react
                      </button>
                    </div>
                    <div style={{ fontSize: 10, color: 'var(--text-faint)' }}>ts {m.ts}</div>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>

        <div className="card">
          <div className="group-header" style={{ padding: '0 0 8px' }}>GitHub simulator</div>

          <div className="field" style={{ background: 'var(--bg-hover)', padding: 10, borderRadius: 'var(--radius-m)' }}>
            <label>Quick-create a ticket to reference in the PR (needed for reviewer routing)</label>
            <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
              <select className="input" style={{ width: 90 }} value={ticketTeamKey} onChange={(e) => setTicketTeamKey(e.target.value)}>
                {boot.teams.map((t) => (
                  <option key={t.id} value={t.key}>
                    {t.key}
                  </option>
                ))}
              </select>
              <input className="input" value={ticketTitle} onChange={(e) => setTicketTitle(e.target.value)} />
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
            <label>Files (JSON array of {'{'}path,additions,deletions{'}'})</label>
            <textarea className="textarea input" rows={3} value={ghFiles} onChange={(e) => setGhFiles(e.target.value)} />
          </div>
          <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
            <button className="btn btn-primary" onClick={openPR}>
              Open PR
            </button>
            <button className="btn" onClick={() => mergePR(`${ghRepo}#${ghNumber}`, true)}>
              Merge
            </button>
            <button className="btn" onClick={() => mergePR(`${ghRepo}#${ghNumber}`, false)}>
              Close
            </button>
          </div>

          <div className="group-header" style={{ padding: '8px 0' }}>PRs</div>
          <div className="scroll-panel">
            {githubPRs.length === 0 && <div style={{ fontSize: 12, color: 'var(--text-faint)' }}>No sim PRs yet.</div>}
            {githubPRs.map((pr) => (
              <div key={pr.key} className="sim-pr">
                <div>
                  <strong>{pr.key}</strong> — {pr.state.title}
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-faint)' }}>
                  state: {pr.state.state ?? 'open'} · reviews: {(pr.state.reviews ?? []).length} · comments: {Object.keys(pr.state.comments ?? {}).length}
                </div>
                {(pr.state.reviews ?? []).map((r: any, i: number) => (
                  <div key={i} style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    · {r.verdict}: {r.body}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="group-header" style={{ padding: '0 0 8px' }}>
          Delegate to Claude Code — hand a ticket to a real agent session
        </div>
        <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 8, lineHeight: 1.5 }}>
          Sets the ticket's <strong>delegate</strong> to the Claude Code agent (the assignee stays the accountable
          human), appends the delegation event, then prints the command for you to run. Relay never launches the agent
          itself.
        </div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          <input
            className="input"
            style={{ width: 140 }}
            value={delegateRef}
            onChange={(e) => setDelegateRef(e.target.value.toUpperCase())}
            placeholder="PAY-3"
          />
          <div style={{ flex: 1, minWidth: 280 }}>
            {/* Keyed on the identifier so switching tickets resets the card. */}
            <DelegateToClaudeCode key={delegateRef} itemId={delegateRef} identifier={delegateRef} compact />
          </div>
        </div>
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="group-header" style={{ padding: '0 0 8px' }}>Live feed — what Relay is doing (polled every 2s)</div>
        <div className="scroll-panel" style={{ maxHeight: 280 }}>
          {events.length === 0 && <div style={{ fontSize: 12, color: 'var(--text-faint)' }}>No events yet — post a message or open a PR.</div>}
          {events
            .slice()
            .reverse()
            .map((e) => (
              <div key={e.seq} className="feed-line">
                <span className="ts">#{e.seq}</span> <span className="src">[{e.source}]</span> <strong>{e.type}</strong>{' '}
                {e.actor_id && <span style={{ color: 'var(--text-muted)' }}>by {e.actor_id}</span>} — {summarize(e)}
              </div>
            ))}
        </div>
      </div>
    </div>
  )
}
