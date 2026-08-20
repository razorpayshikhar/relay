import { describe, expect, it } from 'vitest'
import {
  actionOutcome,
  actionsFor,
  countWord,
  describeDecision,
  diffLineKind,
  diffLines,
  evidenceCoversProse,
  fileLine,
  kindLabel,
  prLabel,
  round2,
  scoreBreakdown,
  subjectIssue,
  verdictTone,
  type AttentionItem,
  type AttentionSubject,
} from './attention'

function item(partial: Partial<AttentionItem> & { subject?: AttentionSubject }): AttentionItem {
  return {
    id: 'a1',
    kind: partial.subject?.kind ?? partial.kind ?? 'other',
    ref: {},
    title: 'A decision',
    context: {},
    score: '3.1',
    status: 'pending',
    created_at: '2026-08-20T06:00:00.000Z',
    ...partial,
  }
}

const issue = { id: 'i1', identifier: 'PAY-5', title: 'Capture validation' }

describe('kind labels and actions', () => {
  it('names every kind the reducers can file', () => {
    expect(kindLabel('review_unit')).toBe('Review')
    expect(kindLabel('draft_confirm')).toBe('Draft ticket')
    expect(kindLabel('dependency_request')).toBe('Dependency')
    expect(kindLabel('agent_blocker')).toBe('Blocked')
    expect(kindLabel('handoff')).toBe('Handoff')
    expect(kindLabel('incident_triage')).toBe('Incident')
  })

  it('falls back to a readable label for an unknown kind', () => {
    expect(kindLabel('some_new_kind')).toBe('some new kind')
  })

  it('keeps the review-unit verdicts exactly as the pipeline expects them', () => {
    expect(actionsFor('review_unit')).toEqual({ primary: 'Approve', secondary: 'Request changes' })
    expect(actionsFor('nope')).toEqual({ primary: 'Clear it', secondary: 'Dismiss' })
  })
})

describe('actionOutcome — what actually happened, said out loud', () => {
  it('claims the GitHub review only for a review unit, which really submits one', () => {
    expect(actionOutcome('review_unit', 'primary')).toBe('Approved — the review is submitted on the pull request.')
    expect(actionOutcome('review_unit', 'secondary')).toBe('Sent back — changes requested on the pull request.')
  })

  it('says a confirmed draft reached the ledger, and a discarded one filed nothing', () => {
    expect(actionOutcome('draft_confirm', 'primary')).toContain('in the ledger')
    expect(actionOutcome('draft_confirm', 'secondary')).toContain('nothing was filed')
  })

  it('does not imply the issue moved for the kinds that only clear the queue entry', () => {
    for (const kind of ['dependency_request', 'incident_triage', 'agent_blocker', 'handoff', 'anything_new']) {
      expect(actionOutcome(kind, 'primary')).toBe('Cleared from your queue — the issue itself is unchanged.')
      expect(actionOutcome(kind, 'secondary')).toBe('Dismissed from your queue — the issue itself is unchanged.')
      expect(actionOutcome(kind, 'primary')).not.toContain('pull request')
    }
  })
})

describe('the evidence line', () => {
  it('shows the file count with its diffstat', () => {
    expect(fileLine({ files: 3, additions: 12, deletions: 4 })).toBe('3 files · +12 −4')
    expect(fileLine({ files: 1, additions: 3, deletions: 3 })).toBe('1 file · +3 −3')
  })

  it('says nothing when the unit recorded no files — the card says that in prose', () => {
    expect(fileLine({ files: 0, additions: 0, deletions: 0 })).toBeNull()
  })

  it('labels the pull request as repo#number', () => {
    expect(
      prLabel({
        id: 'p',
        repo: 'razorpayshikhar/relay-agent-sandbox',
        number: 2,
        title: 't',
        url: 'u',
        state: 'open',
        headBranch: 'h',
        baseBranch: 'main',
        additions: 1,
        deletions: 0,
        authorType: 'agent',
        authorId: 'claude-code',
        fileCount: 2,
      }),
    ).toBe('razorpayshikhar/relay-agent-sandbox#2')
  })

  it('gold means a human is still needed, sage means it cleared', () => {
    expect(verdictTone('needs_human', 'pending')).toBe('flag')
    expect(verdictTone('needs_human', 'approved')).toBe('good')
    expect(verdictTone('auto_cleared', 'cleared')).toBe('good')
    expect(verdictTone('agent_review', 'pending')).toBe('mute')
  })
})

