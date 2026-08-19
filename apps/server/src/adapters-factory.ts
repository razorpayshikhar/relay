import type { Db } from '@relay/db'
import type { Adapters, LLMPort, GitHubPort } from '@relay/adapters'
import {
  createSimGitHub,
  createSimSlack,
  createFixtureLLM,
  createRealLLM,
  createRealGitHub,
  createTrgmEmbeddings,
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
 * - `SLACK_MODE=real` → still unimplemented (no Slack credential in this
 *   environment); asking for it is a hard error rather than a silent downgrade.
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

export function createAdapters(db: Db, config: RelayConfig): Adapters {
  if (config.modes.slack === 'real') {
    throw new Error(
      'SLACK_MODE=real is not implemented (no Slack credential in this environment) — set SLACK_MODE=sim',
    )
  }
  return {
    github: createGitHub(db, config),
    slack: createSimSlack(db),
    llm: createLLM(config),
    embeddings: createTrgmEmbeddings(db),
  }
}
