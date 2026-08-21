import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { apiGet, apiPost } from '../lib/api'
import { useLiveRefresh } from '../lib/ws'
import { Micro, Rule } from './primitives'

/**
 * "Hand it to a session" — the live run panel.
 *
 * This used to set a delegate and print a command for a human to paste into a
 * terminal. It now runs the thing: `POST /api/items/:id/agent-run` delegates and
 * spawns a real headless Claude Code session with Relay's MCP server attached,
 * and Relay commits, pushes and opens the pull request on its behalf behind the
 * guards in `apps/server/src/agent-run/guards.ts`.
 *
 * **Every run says what it was.** Three modes, and a demo where the audience
 * cannot tell them apart is worse than no feature at all:
 *
 *   simulated                  narration replayed from fixtures; nothing left
 *                              this machine
 *   simulated, real reasoning  LLM_MODE=real + GITHUB_MODE=sim: a real model
 *                              planned it against the sandbox's real files,
 *                              with no writes to GitHub
 *   real                       a real Claude Code session, real branch, real PR
 *
 * The stamp is on the run itself, not tucked into a side rail, and it is carried
 * by the run row (`reasoning`), so a run from last week is labelled by what it
 * actually did rather than by how the server is configured now.
 *
 * The old copy-the-command path is still here as a secondary affordance — some
 * people would rather drive it themselves — just not as the primary one.
 */

export interface HandoffResponse {
  ok: true
  alreadyDelegated: boolean
  agent: { id: string; name: string; displayName: string }
  item: { id: string; identifier: string; title: string }
  handoff: { command: string; prompt: string; cwd: string; mcpConfig: string; env: Record<string, string> }
}

type Autonomy = 'simulated' | 'local' | 'pr'

/** Which of the three things a run actually was. Server-side truth — see
 * `resolveReasoning` in `apps/server/src/agent-run/guards.ts`. */
type Reasoning = 'simulated' | 'simulated_real_reasoning' | 'real'

interface BlockedBy {
  env: string
  need: string
  got: string
}

interface AutonomyInfo {
  level: Autonomy
  mode: 'sim' | 'real'
  llmMode: string
  repo: string
  cwd: string
  timeoutMs: number
  /** What a click with no explicit choice gets. */
  defaultMode: 'simulated' | 'real'
  realAvailable: boolean
  /** Exactly what to set when it is not. The UI never guesses this. */
  realBlockedBy: BlockedBy[]
  reasoning: Reasoning
  reasoningLabel: string
  /** How a deliberately simulated run would be labelled on this server. */
  simulatedReasoning: Reasoning
}

interface AgentRun {
  id: string
  status: 'running' | 'committed' | 'pushed' | 'pr_opened' | 'failed'
  stage: string
  autonomy: Autonomy
  mode: 'sim' | 'real'
  llm_mode: string
  reasoning: Reasoning
  reasoningLabel: string
  repo: string
  branch: string
  held: boolean
  commit_sha: string | null
  files: { path: string; additions: number; deletions: number }[]
  skipped: string[]
  pr_number: number | null
  pr_url: string | null
  progress: { at: string; kind: 'progress' | 'log'; note: string; pct: number | null }[]
  summary: string | null
  reason: string | null
  live?: boolean
  started_at: string
  ended_at: string | null
}

/** What the run is doing, in the design's declarative register. */
const STAGE_COPY: Record<AgentRun['status'], string> = {
  running: 'Working',
  committed: 'Committed',
  pushed: 'Pushed',
  pr_opened: 'Pull request open',
  failed: 'Stopped',
}

const AUTONOMY_COPY: Record<Autonomy, string> = {
  simulated: 'Simulated — nothing leaves this machine',
  local: 'Commits locally, then stops',
  pr: 'Pushes and opens a real pull request',
}

/**
 * The three stamps, in Atelier's grammar. Two independent signals, so the eye
 * can read both at once:
 *
 *  - **the hatch** means simulated. Real work is solid material; a simulation
 *    is not, and it should look like it from across a room.
 *  - **the edge colour** says who reasoned: hairline for a fixture, indigo
 *    `--accent` for a real model, gold `--flag` for a real session — gold
 *    because a real run opens a real pull request, which is precisely the
 *    thing that wants a human.
 */
