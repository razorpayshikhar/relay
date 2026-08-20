import { useEffect, useRef, useState } from 'react'
import { apiPatch, apiPost } from '../lib/api'
import { navigate, Link } from '../lib/router'
import { useStore } from '../lib/store'
import { Markdown } from '../components/Markdown'
import { Band, EmptyState, LimitNote, Micro, Rule, Skeleton } from '../components/primitives'

/**
 * Ask Relay — the one place a human points the model at a question instead of
 * waiting for a webhook to fire a pipeline.
 *
 * The screen is honest about the division of labour, because that is the whole
 * argument: the answer is prose over a slice of the real graph, the citations
 * are clickable issues, and the proposed actions are *buttons a human presses*.
 * Relay executes them against the same REST routes the rest of the UI uses.
 * Nothing runs until it is clicked.
 *
 * Answer markdown goes through the shared `Markdown` component — escape by
 * default, only `**bold**` and `` `code` `` are recognised, every token a React
 * text node. Model-authored text never becomes markup.
 */

type ActionKind = 'navigate' | 'create_item' | 'patch_item' | 'assign' | 'resolve_attention'

interface AskAction {
  label: string
  kind: ActionKind
  payload: Record<string, any>
}

interface AskResponse {
  question: string
  answer: string
  citations: { identifier: string; why: string }[]
  actions: AskAction[]
  mode: 'sim' | 'fixture' | 'real'
  included: {
    issues: number
    issuesTotal: number
    attention: number
    agents: number
    projects: number
    events: number
    reviewUnits: number
    dependencies: number
    timeframe: 'today' | 'recent'
  }
  ms: number
}

const SUGGESTIONS = [
  "What's blocking the payments launch?",
  'Summarise what changed today',
  'Who should review PAY-3?',
  'File a ticket for the 3DS drop-off',
  'Which agents have low trust and why?',
]

export const ASK_SUGGESTIONS = SUGGESTIONS

/** `initialQuestion` comes from `#/ask?q=…`, which is how ⌘K hands a question
 * straight through to an answer. */
