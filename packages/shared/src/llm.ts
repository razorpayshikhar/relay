import { z } from 'zod'

export const riskSchema = z.enum(['low', 'medium', 'high'])

export const draftOutputSchema = z.object({
  title: z.string(),
  description: z.string(),
  priority: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  teamKey: z.string(),
  assigneeHandle: z.string().optional(),
  needsClarification: z.boolean(),
  questions: z.array(z.string()),
})
export type DraftOutput = z.infer<typeof draftOutputSchema>

export const decomposeOutputSchema = z.object({
  units: z.array(
    z.object({
      name: z.string(),
      files: z.array(z.string()),
      risk: riskSchema,
      reasoning: z.string(),
    }),
  ),
})
export type DecomposeOutput = z.infer<typeof decomposeOutputSchema>

export const reviewUnitOutputSchema = z.object({
  findings: z.array(
    z.object({
      path: z.string(),
      line: z.number().optional(),
      severity: z.enum(['info', 'warn', 'blocker']),
      text: z.string(),
    }),
  ),
})
export type ReviewUnitOutput = z.infer<typeof reviewUnitOutputSchema>

export const driftOutputSchema = z.object({
  inScope: z.boolean(),
  warnings: z.array(z.string()),
})
export type DriftOutput = z.infer<typeof driftOutputSchema>

export const standupOutputSchema = z.object({ markdown: z.string() })
export type StandupOutput = z.infer<typeof standupOutputSchema>

export const triageOutputSchema = z.object({
  summary: z.string(),
  suspectedCause: z.string().optional(),
  severity: z.enum(['sev1', 'sev2', 'sev3']),
})
export type TriageOutput = z.infer<typeof triageOutputSchema>

export const clarifyOutputSchema = z.object({
  needed: z.boolean(),
  questions: z.array(z.string()),
})
export type ClarifyOutput = z.infer<typeof clarifyOutputSchema>

/**
 * "Ask Relay" — the one open-ended callsite (every other one is triggered by a
 * webhook or a cron). A human asks a question, Relay assembles a bounded slice
 * of the real work graph, and the model answers over *that* and nothing else.
 *
 * The five action kinds are exactly the write surfaces Relay already exposes
 * over REST. **The model only proposes; Relay executes.** Each action renders
 * as a button the human clicks, and the server re-validates every payload
 * against the graph before it ever reaches the UI (see
 * `apps/server/src/ask/actions.ts`) — a proposed action naming an issue that
 * doesn't exist is dropped, not attempted.
 */
export const askActionKindSchema = z.enum([
  'navigate',
  'create_item',
  'patch_item',
  'assign',
  'resolve_attention',
])
export type AskActionKind = z.infer<typeof askActionKindSchema>

export const askOutputSchema = z.object({
  answer: z.string(),
  citations: z
    .array(z.object({ identifier: z.string(), why: z.string() }))
    .default([]),
  actions: z
    .array(
      z.object({
        label: z.string(),
        kind: askActionKindSchema,
        payload: z.record(z.unknown()).default({}),
      }),
    )
    .default([]),
})
export type AskOutput = z.infer<typeof askOutputSchema>
