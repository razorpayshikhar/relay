import { useEffect, useMemo, useRef, useState } from 'react'
import { apiGet, apiPost } from '../lib/api'
import { useLiveRefresh } from '../lib/ws'
import { navigate } from '../lib/router'
import { useKeymap } from '../lib/keymap'
import { useStore } from '../lib/store'
import { EmptyState, PageHead, ScreenSkeleton, Chip, Micro, LimitNote, Kbd } from '../components/primitives'
import { Markdown } from '../components/Markdown'
import { DiffView } from '../components/DiffView'
import { timeAgo, useBootstrap } from '../lib/bootstrap'
import {
  actionsFor,
  countWord,
  describeDecision,
  evidenceCoversProse,
  fileLine,
  humanize,
  kindLabel,
  prLabel,
  scoreBreakdown,
  subjectIssue,
  verdictTone,
  type AttentionDetail,
  type AttentionItem,
  type FileSummary,
  type PatchedFile,
} from '../lib/attention'
import { actionOutcome } from '../lib/attention'
import { DestinationLine } from '../components/PrReadiness'
import {
  decisionLabel,
  mergeableLabel,
  reviewActionToast,
  type PrCardStatus,
  type ReviewActionResponse,
} from '../lib/prReadiness'

export { countWord } from '../lib/attention'

/* ------------------------------------------------------------- fragments ---- */

/** A clickable Relay identifier — `PAY-5` → `#/issue/PAY-5`. */
function IssueLink({ identifier, title }: { identifier: string; title?: string }) {
  return (
    <a
      href={`#/issue/${identifier}`}
      className="identifier"
      title={title}
      style={{ color: 'var(--accent)' }}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        navigate(`/issue/${identifier}`)
      }}
    >
      {identifier}
    </a>
  )
}

/** The pull request, as a real link out to GitHub. */
function PrLink({ url, label }: { url: string; label: string }) {
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer noopener"
      style={{ fontSize: 11.5, color: 'var(--accent)' }}
      onClick={(e) => e.stopPropagation()}
    >
      {label} ↗
    </a>
  )
}

/** A key/value line for the small facts under a decision. */
function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', gap: 12, alignItems: 'baseline', padding: '7px 0', borderBottom: '1px solid var(--rule)' }}>
      <span className="micro" style={{ width: 112, flexShrink: 0 }}>
        {label}
      </span>
      <span style={{ fontSize: 12.5, color: 'var(--ink-2)', minWidth: 0, wordBreak: 'break-word' }}>{children}</span>
    </div>
  )
}

function withPatch(f: FileSummary | PatchedFile): f is PatchedFile {
  return 'patch' in f && typeof (f as PatchedFile).patch === 'string'
}

/** `GET /api/inbox` attaches `prStatus` to review decisions. Extended here
 * rather than in `lib/attention.ts` so the two concerns stay separable. */
type InboxItem = AttentionItem & { prStatus?: PrCardStatus | null }

/**
 * The pull request behind a review decision, and where this decision is going.
 *
 * These two facts were the whole of the complaint: the card offered Approve
 * without saying what it would do, and in sim mode what it did was write to
 * `sim_state` while the toast claimed the review landed on the pull request. The
 * readiness line is stated *before* the buttons, and the destination sits with
 * them, so nobody has to click to find out.
 */
function PrStatusLine({ status }: { status: PrCardStatus }) {
  const facts = [
    `${status.unresolved} of ${status.total} units open`,
    `review ${decisionLabel(status.reviewDecision)}`,
    mergeableLabel(
      status.source
        ? {
            repo: status.repo,
            number: status.number,
            title: status.title,
            url: status.url,
            state: 'open',
            draft: false,
            mergeable: status.mergeable,
            mergeableState: status.mergeableState,
            reviewDecision: status.reviewDecision ?? 'review_required',
            reviewCount: status.reviewCount ?? 0,
            source: status.source,
          }
        : null,
    ),
  ]
  return (
    <div style={{ marginBottom: 12, maxWidth: '68ch' }}>
      <div
        style={{
          fontSize: 12.5,
          lineHeight: 1.6,
          color: status.ready ? 'var(--good)' : status.unresolved > 0 ? 'var(--flag)' : 'var(--ink-2)',
        }}
      >
        {status.readiness}
      </div>
      <div style={{ fontSize: 11, color: 'var(--ink-faint)', marginTop: 4 }}>
        {facts.join(' · ')}
        {status.reviewNote ? ` · ${status.reviewNote}` : ''}
      </div>
      <div style={{ marginTop: 4 }}>
        <DestinationLine destination={status.destination} prefix="Your decision goes:" />
      </div>
    </div>
  )
}

