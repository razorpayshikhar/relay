import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../lib/api'
import { useBootstrap } from '../lib/bootstrap'
import { useLiveRefresh } from '../lib/ws'
import { useStore } from '../lib/store'
import { Markdown } from '../components/Markdown'
import { EmptyState, Micro, Rule, ScreenSkeleton } from '../components/primitives'

interface Standup {
  id: string
  team_id: string
  team_key?: string
  date: string
  body: string
  posted_to_slack: boolean
  created_at: string
}

/**
 * "The standing record" — digests. A 296px index of past digests on the left,
 * the selected one set as an editorial page on the right: a tracked
 * provenance eyebrow, a serif "Daily standup" heading, and the one action
 * that matters — "Post to #payments-eng".
 *
 * The digest body is markdown from the F7 pipeline. `Shipped:` / `Moved:` /
 * `Blocked:` style leading labels are lifted out into the mockup's
 * label/value grid where they exist, and anything else renders as prose —
 * so a differently shaped digest degrades instead of breaking.
 */
function splitDigest(body: string): { k: string; v: string }[] | null {
  const lines = body.split('\n').filter((l) => l.trim())
  const rows: { k: string; v: string }[] = []
  for (const line of lines) {
    const m = line.match(/^\s*(?:[-*]\s*)?(?:\*\*)?([A-Z][A-Za-z ]{2,18})(?:\*\*)?\s*:\s*(.+)$/)
    if (!m) return null
    rows.push({ k: m[1].trim(), v: m[2].trim() })
  }
  return rows.length > 0 ? rows : null
}

