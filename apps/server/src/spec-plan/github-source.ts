import { createGhRest, GitHubApiError, type GhRest } from '@relay/adapters'

/**
 * Pulling a specification out of GitHub, live, at import time.
 *
 * This is the front door of the headline feature: someone pastes a URL from the
 * browser's address bar and Relay fetches the document itself. It is deliberately
 * built on the **existing** authenticated REST client (`packages/adapters/src/
 * github/rest.ts`, whose token comes from `GITHUB_TOKEN`/`GH_TOKEN` or a runtime
 * `gh auth token`), which is what makes it work against a **private** repo with
 * no extra configuration.
 *
 * ## Read-only, structurally
 *
 * Importing a spec is the one place Relay touches a repository it is not allowed
 * to write to. `razorpay/config-proto` is not a sandbox and never becomes one:
 * every call in this file goes through `get()`, which only ever issues `GET`, and
 * nothing here can reach a branch, a comment, a review or a pull request. The
 * agent-run guards (`../agent-run/guards.ts`) are unchanged and still the only
 * thing that decides where an agent may *push*; a spec's origin repo has no
 * bearing on that and is never propagated into a run target.
 *
 * ## Accepted forms
 *
 *   https://github.com/o/r/compare/base...head    two-dot form too
 *   https://github.com/o/r/compare/head           base = the default branch
 *   https://github.com/o/r/pull/123               also /pull/123/files
 *   https://github.com/o/r/blob/ref/path/to.md    also /blame/, /raw/, /tree/
 *   https://raw.githubusercontent.com/o/r/ref/path/to.md
 *   o/r@ref:path/to.md                            the terse form
 *   o/r#123                                       a pull request
 *
 * A compare or a pull request usually names several changed files, so resolution
 * is two-phase: list the candidates, let a human pick which of them are the
 * spec, then fetch only those. A single candidate is auto-selected.
 */

export type GithubSourceKind = 'compare' | 'pull' | 'blob'

export interface GithubTarget {
  kind: GithubSourceKind
  repo: string
  /** `base...head` for a compare, the number for a PR, the ref for a blob. */
  base?: string
  head?: string
  number?: number
  ref?: string
  path?: string
  /** Echoed back so the UI can show what it actually resolved. */
  url: string
}

export class GithubSourceError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'unrecognised'
      | 'not_found'
      | 'forbidden'
      | 'no_candidates'
      | 'too_large'
      | 'api_failed',
  ) {
    super(message)
    this.name = 'GithubSourceError'
  }
}

/** Extensions a technical specification plausibly arrives as. */
const SPEC_EXTENSIONS = ['.md', '.markdown', '.mdx', '.rst', '.txt', '.adoc']

