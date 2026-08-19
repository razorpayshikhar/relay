import { describe, expect, it } from 'vitest'
import { verifyGithubSignature, verifySlackSignature, signGithubPayload, signSlackPayload } from '../src/webhook-sig'

describe('webhook signature verification', () => {
  it('accepts a correctly signed GitHub payload and rejects tampering', () => {
    const secret = 'dev-github-secret'
    const body = JSON.stringify({ action: 'opened' })
    const sig = signGithubPayload(secret, body)
    expect(verifyGithubSignature(secret, body, sig)).toBe(true)
    expect(verifyGithubSignature(secret, body + 'x', sig)).toBe(false)
    expect(verifyGithubSignature(secret, body, undefined)).toBe(false)
  })

  it('accepts a correctly signed Slack payload and rejects tampering', () => {
    const secret = 'dev-slack-secret'
    const body = JSON.stringify({ type: 'event_callback' })
    const ts = '1700000000'
    const sig = signSlackPayload(secret, body, ts)
    expect(verifySlackSignature(secret, body, ts, sig)).toBe(true)
    expect(verifySlackSignature(secret, body, ts, 'v0=deadbeef')).toBe(false)
    expect(verifySlackSignature(secret, body, undefined, sig)).toBe(false)
  })
})