export function Reports() {
  const { data: boot } = useBootstrap()
  const { pushToast } = useStore()
  const [standups, setStandups] = useState<Standup[]>([])
  const [teamKey, setTeamKey] = useState('')
  const [generating, setGenerating] = useState(false)
  const [posting, setPosting] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [firstLoad, setFirstLoad] = useState(true)

  const load = () => {
    apiGet<{ standups: Standup[] }>('/api/standups')
      .then((r) => setStandups(r.standups ?? []))
      .finally(() => setFirstLoad(false))
  }
  useEffect(load, [])
  useLiveRefresh(['standup'], load)
  useEffect(() => {
    if (!teamKey && boot.teams[0]) setTeamKey(boot.teams[0].key)
  }, [boot.teams, teamKey])

  async function generate() {
    if (!teamKey) return
    setGenerating(true)
    try {
      const res = await apiPost<{ id: string }>('/api/standups/generate', { teamKey })
      const r = await apiGet<{ standups: Standup[] }>('/api/standups')
      setStandups(r.standups ?? [])
      setSelectedId(res.id)
      pushToast(`Drafted the ${teamKey} digest`)
    } catch (err) {
      pushToast(`Couldn't generate that: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setGenerating(false)
    }
  }

  async function postToSlack(id: string) {
    setPosting(id)
    try {
      await apiPost(`/api/standups/${id}/post`)
      pushToast('Posted')
      load()
    } catch (err) {
      pushToast(`Couldn't post: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setPosting(null)
    }
  }

  if (firstLoad) return <ScreenSkeleton rows={4} />

  const teamByIdKey = new Map(boot.teams.map((t) => [t.id, t.key]))
  const selected = standups.find((s) => s.id === selectedId) ?? standups[0] ?? null
  const selectedTeamKey = selected ? (selected.team_key ?? teamByIdKey.get(selected.team_id) ?? '?') : null
  const channel = selected
    ? (boot.teams.find((t) => t.key === selectedTeamKey)?.slack_channel ?? `#${String(selectedTeamKey).toLowerCase()}-eng`)
    : null
  const rows = selected ? splitDigest(selected.body) : null

  return (
    <div className="screen" style={{ display: 'grid', gridTemplateColumns: '296px 1fr', gap: 56 }}>
      <div style={{ minWidth: 0 }}>
        <Micro style={{ marginBottom: 12 }}>Digests</Micro>
        <h1 className="display" style={{ fontSize: 34, lineHeight: 1.06, margin: '0 0 24px' }}>
          The standing
          <br />
          record
        </h1>

        {standups.map((s, i) => {
          const active = selected?.id === s.id
          return (
            <div
              key={s.id}
              role="button"
              tabIndex={0}
              onClick={() => setSelectedId(s.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') setSelectedId(s.id)
              }}
              style={{
                padding: '14px 0 14px 14px',
                borderTop: '1px solid var(--rule)',
                borderBottom: i === standups.length - 1 ? '1px solid var(--rule)' : undefined,
                cursor: 'pointer',
                background: active ? 'var(--wash)' : undefined,
                boxShadow: active ? 'inset 2px 0 0 var(--accent)' : undefined,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
                <span style={{ fontSize: 13.5, color: 'var(--ink)' }}>
                  {s.team_key ?? teamByIdKey.get(s.team_id) ?? '?'} · {s.date}
                </span>
                <span
                  style={{
                    fontSize: 9.5,
                    letterSpacing: '0.12em',
                    textTransform: 'uppercase',
                    color: s.posted_to_slack ? 'var(--good)' : 'var(--flag)',
                  }}
                >
                  {s.posted_to_slack ? 'posted' : 'draft'}
                </span>
              </div>
              <div
                style={{
                  fontSize: 11.5,
                  color: 'var(--ink-faint)',
                  marginTop: 5,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {s.body.replace(/[\n*#]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)}
              </div>
            </div>
          )
        })}

        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 20 }}>
          <select
            className="input"
            style={{ width: 84, fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '7px 8px' }}
            value={teamKey}
            onChange={(e) => setTeamKey(e.target.value)}
            aria-label="Team to generate a digest for"
          >
            {boot.teams.map((t) => (
              <option key={t.id} value={t.key}>
                {t.key}
              </option>
            ))}
          </select>
          <button className="btn" disabled={generating} onClick={generate}>
            {generating ? 'Generating…' : `Generate for ${teamKey}`}
          </button>
        </div>
      </div>

      <div style={{ minWidth: 0 }}>
        {!selected ? (
          <EmptyState
            eyebrow="The standing record"
            title="Nothing on the record yet."
            description="Generate a digest and it lands here as a draft. The 09:30 IST run does the same thing on a schedule — a human still posts it."
          />
        ) : (
          <>
            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 20, paddingBottom: 16 }}>
              <div style={{ minWidth: 0 }}>
                <Micro style={{ marginBottom: 10 }}>
                  {[boot.teams.find((t) => t.key === selectedTeamKey)?.name ?? selectedTeamKey, selected.date, selected.posted_to_slack ? 'posted' : 'draft']
                    .filter(Boolean)
                    .join(' · ')}
                </Micro>
                <h2 className="display" style={{ fontSize: 36, lineHeight: 1.04 }}>
                  Daily standup
                </h2>
              </div>
              {!selected.posted_to_slack && (
                <button className="btn btn-primary" disabled={posting === selected.id} onClick={() => postToSlack(selected.id)}>
                  {posting === selected.id ? 'Posting…' : `Post to ${channel}`}
                </button>
              )}
            </div>
            <Rule strong style={{ marginBottom: 26 }} />

            {rows ? (
              rows.map((r, i) => (
                <div
                  key={i}
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '110px 1fr',
                    gap: 26,
                    alignItems: 'baseline',
                    padding: '15px 0',
                    borderBottom: '1px solid var(--rule)',
                  }}
                >
                  <span style={{ fontSize: 10.5, letterSpacing: '0.13em', textTransform: 'uppercase', color: 'var(--ink-faint)' }}>
                    {r.k}
                  </span>
                  <span style={{ fontSize: 14.5, lineHeight: 1.6, color: 'var(--ink-2)', maxWidth: '62ch', textWrap: 'pretty' }}>{r.v}</span>
                </div>
              ))
            ) : (
              <Markdown
                text={selected.body}
                style={{ fontSize: 14.5, lineHeight: 1.7, color: 'var(--ink-2)', maxWidth: '62ch' }}
              />
            )}

            <div style={{ marginTop: 26, fontSize: 12, color: 'var(--ink-faint)', maxWidth: '58ch', lineHeight: 1.6 }}>
              Generated from the event log at 09:30 IST. A human posts it — the pipeline never speaks for the team on its
              own.
            </div>
          </>
        )}
      </div>
    </div>
  )
}
