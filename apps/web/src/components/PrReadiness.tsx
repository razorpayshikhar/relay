import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../lib/api'
import { useLiveRefresh } from '../lib/ws'
import { useStore } from '../lib/store'
import { Chip, Micro } from './primitives'
import {
  decisionLabel,
  hasPr,
  mergeOutcomeLine,
  mergeableLabel,
  modeLine,
  readinessLabel,
  readinessTone,
  type PrReadiness as PrReadinessData,
  type PrResponse,
} from '../lib/prReadiness'

/**
 * The pull request, and what it is waiting for.
 *
 * This block exists because of one question: *"I opened the diff, and approved
 * it, what happens now."* Approving a review unit did real work and said
 * nothing about it — and in sim mode the "real work" was a row in `sim_state`
 * that never reached GitHub, presented in exactly the same words as a review
 * that did. So the block states, on the record, four things that were all
 * previously invisible:
 *
 *  - the pull request exists already, and who opened it (the agent, when it did
 *    the work — approving reviews it, it does not create one);
 *  - where each submitted review actually went, per unit;
 *  - how many review units are still unresolved, counted;
 *  - and, when that count reaches zero, that it is ready to merge — with the
 *    merge itself behind a confirm step.
 *
 * Rule-separated bands, 2px corners, tracked micro-labels, gold only where a
 * human is genuinely still needed.
 */

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', gap: 12, alignItems: 'baseline', padding: '7px 0', borderBottom: '1px solid var(--rule)' }}>
      <span className="micro" style={{ width: 132, flexShrink: 0 }}>
        {label}
      </span>
      <span style={{ fontSize: 12.5, color: 'var(--ink-2)', minWidth: 0, wordBreak: 'break-word' }}>{children}</span>
    </div>
  )
}

/** `submitted on repo#2 ↗` or the plain simulator sentence. Never a link when
 * there is nothing at the other end of it. */
export function DestinationLine({
  destination,
  prefix,
}: {
  destination: { reachedGithub: boolean; where: string; url: string | null }
  prefix?: string
}) {
  const body = destination.reachedGithub && destination.url ? (
    <a href={destination.url} target="_blank" rel="noreferrer noopener">
      {destination.where} ↗
    </a>
  ) : (
    <span style={{ color: destination.reachedGithub ? 'var(--ink-2)' : 'var(--flag)' }}>{destination.where}</span>
  )
  return (
    <span style={{ fontSize: 11.5 }}>
      {prefix ? `${prefix} ` : ''}
      {body}
    </span>
  )
}

