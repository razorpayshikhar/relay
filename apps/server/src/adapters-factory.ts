import type { Db } from '@relay/db'
import type {
  Adapters,
  LLMPort,
  GitHubPort,
  CodingAgentPort,
  GitPort,
  PullRequestPort,
  SlackPort,
} from '@relay/adapters'
import {
  createSimGitHub,
  createSimSlack,
  createFixtureLLM,
  createRealLLM,
  createRealGitHub,
  createRealSlack,
  createTrgmEmbeddings,
  createSimCodingAgent,
  createSimGit,
  createSimPullRequests,
  createRealCodingAgent,
  createRealGit,
  createRealPullRequests,
} from '@relay/adapters'
import type { RelayConfig } from './config'

/**
 * Selects sim vs real per port from `config.modes`. Sim is the default for every
 * port and needs zero credentials — the demo runs entirely on it.
 *
 * - `LLM_MODE=sim|fixture` → the deterministic fixture adapter (in this codebase
 *   "sim LLM" *is* the fixture adapter; `fixture` is just the explicit spelling).
 * - `LLM_MODE=real` → the locally-authenticated `claude` CLI in headless mode.
 * - `GITHUB_MODE=real` → live REST API using the `gh` CLI's token.
 * - `SLACK_MODE=real` → live Slack Web API with the bot token from the
 *   environment (outbound), plus a Socket Mode connection started in
 *   `index.ts` (inbound). Missing credentials throw a `SlackConfigError` here,
 *   at boot, rather than mid-pipeline.
 */
export function createLLM(config: RelayConfig): LLMPort {
  if (config.modes.llm === 'real') {
    return createRealLLM({
      model: config.llmModel,
      timeoutMs: config.llmTimeoutMs,
      logger: config.logger,
    })
  }
  return createFixtureLLM()
}

export function createGitHub(db: Db, config: RelayConfig): GitHubPort {
  return config.modes.github === 'real' ? createRealGitHub({ logger: config.logger }) : createSimGitHub(db)
}

/**
 * The three ports an autonomous agent run needs, switched by the same
 * `GITHUB_MODE` that switches the review surface — so "can this run reach the
 * network?" has exactly one answer per process and the autonomy gate
 * (`agent-run/guards.ts`) is aligned with it by construction.
 *
 * Sim mode is not a stub: a scripted session narrates through the real MCP
 * tools, the "commit" is a deterministic sha over the diff, and the PR lands in
 * `sim_state` where the existing sim `GitHubPort.getPR` reads it, so the F3
 * decomposition pipeline consumes it unchanged.
 */
export interface AgentWorkAdapters {
  coding: CodingAgentPort
  git: GitPort
  pullRequests: PullRequestPort
}

/**
 * `githubMode` overrides `config.modes.github` for **one run**, and only ever
 * downwards — the route resolves it through `resolveRunMode()`, which refuses
 * an escalation before it gets here. This is what lets a server configured for
 * real autonomy still be asked for a simulated run: the sim ports write to
 * `sim_state`, so an opted-down run physically cannot reach GitHub.
 */
export function createAgentWorkAdapters(
  db: Db,
  config: RelayConfig,
  githubMode: RelayConfig['modes']['github'] = config.modes.github,
): AgentWorkAdapters {
  if (githubMode === 'real') {
    return {
      coding: createRealCodingAgent({ logger: config.logger }),
      git: createRealGit({ logger: config.logger }),
      pullRequests: createRealPullRequests({ logger: config.logger }),
    }
  }
  return {
    // The simulated coding agent plans through the LLM port rather than a
    // hardcoded script, so `LLM_MODE=real` + `GITHUB_MODE=sim` gives real
    // per-ticket reasoning with no writes to GitHub.
    coding: createSimCodingAgent({ llm: createLLM(config), logger: config.logger }),
    git: createSimGit({ repo: config.agentRun.sandboxRepo }),
    pullRequests: createSimPullRequests(db),
  }
}

export function createSlack(db: Db, config: RelayConfig): SlackPort {
  if (config.modes.slack !== 'real') return createSimSlack(db)
  // `createRealSlack` reads SLACK_BOT_TOKEN eagerly and throws a
  // SlackConfigError naming the missing variable, so a misconfigured real mode
  // dies at startup instead of silently posting nowhere.
  return createRealSlack({
    botToken: config.slack.botToken || undefined,
    defaultChannel: config.slack.defaultChannel || undefined,
    logger: config.logger,
  })
}

export function createAdapters(db: Db, config: RelayConfig): Adapters {
  return {
    github: createGitHub(db, config),
    slack: createSlack(db, config),
    llm: createLLM(config),
    embeddings: createTrgmEmbeddings(db),
  }
}
