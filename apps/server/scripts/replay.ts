#!/usr/bin/env node
/**
 * `pnpm replay <scenario> [--speed=10] [--step]`
 * Reads fixtures/replays/<scenario>.jsonl ({at_ms, endpoint, headers?, body} per
 * line), signs each POST with the same secrets the real webhook verifier
 * expects (so sim and real share one code path), and posts it to the running
 * server. `via:'replay'` is stamped on every body so the UI/demo panel can
 * badge replayed traffic.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { signGithubPayload, signSlackPayload } from '../src/webhook-sig'
import { loadConfig } from '../src/config'

interface ReplayLine {
  at_ms: number
  endpoint: string
  headers?: Record<string, string>
  body: Record<string, unknown>
}

async function main() {
  const [scenario, ...flags] = process.argv.slice(2)
  if (!scenario) {
    console.error('usage: pnpm replay <scenario> [--speed=N] [--step]')
    process.exit(1)
  }
  const speed = Number(flags.find((f) => f.startsWith('--speed='))?.split('=')[1] ?? '1')
  const step = flags.includes('--step')

  const cfg = loadConfig(process.env)
  const base = `http://127.0.0.1:${cfg.port}`
  const path = join(process.cwd(), '..', '..', 'fixtures', 'replays', `${scenario}.jsonl`)
  const lines: ReplayLine[] = readFileSync(path, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))

  let prevAt = 0
  for (const line of lines) {
    const delay = step ? 0 : Math.max(0, (line.at_ms - prevAt) / speed)
    prevAt = line.at_ms
    if (delay > 0) await sleep(delay)
    if (step) await waitForKeypress()

    const raw = JSON.stringify({ ...line.body, via: 'replay' })
    const headers: Record<string, string> = { 'content-type': 'application/json', ...line.headers }
    if (line.endpoint === '/webhooks/github') {
      headers['x-hub-signature-256'] = signGithubPayload(cfg.secrets.githubWebhook, raw)
      headers['x-github-delivery'] = `replay-${scenario}-${line.at_ms}`
    } else if (line.endpoint === '/webhooks/slack') {
      const ts = String(Math.floor(Date.now() / 1000))
      headers['x-slack-request-timestamp'] = ts
      headers['x-slack-signature'] = signSlackPayload(cfg.secrets.slackSigning, raw, ts)
    }

    const res = await fetch(`${base}${line.endpoint}`, { method: 'POST', headers, body: raw })
    console.log(`${line.endpoint} -> ${res.status}`)
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

function waitForKeypress(): Promise<void> {
  return new Promise((resolve) => {
    process.stdin.setRawMode?.(true)
    process.stdin.resume()
    process.stdin.once('data', () => {
      process.stdin.setRawMode?.(false)
      process.stdin.pause()
      resolve()
    })
  })
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