export function PrReadinessBlock({ identifier }: { identifier: string }) {
  const { pushToast } = useStore()
  const [data, setData] = useState<PrResponse | undefined>()
  const [loading, setLoading] = useState(true)
  const [confirming, setConfirming] = useState(false)
  const [merging, setMerging] = useState(false)

  const load = (fresh = false) => {
    apiGet<PrResponse>(`/api/items/${identifier}/pr${fresh ? '?fresh=1' : ''}`)
      .then(setData)
      .catch(() => setData(undefined))
      .finally(() => setLoading(false))
  }

  useEffect(() => {
    setLoading(true)
    setConfirming(false)
    load()
  }, [identifier])

  // A review cleared elsewhere (the Inbox, a second window) changes the count
  // this block is built on, so it must not be allowed to go stale.
  useLiveRefresh(['review_unit', 'pr', 'work_item'], () => load())

  async function merge(r: PrReadinessData) {
    setMerging(true)
    try {
      const out = await apiPost<{
        repo: string
        number: number
        performed: boolean
        item: { identifier: string; state: string; category: string } | null
      }>(`/api/items/${identifier}/pr/merge`, { confirm: true, method: r.merge.method })
      pushToast(mergeOutcomeLine(out))
      setConfirming(false)
      load(true)
    } catch (err) {
      pushToast(`Couldn't merge: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setMerging(false)
    }
  }

  if (loading && !data) return null

  // Nothing linked. Worth saying rather than rendering nothing — "where is my
  // PR" is exactly the question this block answers.
  if (!hasPr(data)) {
    if (!data) return null
    return (
      <div className="panel" style={{ marginTop: 34 }}>
        <Micro style={{ marginBottom: 10 }}>Pull request</Micro>
        <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.6, color: 'var(--ink-faint)', maxWidth: '62ch' }}>
          No pull request is linked to this issue yet. An agent run opens one when it finishes the work; Relay links it
          back by looking for {identifier} in the branch name, title and body.
        </p>
      </div>
    )
  }

  const r = data
  const tone = readinessTone(r)
  const target = `${r.pr.repo}#${r.pr.number}`
  const flagged = tone === 'flag'

  return (
    <div className={flagged ? 'flag-panel' : 'panel'} style={{ marginTop: 34 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 20, marginBottom: 12 }}>
        <span className="micro" style={{ color: flagged ? 'var(--flag)' : 'var(--ink-faint)' }}>
          Pull request · {readinessLabel(r)}
        </span>
        <Chip tone={tone} bordered>
          {r.pr.state}
        </Chip>
      </div>

      <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap', marginBottom: 6 }}>
        <a href={r.pr.url} target="_blank" rel="noreferrer noopener" style={{ fontSize: 15 }}>
          {target} ↗
        </a>
        <span style={{ fontSize: 11.5, color: 'var(--ink-faint)', fontVariantNumeric: 'tabular-nums' }}>
          {r.pr.headBranch} → {r.pr.baseBranch} · {r.pr.fileCount} files · +{r.pr.additions} −{r.pr.deletions}
        </span>
      </div>

      <div style={{ fontSize: 13, color: 'var(--ink-2)', marginBottom: 10, maxWidth: '62ch' }}>{r.pr.title}</div>

      <p
        style={{
          margin: '0 0 16px',
          fontSize: 14,
          lineHeight: 1.55,
          color: r.ready ? 'var(--good)' : flagged ? 'var(--flag)' : 'var(--ink-2)',
          maxWidth: '62ch',
          textWrap: 'pretty',
        }}
      >
        {r.readiness}
      </p>

      <div style={{ maxWidth: '68ch', marginBottom: 16 }}>
        <Fact label="Opened by">{r.provenance}</Fact>
        <Fact label="Review decision">
          {decisionLabel(r.live?.reviewDecision ?? null)}
          {r.reviewNote ? <span style={{ color: 'var(--ink-faint)' }}>{` · ${r.reviewNote}`}</span> : null}
        </Fact>
        <Fact label="Mergeable">{mergeableLabel(r.live)}</Fact>
        <Fact label="Review units">
          {r.tally.total === 0
            ? 'none decomposed'
            : `${r.tally.resolved} of ${r.tally.total} resolved${
                r.tally.unresolved > 0 ? ` · waiting on ${r.tally.unresolvedNames.join(', ')}` : ''
              }`}
        </Fact>
        {r.analysis && (
          <Fact label="Relay's analysis">
            <DestinationLine destination={r.analysis} />
          </Fact>
        )}
        {r.liveError && (
          <Fact label="Live read">
            <span style={{ color: 'var(--flag)' }}>
              couldn’t read {target} from GitHub — {r.liveError}
            </span>
          </Fact>
        )}
      </div>

      {/* Per-unit destinations: the answer to "I approved it, where did that go". */}
      {r.units.some((u) => u.destination) && (
        <div style={{ marginBottom: 18 }}>
          <Micro style={{ marginBottom: 4 }}>Reviews Relay submitted</Micro>
          {r.units
            .filter((u) => u.destination)
            .map((u) => (
              <div
                key={u.id}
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
                <span style={{ minWidth: 0 }}>
                  {u.name}
                  <span style={{ color: 'var(--ink-faint)' }}>
                    {` · ${u.destination!.verdict === 'request_changes' ? 'changes requested' : 'approved'}`}
                  </span>
                </span>
                <span style={{ flexShrink: 0 }}>
                  <DestinationLine destination={u.destination!} />
                </span>
              </div>
            ))}
        </div>
      )}

      {/* Merge, gated. Two clicks, always — see canMerge() for the rest of it. */}
      {r.pr.state === 'open' && (
        <div>
          {r.merge.available && !confirming && (
            <button className="btn btn-primary" onClick={() => setConfirming(true)}>
              Merge {target}
            </button>
          )}

          {r.merge.available && confirming && (
            <div>
              <p style={{ margin: '0 0 12px', fontSize: 13, lineHeight: 1.6, color: 'var(--flag)', maxWidth: '62ch' }}>
                This merges {target} into <strong>{r.pr.baseBranch}</strong> on GitHub, with a {r.merge.method}. It is a
                real, outward-facing write and it is hard to undo. {r.tally.total} review unit
                {r.tally.total === 1 ? '' : 's'} cleared.
              </p>
              <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                <button className="btn btn-primary" disabled={merging} onClick={() => merge(r)}>
                  {merging ? 'Merging…' : `Yes, merge into ${r.pr.baseBranch}`}
                </button>
                <button className="btn" disabled={merging} onClick={() => setConfirming(false)}>
                  Not yet
                </button>
              </div>
            </div>
          )}

          {!r.merge.available && r.merge.refusals.length > 0 && (
            <div>
              <Micro style={{ marginBottom: 6 }}>Merging is held back</Micro>
              <ul style={{ margin: 0, paddingLeft: 18, maxWidth: '64ch' }}>
                {r.merge.refusals.map((ref) => (
                  <li key={ref.code} style={{ fontSize: 12.5, lineHeight: 1.6, color: 'var(--ink-mute)', marginBottom: 4 }}>
                    {ref.message}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      <div
        style={{
          marginTop: 18,
          paddingTop: 14,
          borderTop: '1px solid var(--rule)',
          fontSize: 11.5,
          lineHeight: 1.6,
          color: 'var(--ink-faint)',
          maxWidth: '64ch',
        }}
      >
        {modeLine(r.mode, target)}
      </div>
    </div>
  )
}
