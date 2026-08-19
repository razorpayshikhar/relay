import type { ReactNode } from 'react'

/**
 * Minimal markdown-*ish* renderer that never parses HTML: every token
 * becomes a React text/element node, so there is no `dangerouslySetInnerHTML`
 * and no way for LLM- or user-authored content to inject markup — the
 * project constraint is "escape by default", not "full CommonMark". Only
 * `**bold**` and `` `code` `` are recognized; everything else renders as
 * literal text with preserved line breaks.
 */
export function Markdown({ text, className, style }: { text: string; className?: string; style?: React.CSSProperties }) {
  const lines = (text ?? '').split('\n')
  return (
    <div className={className} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', ...style }}>
      {lines.map((line, i) => (
        <div key={i}>{renderInline(line)}</div>
      ))}
    </div>
  )
}

function renderInline(line: string): ReactNode[] {
  if (line === '') return [' ']
  const tokens = line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).filter((t) => t !== '')
  return tokens.map((tok, i) => {
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length >= 4) {
      return <strong key={i}>{tok.slice(2, -2)}</strong>
    }
    if (tok.startsWith('`') && tok.endsWith('`') && tok.length >= 2) {
      return (
        <code
          key={i}
          style={{
            fontFamily: "'JetBrains Mono', ui-monospace, monospace",
            fontSize: 12,
            background: 'var(--bg-active)',
            padding: '1px 4px',
            borderRadius: 3,
          }}
        >
          {tok.slice(1, -1)}
        </code>
      )
    }
    return tok
  })
}
