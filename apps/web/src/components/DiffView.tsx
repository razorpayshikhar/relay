import { diffLines, type DiffLineKind } from '../lib/attention'

/**
 * A unified diff, rendered as escaped text.
 *
 * Every line is a React text node inside a `<pre>` — there is no
 * `dangerouslySetInnerHTML` and no HTML parsing anywhere on this path, so a
 * patch containing `<script>` or `</pre>` renders as those literal characters.
 * The only "highlighting" is a colour per line role (`+`, `-`, `@@`), decided by
 * `diffLineKind` from the line's first character; nothing tokenises the code
 * itself, so there is no grammar that could emit markup.
 *
 * Atelier: hairline-framed, 2px radius, mono only because this is literal code
 * (the design's one sanctioned use of `--font-mono`). Additions read sage
 * `--good`, deletions read muted ink — there is no red in the palette, and gold
 * is reserved for "a human is needed", which a deleted line is not.
 */
const LINE_COLOR: Record<DiffLineKind, string> = {
  hunk: 'var(--ink-faint)',
  meta: 'var(--ink-faint)',
  add: 'var(--good)',
  del: 'var(--ink-mute)',
  context: 'var(--ink-2)',
}

export function DiffView({ patch, truncated }: { patch: string; truncated?: boolean }) {
  const lines = diffLines(patch)
  return (
    <div
      style={{
        border: '1px solid var(--rule)',
        borderRadius: 'var(--radius)',
        background: 'var(--wash)',
        overflowX: 'auto',
        marginTop: 10,
      }}
    >
      <pre
        style={{
          margin: 0,
          padding: '12px 14px',
          fontFamily: 'var(--font-mono)',
          fontSize: 11.5,
          lineHeight: 1.62,
          whiteSpace: 'pre',
          tabSize: 2,
        }}
      >
        {lines.map((line, i) => (
          <div
            key={i}
            style={{
              color: LINE_COLOR[line.kind],
              // The faintest possible fill, per the design's `--wash` note —
              // enough to trace a hunk without a coloured gutter block.
              background: line.kind === 'add' ? 'var(--wash-2)' : undefined,
              opacity: line.kind === 'del' ? 0.78 : 1,
            }}
          >
            {line.text === '' ? ' ' : line.text}
          </div>
        ))}
      </pre>
      {truncated && (
        <div
          className="micro"
          style={{ padding: '8px 14px', borderTop: '1px solid var(--rule)', color: 'var(--ink-faint)' }}
        >
          Truncated · open the pull request for the rest
        </div>
      )}
    </div>
  )
}
