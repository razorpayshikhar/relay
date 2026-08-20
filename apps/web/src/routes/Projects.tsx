import { useEffect, useState } from 'react'
import { apiGet } from '../lib/api'
import { useBootstrap } from '../lib/bootstrap'
import { useLiveRefresh } from '../lib/ws'
import { navigate } from '../lib/router'
import { EmptyState, PageHead, ScreenSkeleton, StatNumeral } from '../components/primitives'
import { countWord } from './Inbox'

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

/**
 * Projects is not in the mockup, so it extends the same grammar: a hairline
 * table with the completion percentage as the serif numeral (the number that
 * matters), the count beneath it, and blocked stated in gold.
 *
 * Progress is always **computed** from item counts — there is no manual
 * "% complete" field anywhere in Relay.
 */
export function Projects() {
  const { data: boot } = useBootstrap()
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

  if (firstLoad) return <ScreenSkeleton />

  const atRisk = projects.filter((p) => p.blocked_count > 0).length
  const cols = '1fr 150px 140px 92px 78px'

  return (
    <div className="screen">
      <PageHead
        eyebrow="Progress is computed from the ledger, never typed in"
        title={`${countWord(projects.length)} project${projects.length === 1 ? '' : 's'}.`}
        aside={
          projects.length > 0 ? (
            <>
              <StatNumeral value={projects.reduce((s, p) => s + p.total, 0)} label="threads" />
              <StatNumeral value={atRisk} label="at risk" color={atRisk > 0 ? 'var(--flag)' : undefined} />
            </>
          ) : undefined
        }
      />

      {projects.length === 0 ? (
        <EmptyState
          eyebrow="Projects"
          title="No projects yet."
          description="A project groups threads and shows progress derived from their states. Set a thread's Project field from its rail and it appears here."
        />
      ) : (
        <>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: cols,
              gap: 26,
              padding: '16px 22px 12px',
              fontSize: 9.5,
              letterSpacing: '0.13em',
              textTransform: 'uppercase',
              color: 'var(--ink-faint)',
            }}
          >
            <span>Project</span>
            <span>Lead</span>
            <span>Target</span>
            <span style={{ textAlign: 'right' }}>Done</span>
            <span style={{ textAlign: 'right' }}>Percent</span>
          </div>

          {projects.map((p) => {
            const denom = Math.max(p.total - p.canceled, 0)
            const pct = denom > 0 ? Math.round((p.completed / denom) * 100) : 0
            const lead = p.lead_user_id ? userById.get(p.lead_user_id) : undefined
            return (
              <div
                key={p.id}
                className="table-row"
                role="button"
                tabIndex={0}
                onClick={() => navigate(`/project/${p.id}`)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') navigate(`/project/${p.id}`)
                }}
                style={{ display: 'grid', gridTemplateColumns: cols, gap: 26, alignItems: 'center', padding: '20px 22px', cursor: 'pointer' }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 12 }}>
                    <span style={{ fontSize: 16, color: 'var(--ink)', letterSpacing: '-0.006em' }}>{p.name}</span>
                    {p.blocked_count > 0 && (
                      <span style={{ fontSize: 10, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'var(--flag)', whiteSpace: 'nowrap' }}>
                        {p.blocked_count} blocked
                      </span>
                    )}
                  </div>
                  <div
                    style={{
                      fontSize: 11.5,
                      color: 'var(--ink-faint)',
                      marginTop: 3,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {p.status.replace(/_/g, ' ')}
                    {p.description ? ` · ${p.description}` : ''}
                  </div>
                </div>
                <span style={{ fontSize: 12.5, color: 'var(--ink-mute)' }}>{lead?.name ?? 'No lead'}</span>
                <span style={{ fontSize: 12.5, color: 'var(--ink-mute)', fontVariantNumeric: 'tabular-nums' }}>
                  {p.target_date ?? 'No target'}
                </span>
                <span style={{ fontSize: 12.5, color: 'var(--ink-mute)', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                  {p.completed}/{denom}
                </span>
                <span className="num" style={{ fontSize: 30, textAlign: 'right', color: pct >= 100 ? 'var(--good)' : 'var(--ink)' }}>
                  {pct}
                </span>
              </div>
            )
          })}
        </>
      )}
    </div>
  )
}
