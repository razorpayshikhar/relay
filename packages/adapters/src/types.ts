import type { ActorType } from '@relay/shared'
import type {
  DraftOutput,
  DecomposeOutput,
  ReviewUnitOutput,
  DriftOutput,
  StandupOutput,
  TriageOutput,
  ClarifyOutput,
  AskOutput,
  RelayEvent,
} from '@relay/shared'

export interface PRFile {
  path: string
  additions: number
  deletions: number
  patch?: string
}

export interface PRData {
  repo: string
  number: number
  title: string
  body: string
  headBranch: string
  baseBranch: string
  authorType: ActorType
  authorId: string
  additions: number
  deletions: number
  files: PRFile[]
  url: string
  state: 'open' | 'merged' | 'closed'
}

export interface GitHubPort {
  getPR(repo: string, n: number): Promise<PRData>
  upsertComment(repo: string, n: number, marker: string, body: string): Promise<void>
  submitReview(repo: string, n: number, verdict: 'approve' | 'request_changes', body: string): Promise<void>
  /** Merges the PR. Relay never calls this from a pipeline (a human merges);
   * it exists so the port covers the full outbound surface and so the demo
   * runbook can drive a merge through the same adapter in both modes. */
  mergePR(repo: string, n: number, method?: 'merge' | 'squash' | 'rebase'): Promise<void>
}

export interface SlackMessage {
  channel: string
  ts: string
  threadTs?: string
  userId: string
  text: string
  blocks?: unknown
}

export interface SlackChannel {
  /** Slack's own channel id (`C…`/`G…`). Always unambiguous — prefer it. */
  id: string
  /** Channel name without the leading `#`. */
  name: string
  isPrivate: boolean
  /** Whether the bot user is a member. `false` on a private channel means every
   * read comes back silently empty — the bot has to be invited first. */
  isMember: boolean
}

export interface SlackUser {
  id: string
  /** Slack handle (`users.info` → `name`). */
  name: string
  displayName: string
  isBot: boolean
  tz?: string
}

export interface SlackPort {
  postMessage(a: { channel: string; text: string; blocks?: unknown; threadTs?: string }): Promise<{ ts: string }>
  fetchThread(channel: string, threadTs: string): Promise<SlackMessage[]>
  /** Emoji `name` without colons (`ticket`, not `:ticket:`). Idempotent — an
   * already-present reaction is a success, so a claim-first retry is safe. */
  addReaction(a: { channel: string; ts: string; name: string }): Promise<void>
  /** Accepts an id (`C0…`), a `#name` or a bare `name`. */
  resolveChannel(nameOrId: string): Promise<SlackChannel>
  lookupUser(userId: string): Promise<SlackUser>
}

export interface LLMPort {
  draftTicket(i: { thread: SlackMessage[]; teams: { key: string; name: string }[] }): Promise<DraftOutput>
  decomposeDiff(i: { pr: PRData; rest: PRFile[] }): Promise<DecomposeOutput>
  reviewUnit(i: { pr: PRData; unit: { name: string; files: PRFile[] } }): Promise<ReviewUnitOutput>
  driftCheck(i: {
    ticket: { identifier: string; title: string; description: string }
    units: { name: string; reasoning: string }[]
  }): Promise<DriftOutput>
  standupDigest(i: { teamKey: string; date: string; events: RelayEvent[] }): Promise<StandupOutput>
  triageIncident(i: { alert: unknown; deploys: unknown[]; similar: unknown[] }): Promise<TriageOutput>
  clarify(i: { thread: SlackMessage[] }): Promise<ClarifyOutput>
  /**
   * "Ask Relay" — the only human-initiated callsite. `context` is a bounded,
   * uuid-free slice of the real work graph assembled by
   * `apps/server/src/ask/context.ts`; the answer must come from it and nothing
   * else. Returned actions are *proposals* — Relay executes them after
   * re-validating each payload, the model never writes.
   */
  ask(i: { question: string; context: unknown }): Promise<AskOutput>
}

export interface EmbeddingsPort {
  similarItems(text: string, opts?: { teamId?: string; threshold?: number }): Promise<{ workItemId: string; score: number }[]>
}

export interface Adapters {
  github: GitHubPort
  slack: SlackPort
  llm: LLMPort
  embeddings: EmbeddingsPort
}