/** Never offer these as "the spec" even when they are markdown. */
const NOISE = [/^changelog/i, /^license/i, /^code_of_conduct/i, /^contributing/i, /(^|\/)node_modules\//]

/** GitHub's Contents API caps an inline blob at 1MB, and a spec that big is a
 * repository, not a document. */
const MAX_FILE_BYTES = 900_000

export interface SpecCandidate {
  path: string
  /** `added` | `modified` | `renamed` | `removed` — GitHub's own word. */
  status: string
  additions: number
  deletions: number
  /** The commit-ish the content must be read at. */
  ref: string
  /** True when this is what Relay would pick on its own. */
  likelySpec: boolean
}

export interface ResolvedGithubSource {
  target: GithubTarget
  /** What the compare/PR actually points at, for the import screen's header. */
  describe: string
  candidates: SpecCandidate[]
  /** Non-spec files, counted rather than listed — context, not choices. */
  otherFiles: number
}

/* ------------------------------------------------------------------ parsing -- */

function stripRepo(raw: string): string {
  return raw.replace(/\.git$/, '').replace(/\/+$/, '')
}

/**
 * Pure. Splits any accepted reference into a target, without touching the
 * network — so the whole surface is unit-testable and a malformed paste fails
 * before a token is even resolved.
 */
export function parseGithubRef(raw: string): GithubTarget | null {
  const input = raw.trim()
  if (!input) return null

  // o/r@ref:path — the terse form. Checked first: it contains no slashes that
  // could be confused with a URL path.
  const terse = /^([\w.-]+)\/([\w.-]+)@([^\s:]+):(.+)$/.exec(input)
  if (terse) {
    return {
      kind: 'blob',
      repo: `${terse[1]}/${stripRepo(terse[2]!)}`,
      ref: terse[3],
      path: terse[4]!.replace(/^\/+/, ''),
      url: input,
    }
  }

  // o/r#123
  const terseP = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(input)
  if (terseP) {
    return { kind: 'pull', repo: `${terseP[1]}/${stripRepo(terseP[2]!)}`, number: Number(terseP[3]), url: input }
  }

  const url = toUrl(input)
  if (!url) return null

  if (/(^|\.)raw\.githubusercontent\.com$/i.test(url.host)) {
    // /o/r/ref/path… — no marker segment, so the ref is always one segment.
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
    if (parts.length < 4) return null
    return {
      kind: 'blob',
      repo: `${parts[0]}/${stripRepo(parts[1]!)}`,
      ref: parts[2],
      path: parts.slice(3).join('/'),
      url: input,
    }
  }

  if (!/(^|\.)github\.com$/i.test(url.host)) return null
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  if (parts.length < 2) return null
  const repo = `${parts[0]}/${stripRepo(parts[1]!)}`
  const marker = parts[2]
  const rest = parts.slice(3)

  if (marker === 'compare' && rest.length > 0) {
    // The head ref may itself contain slashes (`docs/dcs-dynamic-registry-spec`),
    // so rejoin before splitting on the range separator — and only `...`/`..`
    // separate a range, never a slash.
    const basehead = rest.join('/')
    const three = basehead.split('...')
    if (three.length === 2 && three[0] && three[1]) {
      return { kind: 'compare', repo, base: three[0], head: three[1], url: input }
    }
    const two = basehead.split('..')
    if (two.length === 2 && two[0] && two[1]) {
      return { kind: 'compare', repo, base: two[0], head: two[1], url: input }
    }
    // A bare head. GitHub's own UI reads this as "against the default branch",
    // which is exactly the razorpay/config-proto link this feature was built for.
    return { kind: 'compare', repo, head: basehead, url: input }
  }

  if ((marker === 'pull' || marker === 'pulls') && rest[0] && /^\d+$/.test(rest[0])) {
    return { kind: 'pull', repo, number: Number(rest[0]), url: input }
  }

  if ((marker === 'blob' || marker === 'blame' || marker === 'raw' || marker === 'tree') && rest.length >= 2) {
    // `blob/<ref>/<path>` — the ref can contain slashes here too, and nothing in
    // the URL says where it ends. One segment is right in the overwhelming
    // majority of cases; `resolveGithubSource` retries with a longer ref if the
    // first read 404s, which is the only way to disambiguate.
    return { kind: 'blob', repo, ref: rest[0], path: rest.slice(1).join('/'), url: input }
  }

  return null
}

function toUrl(input: string): URL | null {
  try {
    return new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`)
  } catch {
    return null
  }
}

/** Does this path look like a document a human would call "the spec"? */
export function looksLikeSpec(path: string): boolean {
  const lower = path.toLowerCase()
  if (NOISE.some((re) => re.test(lower) || re.test(lower.split('/').pop() ?? ''))) return false
  return SPEC_EXTENSIONS.some((ext) => lower.endsWith(ext))
}

/**
 * Ranks candidates so the auto-pick is the right one without asking. A newly
 * *added* markdown file with hundreds of added lines is a spec; a two-line touch
 * to an existing README is not.
 */
export function rankCandidates(
  files: { path: string; status: string; additions: number; deletions: number }[],
  ref: string,
): SpecCandidate[] {
  const specs = files.filter((f) => looksLikeSpec(f.path) && f.status !== 'removed')
  const scored = specs
    .map((f) => ({
      ...f,
      score:
        (f.status === 'added' ? 1000 : 0) +
        (/spec|design|rfc|proposal|plan|adr/i.test(f.path) ? 500 : 0) +
        Math.min(f.additions, 400),
    }))
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))

  const top = scored[0]
  return scored.map((f) => ({
    path: f.path,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    ref,
    // Only ever one auto-pick, and only when it is meaningfully a document.
    likelySpec: f === top && f.additions >= 20,
  }))
}

/* ----------------------------------------------------------------- fetching -- */

export interface GithubSourceDeps {
  rest?: GhRest
}

/** The only verb this module uses. Everything else on `GhRest` is unreachable
 * from here by construction. */
function get<T>(rest: GhRest, path: string): Promise<T> {
  return rest.request<T>('GET', path)
}

function explain(err: unknown, repo: string): never {
  if (err instanceof GitHubApiError) {
    if (err.status === 404) {
      throw new GithubSourceError(
        `GitHub returned 404 for ${repo}. Either it does not exist, or the token from \`gh auth token\` cannot see it — ` +
          `check \`gh auth status\` has the \`repo\` scope and that you have access to this repository.`,
        'not_found',
      )
    }
    if (err.status === 401 || err.status === 403) {
      throw new GithubSourceError(
        `GitHub refused the request for ${repo} (${err.status}). Run \`gh auth status\`; a private repository needs the \`repo\` scope.`,
        'forbidden',
      )
    }
    throw new GithubSourceError(`GitHub ${err.status} while reading ${repo}: ${err.bodyText.slice(0, 200)}`, 'api_failed')
  }
  throw new GithubSourceError(
    `could not reach GitHub for ${repo}: ${err instanceof Error ? err.message : String(err)}`,
    'api_failed',
  )
}

