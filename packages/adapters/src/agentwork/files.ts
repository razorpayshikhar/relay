import { readdirSync, existsSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

/**
 * The sandbox checkout's real file list.
 *
 * A simulated run's whole credibility problem was that it named files. Passing
 * the repository's actual listing into `LLMPort.planTaskWork` is the cheapest
 * possible grounding: the planner proposes paths that exist, and the sim
 * adapter can tell the human which proposed paths are new. When the checkout
 * is missing the list is empty, which the planner is told means "say you could
 * not ground this" — not "make something up".
 *
 * Deliberately a plain recursive readdir rather than `git ls-files`: no child
 * process, works on a checkout with no commits, and the result is sorted so
 * two runs on the same tree pass identical input to the LLM (which is what
 * keeps the fixture path deterministic).
 */

/** Directories never worth showing a planner, and expensive to walk. */
const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  'tmp',
  '.next',
  '.turbo',
  '.claude',
  'target',
  'vendor',
  '__pycache__',
])

export interface ListRepoFilesOptions {
  /** Hard cap, so a fat checkout can't blow up the prompt. */
  limit?: number
  maxDepth?: number
}

export function listRepoFiles(dir: string, opts: ListRepoFilesOptions = {}): string[] {
  const limit = opts.limit ?? 400
  const maxDepth = opts.maxDepth ?? 6
  if (!dir || !existsSync(dir)) return []
  try {
    if (!statSync(dir).isDirectory()) return []
  } catch {
    return []
  }

  const out: string[] = []
  const walk = (abs: string, depth: number): void => {
    if (out.length >= limit || depth > maxDepth) return
    let entries: ReturnType<typeof readdirSync>
    try {
      entries = readdirSync(abs, { withFileTypes: true }) as never
    } catch {
      return
    }
    // Sorted at every level, so the listing is stable across filesystems.
    const sorted = [...(entries as unknown as { name: string; isDirectory(): boolean; isFile(): boolean }[])].sort(
      (a, b) => a.name.localeCompare(b.name),
    )
    for (const entry of sorted) {
      if (out.length >= limit) return
      if (entry.name.startsWith('.') && entry.name !== '.mcp.json') continue
      const child = join(abs, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        walk(child, depth + 1)
      } else if (entry.isFile()) {
        out.push(relative(dir, child).split(sep).join('/'))
      }
    }
  }
  walk(dir, 0)
  return out
}
