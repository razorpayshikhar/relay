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
  SpecPlanOutput,
  TaskPlanOutput,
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

/**
 * A pull request's *current* state at its source of truth, which is the whole
 * point of this shape: `prs` in Postgres only knows what the last ingested
 * event said, and a review Relay submitted may never have reached GitHub at all.
 *
 * `source` is the field that makes a simulated review impossible to mistake for
 * a real one — `'github'` means these numbers came off the live API, `'sim'`
 * means they came out of `sim_state` and nothing here exists on GitHub.
 */
export interface PRStatus {
  repo: string
  number: number
  title: string
  url: string
  state: 'open' | 'merged' | 'closed'
  draft: boolean
  /** GitHub's own answer. `null` = still computing (GitHub returns null while it
   * tests the merge), which is different from "no" and is never rendered as one. */
  mergeable: boolean | null
  /** `clean` | `blocked` | `dirty` | `behind` | `unknown` — GitHub's phrasing. */
  mergeableState: string | null
  /** Derived from the latest review per reviewer, since the REST API has no
   * `reviewDecision` field (that is GraphQL-only). */
  reviewDecision: 'approved' | 'changes_requested' | 'commented' | 'review_required'
  /** How many reviews exist *where this status came from*. In sim mode this is
   * the count in `sim_state`, i.e. the count that is NOT on the pull request. */
  reviewCount: number
  source: 'github' | 'sim'
}

export interface GitHubPort {
  getPR(repo: string, n: number): Promise<PRData>
  /** The live state of the PR at its source of truth — see `PRStatus`. Read-only;
   * this is what lets Relay say "ready to merge" (or "your review never left the
   * simulator") from evidence rather than from its own derived tables. */
  getPRStatus(repo: string, n: number): Promise<PRStatus>
  upsertComment(repo: string, n: number, marker: string, body: string): Promise<void>
  submitReview(repo: string, n: number, verdict: 'approve' | 'request_changes', body: string): Promise<void>
  /** Merges the PR. Only ever reached through `canMerge()` in
   * apps/server/src/agent-run/guards.ts plus an explicit UI confirm, and only in
   * real mode against the configured sandbox repo. */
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
  /**
   * One tech spec in, a proposed Epic → Story → Task tree out, with the
   * blocking edges between nodes. **A proposal only** — the caller shows it to
   * a human and creates nothing until they accept, so a bad decomposition never
   * silently files forty tickets.
   *
   * `text` is the whole document; each returned node quotes back the passage it
   * came from (`specExcerpt`), which is what lets the resulting ticket stand on
   * its own for an agent that has never read the spec.
   */
  decomposeSpec(i: {
    title: string
    text: string
    teams: { key: string; name: string }[]
  }): Promise<SpecPlanOutput>
  /**
   * One ticket in, the change a coding session would make out: ordered
   * narration steps, the files it would touch, and a proposed unified diff.
   *
   * This is what a **simulated** agent run narrates. Before it existed the sim
   * coding adapter replayed a hardcoded retry/jitter script for every ticket,
   * so clicking Run it on a Checkout 3DS bug described a webhook retry fix and
   * named files that had nothing to do with it.
   *
   * `repoFiles` is the sandbox checkout's *actual* file list, so proposed paths
   * are grounded in something that exists; an empty list means the checkout is
   * missing and the planner must say so (`generic`) rather than invent paths.
   * `capsule` is the same bounded, uuid-free context slice a real session would
   * read through `get_work_item`.
   */
  planTaskWork(i: {
    ticket: { identifier: string; title: string; description?: string }
    repo: string
    repoFiles: string[]
    capsule?: unknown
  }): Promise<TaskPlanOutput>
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
