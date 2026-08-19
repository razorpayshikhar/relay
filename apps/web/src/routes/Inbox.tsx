import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../lib/api'
import { useLiveRefresh } from '../lib/ws'
import { EmptyState, ListSkeleton } from '../components/primitives'

interface AttentionItem {
  id: string
  kind: string
  ref: any
  title: string
  context: any
  score: string
  score_components?: { risk?: number; staleness?: number; blast_radius?: number }
  status: string
  created_at: string
}

const KIND_LABEL: Record<string, string> = {
  review_unit: 'Review needed',
  draft_confirm: 'Draft ticket',
  dependency_request: 'Dependency',
  incident_triage: 'Incident',
  agent_blocker: 'Agent blocked',
  handoff: 'Agent handoff',
}

export function Inbox() {
  const [items, setItems] = useState<AttentionItem[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)

  const load = () => {
    apiGet<{ items: AttentionItem[] }>('/api/inbox')
      .then((r) => setItems(r.items))
      .finally(() => setLoading(false))
  }

  useEffect(load, [])
  useLiveRefresh(['attention'], load)

  async function act(id: string, fn: () => Promise<unknown>) {
    setBusy(id)
    try {
      await fn()
      load()
    } finally {
      setBusy(null)
    }
  }

  return (
    <div style={{ padding: 16, maxWidth: 760 }}>
      <h1 style={{ fontSize: 15, fontWeight: 590, margin: '0 0 12px', color: 'var(--text-primary)' }}>Inbox</h1>
      {loading && items.length === 0 && <ListSkeleton rows={3} />}
      {!loading && items.length === 0 && (
        <EmptyState icon="✓" title="All clear. Relay is watching." description="Decisions that need you — draft tickets, risky review units, agent blockers — will show up here." />
      )}
      {items.map((item) => (
        <div key={item.id} className="card" style={{ marginBottom: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
            <div>
              <span className="pill" style={{ marginBottom: 6, display: 'inline-block' }}>
                {KIND_LABEL[item.kind] ?? item.kind}
              </span>
              <div style={{ fontSize: 14, color: 'var(--text-primary)', fontWeight: 540 }}>{item.title}</div>
            </div>
            <span
              style={{ fontSize: 11, color: 'var(--text-faint)' }}
              title={
                item.score_components
                  ? `why: risk ${item.score_components.risk ?? '?'} × staleness ${item.score_components.staleness ?? '?'} × blast radius ${item.score_components.blast_radius ?? '?'}`
                  : undefined
              }
            >
              score {Number(item.score).toFixed(1)}
            </span>
          </div>
          {item.context && Object.keys(item.context).length > 0 && (
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6 }}>
              {item.context.description ?? item.context.reasoning ?? JSON.stringify(item.context).slice(0, 200)}
            </div>
          )}
          <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
            {item.kind === 'draft_confirm' && (
              <>
                <button
                  className="btn btn-primary"
                  disabled={busy === item.id}
                  onClick={() => act(item.id, () => apiPost(`/api/drafts/${item.ref.draftId}/confirm`))}
                >
                  Confirm ticket
                </button>
                <button
                  className="btn btn-danger"
                  disabled={busy === item.id}
                  onClick={() => act(item.id, () => apiPost(`/api/drafts/${item.ref.draftId}/discard`))}
                >
                  Discard
                </button>
              </>
            )}
            {item.kind === 'review_unit' && (
              <>
                <button
                  className="btn btn-primary"
                  disabled={busy === item.id}
                  onClick={() =>
                    act(item.id, () =>
                      apiPost(`/api/review-units/${item.ref.reviewUnitId}/approve`, { attentionItemId: item.id }),
                    )
                  }
                >
                  Approve
                </button>
                <button
                  className="btn"
                  disabled={busy === item.id}
                  onClick={() =>
                    act(item.id, () =>
                      apiPost(`/api/review-units/${item.ref.reviewUnitId}/request-changes`, { attentionItemId: item.id }),
                    )
                  }
                >
                  Request changes
                </button>
              </>
            )}
            {item.kind !== 'draft_confirm' && item.kind !== 'review_unit' && (
              <>
                <button
                  className="btn btn-primary"
                  disabled={busy === item.id}
                  onClick={() => act(item.id, () => apiPost(`/api/attention/${item.id}/resolve`))}
                >
                  Resolve
                </button>
                <button
                  className="btn"
                  disabled={busy === item.id}
                  onClick={() => act(item.id, () => apiPost(`/api/attention/${item.id}/dismiss`))}
                >
                  Dismiss
                </button>
              </>
            )}
          </div>
        </div>
      ))}
    </div>
  )
}