const HATCH = 'repeating-linear-gradient(135deg, transparent 0 6px, var(--rule) 6px 7px)'

const REASONING: Record<Reasoning, { label: string; gloss: string; ink: string; edge: string; fill: string; hatch: boolean }> = {
  simulated: {
    label: 'Simulated',
    gloss: 'Narration and diff replayed from fixtures. Nothing left this machine.',
    ink: 'var(--ink-mute)',
    edge: 'var(--rule-strong)',
    fill: 'transparent',
    hatch: true,
  },
  simulated_real_reasoning: {
    label: 'Simulated · real reasoning',
    gloss: 'A real model planned this against the sandbox’s actual files. No writes to GitHub.',
    ink: 'var(--accent)',
    edge: 'var(--accent)',
    fill: 'transparent',
    hatch: true,
  },
  real: {
    label: 'Real',
    gloss: 'A real Claude Code session, a real branch, a real pull request.',
    ink: 'var(--flag)',
    edge: 'var(--flag-edge)',
    fill: 'var(--flag-wash)',
    hatch: false,
  },
}

/** The mode mark. Deliberately the loudest thing in the panel. */
function ModeStamp({ reasoning, note, compact = false }: { reasoning: Reasoning; note?: ReactNode; compact?: boolean }) {
  const m = REASONING[reasoning]
  return (
    <div
      data-reasoning={reasoning}
      style={{
        borderRadius: 'var(--radius)',
        border: `1px solid ${m.edge}`,
        boxShadow: `inset 2px 0 0 ${m.ink}`,
        background: m.hatch ? HATCH : m.fill,
        padding: compact ? '7px 10px' : '9px 11px',
      }}
    >
      <div style={{ fontSize: 10.5, letterSpacing: '0.14em', textTransform: 'uppercase', color: m.ink }}>{m.label}</div>
      <div style={{ fontSize: 11, color: 'var(--ink-mute)', lineHeight: 1.55, marginTop: 4 }}>{m.gloss}</div>
      {note && <div style={{ fontSize: 11, color: 'var(--ink-faint)', lineHeight: 1.55, marginTop: 4 }}>{note}</div>}
    </div>
  )
}

/**
 * The per-run choice. Only ever an **opt-down**: when the server cannot open a
 * pull request, this says so and names the two variables, rather than offering a
 * "real" button that quietly simulates.
 */
function ModePicker({
  info,
  choice,
  onChoose,
  disabled,
}: {
  info: AutonomyInfo
  choice: 'simulated' | 'real'
  onChoose: (m: 'simulated' | 'real') => void
  disabled: boolean
}) {
  if (!info.realAvailable) {
    return (
      <div style={{ marginTop: 10 }}>
        <ModeStamp reasoning={info.simulatedReasoning} note={<span className="mono">{info.repo}</span>} compact />
        <div
          style={{
            marginTop: 8,
            padding: '8px 10px',
            border: '1px solid var(--flag-edge)',
            background: 'var(--flag-wash)',
            borderRadius: 'var(--radius)',
            fontSize: 11,
            lineHeight: 1.6,
            color: 'var(--ink-mute)',
          }}
        >
          <div style={{ fontSize: 10.5, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'var(--flag)' }}>
            Real runs unavailable
          </div>
          <div style={{ marginTop: 5 }}>
            This server cannot open a pull request. Restart it with{' '}
            {info.realBlockedBy.map((b, i) => (
              <span key={b.env}>
                {i > 0 ? ' and ' : ''}
                <code style={{ fontFamily: 'var(--font-mono)', color: 'var(--ink-2)' }}>
                  {b.env}={b.need}
                </code>
              </span>
            ))}
            .
          </div>
          <div style={{ marginTop: 4, color: 'var(--ink-faint)' }}>
            Currently {info.realBlockedBy.map((b) => `${b.env}=${b.got}`).join(', ')}.
          </div>
        </div>
      </div>
    )
  }

  return (
    <div style={{ marginTop: 12 }}>
      <Micro style={{ marginBottom: 7 }}>Run as</Micro>
      <div style={{ display: 'flex', gap: 18, marginBottom: 9 }}>
        {(['real', 'simulated'] as const).map((m) => {
          const selected = choice === m
          const ink = m === 'real' ? REASONING.real.ink : REASONING[info.simulatedReasoning].ink
          return (
            <button
              key={m}
              onClick={() => onChoose(m)}
              disabled={disabled}
              className="btn-quiet"
              style={{
                padding: '2px 0 5px',
                borderBottom: `2px solid ${selected ? ink : 'transparent'}`,
                color: selected ? 'var(--ink)' : 'var(--ink-faint)',
                fontSize: 10.5,
                letterSpacing: '0.14em',
                textTransform: 'uppercase',
              }}
            >
              {m === 'real' ? 'Real' : 'Simulated'}
            </button>
          )
        })}
      </div>
      <ModeStamp
        reasoning={choice === 'real' ? 'real' : info.simulatedReasoning}
        note={
          <>
            <span className="mono">{info.repo}</span>
            {choice === 'simulated' ? ' · opting down: this server could open a real pull request' : ''}
          </>
        }
        compact
      />
    </div>
  )
}

