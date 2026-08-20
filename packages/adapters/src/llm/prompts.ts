/**
 * Shared prompt/canonicalization layer for the LLM port.
 *
 * `canonicalize()` lives here (moved verbatim out of `fixture.ts`) so the
 * fixture adapter's cache keys and the real adapter's prompt bodies are derived
 * from *one* definition of "what this call's input is" — a fixture recorded from
 * a real run keys off exactly the payload the real adapter sent.
 */

export type Callsite =
  | 'draftTicket'
  | 'decomposeDiff'
  | 'reviewUnit'
  | 'driftCheck'
  | 'standupDigest'
  | 'triageIncident'
  | 'clarify'
  | 'ask'
  | 'decomposeSpec'
  | 'planTaskWork'

/** Strips volatile fields (ids/seq/timestamps) before hashing so fixture keys
 * survive reseeds — canonicalization per spec §6. */
export function canonicalize(input: unknown): string {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip)
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, val] of Object.entries(v)) {
        if (['id', 'seq', 'createdAt', 'updatedAt', 'ts'].includes(k)) continue
        out[k] = strip(val)
      }
      return out
    }
    return v
  }
  return JSON.stringify(strip(input), Object.keys(strip(input) as object).sort())
}

/** Kept small and provider-agnostic: the real adapter runs the Claude Code CLI
 * with zero tools, so this is the only steering the model gets. */
export const SYSTEM_PROMPT = [
  'You are Relay, an engineering work-tracker analysis engine.',
  'You perform one classification or extraction task per request.',
  'You have no tools and must not ask questions.',
  'Reply with exactly one JSON object matching the requested shape.',
  'No prose before or after it, no markdown code fences, no explanation of the JSON.',
].join(' ')

interface Template {
  /** What the model is being asked to do. */
  task: string
  /** Literal description of the required output shape (mirrors the zod schema). */
  shape: string
  /** Extra rules that keep output aligned with the reducers downstream. */
  rules?: string[]
}

/**
 * One template per LLMPort method. The shapes are hand-mirrored from
 * `packages/shared/src/llm.ts`'s zod schemas — if a schema changes, change the
 * matching `shape` here (the zod parse is the backstop either way).
 */
