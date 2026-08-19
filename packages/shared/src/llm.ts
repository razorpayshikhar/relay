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
