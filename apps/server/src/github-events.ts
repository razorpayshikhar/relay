import { newId, type EventInput, type ActorType } from '@relay/shared'
import type { PRData } from '@relay/adapters'

/**
 * One definition of "what a github.pr.* event looks like", shared by the signed
 * webhook route (sim mode + a hypothetical real webhook) and the real-mode
 * polling ingester. Neither side builds payloads of its own — the ingester is
 * not a parallel code path, it's a different *trigger* for the same event shapes.
 */

export type PrEventKind = 'opened' | 'synchronize' | 'merged' | 'closed'

export function prEventType(kind: PrEventKind): string {
  return `github.pr.${kind}`
}

export interface PrEventSource {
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
  files: { path: string; additions: number; deletions: number; patch?: string }[]
  url: string
  /** Head commit sha. Reducers ignore it; the polling ingester uses it to tell
   * "I already ingested this exact head" from "this PR was pushed to again". */
  headSha?: string
}

/** `opened`/`synchronize` carry the whole PR; `merged`/`closed` carry only the
 * identity (the reducer looks the row up by repo+number). */
export function prEventPayload(kind: PrEventKind, pr: PrEventSource): unknown {
  if (kind === 'merged' || kind === 'closed') {
    return { repo: pr.repo, number: pr.number, authorType: pr.authorType, authorId: pr.authorId }
  }
  return {
    id: newId(), // pre-generated `prs` row id (reducer upserts on repo+number)
    repo: pr.repo,
    number: pr.number,
    title: pr.title,
    body: pr.body,
    headBranch: pr.headBranch,
    baseBranch: pr.baseBranch,
    headSha: pr.headSha ?? null,
    authorType: pr.authorType,
    authorId: pr.authorId,
    additions: pr.additions,
    deletions: pr.deletions,
    files: pr.files,
    url: pr.url,
  }
}

export function prEventInput(
  kind: PrEventKind,
  pr: PrEventSource,
  opts: { dedupeKey: string; via?: 'live' | 'replay' },
): EventInput {
  return {
    source: 'github',
    type: prEventType(kind),
    actorType: pr.authorType,
    actorId: pr.authorId,
    dedupeKey: opts.dedupeKey,
    via: opts.via ?? 'live',
    payload: prEventPayload(kind, pr),
  }
}

/** Dedupe keys for poll-triggered events. `synchronize` is keyed by head sha so
 * a new push produces exactly one new event and an unchanged PR produces none. */
export function pollDedupeKey(repo: string, number: number, kind: PrEventKind, headSha?: string): string {
  return kind === 'synchronize'
    ? `github:poll:${repo}#${number}:sync:${headSha}`
    : `github:poll:${repo}#${number}:${kind}`
}

/** Narrows a full `PRData` to the event source shape (drops `state`). */
export function fromPRData(pr: PRData): PrEventSource {
  const { state: _state, ...rest } = pr
  return rest
}