describe('describeDecision', () => {
  it('reads a review unit’s own reasoning', () => {
    const subject: AttentionSubject = {
      kind: 'review_unit',
      unit: { id: 'u', name: 'auth', risk: 'high', verdict: 'needs_human', status: 'pending', reasoning: 'Touches token rotation.', hasFindings: false },
      pr: null,
      issue,
      files: [],
      totals: { files: 0, additions: 0, deletions: 0 },
      siblings: [],
    }
    expect(describeDecision(item({ subject }))).toBe('Touches token rotation.')
  })

  it('reads a handoff’s attempts, exclusions and hypothesis', () => {
    const subject: AttentionSubject = {
      kind: 'handoff',
      issue,
      agent: { id: 'g', name: 'claude-platform', displayName: 'claude-platform' },
      attempted: ['Raised the burst bucket'],
      ruledOut: ['Clock skew'],
      hypothesis: 'Per-replica allowance',
    }
    expect(describeDecision(item({ subject }))).toBe(
      'Tried Raised the burst bucket. Ruled out Clock skew. Its hypothesis: Per-replica allowance',
    )
  })

  it('falls back to the raw reducer context when no subject was resolved', () => {
    expect(describeDecision(item({ kind: 'mystery', context: { reasoning: 'because' } }))).toBe('because')
    expect(describeDecision(item({ kind: 'mystery', context: {} }))).toBeNull()
  })

  it('suppresses the prose only when the handoff rows already state it', () => {
    const base = { kind: 'handoff' as const, issue, agent: null }
    expect(evidenceCoversProse(item({ subject: { ...base, attempted: ['x'], ruledOut: [], hypothesis: null } }))).toBe(true)
    expect(evidenceCoversProse(item({ subject: { ...base, attempted: [], ruledOut: [], hypothesis: null } }))).toBe(false)
    expect(evidenceCoversProse(item({ kind: 'review_unit' }))).toBe(false)
  })
})

describe('subjectIssue', () => {
  it('finds the issue behind every kind that has one', () => {
    expect(subjectIssue(item({ subject: { kind: 'agent_blocker', issue, agent: null, reason: 'x' } }))?.identifier).toBe('PAY-5')
    expect(
      subjectIssue(item({ subject: { kind: 'dependency_request', issue, source: null, reason: null } }))?.identifier,
    ).toBe('PAY-5')
    expect(subjectIssue(item({ subject: { kind: 'incident_triage', issue, alert: null } }))?.identifier).toBe('PAY-5')
  })

  it('is null for a draft, which has no issue yet — that is what confirming it creates', () => {
    expect(subjectIssue(item({ subject: { kind: 'draft_confirm', draft: null, team: null, slack: null, similar: null } }))).toBeNull()
    expect(subjectIssue(item({}))).toBeNull()
  })
})

describe('score presentation', () => {
  it('rounds the live float components', () => {
    expect(round2(1.0076295138888889)).toBe('1.01')
    expect(round2(3)).toBe('3')
    expect(scoreBreakdown({ risk: 3, staleness: 1.0289691782407406, blastRadius: 1.05 })).toBe(
      'risk 3 · 1.03× stale · blast 1.05',
    )
  })

  it('accepts the snake_case spelling the API also uses', () => {
    expect(scoreBreakdown({ blast_radius: 2 })).toBe('blast 2')
    expect(scoreBreakdown(undefined)).toBeNull()
  })

  it('spells small counts out for the headline', () => {
    expect(countWord(0)).toBe('No')
    expect(countWord(8)).toBe('Eight')
    expect(countWord(42)).toBe('42')
  })
})

describe('diff line classification', () => {
  it('classifies hunks, additions, deletions, metadata and context', () => {
    expect(diffLineKind('@@ -1,3 +1,4 @@')).toBe('hunk')
    expect(diffLineKind('+added')).toBe('add')
    expect(diffLineKind('-removed')).toBe('del')
    expect(diffLineKind('+++ b/x.ts')).toBe('meta')
    expect(diffLineKind('--- a/x.ts')).toBe('meta')
    expect(diffLineKind('index abc..def')).toBe('meta')
    expect(diffLineKind(' unchanged')).toBe('context')
  })

  it('drops a single trailing newline so the block has no empty last row', () => {
    expect(diffLines('+a\n-b\n')).toEqual([
      { text: '+a', kind: 'add' },
      { text: '-b', kind: 'del' },
    ])
  })

  it('keeps markup-looking content as literal text (it is never parsed as HTML)', () => {
    const lines = diffLines('+<script>alert(1)</script>\n+</pre>')
    expect(lines[0]).toEqual({ text: '+<script>alert(1)</script>', kind: 'add' })
    expect(lines[1]).toEqual({ text: '+</pre>', kind: 'add' })
  })
})
