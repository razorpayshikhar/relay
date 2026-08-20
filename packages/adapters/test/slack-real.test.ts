import { describe, expect, it } from 'vitest'
import { createRealSlack } from '../src/slack/real'
import { createSlackWeb, slackBotToken, slackAppToken, SlackApiError, SlackConfigError, authTest } from '../src/slack/web'

/**
 * The Slack HTTP boundary is the only thing mocked — same approach as
 * `github-real.test.ts`. Routes are keyed by API method name; each entry can set
 * an HTTP status, a body (the `{ok:…}` envelope) and headers, which is how the
 * rate-limit path gets a `Retry-After`.
 */
interface Route {
  status?: number
  body?: unknown
  headers?: Record<string, string>
}

function fakeSlack(routes: Record<string, Route | Route[]>) {
  const calls: { method: string; params: Record<string, string> }[] = []
  const cursors = new Map<string, number>()
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).replace('https://slack.com/api/', '')
    const params = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')))
    calls.push({ method, params })
    const entry = routes[method]
    if (!entry) return new Response(JSON.stringify({ ok: false, error: 'unknown_method' }), { status: 200 })
    // An array of routes replies differently on each successive call, which is
    // how "rate limited, then fine" and cursor pagination are expressed.
    const route = Array.isArray(entry) ? (entry[Math.min(cursors.get(method) ?? 0, entry.length - 1)] as Route) : entry
    if (Array.isArray(entry)) cursors.set(method, (cursors.get(method) ?? 0) + 1)
    return new Response(route.body === undefined ? '{}' : JSON.stringify(route.body), {
      status: route.status ?? 200,
      headers: { 'content-type': 'application/json', ...route.headers },
    })
  }) as unknown as typeof fetch
  return { impl, calls }
}

const CHANNEL = 'C0BQXKC7GHM'
const token = () => 'xoxb-test-token'
/** Never actually wait in a rate-limit test. */
const noSleep = async () => {}
const web = (routes: Record<string, Route | Route[]>) => {
  const { impl, calls } = fakeSlack(routes)
  return { api: createSlackWeb({ fetchImpl: impl, token, sleep: noSleep }), calls }
}

