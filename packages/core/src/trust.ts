/** trust = 50 + 35·(merged−reverted)/max(merged,1) + 15·(accepted−overrides)/max(accepted+overrides,1)
 * − 5·handoff_rate, clamped 0..100. Spec §F9. Pure. */
export function trustScore(s: {
  merged: number
  reverted: number
  accepted: number
  overrides: number
  handoffs: number
  sessions: number
}): number {
  const mergeTerm = (35 * (s.merged - s.reverted)) / Math.max(s.merged, 1)
  const acceptTerm = (15 * (s.accepted - s.overrides)) / Math.max(s.accepted + s.overrides, 1)
  const handoffRate = s.sessions > 0 ? s.handoffs / s.sessions : 0
  const raw = 50 + mergeTerm + acceptTerm - 5 * handoffRate
  return Math.max(0, Math.min(100, raw))
}
