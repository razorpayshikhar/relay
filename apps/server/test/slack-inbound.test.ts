import { describe, expect, it, beforeEach } from 'vitest'
import { sql } from 'drizzle-orm'
import { testDb, resetDb } from '@relay/db'
import { buildApp } from '../src/app'
import { loadConfig } from '../src/config'
import { createAdapters } from '../src/adapters-factory'
import { signSlackPayload, slackTimestampFresh, SLACK_REPLAY_WINDOW_S } from '../src/webhook-sig'
import { slackEventInput } from '../src/slack-events'
import { ingestEnvelope } from '../src/ingest/slack-socket'
import '@relay/core'

const TEST_URL = process.env.DATABASE_URL_TEST ?? 'postgres://relay:relay@localhost:5433/relay_test'
const db = testDb()
const config = loadConfig({ DATABASE_URL: TEST_URL, SLACK_BOT_USER_ID: 'U0BR2KR0P8V' })
const adapters = createAdapters(db, config)
const app = buildApp(config, { db, adapters, config })

beforeEach(async () => {
  await resetDb(db)
})

/** Signs like Slack (and like the replay CLI / demo panel) do. */
function slackHeaders(raw: string, opts: { tsSeconds?: number } = {}) {
  const ts = String(opts.tsSeconds ?? Math.floor(Date.now() / 1000))
  return {
    'content-type': 'application/json',
    'x-slack-request-timestamp': ts,
    'x-slack-signature': signSlackPayload(config.secrets.slackSigning, raw, ts),
  }
}

const REACTION = {
  event_id: 'Ev0001',
  event: { type: 'reaction_added', user: 'U9', reaction: 'ticket', item: { type: 'message', channel: 'C0BQXKC7GHM', ts: '1700.1' } },
}

/**
 * `slack-events.ts` is the single translator both inbound transports use —
 * Socket Mode (the default) and the signed HTTP Events API route (the tunnel
 * alternative). Testing it directly is testing both.
 */
describe('slackEventInput — one translator, both transports', () => {
  it('turns a 🎫 reaction into the event the F2 draft pipeline listens for', () => {
    const input = slackEventInput(REACTION)
    expect(input).toMatchObject({
      source: 'slack',
      type: 'slack.reaction_added',
      actorType: 'human',
      actorId: 'U9',
      dedupeKey: 'slack:Ev0001',
      payload: { channel: 'C0BQXKC7GHM', ts: '1700.1', reaction: 'ticket', userId: 'U9' },
    })
  })

  it('translates app_mention', () => {
    const input = slackEventInput({
      event_id: 'Ev2',
      event: { type: 'app_mention', user: 'U9', channel: 'C1', ts: '2.1', thread_ts: '2.0', text: '<@U0BR2KR0P8V> status?' },
    })
    expect(input?.type).toBe('slack.app_mention')
    expect(input?.payload).toMatchObject({ channel: 'C1', threadTs: '2.0', text: '<@U0BR2KR0P8V> status?' })
  })

  it('translates a channel message', () => {
    const input = slackEventInput({ event_id: 'Ev3', event: { type: 'message', user: 'U9', channel: 'C1', ts: '3.1', text: 'retries drop' } })
    expect(input?.type).toBe('slack.message')
    expect(input?.payload).toMatchObject({ text: 'retries drop' })
  })

  it('drops Relay\'s own posts — ingesting them would be a feedback loop', () => {
    // Relay posts drafts into threads; if a bot echo came back as a new
    // slack.message the loop would be silent and unbounded.
    expect(slackEventInput({ event: { type: 'message', bot_id: 'B1', channel: 'C1', ts: '4.1', text: 'draft ready' } })).toBeNull()
    expect(
      slackEventInput(
        { event: { type: 'message', user: 'U0BR2KR0P8V', channel: 'C1', ts: '4.2', text: 'draft ready' } },
        { botUserId: 'U0BR2KR0P8V' },
      ),
    ).toBeNull()
  })

  it('drops joins and edits (no reducer, pure noise)', () => {
    for (const subtype of ['channel_join', 'message_changed', 'message_deleted']) {
      expect(slackEventInput({ event: { type: 'message', subtype, user: 'U9', channel: 'C1', ts: '5.1', text: 'x' } })).toBeNull()
    }
    expect(slackEventInput({ event: { type: 'message', subtype: 'thread_broadcast', user: 'U9', channel: 'C1', ts: '5.2', text: 'x' } })?.type).toBe(
      'slack.message',
    )
  })

  it('returns null for anything Relay has no use for, rather than inventing an event', () => {
    expect(slackEventInput({ event: { type: 'channel_created' } })).toBeNull()
    expect(slackEventInput({ event: { type: 'reaction_removed', user: 'U9' } })).toBeNull()
  })

  it('derives the same dedupe key from Slack\'s event_id for both transports', () => {
    // Socket Mode and a tunnelled webhook deliver the same event_id, so running
    // both at once processes each event once, not twice.
    const viaSocket = slackEventInput(REACTION, { via: 'live' })
    const viaHttp = slackEventInput(REACTION, { dedupeKey: 'slack:Ev0001' })
    expect(viaSocket?.dedupeKey).toBe(viaHttp?.dedupeKey)
  })
})

