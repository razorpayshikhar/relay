/**
 * Live smoke test for the real Slack adapter (`SLACK_MODE=real`).
 *
 *   pnpm --filter @relay/server slack:smoke
 *
 * One command that answers "do my credentials work?" end to end:
 *
 *   1. auth.test                — is the bot token valid, and whose workspace?
 *   2. conversations.info/list  — does SLACK_DEFAULT_CHANNEL resolve, and is the
 *                                 bot actually a member of it?
 *   3. chat.postMessage         — post a top-level message
 *   4. chat.postMessage(thread) — reply in that message's thread
 *   5. reactions.add            — react to the top-level message
 *   6. apps.connections.open    — (if SLACK_APP_TOKEN is set) does Socket Mode
 *                                 authenticate? The URL is fetched, not dialled.
 *
 * It makes real posts into a real channel, so point SLACK_DEFAULT_CHANNEL at a
 * scratch channel. Not part of `pnpm verify` — verify mocks the HTTP boundary.
 *
 * Missing env vars are a *refusal*, not a crash: it prints exactly what to set
 * and exits 2 without ever touching the network.
 */
import {
  createRealSlack,
  createSlackWeb,
  authTest,
  openConnection,
  SlackApiError,
  type SlackAuth,
} from '@relay/adapters'
import { loadConfig } from '../src/config'
import { loadDotEnv } from '../src/env'

// Same loader the server uses, so "it works in slack:smoke" and "it works when
// I start the server" can never disagree. Shell env still overrides the file.
loadDotEnv()

const cfg = loadConfig({ ...process.env, SLACK_MODE: 'real' })

const REQUIRED = [
  {
    name: 'SLACK_BOT_TOKEN',
    value: cfg.slack.botToken,
    hint: 'api.slack.com → your app → OAuth & Permissions → Bot User OAuth Token (starts `xoxb-`)',
  },
  {
    name: 'SLACK_DEFAULT_CHANNEL',
    value: cfg.slack.defaultChannel,
    hint: 'the channel id Relay should post into, e.g. C0BQXKC7GHM for #relay-hack (Slack → channel → View channel details → bottom of the About tab)',
  },
] as const

function refuse(): never {
  const missing = REQUIRED.filter((r) => !r.value)
  console.error('slack:smoke cannot run — Slack credentials are not configured.\n')
  console.error(`Missing environment variable${missing.length > 1 ? 's' : ''}:`)
  for (const m of missing) console.error(`  • ${m.name}\n      ${m.hint}`)
  console.error('\nOptional, but needed for the inbound (Socket Mode) half:')
  console.error(
    '  • SLACK_APP_TOKEN\n      api.slack.com → your app → Basic Information → App-Level Tokens →' +
      ' generate one with `connections:write` (starts `xapp-`)',
  )
  console.error('\nAdd them to .env (never to a committed file), then re-run:')
  console.error('  pnpm --filter @relay/server slack:smoke')
  console.error('\nFull five-minute runbook, including the exact OAuth scopes: docs/SLACK_SETUP.md')
  console.error('\nNothing was sent to Slack. Sim mode (SLACK_MODE=sim) needs no credentials at all.')
  process.exit(2)
}

/** Turns Slack's error string into the thing the user should actually do. */
function diagnose(err: unknown): string[] {
  if (!(err instanceof SlackApiError)) return []
  switch (err.slackError) {
    case 'invalid_auth':
    case 'not_authed':
    case 'token_revoked':
    case 'account_inactive':
      return [
        'The bot token was rejected. Two very different causes look identical here:',
        '  (a) The token is stale/mistyped, or the app was reinstalled since you copied it.',
        '      → api.slack.com → your app → OAuth & Permissions → copy the Bot User OAuth Token again.',
        '  (b) The token belongs to an app you do not administer (e.g. an internal agent',
        '      platform manages "Common Platform Agent"). Its token lives in that platform\'s',
        '      secret store and is NOT retrievable from api.slack.com.',
        '      → Create your own Slack app for Relay, install it, and invite it to the channel.',
        'Either way: docs/SLACK_SETUP.md § "Which app am I even holding?"',
      ]
    case 'missing_scope':
    case 'not_allowed_token_type':
      return [
        `Scope problem: ${err.detail ?? 'the token lacks a required OAuth scope'}.`,
        'Add the scope under OAuth & Permissions → Bot Token Scopes, then **reinstall** the app',
        '(scopes only take effect on reinstall) and copy the new token.',
      ]
    case 'channel_not_found':
      return [
        'The channel id/name did not resolve for this bot.',
        'A *private* channel is invisible to the API until the bot is invited, and a name lookup',
        'also needs `groups:read`. Prefer the channel id, and run `/invite @YourApp` in the channel.',
      ]
    case 'not_in_channel':
      return ['The bot is not a member of that channel — run `/invite @YourApp` in it, then re-run.']
    case 'ratelimited':
      return ['Slack rate-limited this method. The adapter honours Retry-After; just re-run in a minute.']
    default:
      return []
  }
}

