import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../lib/api'
import { useLiveRefresh } from '../lib/ws'
import { navigate } from '../lib/router'
import { EmptyState, PageHead, ScreenSkeleton, Rule } from '../components/primitives'
import { timeAgo, useBootstrap } from '../lib/bootstrap'
import type { WorkItem } from '../lib/types'

interface AttentionItem {
  id: string
  kind: string
  ref: any
  title: string
  context: any
  score: string
  score_components?: { risk?: number; staleness?: number; blastRadius?: number; blast_radius?: number }
  status: string
  created_at: string
}

/**
 * The "why is this here" line. `attention_items.context` is shaped per kind by
 * the reducers that file it (packages/core/src/reducers), so this reads each
 * shape on its own terms rather than dumping JSON at the user.
 */
function describeContext(item: AttentionItem): string | null {
  const c = item.context ?? {}
  switch (item.kind) {
    case 'handoff': {
      const attempted = Array.isArray(c.attempted) && c.attempted.length ? `Tried ${c.attempted.join(', ')}.` : null
      const ruledOut = Array.isArray(c.ruledOut) && c.ruledOut.length ? `Ruled out ${c.ruledOut.join(', ')}.` : null
      const hypothesis = c.hypothesis ? `Its hypothesis: ${c.hypothesis}` : null
      return [attempted, ruledOut, hypothesis].filter(Boolean).join(' ') || null
    }
    case 'review_unit': {
      const risk = c.risk ? `Risk ${c.risk}.` : null
      const files = Array.isArray(c.files) && c.files.length ? `${c.files.length} file${c.files.length === 1 ? '' : 's'}.` : null
      return [risk, c.reasoning, files].filter(Boolean).join(' ') || null
    }
    case 'draft_confirm':
      return c.description || c.reasoning || null
    case 'dependency_request':
      return c.reason ? `Raised because: ${c.reason}` : null
    case 'agent_blocker':
      return c.reason ? `It stopped because: ${c.reason}` : null
    default:
      return c.description ?? c.reasoning ?? c.summary ?? null
  }
}

/** The kind, as a tracked gold micro-label. */
const KIND_LABEL: Record<string, string> = {
  review_unit: 'Review',
  draft_confirm: 'Draft ticket',
  dependency_request: 'Dependency',
  incident_triage: 'Incident',
  agent_blocker: 'Blocked',
  handoff: 'Handoff',
}

/** Actions read as sentences, per kind. */
const ACTIONS: Record<string, { primary: string; secondary: string }> = {
  review_unit: { primary: 'Approve', secondary: 'Request changes' },
  draft_confirm: { primary: 'Confirm the ticket', secondary: 'Discard' },
  dependency_request: { primary: 'Assign an owner', secondary: 'Dismiss' },
  incident_triage: { primary: 'Take it myself', secondary: 'Dismiss' },
  agent_blocker: { primary: 'Unblock it', secondary: 'Dismiss' },
  handoff: { primary: 'Widen the scope', secondary: 'Take it myself' },
}
const DEFAULT_ACTIONS = { primary: 'Clear it', secondary: 'Dismiss' }

/** Two decimals, trailing zeros trimmed — `1.0076…` reads as `1.01`, `3` as `3`. */
function round2(n: number): string {
  return String(Number(n.toFixed(2)))
}

/** Spelled-out small counts, for prose in empty states and notes. */
const COUNT_WORD = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten']
export function countWord(n: number): string {
  return COUNT_WORD[n] ?? String(n)
}

/**
 * Inbox — the attention queue, ranked by risk × staleness × blast
 * radius. Each decision is a band on a rule: the score as a large serif
 * numeral on the left (gold above 7, muted below — the threshold where the
 * design says a human is actually needed), then kind · ref · actor · age, the
 * title, the "why it's here" context, and two actions with the score
 * breakdown trailing them.
 */
