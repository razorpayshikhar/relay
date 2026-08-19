/**
 * Fractional ordering for drag-and-drop / list position (spec §5.5 board drag).
 * orderBetween(a, b) returns a value strictly between a and b (a < result < b),
 * or an edge value when one side is absent. Never rebalances the whole list.
 */
export function orderBetween(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0
  if (a === null) return (b as number) - 1
  if (b === null) return a + 1
  if (a >= b) throw new Error(`orderBetween: a (${a}) must be < b (${b})`)
  return a + (b - a) / 2
}
