import { useEffect, useState } from 'react'
import { apiPost } from '../lib/api'
import { useBootstrap, PRIORITY_LABELS } from '../lib/bootstrap'
import { useIssueDetail } from '../lib/useIssueDetail'
import { patchItem } from '../lib/queries'
import { useKeymap } from '../lib/keymap'
import { useStore } from '../lib/store'
import { Markdown } from './Markdown'
import { PropertiesRail } from './PropertiesRail'
import { ActivityFeed } from './ActivityFeed'
import { ListSkeleton } from './primitives'

/**
 * The shared detail body used by both the full-page route (routes/
 * IssueDetail.tsx) and the peek modal (components/PeekModal.tsx) — spec
 * §5.6: peek shows "the same identifier" as the full page, just in a
 * centered overlay instead of a route transition.
 */
export function IssueDetailContent({ identifier, headerExtra }: { identifier: string; headerExtra?: React.ReactNode }) {
  const { data: boot } = useBootstrap()
  const { detail, loading, reload } = useIssueDetail(identifier)
  const { pushToast } = useStore()
  const [titleDraft, setTitleDraft] = useState('')
  const [editingTitle, setEditingTitle] = useState(false)
  const [descDraft, setDescDraft] = useState('')
  const [editingDesc, setEditingDesc] = useState(false)
  const [commentText, setCommentText] = useState('')
  const [posting, setPosting] = useState(false)

  useEffect(() => {
    if (detail) {
      setTitleDraft(detail.item.title)
      setDescDraft(detail.item.description)
    }
  }, [detail?.item.id])

  async function patch(body: Record<string, unknown>) {
    if (!detail) return
    try {
      await patchItem(detail.item.id, body)
      reload()
    } catch (err) {
      pushToast(`Couldn't save: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  async function submitComment() {
    if (!detail || !commentText.trim()) return
    setPosting(true)
    try {
      await apiPost(`/api/items/${detail.item.id}/comments`, { body: commentText })
      setCommentText('')
      reload()
    } finally {
      setPosting(false)
    }
  }

  useKeymap('issue-detail', {
    'issue.comment': () => document.getElementById('relay-comment-box')?.focus(),
    'issue.rename': () => setEditingTitle(true),
    'issue.edit': () => setEditingDesc(true),
    'issue.copyId': () => {
      if (detail) navigator.clipboard?.writeText(detail.item.identifier)
      pushToast('Copied ID')
    },
  })

  if (loading && !detail) {
    return (
      <div style={{ padding: 16 }}>
        <ListSkeleton rows={4} />
      </div>
    )
  }
  if (!detail) return <div style={{ padding: 24, color: 'var(--text-muted)' }}>Issue not found.</div>

  const { item, reviewUnits } = detail
  const state = boot.states.find((s) => s.id === item.state_id)

  return (
    <div style={{ display: 'flex', height: '100%' }}>
      <div style={{ flex: 1, minWidth: 0, padding: 16, overflowY: 'auto' }}>
        {headerExtra}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 4 }}>
          <span className="identifier">{item.identifier}</span>
          <span className="pill" style={{ background: state?.color ? `${state.color}22` : undefined }}>
            {state?.name ?? item.state_id}
          </span>
          <span className="pill">{PRIORITY_LABELS[item.priority] ?? '—'}</span>
          {item.blocked && <span className="pill" style={{ color: 'var(--red)' }}>blocked</span>}
        </div>

        {editingTitle ? (
          <input
            autoFocus
            className="input"
            style={{ fontSize: 20, fontWeight: 600, margin: '10px 0', padding: '6px 8px' }}
            value={titleDraft}
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={() => {
              setEditingTitle(false)
              if (titleDraft.trim() && titleDraft !== item.title) patch({ title: titleDraft.trim() })
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
              if (e.key === 'Escape') {
                setTitleDraft(item.title)
                setEditingTitle(false)
              }
            }}
          />
        ) : (
          <h1
            style={{ fontSize: 20, margin: '10px 0', color: 'var(--text-primary)', cursor: 'text' }}
            onClick={() => setEditingTitle(true)}
            title="Click to rename"
          >
            {item.title}
          </h1>
        )}

        {editingDesc ? (
          <textarea
            autoFocus
            className="textarea input"
            rows={6}
            value={descDraft}
            onChange={(e) => setDescDraft(e.target.value)}
            onBlur={() => {
              setEditingDesc(false)
              if (descDraft !== item.description) patch({ description: descDraft })
            }}
          />
        ) : (
          <div onClick={() => setEditingDesc(true)} style={{ cursor: 'text', minHeight: 24 }} title="Click to edit">
            {item.description ? (
              <Markdown text={item.description} style={{ fontSize: 13, color: 'var(--text-secondary)' }} />
            ) : (
              <span style={{ color: 'var(--text-faint)', fontSize: 13 }}>No description. Click to add one.</span>
            )}
          </div>
        )}

        {reviewUnits.length > 0 && (
          <div style={{ marginTop: 16, marginBottom: 8 }}>
            <div className="group-header" style={{ padding: '0 0 6px' }}>
              Review units
            </div>
            {reviewUnits.map((ru) => (
              <div key={ru.id} className="card" style={{ marginBottom: 8 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 }}>
                  <strong>{ru.name}</strong>
                  <span>
                    <span className="pill">{ru.risk}</span>{' '}
                    <span className="pill" style={{ color: ru.verdict === 'needs_human' ? 'var(--orange)' : 'var(--green)' }}>
                      {ru.verdict}
                    </span>{' '}
                    <span className="pill">{ru.status}</span>
                  </span>
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>{ru.reasoning}</div>
              </div>
            ))}
          </div>
        )}

        <div className="group-header" style={{ padding: '16px 0 6px' }}>
          Activity
        </div>
        <ActivityFeed detail={detail} boot={boot} />

        <form
          style={{ marginTop: 12 }}
          onSubmit={(e) => {
            e.preventDefault()
            submitComment()
          }}
        >
          <textarea
            id="relay-comment-box"
            className="textarea input"
            rows={2}
            placeholder="Leave a comment… (⌘⏎ to submit)"
            value={commentText}
            onChange={(e) => setCommentText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') submitComment()
            }}
          />
          <div style={{ marginTop: 8 }}>
            <button className="btn btn-primary" disabled={posting || !commentText.trim()}>
              Comment
            </button>
          </div>
        </form>
      </div>

      <PropertiesRail detail={detail} boot={boot} onPatch={patch} />
    </div>
  )
}
