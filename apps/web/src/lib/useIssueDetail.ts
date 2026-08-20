import { useCallback, useEffect, useState } from 'react'
import { apiGet } from './api'
import { useLiveRefresh } from './ws'

export interface IssueDetailResponse {
  item: {
    id: string
    identifier: string
    title: string
    description: string
    state_id: string
    priority: number
    assignee_user_id: string | null
    delegate_agent_id: string | null
    team_id: string
    project_id: string | null
    blocked: boolean
    due_date: string | null
    estimate: number | null
    created_by_type: 'human' | 'agent' | 'system'
    created_by_id: string
    source: unknown
    created_at: string
    updated_at: string
  }
  links: { id: string; kind: string; target: any; created_at: string }[]
  activities: { id: string; kind: string; actor_type: string; actor_id: string | null; body: any; created_at: string }[]
  comments: { id: string; author_type: string; author_id: string; body: string; created_at: string }[]
  reviewUnits: { id: string; name: string; risk: string; verdict: string; reasoning: string; status: string; files: any[] }[]
  labels: { id: string; name: string; color: string }[]
  linkedItems: { id: string; identifier: string; title: string; state_id: string }[]
}

/** Shared data hook behind both the full issue-detail route and the peek
 * modal — same identifier, same fetch, same live-refresh; only the layout
 * differs (spec §5.6: peek and full page render "the same identifier"). */
export function useIssueDetail(identifier: string | null): {
  detail: IssueDetailResponse | null
  loading: boolean
  reload: () => void
} {
  const [detail, setDetail] = useState<IssueDetailResponse | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(() => {
    if (!identifier) return
    apiGet<IssueDetailResponse>(`/api/items/${identifier}`)
      .then(setDetail)
      .finally(() => setLoading(false))
  }, [identifier])

  useEffect(() => {
    if (!identifier) {
      setDetail(null)
      return
    }
    setLoading(true)
    load()
  }, [identifier, load])

  // `work_item` alone missed everything else this screen renders: resolving a
// review unit, an agent run reporting progress, or an attention item being
  // filed all left the detail view stale until a manual reload.
  useLiveRefresh(['work_item', 'review_unit', 'attention', 'agent_run', 'comment', 'activity'], load)

  return { detail, loading, reload: load }
}
