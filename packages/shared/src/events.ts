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
] as const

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

export type EventInput = z.infer<typeof eventInputSchema>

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
