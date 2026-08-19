import { apiPatch } from './api'
import { useStore } from './store'

export interface PatchItemBody {
  stateId?: string
  category?: string
  beforeSortOrder?: number | null
  afterSortOrder?: number | null
  assigneeUserId?: string | null
  delegateAgentId?: string | null
  priority?: number
  labelIds?: string[]
  title?: string
  description?: string
  blocked?: boolean
}

export function patchItem<T = { ok: boolean; emitted: string[] }>(id: string, body: PatchItemBody): Promise<T> {
  return apiPatch<T>(`/api/items/${id}`, body)
}

/**
 * Optimistic-write helper (spec §5.11: "all mutations optimistic with
 * rollback-on-error toast"; task 2.6). Applies `patch` to local state
 * immediately (<100ms perceived), fires the real PATCH, and rolls back to
 * the pre-mutation snapshot + shows a toast if the server rejects it.
 */
export function useOptimisticPatch<T extends { id: string }>(
  items: T[],
  setItems: (updater: (prev: T[]) => T[]) => void,
) {
  const { pushToast } = useStore()
  return async function apply(id: string, patch: Partial<T>, body: PatchItemBody): Promise<void> {
    const previous = items
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, ...patch } : it)))
    try {
      await patchItem(id, body)
    } catch (err) {
      setItems(() => previous)
      pushToast(`Couldn't save that change: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}
