import type { Risk } from './policy'

export type AttentionKind =
  | 'review_unit'
  | 'draft_confirm'
  | 'agent_blocker'
  | 'handoff'
  | 'dependency_request'
  | 'incident_triage'

const KIND_WEIGHT: Record<AttentionKind, number> = {
  incident_triage: 3.0,
  agent_blocker: 2.5,
  handoff: 2.0,
  dependency_request: 1.5,
  draft_confirm: 1.0,
  review_unit: 2.5, // overridden to 3.0 for high risk below
}

/** score = risk × staleness × blast_radius, per spec §F5. Pure, unit-tested,
 * tie-break newest-first is the caller's sort responsibility (score alone here). */
export function attentionScore(
  a: {
    kind: AttentionKind
    risk?: Risk
    createdAt: string
    affectedFiles?: number
    affectedTeams?: number
  },
  now: Date,
): { score: number; components: { risk: number; staleness: number; blastRadius: number } } {
  let risk = KIND_WEIGHT[a.kind]
  if (a.kind === 'review_unit' && a.risk === 'high') risk = 3.0
  if (a.kind === 'review_unit' && a.risk === 'medium') risk = 2.5
  if (a.kind === 'review_unit' && a.risk === 'low') risk = 1.5

  const hoursWaiting = Math.max(0, (now.getTime() - new Date(a.createdAt).getTime()) / 3_600_000)
  const staleness = 1 + Math.min(hoursWaiting / 24, 2)

  const blastRadius =
    1 + Math.min((a.affectedFiles ?? 0) / 20 + (a.affectedTeams ?? 0), 2)

  return { score: risk * staleness * blastRadius, components: { risk, staleness, blastRadius } }
}
