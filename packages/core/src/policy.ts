import { z } from 'zod'
import { parse as parseYaml } from 'yaml'

export type Risk = 'low' | 'medium' | 'high'
export type Verdict = 'auto_cleared' | 'agent_review' | 'needs_human'

export interface PRFile {
  path: string
  additions: number
  deletions: number
  patch?: string
}

export interface RiskPolicy {
  buckets: { name: string; globs: string[]; verdict?: Verdict }[]
  needsHumanGlobs: string[]
  incidentGlobs: string[]
}

const policySchema = z.object({
  buckets: z.array(
    z.object({
      name: z.string(),
      globs: z.array(z.string()),
      verdict: z.enum(['auto_cleared', 'agent_review', 'needs_human']).optional(),
    }),
  ),
  needsHumanGlobs: z.array(z.string()).default([]),
  incidentGlobs: z.array(z.string()).default([]),
})

/** Minimal glob matcher: supports `**`, `*`, and literal path segments — enough
 * for policy/risk.yaml's path-prefix + extension globs without a dependency. */
function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '§DOUBLESTAR_SLASH§') // "**/x" also matches "x" (zero dirs)
    .replace(/\*\*/g, '§DOUBLESTAR§')
    .replace(/\*/g, '[^/]*')
    .replace(/§DOUBLESTAR_SLASH§/g, '(?:.*/)?')
    .replace(/§DOUBLESTAR§/g, '.*')
  return new RegExp(`^${escaped}$`)
}

export function loadPolicy(yamlText: string): RiskPolicy {
  return policySchema.parse(parseYaml(yamlText))
}

export function bucketFiles(
  p: RiskPolicy,
  files: PRFile[],
): { bucketed: Record<string, PRFile[]>; rest: PRFile[] } {
  const bucketed: Record<string, PRFile[]> = {}
  const rest: PRFile[] = []
  for (const file of files) {
    const bucket = p.buckets.find((b) => b.globs.some((g) => globToRegExp(g).test(file.path)))
    if (bucket) {
      ;(bucketed[bucket.name] ??= []).push(file)
    } else {
      rest.push(file)
    }
  }
  return { bucketed, rest }
}

/** Pure policy application. Unknown/parse-failure inputs must resolve to
 * needs_human upstream (never here) — false-block beats false-clear. */
export function applyPolicy(
  p: RiskPolicy,
  unit: { name: string; files: PRFile[]; risk: Risk },
): Verdict {
  const bucket = p.buckets.find((b) => unit.files.some((f) => b.globs.some((g) => globToRegExp(g).test(f.path))))
  if (bucket?.verdict) return bucket.verdict

  const touchesNeedsHuman = unit.files.some((f) =>
    p.needsHumanGlobs.some((g) => globToRegExp(g).test(f.path)),
  )
  if (touchesNeedsHuman || unit.risk === 'high') return 'needs_human'
  return 'agent_review'
}