export const TEMPLATES: Record<Callsite, Template> = {
  draftTicket: {
    task: 'Draft an engineering ticket from a Slack thread. Pick the single best-fitting team from the provided list.',
    shape:
      '{"title": string, "description": string, "priority": 1 | 2 | 3 | 4, "teamKey": string, "assigneeHandle"?: string, "needsClarification": boolean, "questions": string[]}',
    rules: [
      'priority: 1=urgent, 2=high, 3=medium, 4=low.',
      'teamKey MUST be one of the `key` values in the provided teams list.',
      'description should be short markdown with Repro/Impact lines when the thread supports them.',
      'Set needsClarification true and populate questions only when the thread genuinely lacks what an engineer needs to start.',
    ],
  },
  decomposeDiff: {
    task: 'Split the remaining (not-yet-bucketed) files of a pull request into coherent review units and rate each unit\'s risk.',
    shape:
      '{"units": [{"name": string, "files": string[], "risk": "low" | "medium" | "high", "reasoning": string}]}',
    rules: [
      'Every path in `files` MUST be copied exactly from the provided `rest` file list.',
      'Cover every provided file exactly once across all units.',
      'risk high = touches auth, money movement, migrations, or public API contracts. risk low = mechanical//formatting/test-only change.',
      'name is a short human label like "retry backoff policy", not a filename.',
      'reasoning is one sentence a reviewer can act on.',
    ],
  },
  reviewUnit: {
    task: 'Review one unit of a pull request and report concrete findings.',
    shape:
      '{"findings": [{"path": string, "line"?: number, "severity": "info" | "warn" | "blocker", "text": string}]}',
    rules: [
      'path MUST be one of the unit\'s file paths.',
      'Only report findings you can point at in the provided diff. Return an empty array if the unit looks fine.',
      'blocker = would break correctness or security if merged.',
    ],
  },
  driftCheck: {
    task: 'Decide whether a pull request stayed inside the scope of its linked ticket.',
    shape: '{"inScope": boolean, "warnings": string[]}',
    rules: [
      'inScope false means the PR does work the ticket never asked for.',
      'Each warning names the specific out-of-scope change. Empty array when there is nothing to flag.',
    ],
  },
  standupDigest: {
    task: 'Write a team standup digest from the day\'s raw Relay events.',
    shape: '{"markdown": string}',
    rules: [
      'Group as Shipped / Moved / Blocked, and call out agent activity separately.',
      'Reference work items by their identifier (e.g. PAY-12). Never invent identifiers that are not in the events.',
      'Keep it under 12 lines. `markdown` is a single string with \\n newlines.',
    ],
  },
  triageIncident: {
    task: 'Triage a production alert against recent deploys and similar past incidents.',
    shape: '{"summary": string, "suspectedCause"?: string, "severity": "sev1" | "sev2" | "sev3"}',
    rules: [
      'sev1 = customer-facing money/auth outage, sev2 = degraded, sev3 = noisy or contained.',
      'Only name a suspectedCause when a provided deploy or similar incident actually supports it.',
    ],
  },
  clarify: {
    task: 'Decide whether a Slack thread needs clarifying questions before a ticket can be filed.',
    shape: '{"needed": boolean, "questions": string[]}',
    rules: ['At most three questions, each answerable in one line.'],
  },
  ask: {
    task:
      "Answer a human's question about the state of an engineering work graph, using only the provided context, " +
      'and propose the actions Relay should offer them next.',
    shape:
      '{"answer": string, "citations": [{"identifier": string, "why": string}], ' +
      '"actions": [{"label": string, "kind": "navigate" | "create_item" | "patch_item" | "assign" | "resolve_attention", "payload": object}]}',
    rules: [
      'Use ONLY facts present in `context`. Never invent an identifier, a person, an agent, a number or a date.',
      'If the context does not contain the answer, say so plainly in one or two lines and return no citations.',
      'answer is short markdown, under 12 lines. Only **bold** and `code` render — no headings, tables, links or lists of more than five items.',
      'Be specific: name identifiers, states, people and numbers from the context rather than describing them in general terms.',
      'Every citation identifier MUST appear verbatim in the context (e.g. "PAY-3"). `why` is one clause on what that issue contributes to the answer.',
      'actions are proposals a human clicks. Relay executes them; you never do. Never claim to have done anything.',
      'Action payloads: navigate {"identifier"} or {"to"} (one of /inbox /issues /board /triage /projects /agents /reports); ' +
        'create_item {"teamKey","title","description"?,"priority"?}; patch_item {"identifier","priority"? |"stateName"? |"blocked"?}; ' +
        'assign {"identifier","assignee"? |"delegate"?}; resolve_attention {"ref"} using an attention item\'s `ref` from the context.',
      'At most three actions, and none at all when the question is purely informational.',
      'Write labels as short sentences a human would click: "Open PAY-3", "File it for Checkout", "Raise PAY-2 to urgent".',
    ],
  },
  decomposeSpec: {
    task:
      'Break a technical specification into one Epic, its Stories, and the Tasks under each Story, ' +
      'and state the blocking dependencies between them. Each Task must be small enough for one engineer ' +
      '(or one coding agent) to finish in a single pull request.',
    shape:
      '{"epic": {"key": string, "title": string, "summary": string, "acceptanceCriteria": string[], ' +
      '"specExcerpt": string, "sectionTitle": string, "files": string[], "teamKey"?: string, ' +
      '"blocks": string[], "blockedBy": string[], "stories": [{ …same fields…, "tasks": [{ …same fields…, "estimate"?: 1|2|3|5|8 }] }]}, ' +
      '"notes": string[]}',
    rules: [
      'Every node needs a `key`: a short kebab-case slug, unique across the whole plan (e.g. "migrate-enum", "dag-scheduler").',
      '`blocks` and `blockedBy` contain ONLY `key` values that appear elsewhere in this same plan. Never a title, never an index.',
      'Only state a dependency that is real — B blockedBy A means B cannot be started or tested until A exists. Most tasks are independent; say so by leaving both arrays empty.',
      'Never create a cycle. If two things are mutually dependent, they are one task — merge them.',
      '`specExcerpt` MUST be copied verbatim from the specification text, 1-6 sentences, and must be the passage that actually specifies this node. Do not paraphrase and do not invent. `sectionTitle` is the nearest heading above it.',
      '`acceptanceCriteria` on a Task is 2-5 checkable statements ("`pnpm verify` passes", "a cycle in the DAG is refused with a named error"), written so someone who has never read the spec can tell when the task is done.',
      '`files` lists likely paths, directories or areas to touch, taken from the spec when it names them. Empty array if the spec genuinely does not say.',
      'Prefer incremental slices: 3-6 Stories, and 2-5 Tasks per Story. Do not emit a single Task that rewrites everything, and do not pad the plan with make-work.',
      '`teamKey` MUST be one of the `key` values in the provided teams list, or omitted.',
      'summary is one or two sentences. Titles are imperative and specific ("Add epic/story/task to the work_item_type enum"), never "Part 1".',
      '`notes` records what you assumed and what the spec left open — the human reviewing this plan reads it before accepting.',
    ],
  },
  planTaskWork: {
    task:
      'Plan the code change one engineering ticket needs in a specific repository, as a coding session would narrate it: ' +
      'an ordered list of progress notes, the files it would touch, and the diff it proposes.',
    shape:
      '{"approach": string, "steps": [{"note": string, "pct": 1-99}], ' +
      '"files": [{"path": string, "why": string, "patch": string, "additions"?: number, "deletions"?: number}], ' +
      '"summary": string, "generic": boolean, "notes": string[]}',
    rules: [
      'Ground every path in `repoFiles`, which is the repository\'s actual file list. Prefer changing a file that exists.',
      'You may propose a new file, but only where an existing directory in `repoFiles` makes it the obvious home for it.',
      'If `repoFiles` is empty or nothing in it plausibly relates to this ticket, set `generic` true, keep `files` empty or minimal, and say plainly in `steps` and `notes` that you could not ground the plan in this repository. Never invent a path to look confident.',
      'Write `steps` in the first person, past or present, the way a session narrates: 4-6 notes, ascending `pct`, the last one below 100 (Relay owns the final 100%).',
      'The first step should state the plan; later steps should state what was changed and what was tested.',
      'Every `patch` is a real unified-diff hunk (`@@ -a,b +c,d @@` then context/`+`/`-` lines) for that one file. Do not put more than one file in a patch.',
      '`summary` is short markdown used as the pull-request body: one line per file, what changed and why.',
      'Stay inside the ticket. If you touch something the ticket did not ask for, say so in the matching step — Relay flags out-of-scope changes for a human either way.',
      '`notes` records what you assumed and what you could not verify without running the suite.',
    ],
  },
}

