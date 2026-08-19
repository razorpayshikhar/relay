export interface RelayConfig {
  databaseUrl: string
  port: number
  modes: { github: 'sim' | 'real'; slack: 'sim' | 'real'; llm: 'sim' | 'real' }
  secrets: { githubWebhook: string; slackSigning: string; demoKey: string }
  llmModel: string
  standupCron: string
  logger?: { error: (obj: unknown, msg?: string) => void; info: (obj: unknown, msg?: string) => void }
}

export function loadConfig(env: Record<string, string | undefined>): RelayConfig {
  return {
    databaseUrl: env.DATABASE_URL ?? 'postgres://relay:relay@localhost:5433/relay',
    port: Number(env.PORT ?? 4000),
    modes: {
      github: (env.GITHUB_MODE as 'sim' | 'real') ?? 'sim',
      slack: (env.SLACK_MODE as 'sim' | 'real') ?? 'sim',
      llm: (env.LLM_MODE as 'sim' | 'real') ?? 'sim',
    },
    secrets: {
      githubWebhook: env.GITHUB_WEBHOOK_SECRET ?? 'dev-github-secret',
      slackSigning: env.SLACK_SIGNING_SECRET ?? 'dev-slack-secret',
      demoKey: env.RELAY_DEMO_KEY ?? 'dev-demo-key',
    },
    llmModel: env.RELAY_LLM_MODEL ?? 'claude-sonnet-5',
    standupCron: env.RELAY_STANDUP_CRON ?? '30 9 * * *',
  }
}
