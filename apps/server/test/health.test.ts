import { describe, expect, it } from 'vitest'
import { buildApp } from '../src/app'
import { loadConfig } from '../src/config'

describe('GET /healthz', () => {
  it('returns 200 {ok:true}', async () => {
    const app = buildApp(loadConfig(process.env))
    const res = await app.inject({ method: 'GET', url: '/healthz' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true })
  })
})