function fail(step: string, err: unknown): never {
  console.error(`✗ ${step}`)
  console.error(`  ${err instanceof Error ? err.message : String(err)}`)
  for (const line of diagnose(err)) console.error(`  ${line}`)
  process.exit(1)
}

async function main() {
  if (REQUIRED.some((r) => !r.value)) refuse()

  const channelRef = cfg.slack.defaultChannel
  console.log(`SLACK_MODE=real · channel=${channelRef} · app token ${cfg.slack.appToken ? 'present' : 'absent'}\n`)

  const web = createSlackWeb({ token: () => cfg.slack.botToken })
  const slack = createRealSlack({ botToken: cfg.slack.botToken, defaultChannel: channelRef, web })

  // 1 · auth.test — needs no scopes, so it separates "bad token" from "bad scopes".
  let auth: SlackAuth
  try {
    auth = await authTest(web)
    console.log(`✓ auth.test          team=${auth.team} (${auth.team_id}) bot=${auth.user} (${auth.user_id})`)
    console.log(`                     tip: set SLACK_BOT_USER_ID=${auth.user_id} so Relay ignores its own posts`)
  } catch (err) {
    fail('auth.test', err)
  }

  // 2 · channel resolution — id or name, and membership (the silent-empty trap).
  let channel: Awaited<ReturnType<typeof slack.resolveChannel>>
  try {
    channel = await slack.resolveChannel(channelRef)
    console.log(
      `✓ resolveChannel     #${channel.name} → ${channel.id} · ${channel.isPrivate ? 'private' : 'public'} · bot ${channel.isMember ? 'is a member' : 'is NOT a member'}`,
    )
    if (!channel.isMember) {
      console.error(
        `  ! The bot is not in #${channel.name}. Reads will come back silently empty and posts will fail — run \`/invite @${auth.user}\` in the channel.`,
      )
    }
  } catch (err) {
    fail('resolveChannel', err)
  }

  // 3 · post
  const stamp = new Date().toISOString()
  let rootTs: string
  try {
    const res = await slack.postMessage({
      channel: channel.id,
      text: `Relay smoke test · ${stamp} · outbound Slack is working.`,
    })
    rootTs = res.ts
    console.log(`✓ postMessage        ts=${rootTs}`)
  } catch (err) {
    fail('postMessage', err)
  }

  // 4 · threaded reply
  try {
    const res = await slack.postMessage({
      channel: channel.id,
      threadTs: rootTs,
      text: 'Threaded reply — this is the shape the F2 draft pipeline posts a drafted ticket in.',
    })
    console.log(`✓ postMessage(thread) ts=${res.ts} thread_ts=${rootTs}`)
  } catch (err) {
    fail('postMessage (threaded reply)', err)
  }

  // 5 · reaction
  try {
    await slack.addReaction({ channel: channel.id, ts: rootTs, name: 'ticket' })
    console.log('✓ addReaction        :ticket: added')
  } catch (err) {
    fail('addReaction', err)
  }

  // 6 · read the thread back
  try {
    const thread = await slack.fetchThread(channel.id, rootTs)
    console.log(`✓ fetchThread        ${thread.length} message(s): ${thread.map((m) => `"${m.text.slice(0, 40)}…"`).join(', ')}`)
    if (thread.length === 0) {
      console.error(
        '  ! Empty thread despite a successful post — the classic private-channel scope gap. Add `groups:history` and reinstall.',
      )
    }
  } catch (err) {
    fail('fetchThread', err)
  }

  // 7 · Socket Mode credential check. Opens the connection URL to prove the app
  // token authenticates; deliberately does not dial the socket (the server does
  // that when SLACK_MODE=real).
  if (cfg.slack.appToken) {
    try {
      const url = await openConnection({ appToken: cfg.slack.appToken })
      console.log(`✓ apps.connections.open  got a wss url (${url.slice(0, 34)}…) — Socket Mode will connect`)
    } catch (err) {
      console.error('✗ apps.connections.open')
      console.error(`  ${err instanceof Error ? err.message : String(err)}`)
      console.error('  The app-level token must start `xapp-` and carry the `connections:write` scope,')
      console.error('  and Socket Mode must be toggled on under Settings → Socket Mode. See docs/SLACK_SETUP.md.')
      process.exit(1)
    }
  } else {
    console.log('· apps.connections.open  skipped (SLACK_APP_TOKEN unset — inbound events will not arrive)')
  }

  console.log(`\nAll good. Look in #${channel.name} for the smoke message, its threaded reply and a 🎫.`)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