describe('slack web client', () => {
  it('sends a bearer token and form-encoded params', async () => {
    const { api, calls } = web({ 'chat.postMessage': { body: { ok: true, ts: '1.1' } } })
    await api.call('chat.postMessage', { channel: CHANNEL, text: 'hi', thread_ts: undefined })
    expect(calls[0]!.method).toBe('chat.postMessage')
    expect(calls[0]!.params).toEqual({ channel: CHANNEL, text: 'hi' }) // undefined omitted, not sent as "undefined"
  })

  it('JSON-encodes object params (blocks) inside the form body', async () => {
    const { api, calls } = web({ 'chat.postMessage': { body: { ok: true, ts: '1.1' } } })
    await api.call('chat.postMessage', { channel: CHANNEL, text: 'hi', blocks: [{ type: 'section' }] })
    expect(calls[0]!.params.blocks).toBe('[{"type":"section"}]')
  })

  it('treats ok:false on an HTTP 200 as a failure and surfaces Slack\'s error string', async () => {
    const { api } = web({ 'chat.postMessage': { status: 200, body: { ok: false, error: 'channel_not_found' } } })
    const err = await api.call('chat.postMessage', { channel: 'nope' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(SlackApiError)
    expect((err as SlackApiError).slackError).toBe('channel_not_found')
    expect((err as SlackApiError).status).toBe(200)
    expect((err as SlackApiError).message).toContain('channel_not_found')
  })

  it('explains a missing_scope failure with the scope Slack says it needs', async () => {
    const { api } = web({
      'conversations.history': {
        body: { ok: false, error: 'missing_scope', needed: 'groups:history', provided: 'chat:write' },
      },
    })
    const err = (await api.call('conversations.history', {}).catch((e: unknown) => e)) as SlackApiError
    expect(err.slackError).toBe('missing_scope')
    expect(err.message).toContain('groups:history')
    expect(err.message).toContain('reinstall')
  })

  it('honours Retry-After on an HTTP 429 and retries', async () => {
    const waits: number[] = []
    const { impl, calls } = fakeSlack({
      'chat.postMessage': [
        { status: 429, body: { ok: false, error: 'ratelimited' }, headers: { 'retry-after': '3' } },
        { status: 200, body: { ok: true, ts: '9.9' } },
      ],
    })
    const api = createSlackWeb({ fetchImpl: impl, token, sleep: async (ms) => void waits.push(ms) })
    const res = await api.call<{ ok: true; ts: string }>('chat.postMessage', { channel: CHANNEL, text: 'x' })
    expect(res.ts).toBe('9.9')
    expect(waits).toEqual([3000]) // the header, in ms — not a guess
    expect(calls).toHaveLength(2)
  })

  it('honours Retry-After on an ok:false ratelimited envelope (HTTP 200)', async () => {
    const waits: number[] = []
    const { impl } = fakeSlack({
      'reactions.add': [
        { status: 200, body: { ok: false, error: 'ratelimited' }, headers: { 'retry-after': '2' } },
        { status: 200, body: { ok: true } },
      ],
    })
    const api = createSlackWeb({ fetchImpl: impl, token, sleep: async (ms) => void waits.push(ms) })
    await api.call('reactions.add', { channel: CHANNEL, timestamp: '1.1', name: 'ticket' })
    expect(waits).toEqual([2000])
  })

  it('gives up with a ratelimited error once retries are exhausted', async () => {
    const { impl, calls } = fakeSlack({
      'chat.postMessage': { status: 429, body: { ok: false, error: 'ratelimited' }, headers: { 'retry-after': '1' } },
    })
    const api = createSlackWeb({ fetchImpl: impl, token, sleep: noSleep, maxRetries: 1 })
    const err = (await api.call('chat.postMessage', {}).catch((e: unknown) => e)) as SlackApiError
    expect(err.slackError).toBe('ratelimited')
    expect(calls).toHaveLength(2) // initial + 1 retry
  })

  it('falls back to a default wait when Retry-After is missing or junk', async () => {
    const waits: number[] = []
    const { impl } = fakeSlack({
      'chat.postMessage': [
        { status: 429, body: { ok: false, error: 'ratelimited' }, headers: { 'retry-after': 'soon' } },
        { status: 200, body: { ok: true, ts: '1' } },
      ],
    })
    const api = createSlackWeb({ fetchImpl: impl, token, sleep: async (ms) => void waits.push(ms) })
    await api.call('chat.postMessage', {})
    expect(waits).toEqual([1000])
  })

  it('reports a non-JSON body as an http_<status> failure, not a parse crash', async () => {
    const impl = (async () => new Response('<html>502 Bad Gateway</html>', { status: 502 })) as unknown as typeof fetch
    const api = createSlackWeb({ fetchImpl: impl, token, sleep: noSleep })
    const err = (await api.call('auth.test').catch((e: unknown) => e)) as SlackApiError
    expect(err.slackError).toBe('http_502')
    expect(err.status).toBe(502)
  })

  it('paginates on response_metadata.next_cursor', async () => {
    const { impl, calls } = fakeSlack({
      'conversations.list': [
        { body: { ok: true, channels: [{ id: 'C1', name: 'a' }], response_metadata: { next_cursor: 'page2' } } },
        { body: { ok: true, channels: [{ id: 'C2', name: 'b' }], response_metadata: { next_cursor: '' } } },
      ],
    })
    const api = createSlackWeb({ fetchImpl: impl, token, sleep: noSleep })
    const out = await api.paginate<{ id: string }>('conversations.list', {}, 'channels')
    expect(out.map((c) => c.id)).toEqual(['C1', 'C2'])
    expect(calls[1]!.params.cursor).toBe('page2')
  })

  it('auth.test returns the workspace identity', async () => {
    const { api } = web({ 'auth.test': { body: { ok: true, team: 'Razorpay', team_id: 'T1', user: 'relay', user_id: 'U1' } } })
    expect((await authTest(api)).user_id).toBe('U1')
  })
})

describe('slack credential resolution (env only)', () => {
  it('refuses to run without SLACK_BOT_TOKEN and says exactly what to do', () => {
    const err = (() => {
      try {
        slackBotToken({} as NodeJS.ProcessEnv)
      } catch (e) {
        return e
      }
    })()
    expect(err).toBeInstanceOf(SlackConfigError)
    expect((err as Error).message).toContain('SLACK_BOT_TOKEN')
    expect((err as Error).message).toContain('docs/SLACK_SETUP.md')
    expect((err as Error).message).toContain('SLACK_MODE=sim')
  })

  it('refuses to open Socket Mode without SLACK_APP_TOKEN', () => {
    expect(() => slackAppToken({} as NodeJS.ProcessEnv)).toThrow(/SLACK_APP_TOKEN/)
    expect(() => slackAppToken({} as NodeJS.ProcessEnv)).toThrow(/connections:write/)
  })

  it('reads the token from the env map it is given, and trims it', () => {
    expect(slackBotToken({ SLACK_BOT_TOKEN: '  xoxb-abc  ' } as NodeJS.ProcessEnv)).toBe('xoxb-abc')
  })

  it('createRealSlack throws at construction when no token exists anywhere', () => {
    const saved = process.env.SLACK_BOT_TOKEN
    delete process.env.SLACK_BOT_TOKEN
    try {
      expect(() => createRealSlack()).toThrow(SlackConfigError)
    } finally {
      if (saved !== undefined) process.env.SLACK_BOT_TOKEN = saved
    }
  })
})

describe('createRealSlack', () => {
  const realSlack = (routes: Record<string, Route | Route[]>) => {
    const { api, calls } = web(routes)
    return { slack: createRealSlack({ web: api, defaultChannel: CHANNEL }), calls }
  }

  it('posts a top-level message', async () => {
    const { slack, calls } = realSlack({ 'chat.postMessage': { body: { ok: true, ts: '1700.1' } } })
    const res = await slack.postMessage({ channel: CHANNEL, text: 'hello' })
    expect(res.ts).toBe('1700.1')
    expect(calls[0]!.params).toEqual({ channel: CHANNEL, text: 'hello' })
  })

  it('posts a threaded reply via thread_ts', async () => {
    const { slack, calls } = realSlack({ 'chat.postMessage': { body: { ok: true, ts: '1700.2' } } })
    await slack.postMessage({ channel: CHANNEL, text: 'draft ready', threadTs: '1700.1' })
    expect(calls[0]!.params.thread_ts).toBe('1700.1')
  })

  it('surfaces Slack\'s error when a post fails', async () => {
    const { slack } = realSlack({ 'chat.postMessage': { body: { ok: false, error: 'not_in_channel' } } })
    await expect(slack.postMessage({ channel: CHANNEL, text: 'x' })).rejects.toThrow(/not_in_channel/)
  })

  it('reads a thread back through conversations.replies', async () => {
    const { slack, calls } = realSlack({
      'conversations.replies': {
        body: {
          ok: true,
          messages: [
            { ts: '1700.1', user: 'U9', text: 'webhook retries drop after 3 attempts' },
            { ts: '1700.2', thread_ts: '1700.1', bot_id: 'B1', text: 'draft ready' },
          ],
        },
      },
    })
    const thread = await slack.fetchThread(CHANNEL, '1700.1')
    expect(calls[0]!.params).toMatchObject({ channel: CHANNEL, ts: '1700.1' })
    expect(thread).toHaveLength(2)
    expect(thread[0]!.userId).toBe('U9')
    // A bot post has no `user` — provenance falls back to the bot id, not ''.
    expect(thread[1]!.userId).toBe('B1')
    expect(thread[1]!.threadTs).toBe('1700.1')
  })

  it('adds a reaction, stripping colons from the emoji name', async () => {
    const { slack, calls } = realSlack({ 'reactions.add': { body: { ok: true } } })
    await slack.addReaction({ channel: CHANNEL, ts: '1700.1', name: ':ticket:' })
    expect(calls[0]!.params).toEqual({ channel: CHANNEL, timestamp: '1700.1', name: 'ticket' })
  })

  it('treats already_reacted as success so a claim-first retry is safe', async () => {
    const { slack } = realSlack({ 'reactions.add': { body: { ok: false, error: 'already_reacted' } } })
    await expect(slack.addReaction({ channel: CHANNEL, ts: '1700.1', name: 'ticket' })).resolves.toBeUndefined()
  })

  it('still throws for a real reaction failure', async () => {
    const { slack } = realSlack({ 'reactions.add': { body: { ok: false, error: 'message_not_found' } } })
    await expect(slack.addReaction({ channel: CHANNEL, ts: '1.1', name: 'ticket' })).rejects.toThrow(/message_not_found/)
  })

  it('resolves a channel id through conversations.info', async () => {
    const { slack, calls } = realSlack({
      'conversations.info': { body: { ok: true, channel: { id: CHANNEL, name: 'relay-hack', is_private: true, is_member: true } } },
    })
    const ch = await slack.resolveChannel(CHANNEL)
    expect(ch).toEqual({ id: CHANNEL, name: 'relay-hack', isPrivate: true, isMember: true })
    expect(calls[0]!.method).toBe('conversations.info')
  })

  it('resolves a #name through conversations.list, asking for private channels too', async () => {
    const { slack, calls } = realSlack({
      'conversations.list': {
        body: {
          ok: true,
          channels: [
            { id: 'C111111', name: 'random', is_private: false, is_member: false },
            { id: CHANNEL, name: 'relay-hack', is_private: true, is_member: true },
          ],
        },
      },
    })
    const ch = await slack.resolveChannel('#relay-hack')
    expect(ch.id).toBe(CHANNEL)
    expect(ch.isPrivate).toBe(true)
    // Without private_channel in `types`, a private demo channel is invisible.
    expect(calls[0]!.params.types).toContain('private_channel')
  })

  it('memoises a name lookup instead of re-listing every post', async () => {
    const { slack, calls } = realSlack({
      'conversations.list': { body: { ok: true, channels: [{ id: CHANNEL, name: 'relay-hack' }] } },
      'chat.postMessage': { body: { ok: true, ts: '1' } },
    })
    await slack.postMessage({ channel: '#relay-hack', text: 'a' })
    await slack.postMessage({ channel: '#relay-hack', text: 'b' })
    expect(calls.filter((c) => c.method === 'conversations.list')).toHaveLength(1)
    // Names are normalised to ids before they ever reach chat.postMessage.
    expect(calls.filter((c) => c.method === 'chat.postMessage').every((c) => c.params.channel === CHANNEL)).toBe(true)
  })

  it('never round-trips to resolve an id that is already an id', async () => {
    const { slack, calls } = realSlack({ 'chat.postMessage': { body: { ok: true, ts: '1' } } })
    await slack.postMessage({ channel: CHANNEL, text: 'a' })
    expect(calls.map((c) => c.method)).toEqual(['chat.postMessage'])
  })

  it('explains an unresolvable name rather than posting into the void', async () => {
    const { slack } = realSlack({ 'conversations.list': { body: { ok: true, channels: [] } } })
    await expect(slack.resolveChannel('#nope')).rejects.toThrow(/no channel named "nope"/)
  })

  it('falls back to the default channel when a caller passes none', async () => {
    const { slack, calls } = realSlack({ 'chat.postMessage': { body: { ok: true, ts: '1' } } })
    await slack.postMessage({ channel: '', text: 'digest' })
    expect(calls[0]!.params.channel).toBe(CHANNEL)
  })

  it('looks up a user', async () => {
    const { slack, calls } = realSlack({
      'users.info': {
        body: { ok: true, user: { id: 'U9', name: 'ridham', real_name: 'Ridham', is_bot: false, tz: 'Asia/Kolkata', profile: { display_name: 'ridham.p' } } },
      },
    })
    const u = await slack.lookupUser('U9')
    expect(u).toEqual({ id: 'U9', name: 'ridham', displayName: 'ridham.p', isBot: false, tz: 'Asia/Kolkata' })
    expect(calls[0]!.params.user).toBe('U9')
  })

  it('surfaces user_not_found', async () => {
    const { slack } = realSlack({ 'users.info': { body: { ok: false, error: 'user_not_found' } } })
    await expect(slack.lookupUser('U0')).rejects.toThrow(/user_not_found/)
  })

  it('has the same method surface as the sim adapter', async () => {
    const { createSimSlack } = await import('../src/slack/sim')
    const sim = createSimSlack({} as never)
    const { slack } = realSlack({})
    expect(Object.keys(slack).sort()).toEqual(Object.keys(sim).sort())
  })
})