export function Inbox() {
  const { data: boot } = useBootstrap()
  const [items, setItems] = useState<AttentionItem[]>([])
  const [work, setWork] = useState<WorkItem[]>([])
  const [firstLoad, setFirstLoad] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)

  const load = () => {
    apiGet<{ items: AttentionItem[] }>('/api/inbox')
      .then((r) => setItems(r.items ?? []))
      .finally(() => setFirstLoad(false))
    // Most attention kinds carry `ref.workItemId`, so the issue list gives us
    // the identifier and the delegate to name in the byline.
    apiGet<{ items: WorkItem[] }>('/api/items')
      .then((r) => setWork(r.items ?? []))
      .catch(() => {})
  }

  useEffect(load, [])
  useLiveRefresh(['attention', 'work_item'], load)

  const workById = new Map(work.map((w) => [w.id, w]))

  async function act(id: string, fn: () => Promise<unknown>) {
    setBusy(id)
    try {
      await fn()
      load()
    } finally {
      setBusy(null)
    }
  }

  function handlers(item: AttentionItem): { primary: () => Promise<unknown>; secondary: () => Promise<unknown> } {
    if (item.kind === 'draft_confirm') {
      return {
        primary: () => apiPost(`/api/drafts/${item.ref.draftId}/confirm`),
        secondary: () => apiPost(`/api/drafts/${item.ref.draftId}/discard`),
      }
    }
    if (item.kind === 'review_unit') {
      return {
        primary: () => apiPost(`/api/review-units/${item.ref.reviewUnitId}/approve`, { attentionItemId: item.id }),
        secondary: () => apiPost(`/api/review-units/${item.ref.reviewUnitId}/request-changes`, { attentionItemId: item.id }),
      }
    }
    return {
      primary: () => apiPost(`/api/attention/${item.id}/resolve`),
      secondary: () => apiPost(`/api/attention/${item.id}/dismiss`),
    }
  }

  if (firstLoad) return <ScreenSkeleton rows={4} />

  return (
    <div className="screen" style={{ maxWidth: 1020 }}>
      <PageHead
        eyebrow={`Ranked by risk × staleness × blast radius${items.length ? ` · ${items.length} open` : ''}`}
        title="Inbox"
      />

      {items.length === 0 && (
        <EmptyState
          eyebrow="Inbox"
          title="All clear."
          description="Decisions land here the moment one exists — a draft ticket to confirm, a risky review unit, a delegate that ran out of scope. Nothing is waiting on you right now."
        />
      )}

      {items.map((item) => {
        const score = Number(item.score)
        const scoreColor = score >= 7 ? 'var(--flag)' : 'var(--ink-mute)'
        const actions = ACTIONS[item.kind] ?? DEFAULT_ACTIONS
        const fns = handlers(item)
        const c = item.score_components
        const blast = c?.blastRadius ?? c?.blast_radius
        const why = c
          ? [
              // Rounded: these are live floats computed per request, and the raw
              // value renders as "1.0076295138888889 stale".
              c.risk != null ? `risk ${round2(c.risk)}` : null,
              c.staleness != null ? `${round2(c.staleness)}\u00d7 stale` : null,
              blast != null ? `blast ${round2(blast)}` : null,
            ]
              .filter(Boolean)
              .join(' · ')
          : null
        const linked = item.ref?.workItemId ? workById.get(item.ref.workItemId) : undefined
        const ref = linked?.identifier ?? null
        const delegate = linked?.delegate_agent_id ? boot.agents.find((a) => a.id === linked.delegate_agent_id) : undefined
        const actor = delegate?.display_name ?? null
        const context = describeContext(item)

        return (
          <div key={item.id} style={{ padding: '30px 0', borderBottom: '1px solid var(--rule)' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '88px 1fr', gap: 34 }}>
              <div>
                <div className="num" style={{ fontSize: 44, lineHeight: 0.92, color: scoreColor }}>
                  {score.toFixed(1)}
                </div>
                <div style={{ fontSize: 9.5, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'var(--ink-faint)', marginTop: 8 }}>
                  score
                </div>
              </div>

              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 14, marginBottom: 9, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 10, letterSpacing: '0.13em', textTransform: 'uppercase', color: 'var(--flag)' }}>
                    {KIND_LABEL[item.kind] ?? item.kind.replace(/_/g, ' ')}
                  </span>
                  <span style={{ fontSize: 11.5, color: 'var(--ink-faint)' }}>
                    {[ref, actor, timeAgo(item.created_at)].filter(Boolean).join(' · ')}
                  </span>
                </div>

                <div style={{ fontSize: 19, lineHeight: 1.32, color: 'var(--ink)', marginBottom: 12, maxWidth: '52ch', textWrap: 'pretty' }}>
                  {item.title}
                </div>

                {context && (
                  <p style={{ margin: '0 0 18px', fontSize: 13.5, lineHeight: 1.6, color: 'var(--ink-2)', maxWidth: '66ch', textWrap: 'pretty' }}>
                    {context}
                  </p>
                )}

                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <button className="btn btn-primary" disabled={busy === item.id} onClick={() => act(item.id, fns.primary)}>
                    {actions.primary}
                  </button>
                  <button className="btn" disabled={busy === item.id} onClick={() => act(item.id, fns.secondary)}>
                    {actions.secondary}
                  </button>
                  {ref && (
                    <button className="btn-quiet" style={{ marginLeft: 4 }} onClick={() => navigate(`/issue/${ref}`)}>
                      Open the thread
                    </button>
                  )}
                  {why && <span style={{ marginLeft: 10, fontSize: 11, color: 'var(--ink-faint)' }}>{why}</span>}
                </div>
              </div>
            </div>
          </div>
        )
      })}

      {items.length > 0 && (
        <div style={{ marginTop: 30 }}>
          <Rule />
          <div style={{ paddingTop: 20, fontSize: 12.5, color: 'var(--ink-faint)', maxWidth: '58ch', lineHeight: 1.6 }}>
            Every delegate write lands here as a proposal a human clears. Trust-gated auto-merge is not built yet — until
            it is, nothing skips this queue.
          </div>
        </div>
      )}
    </div>
  )
}
