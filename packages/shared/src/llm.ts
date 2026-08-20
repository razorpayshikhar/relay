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
/* ------------------------------------------------------------------ *
 * Spec decomposition — one tech spec in, a proposed Epic → Story → Task
 * tree out, plus the blocking edges between the leaves.
 *
 * Two things make this schema different from the other callsites, and both
 * are load-bearing:
 *
 *  1. **`key`.** Every node carries a stable slug the *model* invents, and
 *     the dependency edges refer to those keys rather than to titles or to
 *     array positions. Titles get edited in the review UI; positions shift
 *     when a human removes a node. Keys survive both.
 *  2. **`specExcerpt`.** The quoted passage from the source document that
 *     justifies this node. This is what makes a generated ticket
 *     independently actionable: an agent that has never seen the spec can
 *     read the ticket and know what to build. The server verifies the
 *     excerpt actually occurs in the source and repairs it from the named
 *     section when it doesn't — the model is not trusted to quote
 *     faithfully.
 *
 * Nothing here is created in the graph until a human accepts the plan.
 * ------------------------------------------------------------------ */

const specNodeBase = {
  /** Stable slug, unique across the whole plan. Edges reference these. */
  key: z.string().min(1),
  title: z.string().min(1),
  /** One or two sentences: what this is and why it exists. */
  summary: z.string().default(''),
  /** Checklist a reviewer can tick off. Required on tasks in practice. */
  acceptanceCriteria: z.array(z.string()).default([]),
  /** Verbatim passage from the source document that this node comes from. */
  specExcerpt: z.string().default(''),
  /** The heading the excerpt sits under, so the server can re-find it. */
  sectionTitle: z.string().default(''),
  /** Files, directories or areas of the codebase this likely touches. */
  files: z.array(z.string()).default([]),
  /** Team key from the provided list. Falls back to the epic's team. */
  teamKey: z.string().optional(),
  /** Keys of nodes this one blocks / is blocked by. */
  blocks: z.array(z.string()).default([]),
  blockedBy: z.array(z.string()).default([]),
}

export const specTaskSchema = z.object({
  ...specNodeBase,
  /** Rough size. Advisory only — Relay stores no manual progress field. */
  estimate: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(5), z.literal(8)]).optional(),
})
export type SpecTaskNode = z.infer<typeof specTaskSchema>

export const specStorySchema = z.object({
  ...specNodeBase,
  tasks: z.array(specTaskSchema).default([]),
})
export type SpecStoryNode = z.infer<typeof specStorySchema>

export const specPlanOutputSchema = z.object({
  epic: z.object({
    ...specNodeBase,
    stories: z.array(specStorySchema).default([]),
  }),
  /** Cross-cutting note for the human reviewing the plan: what the model
   * assumed, what the spec left open. Rendered above the tree. */
  notes: z.array(z.string()).default([]),
})
export type SpecPlanOutput = z.infer<typeof specPlanOutputSchema>

/* ------------------------------------------------------------------ *
 * Task planning — one ticket in, the work a coding session would do out.
 *
 * This is what makes a **simulated** agent run specific to the ticket that
 * was delegated. Before it existed, `agentwork/sim.ts` narrated a hardcoded
 * script (a retry/jitter fix) whatever the ticket said, which made the
 * intelligence look fake because in sim mode it *was*. Now the sim session
 * asks the LLM port for a plan and narrates that — so `LLM_MODE=real` +
 * `GITHUB_MODE=sim` is genuine per-ticket reasoning with zero writes to
 * GitHub, and `LLM_MODE=sim` replays a per-ticket fixture.
 *
 * Two fields exist purely to keep the thing honest:
 *
 *  - **`generic`** — set when the planner does not actually know this ticket
 *    or this repository. The narration then *says so* instead of confidently
 *    naming files it invented. A generic plan is a fine outcome; a confident
 *    lie is not.
 *  - **`patch`** — the proposed unified diff, per file. The sim `GitPort`
 *    commits exactly these, so what the panel narrates and what the
 *    simulated PR contains cannot drift apart.
 * ------------------------------------------------------------------ */

export const taskPlanStepSchema = z.object({
  /** One line a human reading the ticket would want to see. */
  note: z.string().min(1),
  /** Monotonic 1-99. The runner owns 100 (the PR line). */
  pct: z.number().int().min(1).max(99),
})
export type TaskPlanStep = z.infer<typeof taskPlanStepSchema>

export const taskPlanFileSchema = z.object({
  path: z.string().min(1),
  /** Why this file is in scope, one clause. */
  why: z.string().default(''),
  /** Unified diff hunk(s). Additions/deletions are counted from it when the
   * planner does not supply them, so the numbers can never contradict it. */
  patch: z.string().default(''),
  additions: z.number().int().min(0).optional(),
  deletions: z.number().int().min(0).optional(),
})
export type TaskPlanFile = z.infer<typeof taskPlanFileSchema>

export const taskPlanOutputSchema = z.object({
  /** One sentence: the approach, in the session's own voice. */
  approach: z.string().default(''),
  steps: z.array(taskPlanStepSchema).min(1),
  files: z.array(taskPlanFileSchema).default([]),
  /** Becomes the pull-request body's summary. */
  summary: z.string().default(''),
  /** True when the planner had no real knowledge of this ticket or repo. */
  generic: z.boolean().default(false),
  /** Assumptions and open questions, surfaced in the run panel. */
  notes: z.array(z.string()).default([]),
})
export type TaskPlanOutput = z.infer<typeof taskPlanOutputSchema>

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
