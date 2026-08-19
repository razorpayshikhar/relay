import { createHmac, timingSafeEqual } from 'node:crypto'

/** GitHub `X-Hub-Signature-256`: sha256 HMAC over the raw body, hex-encoded, `sha256=` prefixed. */
export function verifyGithubSignature(secret: string, rawBody: string, header: string | undefined): boolean {
  if (!header) return false
  const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex')
  return safeCompare(expected, header)
}

/** Slack signing v2: `v0:{timestamp}:{body}` HMAC-SHA256, hex, `v0=` prefixed. */
export function verifySlackSignature(
  secret: string,
  rawBody: string,
  timestamp: string | undefined,
  header: string | undefined,
): boolean {
  if (!header || !timestamp) return false
  const base = `v0:${timestamp}:${rawBody}`
  const expected = 'v0=' + createHmac('sha256', secret).update(base).digest('hex')
  return safeCompare(expected, header)
}

function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

/** Signs a payload for the replay CLI / demo panel forwarder — same code path
 * the real webhook verifier expects, so sim and real share one path. */
export function signGithubPayload(secret: string, rawBody: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex')
}

export function signSlackPayload(secret: string, rawBody: string, timestamp: string): string {
  return 'v0=' + createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`).digest('hex')
}
