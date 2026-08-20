import { z } from 'zod'

export const sourceValues = ['github', 'slack', 'mcp', 'ui', 'cron', 'alert', 'system'] as const
export type Source = (typeof sourceValues)[number]

export const actorTypeValues = ['human', 'agent', 'system'] as const
export type ActorType = (typeof actorTypeValues)[number]

export const viaValues = ['live', 'replay'] as const
export type Via = (typeof viaValues)[number]

export const touchedKindValues = [
  'work_item',
  'attention',
  'draft',
  'pr',
  'agent',
  'project',
  'standup',
  'team',
  'review_unit',
  'agent_run',
] as const

/**
 * The stages an autonomous agent run moves through. There is no state mutated
 * outside these events: the run row in `agent_runs` is derived by the reducer in
 * `packages/core/src/reducers/agent-run.ts`, so a run replays exactly.
 *
 * `committed` is terminal when the autonomy gate held the run at a local commit
 * (`GITHUB_MODE=real` without `RELAY_AGENT_AUTONOMY=pr`); otherwise the run
 * continues to `pushed` → `pr_opened`. `failed` carries the reason, including
 * `cancelled` and wall-clock timeout, so a run never simply stops existing.
 */
export const agentRunStageValues = [
  'spawned',
  'progress',
  'committed',
  'pushed',
  'pr_opened',
  'failed',
] as const

export type AgentRunStage = (typeof agentRunStageValues)[number]

export const agentRunEventTypes = agentRunStageValues.map((s) => `agent.run.${s}` as const)

export function agentRunEventType(stage: AgentRunStage): string {
  return `agent.run.${stage}`
}

export interface Touched {
  kind: (typeof touchedKindValues)[number]
  id: string
}

export const touchedSchema: z.ZodType<Touched> = z.object({
  kind: z.enum(touchedKindValues),
  id: z.string(),
})

export const eventInputSchema = z.object({
  source: z.enum(sourceValues),
  type: z.string(),
  actorType: z.enum(actorTypeValues),
  actorId: z.string().nullish(),
  payload: z.unknown(),
  dedupeKey: z.string().nullish(),
  via: z.enum(viaValues).default('live'),
})

export type EventInput = z.input<typeof eventInputSchema>

export interface RelayEvent {
  id: string
  seq: number
  source: Source
  type: string
  actorType: ActorType
  actorId: string | null
  payload: unknown
  touched: Touched[]
  dedupeKey: string | null
  via: Via
  createdAt: string
}