export function DelegateToClaudeCode({
  itemId,
  identifier,
  onDelegated,
  compact = false,
}: {
  itemId: string
  identifier: string
  onDelegated?: () => void
  compact?: boolean
}) {
  const [run, setRun] = useState<AgentRun | null>(null)
  const [autonomy, setAutonomy] = useState<AutonomyInfo | null>(null)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [handoff, setHandoff] = useState<HandoffResponse | null>(null)
  /** null until the server has told us what it allows — never assume 'real'. */
  const [choice, setChoice] = useState<'simulated' | 'real' | null>(null)
  const runIdRef = useRef<string | null>(null)

  const load = useCallback(() => {
    if (!itemId) return
    apiGet<{ runs: AgentRun[]; autonomy: AutonomyInfo }>(`/api/items/${itemId}/agent-runs`)
      .then((res) => {
        setAutonomy(res.autonomy)
        // The server's own default. A user choice, once made, survives reloads;
        // but it is clamped below, so it can never outlive the server's env.
        setChoice((c) => (c === null ? res.autonomy.defaultMode : c))
        const latest = res.runs[0] ?? null
        setRun(latest)
        runIdRef.current = latest?.id ?? null
      })
      .catch(() => {
        /* an unknown identifier in the demo panel's free-text box — stay quiet */
      })
  }, [itemId])

  useEffect(load, [load])
  // Every agent.run.* and mcp.progress.updated write touches the run and the
  // work item, so the WS push is what makes this live; the poll below only
  // covers a running session between pushes.
  useLiveRefresh(['agent_run', 'work_item'], load)

  const isRunning = run?.status === 'running'
  useEffect(() => {
    if (!isRunning) return
    const t = setInterval(load, 1500)
    return () => clearInterval(t)
  }, [isRunning, load])

  // The UI can never escalate: if the server says real is unavailable, the
  // request goes out as `simulated` whatever is in local state. The server
  // refuses an escalation anyway — this just means the button never lies about
  // what it is about to do.
  const requestedMode: 'simulated' | 'real' =
    autonomy && !autonomy.realAvailable ? 'simulated' : (choice ?? autonomy?.defaultMode ?? 'simulated')

  async function start() {
    setStarting(true)
    setError(null)
    try {
      const res = await apiPost<{ runId: string }>(`/api/items/${itemId}/agent-run`, { mode: requestedMode })
      runIdRef.current = res.runId
      onDelegated?.()
      load()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setStarting(false)
    }
  }

  async function cancel() {
    if (!run) return
    try {
      await apiPost(`/api/agent-runs/${run.id}/cancel`)
      load()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  async function showCommand() {
    setError(null)
    try {
      const res = await apiPost<HandoffResponse>(`/api/items/${itemId}/delegate-to-claude-code`)
      setHandoff(res)
      onDelegated?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <button
          className="btn btn-primary btn-small"
          onClick={start}
          disabled={starting || isRunning}
          title={
            autonomy
              ? `Spawns a Claude Code session in ${autonomy.cwd} against ${autonomy.repo}. ${AUTONOMY_COPY[autonomy.level]}.`
              : 'Spawn a Claude Code session on this issue'
          }
          style={compact ? undefined : { flex: 1 }}
        >
          {isRunning ? 'Running…' : starting ? 'Starting…' : 'Run it'}
        </button>
        {isRunning && (
          <button className="btn btn-small" onClick={cancel} title="Kill the session">
            Cancel
          </button>
        )}
      </div>

      {autonomy && !isRunning && (
        <div style={{ marginTop: 8, fontSize: 11, color: 'var(--ink-faint)', lineHeight: 1.5 }}>
          {AUTONOMY_COPY[autonomy.level]}.{' '}
          <span style={{ fontVariantNumeric: 'tabular-nums' }}>{autonomy.repo}</span>
        </div>
      )}

      {error && (
        <div
          style={{
            marginTop: 10,
            padding: '8px 10px',
            border: '1px solid var(--flag-edge)',
            background: 'var(--flag-wash)',
            borderRadius: 'var(--radius)',
            fontSize: 11.5,
            color: 'var(--flag)',
            lineHeight: 1.5,
          }}
        >
          {error}
        </div>
      )}

      {run && <RunPanel run={run} identifier={identifier} />}

      <div style={{ marginTop: 14 }}>
        <button className="btn-quiet" onClick={showCommand}>
          {handoff ? 'Command below' : 'Or drive it yourself'}
        </button>
      </div>

      {handoff && <HandoffCard result={handoff} onClose={() => setHandoff(null)} />}
    </div>
  )
}

function RunPanel({ run, identifier }: { run: AgentRun; identifier: string }) {
  const pct = lastPct(run)
  const failed = run.status === 'failed'
  const done = run.status === 'pr_opened'

  return (
    <div style={{ marginTop: 16 }}>
      <Rule />
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10, padding: '10px 0 6px' }}>
        <Micro color={failed ? 'var(--flag)' : done ? 'var(--good)' : 'var(--ink-mute)'}>
          {STAGE_COPY[run.status]}
          {run.held ? ' · held' : ''}
        </Micro>
        {pct != null && !failed && (
          <span className="num" style={{ fontSize: 17, color: 'var(--ink-2)' }}>
            {pct}%
          </span>
        )}
      </div>

      {/* A hairline meter, not a rounded bar — the design has one radius. */}
      {run.status === 'running' && (
        <div style={{ height: 2, background: 'var(--rule)', marginBottom: 10 }}>
          <div style={{ height: 2, width: `${pct ?? 4}%`, background: 'var(--accent)', transition: 'width 400ms ease-out' }} />
        </div>
      )}

      <div style={{ fontSize: 11, color: 'var(--ink-faint)', marginBottom: 10, lineHeight: 1.6 }}>
        {run.mode === 'sim' ? 'Simulated session' : 'Claude Code session'} on{' '}
        <span style={{ color: 'var(--ink-2)' }}>{run.branch}</span>
        {run.commit_sha ? ` · ${run.commit_sha.slice(0, 8)}` : ''}
      </div>

      {run.pr_url && (
        <a
          href={run.pr_url}
          target="_blank"
          rel="noreferrer"
          style={{ display: 'inline-block', fontSize: 12.5, color: 'var(--accent)', marginBottom: 10 }}
        >
          {run.repo}#{run.pr_number} ↗
        </a>
      )}

      {failed && run.reason && (
        <div style={{ fontSize: 11.5, color: 'var(--flag)', marginBottom: 10, lineHeight: 1.5 }}>{run.reason}</div>
      )}

      {run.held && (
        <div style={{ fontSize: 11.5, color: 'var(--ink-mute)', marginBottom: 10, lineHeight: 1.6 }}>
          Committed {run.files.length} file{run.files.length === 1 ? '' : 's'} locally and stopped. Relay would have pushed{' '}
          <span style={{ color: 'var(--ink-2)' }}>{run.branch}</span> to {run.repo} and opened a pull request. Set{' '}
          <code style={{ fontFamily: 'var(--font-mono)' }}>RELAY_AGENT_AUTONOMY=pr</code> to allow that.
        </div>
      )}

      {run.progress.length > 0 && (
        <div style={{ maxHeight: 190, overflowY: 'auto' }}>
          {run.progress
            .slice()
            .reverse()
            .map((p, i) => (
              <div
                key={`${p.at}-${i}`}
                style={{
                  fontSize: 11.5,
                  lineHeight: 1.55,
                  padding: '5px 0 5px 8px',
                  borderBottom: '1px solid var(--rule)',
                  color: p.kind === 'log' ? 'var(--ink-faint)' : 'var(--ink-2)',
                  boxShadow: p.kind === 'progress' ? 'inset 2px 0 0 var(--accent)' : undefined,
                }}
              >
                {p.note}
              </div>
            ))}
        </div>
      )}

      {run.files.length > 0 && (
        <div style={{ marginTop: 10, fontSize: 11, color: 'var(--ink-faint)', lineHeight: 1.6 }}>
          {run.files.map((f) => f.path).join(' · ')}
          {run.skipped.length > 0 ? ` · left out: ${run.skipped.join(', ')}` : ''}
        </div>
      )}

      <div style={{ marginTop: 10, fontSize: 10.5, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'var(--ink-faint)' }}>
        {identifier} · every step is in the event log
      </div>
    </div>
  )
}

function lastPct(run: AgentRun): number | null {
  if (run.status === 'pr_opened') return 100
  for (let i = run.progress.length - 1; i >= 0; i--) {
    const p = run.progress[i]!
    if (p.pct != null) return p.pct
  }
  return null
}

/** The escape hatch: the same command as before, for driving a session by hand. */
function HandoffCard({ result, onClose }: { result: HandoffResponse; onClose: () => void }) {
  const [copied, setCopied] = useState<'command' | 'prompt' | null>(null)

  async function copy(what: 'command' | 'prompt') {
    const text = what === 'command' ? result.handoff.command : result.handoff.prompt
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      // Clipboard API is unavailable over plain http on some browsers — the
      // <pre> below is selectable, so this degrades to a manual copy.
    }
    setCopied(what)
    setTimeout(() => setCopied(null), 1500)
  }

  return (
    <div style={{ marginTop: 12, border: '1px solid var(--rule)', borderRadius: 'var(--radius)', padding: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        <Micro>Run it yourself · {result.agent.displayName}</Micro>
        <button className="btn-quiet" onClick={onClose} title="Dismiss">
          Close
        </button>
      </div>

      <div style={{ fontSize: 11.5, color: 'var(--ink-mute)', marginBottom: 10, lineHeight: 1.6 }}>
        The interactive path: you approve every action in your own terminal, and progress still lands in Relay through MCP.
      </div>

      <pre
        style={{
          fontFamily: 'var(--font-mono, ui-monospace)',
          fontSize: 11,
          lineHeight: 1.55,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-all',
          margin: 0,
          padding: 10,
          borderRadius: 'var(--radius)',
          background: 'var(--wash)',
          border: '1px solid var(--rule)',
          color: 'var(--ink-2)',
          maxHeight: 180,
          overflow: 'auto',
        }}
      >
        {result.handoff.command}
      </pre>

      <div style={{ display: 'flex', gap: 14, marginTop: 10 }}>
        <button className="btn-quiet" onClick={() => copy('command')}>
          {copied === 'command' ? 'Copied' : 'Copy command'}
        </button>
        <button className="btn-quiet" onClick={() => copy('prompt')}>
          {copied === 'prompt' ? 'Copied' : 'Copy prompt only'}
        </button>
      </div>

      <div style={{ fontSize: 10.5, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'var(--ink-faint)', marginTop: 10 }}>
        {result.handoff.cwd}
      </div>
    </div>
  )
}