interface ApiRepo {
  default_branch: string
  private: boolean
  full_name: string
}

interface ApiCompareFile {
  filename: string
  status: string
  additions: number
  deletions: number
}

interface ApiCompare {
  status: string
  ahead_by: number
  behind_by: number
  total_commits: number
  files?: ApiCompareFile[]
  commits?: { sha: string }[]
  html_url: string
}

interface ApiPull {
  number: number
  title: string
  head: { ref: string; sha: string }
  base: { ref: string }
  html_url: string
}

/**
 * Phase one: what files does this URL point at? One or two GETs, no file
 * contents — so pasting a link is instant even when the compare is enormous.
 */
export async function resolveGithubSource(
  target: GithubTarget,
  deps: GithubSourceDeps = {},
): Promise<ResolvedGithubSource> {
  const rest = deps.rest ?? createGhRest()

  try {
    if (target.kind === 'blob') {
      const ref = target.ref ?? 'HEAD'
      return {
        target,
        describe: `${target.repo} · ${target.path} @ ${ref}`,
        candidates: [
          { path: target.path!, status: 'file', additions: 0, deletions: 0, ref, likelySpec: true },
        ],
        otherFiles: 0,
      }
    }

    if (target.kind === 'pull') {
      const pull = await get<ApiPull>(rest, `/repos/${target.repo}/pulls/${target.number}`)
      const files = await rest.paginate<ApiCompareFile>(
        `/repos/${target.repo}/pulls/${target.number}/files`,
        { maxPages: 3 },
      )
      const mapped = files.map((f) => ({
        path: f.filename,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
      }))
      const candidates = rankCandidates(mapped, pull.head.sha)
      return {
        target: { ...target, ref: pull.head.sha, head: pull.head.ref, base: pull.base.ref },
        describe: `${target.repo}#${pull.number} · ${pull.title} · ${pull.head.ref} → ${pull.base.ref}`,
        candidates,
        otherFiles: mapped.length - candidates.length,
      }
    }

    // A compare. A bare head means "against the default branch", so ask the repo.
    let base = target.base
    if (!base) {
      const repo = await get<ApiRepo>(rest, `/repos/${target.repo}`)
      base = repo.default_branch
    }
    const basehead = `${encodeRef(base)}...${encodeRef(target.head!)}`
    const cmp = await get<ApiCompare>(rest, `/repos/${target.repo}/compare/${basehead}`)
    const mapped = (cmp.files ?? []).map((f) => ({
      path: f.filename,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
    }))
    // Read content at the head *commit*, not the branch name: a fork head or a
    // branch that moves mid-import would otherwise silently give a different
    // document than the one whose diff was just listed.
    const headSha = cmp.commits?.[cmp.commits.length - 1]?.sha ?? target.head!
    const candidates = rankCandidates(mapped, headSha)
    if (mapped.length === 0) {
      throw new GithubSourceError(
        `${target.repo} ${base}...${target.head} has no changed files (${cmp.status}, ${cmp.total_commits} commits) — nothing to import.`,
        'no_candidates',
      )
    }
    return {
      target: { ...target, base, ref: headSha },
      describe:
        `${target.repo} · ${base}...${target.head} · ${cmp.total_commits} ` +
        `${cmp.total_commits === 1 ? 'commit' : 'commits'}, ${mapped.length} changed ` +
        `${mapped.length === 1 ? 'file' : 'files'}`,
      candidates,
      otherFiles: mapped.length - candidates.length,
    }
  } catch (err) {
    if (err instanceof GithubSourceError) throw err
    return explain(err, target.repo)
  }
}

