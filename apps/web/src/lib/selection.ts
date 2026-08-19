import { useCallback, useState } from 'react'

/** List multi-select model (spec §5.4): `x` toggles the focused row,
 * `shift+click`/`shift+↑↓` extend a contiguous range from the last "anchor",
 * `esc` clears. Pure state + a tiny reducer-ish API — no DOM/keyboard
 * wiring here, so it's usable from both mouse (shift-click) and keyboard
 * (shift+↑/↓) call sites. */
export interface SelectionApi {
  selected: Set<string>
  isSelected: (id: string) => boolean
  toggle: (id: string) => void
  /** Extend/collapse a contiguous range from the last anchor to `id`, given
   * the current ordered list of ids (needed to compute the range). */
  extendTo: (id: string, orderedIds: string[]) => void
  clear: () => void
  count: number
}

export function useSelection(): SelectionApi {
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [anchor, setAnchor] = useState<string | null>(null)

  const toggle = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    setAnchor(id)
  }, [])

  const extendTo = useCallback(
    (id: string, orderedIds: string[]) => {
      setSelected((prev) => {
        const from = anchor ?? id
        const i1 = orderedIds.indexOf(from)
        const i2 = orderedIds.indexOf(id)
        if (i1 === -1 || i2 === -1) return prev.has(id) ? prev : new Set(prev).add(id)
        const [lo, hi] = i1 < i2 ? [i1, i2] : [i2, i1]
        const next = new Set(prev)
        for (let i = lo; i <= hi; i++) next.add(orderedIds[i])
        return next
      })
    },
    [anchor],
  )

  const clear = useCallback(() => {
    setSelected(new Set())
    setAnchor(null)
  }, [])

  return {
    selected,
    isSelected: (id) => selected.has(id),
    toggle,
    extendTo,
    clear,
    count: selected.size,
  }
}