describe('POST /webhooks/slack — the HTTP Events API alternative', () => {
  it('answers the url_verification challenge verbatim', async () => {
    const raw = JSON.stringify({ type: 'url_verification', challenge: 'abc123xyz' })
    const res = await app.inject({ method: 'POST', url: '/webhooks/slack', headers: slackHeaders(raw), payload: raw })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ challenge: 'abc123xyz' })
  })

  it('accepts a correctly signed, fresh event and appends it', async () => {
    const raw = JSON.stringify(REACTION)
    const res = await app.inject({ method: 'POST', url: '/webhooks/slack', headers: slackHeaders(raw), payload: raw })
    expect(res.statusCode).toBe(200)
    expect(res.json().seq).toBeGreaterThan(0)
    const rows = await db.execute(sql`select type, dedupe_key from events where type = 'slack.reaction_added'`)
    expect(rows.rows[0]).toMatchObject({ type: 'slack.reaction_added', dedupe_key: 'slack:Ev0001' })
  })

  it('rejects a tampered body', async () => {
    const raw = JSON.stringify(REACTION)
    const headers = slackHeaders(raw)
    const res = await app.inject({ method: 'POST', url: '/webhooks/slack', headers, payload: raw.replace('U9', 'U8') })
    expect(res.statusCode).toBe(401)
    expect(res.json().error).toBe('invalid signature')
  })

  it('rejects a stale-but-validly-signed delivery (replay window)', async () => {
    // The whole point: an HMAC stays valid forever, so a captured request could
    // otherwise be replayed at will. This one is signed correctly.
    const raw = JSON.stringify(REACTION)
    const old = Math.floor(Date.now() / 1000) - (SLACK_REPLAY_WINDOW_S + 60)
    const headers = slackHeaders(raw, { tsSeconds: old })
    const res = await app.inject({ method: 'POST', url: '/webhooks/slack', headers, payload: raw })
    expect(res.statusCode).toBe(401)
    expect(res.json().error).toMatch(/replay window/)
    const rows = await db.execute(sql`select 1 from events where dedupe_key = 'slack:Ev0001'`)
    expect(rows.rows).toHaveLength(0)
  })

  it('200s with skipped:true for an event Relay ignores', async () => {
    const raw = JSON.stringify({ event_id: 'Ev9', event: { type: 'channel_created' } })
    const res = await app.inject({ method: 'POST', url: '/webhooks/slack', headers: slackHeaders(raw), payload: raw })
    expect(res.json()).toEqual({ ok: true, skipped: true })
  })

  it('is idempotent on redelivery (same event_id)', async () => {
    const raw = JSON.stringify(REACTION)
    const first = await app.inject({ method: 'POST', url: '/webhooks/slack', headers: slackHeaders(raw), payload: raw })
    const second = await app.inject({ method: 'POST', url: '/webhooks/slack', headers: slackHeaders(raw), payload: raw })
    expect(second.json().seq).toBe(first.json().seq)
    const rows = await db.execute(sql`select 1 from events where dedupe_key = 'slack:Ev0001'`)
    expect(rows.rows).toHaveLength(1)
  })
})

describe('slackTimestampFresh', () => {
  const now = 1_800_000_000_000
  it('accepts a timestamp inside the window', () => {
    expect(slackTimestampFresh(String(now / 1000 - 10), { nowMs: now })).toBe(true)
  })
  it('rejects one older than the window', () => {
    expect(slackTimestampFresh(String(now / 1000 - (SLACK_REPLAY_WINDOW_S + 1)), { nowMs: now })).toBe(false)
  })
  it('rejects a future-dated timestamp just as firmly', () => {
    expect(slackTimestampFresh(String(now / 1000 + (SLACK_REPLAY_WINDOW_S + 1)), { nowMs: now })).toBe(false)
  })
  it('rejects a missing or non-numeric timestamp', () => {
    expect(slackTimestampFresh(undefined)).toBe(false)
    expect(slackTimestampFresh('not-a-number')).toBe(false)
  })
})

describe('socket mode ingester — envelope → appendEvent', () => {
  it('appends the same event the HTTP route would, from an events_api envelope', async () => {
    const res = await ingestEnvelope({ db, config }, { type: 'events_api', envelope_id: 'env-1', payload: REACTION })
    expect(res).toMatchObject({ type: 'slack.reaction_added', duplicate: false })
    const rows = await db.execute(sql`select type, dedupe_key, actor_id, payload from events`)
    expect(rows.rows).toHaveLength(1)
    expect(rows.rows[0]).toMatchObject({ type: 'slack.reaction_added', dedupe_key: 'slack:Ev0001', actor_id: 'U9' })
  })

  it('is idempotent across a redelivery / reconnect', async () => {
    const a = await ingestEnvelope({ db, config }, { type: 'events_api', envelope_id: 'env-1', payload: REACTION })
    const b = await ingestEnvelope({ db, config }, { type: 'events_api', envelope_id: 'env-2', payload: REACTION })
    expect(b?.seq).toBe(a?.seq)
    expect(b?.duplicate).toBe(true)
    const rows = await db.execute(sql`select 1 from events`)
    expect(rows.rows).toHaveLength(1)
  })

  it('ignores protocol envelopes and payload-less ones', async () => {
    expect(await ingestEnvelope({ db, config }, { type: 'hello' })).toBeNull()
    expect(await ingestEnvelope({ db, config }, { type: 'disconnect', reason: 'warning' })).toBeNull()
    expect(await ingestEnvelope({ db, config }, { type: 'events_api', envelope_id: 'e' })).toBeNull()
    expect((await db.execute(sql`select 1 from events`)).rows).toHaveLength(0)
  })

  it('drops Relay\'s own bot message so a socket reconnect can\'t loop', async () => {
    const out = await ingestEnvelope(
      { db, config },
      {
        type: 'events_api',
        envelope_id: 'env-3',
        payload: { event_id: 'Ev7', event: { type: 'message', user: 'U0BR2KR0P8V', channel: 'C1', ts: '7.1', text: 'Draft ticket ready' } },
      },
    )
    expect(out).toBeNull()
    expect((await db.execute(sql`select 1 from events`)).rows).toHaveLength(0)
  })
})