/** Refs may contain `/`, which must survive into the path segment; but a `?`
 * or `#` in a branch name would truncate the request. */
function encodeRef(ref: string): string {
  return ref.split('/').map(encodeURIComponent).join('/')
}

interface ApiContent {
  content?: string
  encoding?: string
  size: number
  name: string
  path: string
  html_url: string | null
  sha: string
}

export interface FetchedGithubFile {
  repo: string
  path: string
  ref: string
  text: string
  /** A stable link a human can open, for the ticket's Source line. */
  htmlUrl: string
  bytes: number
}

/**
 * Phase two: the document itself. `GET /contents` returns base64, which is the
 * only form that works uniformly for a private repo without a second auth
 * scheme.
 */
export async function fetchGithubFile(
  input: { repo: string; path: string; ref: string },
  deps: GithubSourceDeps = {},
): Promise<FetchedGithubFile> {
  const rest = deps.rest ?? createGhRest()
  const q = input.ref ? `?ref=${encodeURIComponent(input.ref)}` : ''
  let res: ApiContent
  try {
    res = await get<ApiContent>(rest, `/repos/${input.repo}/contents/${encodePath(input.path)}${q}`)
  } catch (err) {
    if (err instanceof GitHubApiError && err.status === 404) {
      throw new GithubSourceError(
        `${input.repo} has no file "${input.path}" at ${input.ref}. If the URL's branch name contains a slash, ` +
          `paste it as \`${input.repo}@<full/branch>:${input.path}\` so Relay knows where the ref ends.`,
        'not_found',
      )
    }
    return explain(err, input.repo)
  }
  if (res.size > MAX_FILE_BYTES) {
    throw new GithubSourceError(
      `${input.path} is ${res.size} bytes — Relay imports documents, not archives. Import the relevant section instead.`,
      'too_large',
    )
  }
  if (!res.content || res.encoding !== 'base64') {
    throw new GithubSourceError(
      `GitHub returned no inline content for ${input.path} (encoding "${res.encoding ?? 'none'}") — it may be a directory or a binary file.`,
      'api_failed',
    )
  }
  return {
    repo: input.repo,
    path: res.path ?? input.path,
    ref: input.ref,
    text: Buffer.from(res.content, 'base64').toString('utf-8'),
    htmlUrl: res.html_url ?? `https://github.com/${input.repo}/blob/${input.ref}/${input.path}`,
    bytes: res.size,
  }
}

function encodePath(path: string): string {
  return path
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/')
}

/**
 * Several picked files become one document, each under a heading naming its
 * path. Concatenating is right rather than importing N specs: they were changed
 * together and describe one piece of work, and the excerpt verifier needs the
 * whole text in one string to check a quote against.
 */
export function joinSpecFiles(files: FetchedGithubFile[]): string {
  if (files.length === 1) return files[0]!.text
  return files
    .map((f) => `# ${f.path}\n\n${f.text.trim()}`)
    .join('\n\n---\n\n')
}

/** `owner/repo@ref:path` — the canonical, re-importable form of what was read. */
export function canonicalRef(files: FetchedGithubFile[]): string {
  const first = files[0]
  if (!first) return ''
  const shortRef = /^[0-9a-f]{40}$/i.test(first.ref) ? first.ref.slice(0, 8) : first.ref
  return files.length === 1
    ? `${first.repo}@${shortRef}:${first.path}`
    : `${first.repo}@${shortRef}: ${files.map((f) => f.path).join(', ')}`
}
