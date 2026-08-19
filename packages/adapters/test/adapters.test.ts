import { describe, expect, it, beforeEach } from 'vitest'
import { testDb, resetDb } from '@relay/db'
import { createSimGitHub, seedSimPR } from '../src/github/sim'
import { createSimSlack } from '../src/slack/sim'
import { createFixtureLLM } from '../src/llm/fixture'

const db = testDb()

beforeEach(async () => {
  await resetDb(db)
})

describe('sim GitHub adapter', () => {
  it('upsertComment and submitReview persist to sim_state and getPR reads them back', async () => {
    const gh = createSimGitHub(db)
    await seedSimPR(db, {
      repo: 'razorpay/pg-router',
      number: 87,
      title: 'PAY-87 rotate tokens',
      body: '',
      headBranch: 'PAY-87-rotate-tokens',
      baseBranch: 'main',
      authorType: 'agent',
      authorId: 'claude-payments',
      additions: 1900,
      deletions: 10,
      files: [],
      url: 'https://github.com/razorpay/pg-router/pull/87',
      state: 'open',
    })

    await gh.upsertComment('razorpay/pg-router', 87, 'relay-analysis', '## Analysis\n80% auto-cleared')
    await gh.submitReview('razorpay/pg-router', 87, 'approve', 'looks good')

    const pr = (await gh.getPR('razorpay/pg-router', 87)) as any
    expect(pr.comments['relay-analysis']).toContain('80% auto-cleared')
    expect(pr.reviews).toEqual([{ verdict: 'approve', body: 'looks good' }])
  })

  it('getPR throws for an unseeded PR (no silent fake data)', async () => {
    const gh = createSimGitHub(db)
    await expect(gh.getPR('razorpay/pg-router', 999)).rejects.toThrow()
  })
})

describe('sim Slack adapter', () => {
  it('postMessage then fetchThread returns the posted message', async () => {
    const slack = createSimSlack(db)
    const { ts } = await slack.postMessage({ channel: '#payments-eng', text: 'draft ready', threadTs: '100.1' })
    const thread = await slack.fetchThread('#payments-eng', '100.1')
    expect(thread).toHaveLength(1)
    expect(thread[0].text).toBe('draft ready')
    expect(ts).toBe('100.1')
  })
})

describe('fixture LLM adapter', () => {
  it('draftTicket returns a schema-valid, deterministic output for any input (default fixture)', async () => {
    const llm = createFixtureLLM()
    const out = await llm.draftTicket({ thread: [], teams: [{ key: 'PAY', name: 'Payments' }] })
    expect(out.teamKey).toBe('PAY')
    expect(out.needsClarification).toBe(false)
  })

  it('decomposeDiff returns the monster-PR default unit set', async () => {
    const llm = createFixtureLLM()
    const out = await llm.decomposeDiff({
      pr: {
        repo: 'razorpay/pg-router',
        number: 87,
        title: 'x',
        body: '',
        headBranch: 'PAY-87-rotate-tokens',
        baseBranch: 'main',
        authorType: 'agent',
        authorId: 'claude-payments',
        additions: 40,
        deletions: 2,
        files: [],
        url: '',
        state: 'open',
      },
      rest: [{ path: 'internal/auth/token_validator.go', additions: 40, deletions: 2 }],
    })
    expect(out.units[0].risk).toBe('high')
  })
})
