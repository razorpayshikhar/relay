/**
 * Minimal authenticated Slack Web API client — the Slack twin of
 * `github/rest.ts`. No `@slack/web-api` SDK: plain `fetch` against
 * `https://slack.com/api/*` is a dozen lines here, and the SDK's value (retry
 * policies, pagination helpers, typed responses) is either replicated below or
 * unused by Relay's five-method port.
 *
 * Two Slack-specific hazards this file exists to contain:
 *
 * 1. **Slack answers HTTP 200 for logical failures.** Every response carries an
 *    `{ ok: boolean, error?: string }` envelope, and `ok: false` arrives with a
 *    200. Nothing here ever treats a 200 as success without reading `ok`, and
 *    every failure surfaces Slack's own error string (`channel_not_found`,
 *    `missing_scope`, `not_in_channel`, …) rather than a generic message —
 *    those strings are the whole diagnosis.
 * 2. **Rate limits are per-method and instructive.** A limit shows up either as
 *    HTTP 429 or as `ok:false, error:"ratelimited"`, both with a `Retry-After`
 *    header in seconds. We honour that header instead of guessing.
 *
 * Credentials are read from the environment only. Nothing here reads a file, a
 * keychain or a secret store, and no token value is ever logged.
 */

export type SlackFetcher = typeof fetch

const API = process.env.SLACK_API_URL ?? 'https://slack.com/api'

export const SLACK_SETUP_DOC = 'docs/SLACK_SETUP.md'

/** A failed Slack call. `slackError` is Slack's own machine-readable string. */
export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly slackError: string,
    readonly status = 200,
    readonly detail?: string,
  ) {
    super(`Slack ${method} failed: ${slackError}${detail ? ` (${detail})` : ''}`)
    this.name = 'SlackApiError'
  }
}

/** Thrown at construction time when a required credential is absent, so real
 * mode fails at boot with an actionable message instead of mid-pipeline. */
export class SlackConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SlackConfigError'
  }
}

function missing(envVar: string, what: string, how: string): never {
  throw new SlackConfigError(
    `${envVar} is not set — ${what}. ${how} Then put it in .env (never in code). ` +
      `See ${SLACK_SETUP_DOC}, or set SLACK_MODE=sim to run the credential-free demo path.`,
  )
}

/** Bot token (`xoxb-…`) for every Web API call. Env only. */
export function slackBotToken(env: NodeJS.ProcessEnv = process.env): string {
  const t = env.SLACK_BOT_TOKEN?.trim()
  if (!t) {
    missing(
      'SLACK_BOT_TOKEN',
      'Relay cannot call the Slack Web API in SLACK_MODE=real',
      'Get it from api.slack.com → your app → OAuth & Permissions → Bot User OAuth Token (starts `xoxb-`).',
    )
  }
  return t
}

/** App-level token (`xapp-…`) for Socket Mode's `apps.connections.open`. Env only. */
export function slackAppToken(env: NodeJS.ProcessEnv = process.env): string {
  const t = env.SLACK_APP_TOKEN?.trim()
  if (!t) {
    missing(
      'SLACK_APP_TOKEN',
      'Relay cannot open a Socket Mode connection (this is the inbound half — reactions, messages, mentions)',
      'Get it from api.slack.com → your app → Basic Information → App-Level Tokens → generate one with the `connections:write` scope (starts `xapp-`).',
    )
  }
  return t
}

export interface SlackEnvelope {
  ok: boolean
  error?: string
  warning?: string
  needed?: string
  provided?: string
  response_metadata?: { next_cursor?: string; messages?: string[] }
}

export interface SlackWebOptions {
  fetchImpl?: SlackFetcher
  /** Resolved lazily so a sim-mode process never reads the env var at all. */
  token?: () => string
  /** Retries on a rate limit before giving up. Default 2. */
  maxRetries?: number
  /** Test seam — real sleeping makes rate-limit tests slow. */
  sleep?: (ms: number) => Promise<void>
  logger?: { info?: (o: unknown, m?: string) => void; error?: (o: unknown, m?: string) => void }
}

