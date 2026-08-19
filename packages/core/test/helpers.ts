import pg from 'pg'

const { Client } = pg

const TEST_URL =
  process.env.DATABASE_URL_TEST ?? 'postgres://relay:relay@localhost:5433/relay_test'

/** Dedicated LISTEN client (never a pool checkout — pool connections silently
 * drop notifications). `ready` resolves once LISTEN is registered — callers
 * MUST await it before triggering the event, or the NOTIFY can fire before
 * the subscription exists and be lost (Postgres does not queue for latecomers).
 * `result` resolves with the first NOTIFY payload on `channel`. */
export function listenOnce(channel: string): { ready: Promise<void>; result: Promise<{ seq: number }> } {
  const client = new Client({ connectionString: TEST_URL })
  const result = new Promise<{ seq: number }>((resolve) => {
    client.on('notification', (msg) => {
      const payload = JSON.parse(msg.payload ?? '{}')
      client.end()
      resolve(payload)
    })
  })
  const ready = client.connect().then(() => client.query(`LISTEN ${channel}`)).then(() => undefined)
  return { ready, result }
}
