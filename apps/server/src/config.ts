import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveSandboxRepo } from './agent-run/guards'

export type LlmMode = 'sim' | 'fixture' | 'real'
export type GithubMode = 'sim' | 'real'
export type SlackMode = 'sim' | 'real'

export interface RelayConfig {
  databaseUrl: string
  port: number
  modes: { github: GithubMode; slack: SlackMode; llm: LlmMode }
  secrets: { githubWebhook: string; slackSigning: string; demoKey: string }
  llmModel: string
  /** Per-call wall-clock budget for the real LLM adapter (Claude Code CLI). */
  llmTimeoutMs: number
  /** `owner/name` the real GitHub adapter + polling ingester operate on. */
  githubRepo: string
  /** Polling interval for the real-mode GitHub ingester (no public webhook URL). */
  githubPollMs: number
  /**
   * Real-Slack settings. Credential *values* are never defaulted and never
   * logged — an empty string here means "not configured", and the real adapter
   * throws an actionable `SlackConfigError` rather than half-working.
   */
  slack: {
    /** `xoxb-…` bot token for every Web API call (`SLACK_BOT_TOKEN`). */
    botToken: string
    /** `xapp-…` app-level token for Socket Mode (`SLACK_APP_TOKEN`). */
    appToken: string
    /** Channel id (preferred) or `#name` used when a caller passes none. */
    defaultChannel: string
    /** The bot's own user id, if known — lets the inbound translator drop
     * Relay's own posts instead of ingesting them as new messages. */
    botUserId?: string
  }
  standupCron: string
  /** Everything the "Delegate to Claude Code" action needs to print a
   * ready-to-run command for a human to paste into their own terminal. */
  claudeCode: {
    /** `agents.name` a real Claude Code session authenticates as. */
    agentName: string
    /** Dev agent API key handed to the MCP server (see .env.example). */
    agentKey: string
    /** Relay checkout root — resolves `.mcp.json` and the MCP launcher. */
    relayHome: string
    /** Where the human's Claude Code session should be opened. */
    sandboxDir: string
  }
  /** Everything the *autonomous* run needs (apps/server/src/agent-run/**). */
  agentRun: {
    /** The one repo a spawned coding agent may push to. Never razorpay-owned —
     * see `resolveSandboxRepo`, which refuses to inherit such a value. */
    sandboxRepo: string
    /** Absolute path to the sandbox checkout the session runs in. */
    sandboxDir: string
    /** Raw `RELAY_AGENT_AUTONOMY`. Resolved by `resolveAutonomy()` together with
     * `modes.github` — push+PR needs `real` AND `pr`, nothing less. */
    autonomy: string | undefined
    /** Hard wall-clock cap for one spawned session. */
    timeoutMs: number
    /** Passed to the CLI as `--max-budget-usd` when set. */
    maxBudgetUsd?: number
    /** Model for the spawned session (defaults to `llmModel`). */
    model: string
  }
  logger?: { error: (obj: unknown, msg?: string) => void; info: (obj: unknown, msg?: string) => void }
}

function llmMode(raw: string | undefined): LlmMode {
  return raw === 'real' || raw === 'fixture' || raw === 'sim' ? raw : 'sim'
}

/** apps/server/src/config.ts → repo root is four levels up. */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** `~/code/x` → `/Users/you/code/x`. A shell expands this; `spawn`'s `cwd` and
 * `git -C` do not, and `RELAY_SANDBOX_DIR` is documented with a `~` in
 * `.env.example` — so an unexpanded value would make every agent run fail with
 * an opaque ENOENT. */
export function expandHome(path: string, home: string | undefined): string {
  if (path === '~') return home ?? path
  if (path.startsWith('~/')) return `${home ?? '~'}${path.slice(1)}`
  return path
}

export function loadConfig(env: Record<string, string | undefined>): RelayConfig {
  const sandboxDir = expandHome(env.RELAY_SANDBOX_DIR ?? `${env.HOME ?? '~'}/code/relay-agent-sandbox`, env.HOME)
  return {
    databaseUrl: env.DATABASE_URL ?? 'postgres://relay:relay@localhost:5433/relay',
    port: Number(env.PORT ?? 4000),
    modes: {
      // Sim is the default for every port — the demo must never depend on a
      // credential or a network call being present.
      github: env.GITHUB_MODE === 'real' ? 'real' : 'sim',
      slack: env.SLACK_MODE === 'real' ? 'real' : 'sim',
      llm: llmMode(env.LLM_MODE),
    },
    secrets: {
      githubWebhook: env.GITHUB_WEBHOOK_SECRET ?? 'dev-github-secret',
      slackSigning: env.SLACK_SIGNING_SECRET ?? 'dev-slack-secret',
      demoKey: env.RELAY_DEMO_KEY ?? 'dev-demo-key',
    },
    llmModel: env.RELAY_LLM_MODEL ?? 'claude-sonnet-5',
    llmTimeoutMs: Number(env.RELAY_LLM_TIMEOUT_MS ?? 60_000),
    githubRepo: env.GITHUB_REPO ?? 'razorpay/pg-router',
    githubPollMs: Number(env.GITHUB_POLL_MS ?? 15_000),
    slack: {
      // No fallbacks: a credential must come from the environment or not exist.
      botToken: env.SLACK_BOT_TOKEN?.trim() ?? '',
      appToken: env.SLACK_APP_TOKEN?.trim() ?? '',
      defaultChannel: env.SLACK_DEFAULT_CHANNEL?.trim() ?? '',
      botUserId: env.SLACK_BOT_USER_ID?.trim() || undefined,
    },
    standupCron: env.RELAY_STANDUP_CRON ?? '30 9 * * *',
    claudeCode: {
      agentName: env.RELAY_CLAUDE_CODE_AGENT ?? 'claude-code',
      agentKey: env.RELAY_CLAUDE_CODE_KEY ?? 'rk_agent_dev_claude_code',
      relayHome: env.RELAY_HOME ?? REPO_ROOT,
      sandboxDir,
    },
    agentRun: {
      sandboxRepo: resolveSandboxRepo({ sandboxRepo: env.RELAY_SANDBOX_REPO, githubRepo: env.GITHUB_REPO }),
      sandboxDir,
      autonomy: env.RELAY_AGENT_AUTONOMY,
      timeoutMs: Number(env.RELAY_AGENT_TIMEOUT_MS ?? 900_000),
      maxBudgetUsd: env.RELAY_AGENT_MAX_USD ? Number(env.RELAY_AGENT_MAX_USD) : undefined,
      model: env.RELAY_AGENT_MODEL ?? env.RELAY_LLM_MODEL ?? 'claude-sonnet-5',
    },
  }
}
