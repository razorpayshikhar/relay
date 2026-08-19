import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
  logger?: { error: (obj: unknown, msg?: string) => void; info: (obj: unknown, msg?: string) => void }
}

function llmMode(raw: string | undefined): LlmMode {
  return raw === 'real' || raw === 'fixture' || raw === 'sim' ? raw : 'sim'
}

/** apps/server/src/config.ts → repo root is four levels up. */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

export function loadConfig(env: Record<string, string | undefined>): RelayConfig {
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
    standupCron: env.RELAY_STANDUP_CRON ?? '30 9 * * *',
    claudeCode: {
      agentName: env.RELAY_CLAUDE_CODE_AGENT ?? 'claude-code',
      agentKey: env.RELAY_CLAUDE_CODE_KEY ?? 'rk_agent_dev_claude_code',
      relayHome: env.RELAY_HOME ?? REPO_ROOT,
      sandboxDir: env.RELAY_SANDBOX_DIR ?? `${env.HOME ?? '~'}/code/relay-agent-sandbox`,
    },
  }
}
