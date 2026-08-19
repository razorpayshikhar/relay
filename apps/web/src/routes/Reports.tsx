import { useEffect, useState } from 'react'
import { apiGet, apiPost } from '../lib/api'
import { useBootstrap } from '../lib/bootstrap'
import { useLiveRefresh } from '../lib/ws'
import { useStore } from '../lib/store'
import { Markdown } from '../components/Markdown'
import { EmptyState, ListSkeleton } from '../components/primitives'

interface Standup {
  id: string
  team_id: string
  team_key?: string
  date: string
  body: string
  posted_to_slack: boolean
  created_at: string
}

/** Reports view (spec §F7): standup digest list, on-demand "Generate"
 * (calls the real standup pipeline via POST /api/standups/generate — not a
 * stub), and a reader pane for a past digest with a "Post to Slack" action
 * separate from generation (so a human reviews before it goes out). */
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
      pushToast(`Generated ${teamKey} standup digest`)
    } catch (err) {
      pushToast(`Standup generation failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setGenerating(false)
    }
  }

  async function postToSlack(id: string) {
    setPosting(id)
    try {
      await apiPost(`/api/standups/${id}/post`)
      pushToast('Posted to Slack')
      load()
    } catch (err) {
      pushToast(`Couldn't post: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setPosting(null)
    }
  }

  const selected = standups.find((s) => s.id === selectedId) ?? null
  const teamByIdKey = new Map(boot.teams.map((t) => [t.id, t.key]))

  if (firstLoad) return <div style={{ padding: 16 }}><ListSkeleton /></div>

  return (
    <div style={{ padding: 16, display: 'flex', gap: 16, alignItems: 'flex-start' }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <h1 style={{ fontSize: 15, fontWeight: 590, margin: 0, color: 'var(--text-primary)' }}>Reports</h1>
          <div style={{ display: 'flex', gap: 8 }}>
            <select className="input" style={{ width: 100 }} value={teamKey} onChange={(e) => setTeamKey(e.target.value)}>
              {boot.teams.map((t) => (
                <option key={t.id} value={t.key}>
                  {t.key}
                </option>
              ))}
            </select>
            <button className="btn btn-primary" disabled={generating} onClick={generate}>
              {generating ? 'Generating…' : 'Generate'}
            </button>
          </div>
        </div>

        {standups.length === 0 ? (
          <EmptyState
            title="No standups yet"
            description={'Click "Generate" to run the F7 digest pipeline on demand, or wait for the 09:30 IST cron to post one automatically.'}
          />
        ) : (
          standups.map((s) => (
            <div
              key={s.id}
              className="card"
              style={{ marginBottom: 8, cursor: 'pointer', borderColor: selectedId === s.id ? 'var(--accent)' : undefined }}
              onClick={() => setSelectedId(s.id)}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong style={{ fontSize: 13 }}>
                  {s.team_key ?? teamByIdKey.get(s.team_id) ?? '?'} · {s.date}
                </strong>
                <span className="pill" style={{ color: s.posted_to_slack ? 'var(--green)' : 'var(--text-muted)' }}>
                  {s.posted_to_slack ? 'posted' : 'draft'}
                </span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-faint)', marginTop: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {s.body.replace(/\n/g, ' ').slice(0, 160)}
              </div>
            </div>
          ))
        )}
      </div>

      {selected && (
        <div className="card" style={{ width: 380, flexShrink: 0 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <strong style={{ fontSize: 13 }}>
              {selected.team_key ?? teamByIdKey.get(selected.team_id)} · {selected.date}
            </strong>
            {!selected.posted_to_slack && (
              <button className="btn btn-primary" disabled={posting === selected.id} onClick={() => postToSlack(selected.id)}>
                Post to Slack
              </button>
            )}
          </div>
          <Markdown text={selected.body} style={{ fontSize: 13, color: 'var(--text-secondary)' }} />
        </div>
      )}
    </div>
  )
}