export interface SlackWeb {
  /** POSTs `method` and returns the parsed envelope, having already verified `ok`. */
  call<T extends SlackEnvelope>(method: string, params?: Record<string, unknown>): Promise<T>
  /** Follows `response_metadata.next_cursor`, concatenating `listKey`. */
  paginate<T>(method: string, params: Record<string, unknown>, listKey: string, maxPages?: number): Promise<T[]>
}

/** Slack's form encoding: scalars as-is, objects/arrays as JSON strings
 * (`blocks` is the one that matters), `undefined`/`null` omitted entirely. */
function formBody(params: Record<string, unknown>): string {
  const form = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue
    form.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v))
  }
  return form.toString()
}

function retryAfterMs(res: { headers: { get(name: string): string | null } }, fallbackMs: number): number {
  const raw = res.headers.get('retry-after')
  const secs = raw === null ? NaN : Number(raw)
  return Number.isFinite(secs) && secs >= 0 ? secs * 1000 : fallbackMs
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export function createSlackWeb(opts: SlackWebOptions = {}): SlackWeb {
  const f = opts.fetchImpl ?? fetch
  const getToken = opts.token ?? (() => slackBotToken())
  const maxRetries = opts.maxRetries ?? 2
  const sleep = opts.sleep ?? defaultSleep

  async function call<T extends SlackEnvelope>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const res = await f(`${API}/${method}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${getToken()}`,
          'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
          'user-agent': 'relay-adapter',
        },
        body: formBody(params),
      })
      const text = await res.text()

      // HTTP 429 — Slack's per-method rate limit. Retry-After is authoritative.
      if (res.status === 429) {
        if (attempt < maxRetries) {
          const waitMs = retryAfterMs(res, 1000)
          opts.logger?.info?.({ method, attempt, waitMs }, 'slack(real): rate limited (429), honouring Retry-After')
          await sleep(waitMs)
          continue
        }
        throw new SlackApiError(method, 'ratelimited', 429, `gave up after ${maxRetries + 1} attempts`)
      }

      let body: T
      try {
        body = JSON.parse(text) as T
      } catch {
        // A non-JSON body only happens for transport/edge failures (5xx HTML,
        // proxy interception). Report the status, not a JSON parse error.
        throw new SlackApiError(method, `http_${res.status}`, res.status, text.slice(0, 200))
      }

      // NEVER trust the 200: the envelope is the real result.
      if (body.ok === false) {
        if (body.error === 'ratelimited' && attempt < maxRetries) {
          const waitMs = retryAfterMs(res, 1000)
          opts.logger?.info?.({ method, attempt, waitMs }, 'slack(real): rate limited (ok:false), honouring Retry-After')
          await sleep(waitMs)
          continue
        }
        const scopeHint =
          body.error === 'missing_scope' && body.needed
            ? `needs scope ${body.needed}, has ${body.provided ?? 'none'} — add it and reinstall the app`
            : undefined
        throw new SlackApiError(method, body.error ?? 'unknown_error', res.status, scopeHint)
      }
      if (body.warning) opts.logger?.info?.({ method, warning: body.warning }, 'slack(real): api warning')
      return body
    }
  }

  async function paginate<T>(
    method: string,
    params: Record<string, unknown>,
    listKey: string,
    maxPages = 10,
  ): Promise<T[]> {
    const out: T[] = []
    let cursor: string | undefined
    for (let page = 0; page < maxPages; page++) {
      const body = await call<SlackEnvelope & Record<string, unknown>>(method, { ...params, limit: 200, cursor })
      const chunk = body[listKey]
      if (Array.isArray(chunk)) out.push(...(chunk as T[]))
      cursor = body.response_metadata?.next_cursor || undefined
      if (!cursor) break
    }
    return out
  }

  return { call, paginate }
}

/** `auth.test` — the one call that needs no scopes, so it isolates "is this
 * token valid at all?" from "does it have permission for X?". */
export interface SlackAuth {
  ok: true
  url: string
  team: string
  team_id: string
  user: string
  user_id: string
  bot_id?: string
}

export function authTest(web: SlackWeb): Promise<SlackAuth> {
  return web.call<SlackAuth & SlackEnvelope>('auth.test') as Promise<SlackAuth>
}