const MAX_PATCH_CHARS = 4000
const MAX_PROMPT_CHARS = 120_000

/** Caps `patch` bodies so one enormous file can't blow up the prompt (or the
 * context window). Truncation is marked inline so the model knows it happened. */
function trimPatches(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(trimPatches)
  if (input && typeof input === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(input)) {
      if (k === 'patch' && typeof v === 'string' && v.length > MAX_PATCH_CHARS) {
        out[k] = v.slice(0, MAX_PATCH_CHARS) + `\n… [truncated ${v.length - MAX_PATCH_CHARS} chars]`
      } else {
        out[k] = trimPatches(v)
      }
    }
    return out
  }
  return input
}

/** Builds the single user message sent to the CLI for `callsite`. */
export function buildPrompt(callsite: Callsite, input: unknown): string {
  const t = TEMPLATES[callsite]
  const body = JSON.stringify(trimPatches(input), null, 2)
  const rules = t.rules?.length ? `\nRules:\n${t.rules.map((r) => `- ${r}`).join('\n')}\n` : '\n'
  const prompt = [
    `Task (${callsite}): ${t.task}`,
    rules,
    `Required output shape (JSON, exactly these keys):\n${t.shape}`,
    '',
    'Input:',
    body,
    '',
    'Respond with only the JSON object.',
  ].join('\n')
  return prompt.length > MAX_PROMPT_CHARS
    ? prompt.slice(0, MAX_PROMPT_CHARS) + '\n… [input truncated]\nRespond with only the JSON object.'
    : prompt
}

/**
 * Pulls the JSON object out of a model reply. Tolerates ```json fences and
 * incidental prose on either side; throws when there is no parseable object
 * (callers treat a throw exactly like a schema mismatch — degrade, never guess).
 */
export function extractJson(text: string): unknown {
  const cleaned = text.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim()
  const candidates = [cleaned]
  const first = cleaned.indexOf('{')
  const last = cleaned.lastIndexOf('}')
  if (first >= 0 && last > first) candidates.push(cleaned.slice(first, last + 1))
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c)
      if (parsed && typeof parsed === 'object') return parsed
    } catch {
      /* try the next candidate */
    }
  }
  throw new Error(`LLM reply contained no parseable JSON object (got ${text.slice(0, 200)}…)`)
}
