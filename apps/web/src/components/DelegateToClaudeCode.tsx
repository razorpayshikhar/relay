import { useState } from 'react'
import { apiPost } from '../lib/api'

export interface HandoffResponse {
  ok: true
  alreadyDelegated: boolean
  agent: { id: string; name: string; displayName: string }
  item: { id: string; identifier: string; title: string }
  handoff: { command: string; prompt: string; cwd: string; mcpConfig: string; env: Record<string, string> }
}

/**
 * "Delegate to Claude Code" — sets the item's delegate to the Claude Code agent
 * (Relay's assignee stays the accountable human), appends the real
 * `ui.item.delegated` event, and then shows the human the exact command to run.
 *
 * It deliberately stops there. Relay never spawns a coding agent itself and
 * never changes Claude Code's permission behaviour: the human pastes the command
 * into their own terminal and approves each action in their own session.
 */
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
  const [state, setState] = useState<'idle' | 'working' | 'done' | 'error'>('idle')
  const [result, setResult] = useState<HandoffResponse | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function delegate() {
    setState('working')
    setError(null)
    try {
      const res = await apiPost<HandoffResponse>(`/api/items/${itemId}/delegate-to-claude-code`)
      setResult(res)
      setState('done')
      onDelegated?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setState('error')
    }
  }

  return (
    <div>
      <button
        className="icon-btn"
        onClick={delegate}
        disabled={state === 'working'}
        title="Set the delegate to Claude Code and show the command to start the session"
        style={{
          width: compact ? undefined : '100%',
          justifyContent: 'center',
          gap: 6,
          border: '1px solid var(--border-default)',
          borderRadius: 6,
          padding: '6px 10px',
          color: 'var(--text-primary)',
        }}
      >
        <span style={{ color: '#d97757', fontSize: 13, lineHeight: 1 }}>◆</span>
        {state === 'working' ? 'Delegating…' : 'Delegate to Claude Code'}
      </button>

      {error ? (
        <div style={{ marginTop: 8, fontSize: 12, color: 'var(--red)' }}>{error}</div>
      ) : null}

      {result ? <HandoffCard result={result} identifier={identifier} onClose={() => setResult(null)} /> : null}
    </div>
  )
}

function HandoffCard({
  result,
  identifier,
  onClose,
}: {
  result: HandoffResponse
  identifier: string
  onClose: () => void
}) {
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
    <div
      style={{
        marginTop: 10,
        border: '1px solid var(--border-default)',
        borderRadius: 6,
        padding: 10,
        background: 'var(--bg-secondary, rgba(255,255,255,0.02))',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
        <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-faint)' }}>
          {result.alreadyDelegated ? 'Already delegated' : 'Delegated'} · {result.agent.displayName}
        </div>
        <button className="icon-btn" onClick={onClose} title="Dismiss" style={{ padding: '0 4px' }}>
          ✕
        </button>
      </div>

      <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 8, lineHeight: 1.5 }}>
        Run this in your own terminal. You approve every action the agent takes — Relay does not run it for you.
      </div>

      <pre
        style={{
          fontFamily: 'var(--font-mono, ui-monospace)',
          fontSize: 11,
          lineHeight: 1.5,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-all',
          margin: 0,
          padding: 8,
          borderRadius: 4,
          background: 'var(--bg-tertiary, rgba(0,0,0,0.25))',
          maxHeight: 200,
          overflow: 'auto',
        }}
      >
        {result.handoff.command}
      </pre>

      <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
        <button className="icon-btn" onClick={() => copy('command')}>
          {copied === 'command' ? 'Copied ✓' : 'Copy command'}
        </button>
        <button className="icon-btn" onClick={() => copy('prompt')}>
          {copied === 'prompt' ? 'Copied ✓' : 'Copy prompt only'}
        </button>
      </div>

      <div style={{ fontSize: 11, color: 'var(--text-faint)', marginTop: 8, lineHeight: 1.5 }}>
        Working dir <code>{result.handoff.cwd}</code> · MCP config <code>{result.handoff.mcpConfig}</code> · ticket{' '}
        <strong>{identifier}</strong>
      </div>
    </div>
  )
}
