import { useEffect, useState } from 'react'
import { apiPost } from '../lib/api'
import { useBootstrap } from '../lib/bootstrap'
import { useIssueDetail } from '../lib/useIssueDetail'
import { patchItem } from '../lib/queries'
import { useKeymap } from '../lib/keymap'
import { useStore } from '../lib/store'
import { Markdown } from './Markdown'
import { PropertiesRail } from './PropertiesRail'
import { ActivityFeed } from './ActivityFeed'
import { PrReadinessBlock } from './PrReadiness'
import { Band, Micro, Rule, ScreenSkeleton } from './primitives'
import { reviewActionToast, type ReviewActionResponse } from '../lib/prReadiness'

/**
 * The issue detail. Shared by the full-page route (routes/IssueDetail.tsx) and the
 * peek modal — same identifier, same fetch; only the chrome differs.
 *
 * Anatomy per the mockup: identifier + a gold kind line, a 42px serif title,
 * the strong rule, the description as prose in the reading column, then the
 * gold-edged review-unit block ("Review unit · 1 of 2") with its actions,
 * then Provenance ("every write, derived from events"), then the composer
 * ("Add to the record… ⌘⏎ to post"). The rail carries properties, Delegate
 * confidence and Attached.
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
  const [ruBusy, setRuBusy] = useState<string | null>(null)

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

  async function reviewUnitAction(id: string, verdict: 'approve' | 'request-changes') {
    setRuBusy(id)
    try {
      const out = await apiPost<ReviewActionResponse>(`/api/review-units/${id}/${verdict}`)
      // The feedback used to be a fixed sentence claiming the review landed "on
      // the pull request" — which in sim mode was simply untrue: it went to
      // `sim_state`. The server now answers with where the review actually went
      // and whether that was the last unit, and both are said verbatim.
      pushToast(reviewActionToast(out, verdict === 'approve' ? 'approve' : 'request_changes'))
      reload()
    } catch (err) {
      pushToast(`Couldn't record that: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setRuBusy(null)
    }
  }

  useKeymap('issue-detail', {
    'issue.comment': () => document.getElementById('relay-comment-box')?.focus(),
    'issue.rename': () => setEditingTitle(true),
    'issue.edit': () => setEditingDesc(true),
    'issue.copyId': () => {
      if (detail) navigator.clipboard?.writeText(detail.item.identifier)
      pushToast('Copied the identifier')
    },
  })

  if (loading && !detail) return <ScreenSkeleton rows={5} />
  if (!detail) {
    return (
      <div className="screen">
        <Micro style={{ marginBottom: 12 }}>Not in the ledger</Micro>
        <h1 className="display" style={{ fontSize: 40 }}>
          No issue called {identifier}.
        </h1>
      </div>
    )
  }

  const { item, reviewUnits } = detail
  const state = boot.states.find((s) => s.id === item.state_id)
  const team = boot.teams.find((t) => t.id === item.team_id)
  const delegate = item.delegate_agent_id ? boot.agents.find((a) => a.id === item.delegate_agent_id) : undefined
  const pending = reviewUnits.filter((ru) => ru.status !== 'approved' && ru.status !== 'changes_requested')

  // The gold kind line under the identifier: what this issue wants, if
  // anything. Blocked and needs-a-human are the two states worth the colour.
  const kindLine = item.blocked
    ? 'Blocked'
    : pending.some((ru) => ru.verdict === 'needs_human')
      ? 'Needs a human'
      : null

  return (
    <div style={{ display: 'flex', minHeight: '100%' }}>
      <div style={{ flex: 1, minWidth: 0, padding: '38px 56px 60px', overflowY: 'auto' }}>
        {headerExtra}

        <div style={{ display: 'flex', alignItems: 'baseline', gap: 18, marginBottom: 16, flexWrap: 'wrap' }}>
          <span className="identifier" style={{ fontSize: 12 }}>
            {item.identifier}
          </span>
          <span style={{ fontSize: 10, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'var(--ink-faint)' }}>
            {[team?.key, state?.name].filter(Boolean).join(' · ')}
          </span>
          {kindLine && (
            <span style={{ fontSize: 10, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'var(--flag)' }}>{kindLine}</span>
          )}
        </div>

        {editingTitle ? (
          <input
            autoFocus
            className="input-bare"
            style={{ fontFamily: 'var(--font-display)', fontSize: 42, lineHeight: 1.06, letterSpacing: '-0.015em', marginBottom: 26 }}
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
            className="display"
            style={{ fontSize: 42, lineHeight: 1.06, margin: '0 0 26px', maxWidth: '24ch', cursor: 'text' }}
            onClick={() => setEditingTitle(true)}
            title="Click to rename"
          >
            {item.title}
          </h1>
        )}

        <Rule strong style={{ marginBottom: 26 }} />

        {editingDesc ? (
          <textarea
            autoFocus
            className="input-bare"
            rows={8}
            style={{ fontSize: 15, lineHeight: 1.68, color: 'var(--ink-2)', maxWidth: '64ch' }}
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
              <Markdown
                text={item.description}
                style={{ fontSize: 15, lineHeight: 1.68, color: 'var(--ink-2)', maxWidth: '64ch', textWrap: 'pretty' }}
              />
            ) : (
              <span style={{ color: 'var(--ink-faint)', fontSize: 15 }}>Nothing written here yet. Click to add it.</span>
            )}
          </div>
        )}

        {reviewUnits.map((ru, i) => {
          const needsHuman = ru.verdict === 'needs_human'
          const settled = ru.status === 'approved' || ru.status === 'changes_requested'
          return (
            <div key={ru.id} className={needsHuman && !settled ? 'flag-panel' : 'panel'} style={{ marginTop: 34 }}>
              <div
                className="micro"
                style={{ marginBottom: 12, color: needsHuman && !settled ? 'var(--flag)' : 'var(--ink-faint)' }}
              >
                Review unit · {i + 1} of {reviewUnits.length}
              </div>
              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 20, marginBottom: 8 }}>
                <span style={{ fontSize: 15, color: 'var(--ink)' }}>{ru.name}</span>
                <span style={{ fontSize: 11.5, color: 'var(--ink-mute)', whiteSpace: 'nowrap' }}>
                  risk {ru.risk} · {settled ? ru.status.replace(/_/g, ' ') : needsHuman ? 'needs human' : ru.verdict.replace(/_/g, ' ')}
                </span>
              </div>
              {ru.reasoning && (
                <p style={{ margin: '0 0 18px', fontSize: 13.5, lineHeight: 1.6, color: 'var(--ink-2)', maxWidth: '58ch' }}>
                  {ru.reasoning}
                </p>
              )}
              {!settled && (
                <div style={{ display: 'flex', gap: 10 }}>
                  <button className="btn btn-primary" disabled={ruBusy === ru.id} onClick={() => reviewUnitAction(ru.id, 'approve')}>
                    Clear it
                  </button>
                  <button className="btn" disabled={ruBusy === ru.id} onClick={() => reviewUnitAction(ru.id, 'request-changes')}>
                    Send it back
                  </button>
                </div>
              )}
            </div>
          )
        })}

        {/* The pull request the review units belong to, and what it is waiting
            for. Sits directly under them because the question it answers —
            "I approved it, what happens now" — is the one those buttons raise. */}
        <PrReadinessBlock identifier={item.identifier} />

        <div style={{ margin: '44px 0 16px' }}>
          <Band label="Provenance" note="every write, derived from events" />
        </div>
        <ActivityFeed detail={detail} boot={boot} />

        <form
          style={{ marginTop: 34, borderTop: '1px solid var(--rule-strong)', paddingTop: 22 }}
          onSubmit={(e) => {
            e.preventDefault()
            submitComment()
          }}
        >
          <textarea
            id="relay-comment-box"
            className="input-bare"
            rows={2}
            placeholder="Add to the record… ⌘⏎ to post"
            value={commentText}
            onChange={(e) => setCommentText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') submitComment()
            }}
            style={{ padding: '14px 0' }}
          />
          {commentText.trim() && (
            <div style={{ marginTop: 8 }}>
              <button className="btn btn-primary" disabled={posting}>
                Post to the record
              </button>
            </div>
          )}
        </form>

        {delegate && (
          <div style={{ marginTop: 30, fontSize: 12, color: 'var(--ink-faint)', maxWidth: '58ch', lineHeight: 1.6 }}>
            {delegate.display_name} can write to this thread, but nothing it writes merges itself — every delegate write
            lands in the ledger as a proposal a human clears.
          </div>
        )}
      </div>

      <PropertiesRail detail={detail} boot={boot} onPatch={patch} />
    </div>
  )
}
