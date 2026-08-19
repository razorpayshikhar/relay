import type { Db } from '@relay/db'
import type { Adapters } from '@relay/adapters'
import { createSimGitHub, createSimSlack, createFixtureLLM, createTrgmEmbeddings } from '@relay/adapters'
import type { RelayConfig } from './config'

/** Selects sim vs real per port from config.modes. Real implementations land in
 * phase 11 (out of scope for the sim-first demo) — sim is always available and
 * is the zero-credential default the whole product runs on. */
export function createAdapters(db: Db, config: RelayConfig): Adapters {
  if (config.modes.github === 'real' || config.modes.slack === 'real' || config.modes.llm === 'real') {
    throw new Error(
      'real adapter mode requested but real.ts implementations are not built in this build (phase 11, deliberately out of scope for the sim-first demo) — set GITHUB_MODE/SLACK_MODE/LLM_MODE=sim',
    )
  }
  return {
    github: createSimGitHub(db),
    slack: createSimSlack(db),
    llm: createFixtureLLM(),
    embeddings: createTrgmEmbeddings(db),
  }
}