export function Ask({ initialQuestion }: { initialQuestion?: string } = {}) {
  const { pushToast } = useStore()
  const [draft, setDraft] = useState(initialQuestion ?? '')
  const [asking, setAsking] = useState(false)
  const [result, setResult] = useState<AskResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ran, setRan] = useState<Record<number, 'running' | 'done'>>({})
  const inputRef = useRef<HTMLInputElement>(null)

  async function ask(question: string) {
    const q = question.trim()
    if (!q || asking) return
    setDraft(q)
    setAsking(true)
    setError(null)
    setRan({})
    try {
      const res = await apiPost<AskResponse>('/api/ask', { question: q })
      setResult(res)
    } catch (err) {
      setResult(null)
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setAsking(false)
    }
  }

  /**
   * Executes one proposed action against an existing endpoint. Every id in the
   * payload was resolved server-side from a name the model wrote, so this is a
   * plain switch — no interpretation of model output happens in the browser.
   */
  async function run(action: AskAction, i: number) {
    if (ran[i]) return
    const p = action.payload
    setRan((r) => ({ ...r, [i]: 'running' }))
    try {
      switch (action.kind) {
        case 'navigate':
          navigate(String(p.to))
          break
        case 'create_item': {
          const res = await apiPost<{ identifier: string }>('/api/items', {
            teamId: p.teamId,
            stateId: p.stateId,
            title: p.title,
            description: p.description,
            priority: p.priority,
          })
          pushToast(`Filed ${res.identifier}`)
          navigate(`/issue/${res.identifier}`)
          break
        }
        case 'patch_item': {
          await apiPatch(`/api/items/${p.workItemId}`, {
            ...(p.stateId ? { stateId: p.stateId, category: p.stateCategory } : null),
            ...(p.priority ? { priority: p.priority } : null),
            ...(typeof p.blocked === 'boolean' ? { blocked: p.blocked } : null),
          })
          pushToast(`Updated ${p.identifier}`)
          break
        }
        case 'assign': {
          await apiPatch(`/api/items/${p.workItemId}`, {
            ...(p.assigneeUserId ? { assigneeUserId: p.assigneeUserId } : null),
            ...(p.delegateAgentId ? { delegateAgentId: p.delegateAgentId } : null),
          })
          pushToast(`${p.identifier} → ${p.assignee ?? p.delegate}`)
          break
        }
        case 'resolve_attention': {
          await apiPost(`/api/attention/${p.attentionItemId}/resolve`)
          pushToast('Cleared')
          break
        }
      }
      setRan((r) => ({ ...r, [i]: 'done' }))
    } catch (err) {
      setRan((r) => {
        const next = { ...r }
        delete next[i]
        return next
      })
      pushToast(`Couldn't do that: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // Auto-ask when arrived at via `#/ask?q=…`. Guarded on the question string,
  // not a mount flag, so React 18 StrictMode's double-invoked effect can't fire
  // two requests (see BUILDLOG's note on the demo panel's double-poll).
  const autoAsked = useRef<string | null>(null)
  useEffect(() => {
    const q = initialQuestion?.trim()
    if (!q || autoAsked.current === q) return
    autoAsked.current = q
    setDraft(q)
    void ask(q)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialQuestion])

  const inc = result?.included

  return (
    <div className="screen">
      <Micro style={{ marginBottom: 12 }}>Ask Relay</Micro>
      <h1 className="display" style={{ fontSize: 44, marginBottom: 26 }}>
        {result ? result.question : 'Ask the work graph.'}
      </h1>

      <form
        onSubmit={(e) => {
          e.preventDefault()
          void ask(draft)
        }}
        style={{ display: 'flex', alignItems: 'flex-end', gap: 20, paddingBottom: 14 }}
      >
        <input
          ref={inputRef}
          className="palette-input"
          style={{ fontSize: 22, flex: 1, minWidth: 0 }}
          placeholder="What do you want to know?"
          aria-label="Ask a question about the work graph"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          maxLength={500}
        />
        <button className="btn btn-primary" type="submit" disabled={asking || draft.trim().length === 0}>
          {asking ? 'Thinking…' : 'Ask'}
        </button>
      </form>
      <Rule strong />

      {asking && (
        <div style={{ paddingTop: 30 }}>
          <Micro style={{ marginBottom: 18 }}>Reading the work graph</Micro>
          <Skeleton width="62%" height={14} style={{ marginBottom: 12 }} />
          <Skeleton width="88%" height={14} style={{ marginBottom: 12 }} />
          <Skeleton width="74%" height={14} style={{ marginBottom: 12 }} />
          <Skeleton width="46%" height={14} />
        </div>
      )}

      {!asking && error && (
        <div style={{ paddingTop: 30 }}>
          <div className="flag-panel reading">
            <Micro color="var(--flag)" style={{ marginBottom: 10 }}>
              Couldn't answer that
            </Micro>
            <div style={{ fontSize: 13.5, lineHeight: 1.6, color: 'var(--ink-2)' }}>{error}</div>
          </div>
          <div style={{ marginTop: 18, display: 'flex', gap: 12 }}>
            <button className="btn" onClick={() => void ask(draft)}>
              Try it again
            </button>
            <button
              className="btn"
              onClick={() => {
                setError(null)
                setDraft('')
                inputRef.current?.focus()
              }}
            >
              Ask something else
            </button>
          </div>
        </div>
      )}

      {!asking && !error && !result && (
        <>
          <EmptyState
            eyebrow="Nothing asked yet"
            title="Point a question at the ledger."
            description="Relay assembles the issues, decisions, agents, projects and events the question is actually about, then answers over that slice — and proposes what to do next as buttons you press."
          />
          <div style={{ maxWidth: 660 }}>
            <Band label="Try one" />
            {SUGGESTIONS.map((s) => (
              <button
                key={s}
                onClick={() => void ask(s)}
                style={{
                  display: 'block',
                  width: '100%',
                  textAlign: 'left',
                  appearance: 'none',
                  background: 'transparent',
                  border: 'none',
                  borderBottom: '1px solid var(--rule)',
                  padding: '15px 2px',
                  font: 'inherit',
                  fontSize: 14.5,
                  color: 'var(--ink-2)',
                  cursor: 'pointer',
                }}
              >
                {s}
              </button>
            ))}
          </div>
        </>
      )}

      {!asking && !error && result && (
        <div style={{ paddingTop: 30 }}>
          <Markdown
            text={result.answer}
            className="reading"
            style={{ fontSize: 15, lineHeight: 1.72, color: 'var(--ink-2)' }}
          />

          {result.citations.length > 0 && (
            <div style={{ marginTop: 40, maxWidth: 660 }}>
              <Band label="Drawn from" count={result.citations.length} />
              {result.citations.map((c) => (
                <Link
                  key={c.identifier}
                  to={`/issue/${c.identifier}`}
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '72px 1fr',
                    gap: 20,
                    alignItems: 'baseline',
                    padding: '13px 2px',
                    borderBottom: '1px solid var(--rule)',
                  }}
                >
                  <span className="identifier" style={{ color: 'var(--accent)' }}>
                    {c.identifier}
                  </span>
                  <span style={{ fontSize: 13, color: 'var(--ink-mute)', lineHeight: 1.55 }}>{c.why}</span>
                </Link>
              ))}
            </div>
          )}

          {result.actions.length > 0 && (
            <div style={{ marginTop: 40, maxWidth: 660 }}>
              <Band label="What Relay can do next" count={result.actions.length} />
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, paddingTop: 16 }}>
                {result.actions.map((a, i) => (
                  <button
                    key={`${a.kind}-${i}`}
                    // Gold means a human is authorising a write. A `navigate`
                    // proposal changes nothing, so it stays a quiet outline.
                    className={a.kind === 'navigate' ? 'btn' : 'btn btn-flag'}
                    disabled={ran[i] === 'running' || ran[i] === 'done'}
                    onClick={() => void run(a, i)}
                    title={`${a.kind} · ${JSON.stringify(a.payload)}`}
                  >
                    {ran[i] === 'done' ? `${a.label} ✓` : ran[i] === 'running' ? 'Working…' : a.label}
                  </button>
                ))}
              </div>
              <div style={{ marginTop: 16, fontSize: 12, color: 'var(--ink-faint)', lineHeight: 1.6, maxWidth: '58ch' }}>
                Relay proposes; you press. Nothing above has run, and each button calls the same endpoint the
                rest of the app does — the model never writes.
              </div>
            </div>
          )}

          <LimitNote>
            Answered from {inc?.issues} of {inc?.issuesTotal} issues, {inc?.attention} open{' '}
            {inc?.attention === 1 ? 'decision' : 'decisions'}, {inc?.agents} agents, {inc?.projects} projects and{' '}
            {inc?.events} {inc?.timeframe === 'today' ? "of today's" : 'recent'} events — in{' '}
            {result.ms < 1000 ? `${result.ms}ms` : `${(result.ms / 1000).toFixed(1)}s`}.
            {result.mode === 'real'
              ? ' Real mode: one call to the authenticated claude CLI, structured output validated before it reached this page.'
              : ' Sim mode: no credentials, answers come from recorded fixtures over the live context. Start the server with LLM_MODE=real to ask anything.'}
          </LimitNote>

          <div style={{ marginTop: 22, display: 'flex', flexWrap: 'wrap', gap: 12 }}>
            {SUGGESTIONS.filter((s) => s.toLowerCase() !== result.question.toLowerCase())
              .slice(0, 3)
              .map((s) => (
                <button key={s} className="btn" onClick={() => void ask(s)}>
                  {s}
                </button>
              ))}
          </div>
        </div>
      )}
    </div>
  )
}
