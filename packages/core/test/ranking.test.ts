import { describe, expect, it } from 'vitest'
import { attentionScore } from '../src/ranking'

const now = new Date('2026-08-19T12:00:00Z')

describe('attentionScore', () => {
  it('weights incident_triage highest among kinds at equal staleness/blast', () => {
    const incident = attentionScore({ kind: 'incident_triage', createdAt: now.toISOString() }, now)
    const draft = attentionScore({ kind: 'draft_confirm', createdAt: now.toISOString() }, now)
    expect(incident.score).toBeGreaterThan(draft.score)
  })

  it('staleness grows with hours waiting, capped at 24h*2', () => {
    const fresh = attentionScore({ kind: 'draft_confirm', createdAt: now.toISOString() }, now)
    const stale = attentionScore(
      { kind: 'draft_confirm', createdAt: new Date(now.getTime() - 48 * 3_600_000).toISOString() },
      now,
    )
    expect(stale.components.staleness).toBe(3) // 1 + min(48/24, 2) = 3
    expect(stale.score).toBeGreaterThan(fresh.score)
  })

  it('blast radius grows with affected files/teams, capped at +2', () => {
    const small = attentionScore(
      { kind: 'review_unit', risk: 'high', createdAt: now.toISOString(), affectedFiles: 2 },
      now,
    )
    const big = attentionScore(
      { kind: 'review_unit', risk: 'high', createdAt: now.toISOString(), affectedFiles: 100, affectedTeams: 3 },
      now,
    )
    expect(big.components.blastRadius).toBe(3) // 1 + min(100/20+3, 2) = 3
    expect(big.score).toBeGreaterThan(small.score)
  })

  it('review_unit risk tiers order low < medium < high', () => {
    const low = attentionScore({ kind: 'review_unit', risk: 'low', createdAt: now.toISOString() }, now)
    const med = attentionScore({ kind: 'review_unit', risk: 'medium', createdAt: now.toISOString() }, now)
    const high = attentionScore({ kind: 'review_unit', risk: 'high', createdAt: now.toISOString() }, now)
    expect(low.score).toBeLessThan(med.score)
    expect(med.score).toBeLessThan(high.score)
  })
})
