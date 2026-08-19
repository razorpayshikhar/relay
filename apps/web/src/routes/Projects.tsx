import { useEffect, useState } from 'react'
import { apiGet } from '../lib/api'
import { useBootstrap } from '../lib/bootstrap'
import { useLiveRefresh } from '../lib/ws'
import { navigate } from '../lib/router'
import { EmptyState, ListSkeleton } from '../components/primitives'
import { useStore } from '../lib/store'

interface ProjectRow {
  id: string
  name: string
  description: string
  status: string
  target_date: string | null
  lead_user_id: string | null
  total: number
  completed: number
  canceled: number
  blocked_count: number
}

function ProgressBar({ pct }: { pct: number }) {
  return (
    <div style={{ width: 120, height: 6, borderRadius: 999, background: 'var(--bg-active)', overflow: 'hidden' }}>
      <div style={{ width: `${pct}%`, height: '100%', background: pct >= 100 ? 'var(--green)' : 'var(--accent)', transition: 'width 200ms ease-out' }} />
    </div>
  )
}

/** Projects list (spec §5.7): name, status pill, lead avatar, target date,
 * and a **computed** progress bar — no manual "% complete" field exists
 * anywhere; it's always derived from item counts (GET /api/projects). */
export function Projects() {
  const { data: boot } = useBootstrap()
  const { openCreateDialog } = useStore()
  const [projects, setProjects] = useState<ProjectRow[]>([])
  const [firstLoad, setFirstLoad] = useState(true)

  const load = () => {
    apiGet<{ projects: ProjectRow[] }>('/api/projects')
      .then((r) => setProjects(r.projects ?? []))
      .finally(() => setFirstLoad(false))
  }
  useEffect(load, [])
  useLiveRefresh(['project', 'work_item'], load)

  const userById = new Map(boot.users.map((u) => [u.id, u]))

  if (firstLoad) return <div style={{ padding: 16 }}><ListSkeleton /></div>

  return (
    <div style={{ padding: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <h1 style={{ fontSize: 15, fontWeight: 590, margin: 0, color: 'var(--text-primary)' }}>Projects</h1>
      </div>

      {projects.length === 0 ? (
        <EmptyState
          title="No projects yet"
          description="Projects group related issues and show computed progress — create one from the seed script or wire an issue's Project field."
        />
      ) : (
        projects.map((p) => {
          const denom = p.total - p.canceled
          const pct = denom > 0 ? Math.round((p.completed / denom) * 100) : 0
          const lead = p.lead_user_id ? userById.get(p.lead_user_id) : undefined
          return (
            <div
              key={p.id}
              className="card"
              style={{ marginBottom: 10, cursor: 'pointer' }}
              onClick={() => navigate(`/project/${p.id}`)}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span style={{ fontSize: 14, fontWeight: 540, color: 'var(--text-primary)' }}>{p.name}</span>
                  <span className="pill">{p.status.replace('_', ' ')}</span>
                  {p.blocked_count > 0 && (
                    <span className="pill" style={{ color: 'var(--red)' }}>
                      {p.blocked_count} blocked
                    </span>
                  )}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  {lead && (
                    <span className="avatar" style={{ background: lead.avatar_color }} title={lead.name}>
                      {lead.name.slice(0, 2).toUpperCase()}
                    </span>
                  )}
                  <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>{p.target_date ?? 'No target date'}</span>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10 }}>
                <ProgressBar pct={pct} />
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  {p.completed}/{denom < 0 ? 0 : denom} done ({pct}%)
                </span>
              </div>
            </div>
          )
        })
      )}
    </div>
  )
}
