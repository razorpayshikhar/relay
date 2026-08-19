/** Shared shapes returned by GET /api/items (list + board + detail all
 * consume the same row shape from apps/server/src/routes/api.ts). */
export interface WorkItem {
  id: string
  identifier: string
  title: string
  type?: 'issue' | 'incident' | 'dependency'
  state_id: string
  priority: number
  assignee_user_id: string | null
  delegate_agent_id: string | null
  team_id: string
  project_id: string | null
  sort_order: number | string
  blocked: boolean
  due_date: string | null
  updated_at: string
  labels: { id: string; name: string; color: string }[]
}

export function sortOrderNum(item: WorkItem): number {
  return Number(item.sort_order)
}