/**
 * One file in a review unit: path, its own diffstat, and a disclosure that
 * reveals the actual hunks. Opens by default when it is the only file, so the
 * common case (one file, one unit) needs no extra click to be readable.
 */
function FileEntry({ file, defaultOpen }: { file: FileSummary | PatchedFile; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(Boolean(defaultOpen))
  const patch = withPatch(file) ? file.patch : null
  // Three honest states, never one pretending to be another: the hunks are
  // here; they exist but weren't sent with this unit; or Relay never had them.
  const why = patch
    ? open
      ? 'Hide this diff'
      : 'Read this diff'
    : file.hasPatch
      ? 'Not part of this unit — open the pull request to read it'
      : 'Relay has no patch recorded for this file'
  return (
    <div style={{ borderBottom: '1px solid var(--rule)', padding: '9px 0' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 14, justifyContent: 'space-between' }}>
        <button
          disabled={!patch}
          title={why}
          style={{
            // Deliberately not `.btn-quiet`: that class is a tracked *uppercase*
            // micro-label, and a file path must render exactly as it is written.
            appearance: 'none',
            background: 'transparent',
            border: 'none',
            padding: 0,
            fontFamily: 'var(--font-mono)',
            fontSize: 11.5,
            letterSpacing: 0,
            textTransform: 'none',
            color: patch ? 'var(--ink)' : 'var(--ink-faint)',
            textAlign: 'left',
            minWidth: 0,
            wordBreak: 'break-all',
            cursor: patch ? 'pointer' : 'default',
          }}
          onClick={() => patch && setOpen((o) => !o)}
        >
          {patch ? (open ? '−' : '+') : '·'} {file.path}
        </button>
        <span style={{ fontSize: 11, color: 'var(--ink-faint)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
          +{file.additions} −{file.deletions}
          {withPatch(file) && file.patchSource === 'pr' ? ' · from the PR' : ''}
        </span>
      </div>
      {open && patch && <DiffView patch={patch} truncated={withPatch(file) ? file.truncated : false} />}
    </div>
  )
}

/* ------------------------------------------------------------ the expand ---- */

/** Everything the decision applies to, fetched on demand from
 * `GET /api/attention/:id` when a card is expanded. */
function Expansion({ item, detail, loading }: { item: AttentionItem; detail?: AttentionDetail; loading: boolean }) {
  const s = item.subject
  if (loading && !detail) {
    return (
      <div className="micro" style={{ padding: '18px 0' }}>
        Reading the record…
      </div>
    )
  }
  if (!detail) return null

  const d = detail
  const unitFiles = d.files ?? []
  const prFiles = d.prFiles ?? []

  return (
    <div style={{ marginTop: 18, borderTop: '1px solid var(--rule-strong)', paddingTop: 20 }}>
      {s?.kind === 'review_unit' && (
        <>
          {unitFiles.length > 0 && (
            <>
              <Micro style={{ marginBottom: 4 }}>In this unit</Micro>
              {unitFiles.map((f) => (
                <FileEntry key={f.path} file={f} defaultOpen={unitFiles.length === 1} />
              ))}
            </>
          )}

          {d.patchNote && (
            <p style={{ margin: '14px 0 0', fontSize: 12.5, lineHeight: 1.6, color: 'var(--ink-faint)', maxWidth: '62ch' }}>
              {d.patchNote}
            </p>
          )}

          {prFiles.length > 0 && (
            <div style={{ marginTop: 18 }}>
              <Micro style={{ marginBottom: 4 }}>
                {unitFiles.length === 0 ? 'What the pull request changed' : `The pull request · ${prFiles.length} files`}
              </Micro>
              {prFiles.map((f) => (
                <FileEntry key={f.path} file={f} />
              ))}
            </div>
          )}

          {d.findings != null && (
            <div style={{ marginTop: 20 }}>
              <Micro style={{ marginBottom: 8 }}>What the reviewing agent found</Micro>
              <Markdown
                text={typeof d.findings === 'string' ? d.findings : JSON.stringify(d.findings, null, 2)}
                style={{ fontSize: 12.5, lineHeight: 1.6, color: 'var(--ink-2)', maxWidth: '66ch' }}
              />
            </div>
          )}

          {s.siblings.length > 0 && (
            <div style={{ marginTop: 20 }}>
              <Micro style={{ marginBottom: 4 }}>The rest of this pull request</Micro>
              {s.siblings.map((sib) => (
                <div
                  key={sib.id}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    gap: 16,
                    padding: '7px 0',
                    borderBottom: '1px solid var(--rule)',
                    fontSize: 12.5,
                    color: 'var(--ink-2)',
                  }}
                >
                  <span style={{ minWidth: 0 }}>{sib.name}</span>
                  <span style={{ display: 'flex', gap: 12, flexShrink: 0, alignItems: 'baseline' }}>
                    <Chip tone={verdictTone(sib.verdict, sib.status)}>
                      {sib.status === 'cleared' || sib.status === 'approved' ? humanize(sib.status) : humanize(sib.verdict)}
                    </Chip>
                    <span style={{ fontSize: 11, color: 'var(--ink-faint)' }}>
                      {sib.files} {sib.files === 1 ? 'file' : 'files'}
                    </span>
                  </span>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {s?.kind === 'draft_confirm' && (
        <>
          <Micro style={{ marginBottom: 8 }}>The Slack thread this came from</Micro>
          {d.thread?.length ? (
            d.thread.map((m, i) => (
              <div key={i} style={{ padding: '9px 0', borderBottom: '1px solid var(--rule)' }}>
                <div className="micro" style={{ marginBottom: 4 }}>
                  {m.userId} · {m.ts}
                </div>
                <Markdown text={m.text} style={{ fontSize: 13, lineHeight: 1.6, color: 'var(--ink-2)', maxWidth: '66ch' }} />
              </div>
            ))
          ) : (
            <p style={{ margin: 0, fontSize: 12.5, color: 'var(--ink-faint)', maxWidth: '62ch', lineHeight: 1.6 }}>
              {d.threadNote ?? 'Nothing came back for that thread.'}
            </p>
          )}
        </>
      )}

      {(s?.kind === 'agent_blocker' || s?.kind === 'handoff') && (
        <>
          {d.description && (
            <div style={{ marginBottom: 20 }}>
              <Micro style={{ marginBottom: 8 }}>The issue</Micro>
              <Markdown text={d.description} style={{ fontSize: 13, lineHeight: 1.65, color: 'var(--ink-2)', maxWidth: '66ch' }} />
            </div>
          )}
          <Micro style={{ marginBottom: 4 }}>What the agent did</Micro>
          {d.trail?.length ? (
            d.trail.map((t, i) => (
              <div key={i} style={{ padding: '8px 0', borderBottom: '1px solid var(--rule)' }}>
                <div className="micro" style={{ marginBottom: 3 }}>
                  {[t.actorId, humanize(t.kind), t.pct != null ? `${t.pct}%` : null].filter(Boolean).join(' · ')}
                </div>
                <div style={{ fontSize: 12.5, lineHeight: 1.6, color: 'var(--ink-2)', maxWidth: '66ch' }}>{t.note ?? '—'}</div>
              </div>
            ))
          ) : (
            <p style={{ margin: 0, fontSize: 12.5, color: 'var(--ink-faint)' }}>
              Nothing was recorded on this issue before it came back.
            </p>
          )}
        </>
      )}

      {(s?.kind === 'dependency_request' || s?.kind === 'incident_triage') && (
        <>
          {d.description && (
            <>
              <Micro style={{ marginBottom: 8 }}>{s.kind === 'incident_triage' ? 'The triage' : 'The dependency'}</Micro>
              <Markdown text={d.description} style={{ fontSize: 13, lineHeight: 1.65, color: 'var(--ink-2)', maxWidth: '66ch' }} />
            </>
          )}
          {s.kind === 'incident_triage' && s.alert && (
            <div style={{ marginTop: 20 }}>
              <Micro style={{ marginBottom: 4 }}>The alert, as it fired</Micro>
              {Object.entries(s.alert).map(([k, v]) => (
                <Fact key={k} label={k}>
                  {typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)}
                </Fact>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}

/* -------------------------------------------------------------- evidence ---- */

/** What this decision is about, shown before any action is offered. */
function Evidence({ item, agentName }: { item: AttentionItem; agentName: string | null }) {
  const s = item.subject
  const issue = subjectIssue(item)

  if (s?.kind === 'review_unit') {
    const line = fileLine(s.totals)
    return (
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 16px', alignItems: 'baseline', marginBottom: 12 }}>
        <Chip tone={verdictTone(s.unit.verdict, s.unit.status)} bordered>
          {s.unit.verdict === 'needs_human' ? 'needs a human' : humanize(s.unit.verdict)}
        </Chip>
        <Chip>risk {s.unit.risk}</Chip>
        {line ? (
          <span style={{ fontSize: 11.5, color: 'var(--ink-mute)' }}>{line}</span>
        ) : (
          <span style={{ fontSize: 11.5, color: 'var(--ink-faint)' }}>no files recorded for this unit</span>
        )}
        {s.files.length > 0 && (
          <span
            style={{
              fontSize: 11.5,
              color: 'var(--ink-faint)',
              fontFamily: 'var(--font-mono)',
              minWidth: 0,
              wordBreak: 'break-all',
            }}
          >
            {s.files
              .slice(0, 3)
              .map((f) => f.path)
              .join('  ')}
            {s.files.length > 3 ? `  +${s.files.length - 3} more` : ''}
          </span>
        )}
      </div>
    )
  }

  if (s?.kind === 'draft_confirm') {
    return (
      <div style={{ marginBottom: 12, maxWidth: '66ch' }}>
        {s.team && <Fact label="Team">{`${s.team.key} · ${s.team.name}`}</Fact>}
        {s.draft?.priority != null && <Fact label="Priority">{s.draft.priority}</Fact>}
        {s.slack && <Fact label="From Slack">{`${s.slack.channel} · thread ${s.slack.threadTs}`}</Fact>}
        {s.similar && (
          <Fact label="Possible duplicate">
            <IssueLink identifier={s.similar.identifier} title={s.similar.title} /> {s.similar.title}
            {s.similar.similarity != null ? ` · ${s.similar.similarity.toFixed(2)} similar` : ''}
          </Fact>
        )}
      </div>
    )
  }

  if (s?.kind === 'dependency_request') {
    return (
      <div style={{ marginBottom: 12, maxWidth: '66ch' }}>
        {s.issue && (
          <Fact label="The dependency">
            <IssueLink identifier={s.issue.identifier} title={s.issue.title} /> {s.issue.title}
          </Fact>
        )}
        {s.source && (
          <Fact label="It blocks">
            <IssueLink identifier={s.source.identifier} title={s.source.title} /> {s.source.title}
          </Fact>
        )}
      </div>
    )
  }

  if (s?.kind === 'agent_blocker' || s?.kind === 'handoff') {
    return (
      <div style={{ marginBottom: 12, maxWidth: '66ch' }}>
        {issue && (
          <Fact label="Issue">
            <IssueLink identifier={issue.identifier} title={issue.title} /> {issue.title}
          </Fact>
        )}
        {(s.agent?.displayName ?? agentName) && <Fact label="Agent">{s.agent?.displayName ?? agentName}</Fact>}
        {s.kind === 'handoff' && s.attempted.length > 0 && <Fact label="It tried">{s.attempted.join(' · ')}</Fact>}
        {s.kind === 'handoff' && s.ruledOut.length > 0 && <Fact label="Ruled out">{s.ruledOut.join(' · ')}</Fact>}
        {s.kind === 'handoff' && s.hypothesis && <Fact label="Hypothesis">{s.hypothesis}</Fact>}
      </div>
    )
  }

  if (s?.kind === 'incident_triage') {
    return (
      <div style={{ marginBottom: 12, maxWidth: '66ch' }}>
        {s.issue && (
          <Fact label="Incident">
            <IssueLink identifier={s.issue.identifier} title={s.issue.title} /> {s.issue.title}
          </Fact>
        )}
        {s.alert?.service != null && <Fact label="Service">{String(s.alert.service)}</Fact>}
        {s.alert == null && <Fact label="The alert">Relay did not keep the alert payload for this one.</Fact>}
      </div>
    )
  }

  return null
}

/* ------------------------------------------------------------------ page ---- */

/**
 * Inbox — the attention queue, ranked by risk × staleness × blast radius.
 *
 * Each decision is a band on a rule: the score as a large serif numeral on the
 * left (gold above 7, muted below — the threshold where the design says a human
 * is actually needed), then the kind, the issue identifier, the pull request,
 * the agent and the age; the title; the evidence; the reasoning; and only then
 * the two actions.
 *
 * The rule this screen is built on: **no card offers an action without showing
 * what the action applies to.** Approve used to sit under a title and a risk
 * sentence with no PR, no file list, no diff and no way to reach the issue —
 * it asked for a code review that could not be read. Every kind now names its
 * subject inline, and `space` expands the focused card onto the real evidence:
 * the hunks for a review unit, the Slack thread for a draft, the agent's own
 * progress trail for a handoff.
 */
export function Inbox() {
  const { data: boot } = useBootstrap()
  const { pushToast } = useStore()
  const [items, setItems] = useState<InboxItem[]>([])
  const [firstLoad, setFirstLoad] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [focusId, setFocusId] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [details, setDetails] = useState<Record<string, { loading: boolean; data?: AttentionDetail }>>({})
  const rowRefs = useRef<Record<string, HTMLDivElement | null>>({})

  const load = () => {
    apiGet<{ items: InboxItem[] }>('/api/inbox')
      .then((r) => setItems(r.items ?? []))
      .finally(() => setFirstLoad(false))
  }

  useEffect(load, [])
  // `review_unit` matters here as much as `attention`: approving from the issue
  // detail (or a second browser) flips the unit's status and resolves the queue
  // entry, and this screen should not keep offering a decision that is settled.
  useLiveRefresh(['attention', 'work_item', 'review_unit'], load)

  // Focus is tracked by decision id, not row index: the queue is re-ranked on
  // every refresh (staleness climbs with age), so an index would silently slide
  // onto a different decision under the cursor — and `y` approves whatever is
  // focused. A resolved decision leaves the list, and focus falls back to the top.
  const focusIndex = Math.max(
    0,
    items.findIndex((i) => i.id === focusId),
  )
  const focused = items[focusIndex]

  // Something is always focused once there is a queue, so `y`/`n` can never act
  // on a card the user can't see is selected.
  useEffect(() => {
    if (items.length === 0) setFocusId(null)
    else if (!items.some((i) => i.id === focusId)) setFocusId(items[0].id)
  }, [items, focusId])

  async function act(item: InboxItem, which: 'primary' | 'secondary') {
    // Working a queue means the next decision should be under the cursor when
    // this one leaves it — not a jump back to the top.
    if (item.id === focusId) {
      const i = items.findIndex((x) => x.id === item.id)
      setFocusId(items[i + 1]?.id ?? items[i - 1]?.id ?? null)
    }
    setBusy(item.id)
    try {
      const result = await handlers(item)[which]()
      // Without this the only feedback is the card disappearing, which reads as
      // "nothing happened". For a review unit the server answers with where the
      // review actually went and what is left on the pull request — including,
      // when this was the last unit, that it is now ready to merge. That
      // sentence is the one the user went looking for and could not find.
      pushToast(
        item.kind === 'review_unit'
          ? reviewActionToast(result as ReviewActionResponse, which === 'primary' ? 'approve' : 'request_changes')
          : actionOutcome(item.kind, which),
      )
      load()
    } catch (err) {
      pushToast(`Couldn't record that: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(null)
    }
  }

  /** Unchanged endpoints — this screen adds visibility around them, nothing else. */
  function handlers(item: AttentionItem): { primary: () => Promise<unknown>; secondary: () => Promise<unknown> } {
    if (item.kind === 'draft_confirm') {
      return {
        primary: () => apiPost(`/api/drafts/${item.ref?.draftId}/confirm`),
        secondary: () => apiPost(`/api/drafts/${item.ref?.draftId}/discard`),
      }
    }
    if (item.kind === 'review_unit') {
      return {
        primary: () => apiPost(`/api/review-units/${item.ref?.reviewUnitId}/approve`, { attentionItemId: item.id }),
        secondary: () =>
          apiPost(`/api/review-units/${item.ref?.reviewUnitId}/request-changes`, { attentionItemId: item.id }),
      }
    }
    return {
      primary: () => apiPost(`/api/attention/${item.id}/resolve`),
      secondary: () => apiPost(`/api/attention/${item.id}/dismiss`),
    }
  }

  function fetchDetail(id: string) {
    if (details[id]?.data || details[id]?.loading) return
    setDetails((d) => ({ ...d, [id]: { loading: true } }))
    apiGet<{ detail: AttentionDetail }>(`/api/attention/${id}`)
      .then((r) => setDetails((d) => ({ ...d, [id]: { loading: false, data: r.detail ?? {} } })))
      .catch(() => setDetails((d) => ({ ...d, [id]: { loading: false, data: {} } })))
  }

  function toggle(id: string) {
    setExpanded((cur) => {
      if (cur === id) return null
      fetchDetail(id)
      return id
    })
  }

  function moveFocus(delta: number) {
    if (items.length === 0) return
    const next = Math.max(0, Math.min(items.length - 1, focusIndex + delta))
    setFocusId(items[next].id)
    rowRefs.current[items[next].id]?.scrollIntoView({ block: 'nearest' })
  }

  const focusedPrUrl = focused?.subject?.kind === 'review_unit' ? focused.subject.pr?.url : undefined
  const focusedIssue = focused ? subjectIssue(focused) : null

  useKeymap('inbox', {
    'list.moveDown': () => moveFocus(1),
    'list.moveUp': () => moveFocus(-1),
    'list.peek': focused ? () => toggle(focused.id) : undefined,
    'list.open': focusedIssue ? () => navigate(`/issue/${focusedIssue.identifier}`) : undefined,
    'inbox.openPr': focusedPrUrl ? () => window.open(focusedPrUrl, '_blank', 'noreferrer') : undefined,
    'inbox.approve': focused && busy !== focused.id ? () => act(focused, 'primary') : undefined,
    'inbox.reject': focused && busy !== focused.id ? () => act(focused, 'secondary') : undefined,
    escape: expanded ? () => setExpanded(null) : undefined,
  })

  const urgent = useMemo(() => items.filter((i) => Number(i.score) >= 7).length, [items])

  if (firstLoad) return <ScreenSkeleton rows={4} />

  return (
    <div className="screen" style={{ maxWidth: 1020 }}>
      <PageHead
        eyebrow={`Ranked by risk × staleness × blast radius${items.length ? ` · ${items.length} open` : ''}`}
        title={
          items.length === 0
            ? 'Nothing wants you.'
            : `${countWord(items.length)} decision${items.length === 1 ? '' : 's'}${
                urgent ? `, ${countWord(urgent).toLowerCase()} urgent.` : '.'
              }`
        }
      />

      {items.length === 0 && (
        <EmptyState
          eyebrow="Inbox"
          title="All clear."
          description="Decisions land here the moment one exists — a draft ticket to confirm, a risky review unit, an agent that ran out of scope. Nothing is waiting on you right now."
        />
      )}

      {items.length > 0 && (
        <div style={{ display: 'flex', gap: 18, alignItems: 'baseline', flexWrap: 'wrap', paddingTop: 16 }}>
          <Kbd>j / k move</Kbd>
          <Kbd>space expand</Kbd>
          <Kbd>o open the issue</Kbd>
          <Kbd>⇧o open the PR</Kbd>
          <Kbd>y approve</Kbd>
          <Kbd>n send back</Kbd>
        </div>
      )}

      {items.map((item, index) => {
        const score = Number(item.score)
        const scoreColor = score >= 7 ? 'var(--flag)' : 'var(--ink-mute)'
        const actions = actionsFor(item.kind)
        const why = scoreBreakdown(item.score_components)
        const issue = subjectIssue(item)
        const pr = item.subject?.kind === 'review_unit' ? item.subject.pr : null
        const subjectAgent =
          item.subject?.kind === 'handoff' || item.subject?.kind === 'agent_blocker' ? item.subject.agent : null
        const delegate = issue?.delegateAgentId ? boot.agents.find((a) => a.id === issue.delegateAgentId) : undefined
        const agentName = subjectAgent?.displayName ?? delegate?.display_name ?? null
        const reasoning = evidenceCoversProse(item) ? null : describeDecision(item)
        const isFocused = item.id === focusId
        const isOpen = expanded === item.id

        return (
          <div
            key={item.id}
            ref={(el) => {
              rowRefs.current[item.id] = el
            }}
            onClick={() => setFocusId(item.id)}
            style={{
              padding: '30px 0 30px 18px',
              marginLeft: -18,
              borderBottom: '1px solid var(--rule)',
              background: isFocused ? 'var(--wash)' : undefined,
              boxShadow: isFocused ? 'inset 2px 0 0 var(--accent)' : undefined,
              transition: 'background 200ms var(--ease)',
            }}
          >
            <div style={{ display: 'grid', gridTemplateColumns: '88px 1fr', gap: 34 }}>
              <div>
                <div className="num" style={{ fontSize: 44, lineHeight: 0.92, color: scoreColor }}>
                  {score.toFixed(1)}
                </div>
                <div className="micro-tight" style={{ marginTop: 8 }}>
                  score
                </div>
              </div>

              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 14, marginBottom: 9, flexWrap: 'wrap' }}>
                  <span className="micro" style={{ color: 'var(--flag)' }}>
                    {kindLabel(item.kind)}
                  </span>
                  {issue && <IssueLink identifier={issue.identifier} title={issue.title} />}
                  {pr && <PrLink url={pr.url} label={prLabel(pr)} />}
                  <span style={{ fontSize: 11.5, color: 'var(--ink-faint)' }}>
                    {[agentName, timeAgo(item.created_at)].filter(Boolean).join(' · ')}
                  </span>
                </div>

                <div
                  style={{
                    fontSize: 19,
                    lineHeight: 1.32,
                    color: 'var(--ink)',
                    marginBottom: 12,
                    maxWidth: '52ch',
                    textWrap: 'pretty',
                  }}
                >
                  {item.title}
                </div>

                {pr && (
                  <div style={{ fontSize: 12.5, color: 'var(--ink-mute)', marginBottom: 12, maxWidth: '66ch' }}>
                    <a href={pr.url} target="_blank" rel="noreferrer noopener" onClick={(e) => e.stopPropagation()}>
                      {pr.title}
                    </a>
                    <span style={{ color: 'var(--ink-faint)' }}>
                      {` · ${pr.headBranch} → ${pr.baseBranch} · ${pr.state} · ${pr.fileCount} files changed · by ${pr.authorId}`}
                    </span>
                  </div>
                )}

                {item.prStatus && <PrStatusLine status={item.prStatus} />}

                <Evidence item={item} agentName={agentName} />

                {reasoning && (
                  <p
                    style={{
                      margin: '0 0 18px',
                      fontSize: 13.5,
                      lineHeight: 1.6,
                      color: 'var(--ink-2)',
                      maxWidth: '66ch',
                      textWrap: 'pretty',
                    }}
                  >
                    {reasoning}
                  </p>
                )}

                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <button className="btn btn-primary" disabled={busy === item.id} onClick={() => act(item, 'primary')}>
                    {actions.primary}
                  </button>
                  <button className="btn" disabled={busy === item.id} onClick={() => act(item, 'secondary')}>
                    {actions.secondary}
                  </button>
                  <button className="btn-quiet" style={{ marginLeft: 4 }} onClick={() => toggle(item.id)}>
                    {isOpen ? 'Hide the evidence' : item.kind === 'review_unit' ? 'Read the diff' : 'Show me'}
                  </button>
                  {issue && (
                    <button className="btn-quiet" onClick={() => navigate(`/issue/${issue.identifier}`)}>
                      Open {issue.identifier}
                    </button>
                  )}
                  {why && <span style={{ marginLeft: 10, fontSize: 11, color: 'var(--ink-faint)' }}>{why}</span>}
                </div>

                {isOpen && (
                  <Expansion item={item} detail={details[item.id]?.data} loading={Boolean(details[item.id]?.loading)} />
                )}
              </div>
            </div>
          </div>
        )
      })}

      {items.length > 0 && (
        <LimitNote>
          Every agent write lands here as a proposal a human clears. Trust-gated auto-merge is not built yet — until it
          is, nothing skips this queue.
        </LimitNote>
      )}
    </div>
  )
}
