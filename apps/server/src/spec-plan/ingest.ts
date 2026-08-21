import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { isAbsolute, resolve, basename } from 'node:path'
import {
  canonicalRef,
  fetchGithubFile,
  GithubSourceError,
  joinSpecFiles,
  parseGithubRef,
  resolveGithubSource,
} from './github-source'

/**
 * Getting a tech spec into Relay. Four ways in, one shape out.
 *
 *   github  a GitHub compare / pull-request / blob URL, or `o/r@ref:path` —
 *           fetched live through the already-authenticated REST adapter, so it
 *           works on a **private** repo. This is the headline path: paste the
 *           link from the address bar and Relay reads the document itself.
 *           Read-only by construction — see `./github-source.ts`.
 *   paste   the text, straight from the import screen
 *   file    a path on this machine (the repo's own `.hash/specs/*.md`, a
 *           checked-out design doc)
 *   aidocs  an aidocs URL or bare doc id — pulled with the `aidocs` CLI, which
 *           is already authenticated on this machine. Deliberately *not*
 *           fetched over HTTP: aidocs serves an app shell, so scraping the URL
 *           returns JavaScript, not the document.
 */

export type SpecSourceKind = 'paste' | 'file' | 'aidocs' | 'github'

export const specSourceKinds: readonly SpecSourceKind[] = ['github', 'paste', 'file', 'aidocs']

export function isSpecSourceKind(raw: unknown): raw is SpecSourceKind {
  return typeof raw === 'string' && (specSourceKinds as readonly string[]).includes(raw)
}

export interface IngestedSpec {
  kind: SpecSourceKind
  title: string
  ref: string
  text: string
  hash: string
  /** Where the document can be read in a browser. Only GitHub sources have one. */
  sourceUrl?: string
}

export class SpecIngestError extends Error {
  constructor(
    message: string,
    readonly code: 'empty' | 'unreadable' | 'aidocs_failed' | 'bad_ref' | 'too_large' | 'github_failed',
  ) {
    super(message)
    this.name = 'SpecIngestError'
  }
}

/** A spec longer than this is not a spec, it is a repository. */
const MAX_CHARS = 400_000

export function hashSpec(text: string): string {
  return createHash('sha256').update(normalizeText(text)).digest('hex')
}

/** Collapses trailing whitespace and CRLF so the same document imported from a
 * file and from a paste hashes identically. */
export function normalizeText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').trim()
}

/**
 * First markdown heading, else the first non-empty line, else the ref's
 * basename. Titles matter here — the epic is named after the document.
 */
export function deriveTitle(text: string, ref: string): string {
  for (const line of text.split('\n')) {
    const heading = /^#{1,3}\s+(.+)$/.exec(line.trim())
    if (heading) return truncate(heading[1]!.trim(), 120)
  }
  const firstLine = text.split('\n').map((l) => l.trim()).find((l) => l.length > 0)
  if (firstLine) return truncate(firstLine.replace(/^[#*\-\s]+/, ''), 120)
  return ref ? basename(ref) : 'Untitled spec'
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s
}

/** `https://aidocs…/documents/doc_abc123` / `…?doc=doc_abc` / bare `doc_abc`. */
export function parseAidocsRef(raw: string): string | null {
  const trimmed = raw.trim()
  if (/^doc_[A-Za-z0-9_-]+$/.test(trimmed)) return trimmed
  const inPath = /\bdoc_[A-Za-z0-9_-]+/.exec(trimmed)
  if (inPath && /aidocs|^https?:\/\//i.test(trimmed)) return inPath[0]
  return null
}

/** Strips tags/entities out of aidocs' HTML so the model reads prose, not markup. */
export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/(h[1-6])>/gi, '\n\n')
    .replace(/<(h[1-6])[^>]*>/gi, (_m, tag: string) => `\n\n${'#'.repeat(Number(tag[1]))} `)
    .replace(/<li[^>]*>/gi, '\n- ')
    // `li` is deliberately absent: the opening tag already starts the line, so
    // closing it too put a blank line between every bullet.
    .replace(/<\/(p|div|tr|ul|ol|table|section|pre|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export type Exec = (
  cmd: string,
  args: string[],
) => Promise<{ stdout: string; stderr: string; code: number | null }>

const defaultExec: Exec = (cmd, args) =>
  new Promise((res) => {
    execFile(cmd, args, { maxBuffer: 32 * 1024 * 1024, timeout: 60_000 }, (err, stdout, stderr) => {
      res({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code: err ? ((err as never as { code?: number }).code ?? 1) : 0 })
    })
  })

export interface IngestInput {
  kind: SpecSourceKind
  /** Required for `paste`. */
  text?: string
  /** Required for `file` (a path), `aidocs` (a url or doc id) and `github`
   * (a compare/pull/blob URL or `o/r@ref:path`). */
  ref?: string
  /** `github` only: the changed files a human picked as the spec. Empty means
   * "whatever Relay would have picked on its own". */
  paths?: string[]
  /** Overrides the derived title. */
  title?: string
}

export interface IngestDeps {
  exec?: Exec
  readTextFile?: (path: string) => Promise<string>
  /** Roots a relative `file` path resolves against. Defaults to the repo. */
  cwd?: string
  aidocsBin?: string
  /** Seam for the GitHub path so tests never touch the network. */
  github?: GithubIngestDeps
}

/** Injected so `ingestSpec` stays testable without a token or a socket. */
export interface GithubIngestDeps {
  resolve?: typeof resolveGithubSource
  fetchFile?: typeof fetchGithubFile
}

export async function ingestSpec(input: IngestInput, deps: IngestDeps = {}): Promise<IngestedSpec> {
  const exec = deps.exec ?? defaultExec
  const readTextFile = deps.readTextFile ?? ((p: string) => readFile(p, 'utf-8'))

  let text: string
  let ref = (input.ref ?? '').trim()
  let sourceUrl: string | undefined

  if (input.kind === 'github') {
    const resolved = await ingestFromGithub(ref, input.paths ?? [], deps.github ?? {})
    text = normalizeText(resolved.text)
    ref = resolved.ref
    sourceUrl = resolved.sourceUrl
  } else if (input.kind === 'paste') {
    text = normalizeText(input.text ?? '')
    ref = ''
  } else if (input.kind === 'file') {
    if (!ref) throw new SpecIngestError('no file path given', 'bad_ref')
    const path = isAbsolute(ref) ? ref : resolve(deps.cwd ?? process.cwd(), ref)
    try {
      text = normalizeText(await readTextFile(path))
    } catch (err) {
      throw new SpecIngestError(
        `could not read ${path}: ${err instanceof Error ? err.message : String(err)}`,
        'unreadable',
      )
    }
    ref = path
  } else {
    const docId = parseAidocsRef(ref)
    if (!docId) {
      throw new SpecIngestError(
        `"${ref}" does not look like an aidocs document — expected a doc id (doc_…) or an aidocs URL containing one`,
        'bad_ref',
      )
    }
    // Shell out to the already-authenticated CLI. `docs pull` writes the
    // document's HTML to stdout.
    const res = await exec(deps.aidocsBin ?? 'aidocs', ['docs', 'pull', docId])
    if (res.code !== 0 || !res.stdout.trim()) {
      throw new SpecIngestError(
        `aidocs docs pull ${docId} failed (${res.code}): ${res.stderr.trim().slice(0, 300) || 'no output'}. ` +
          `Check \`aidocs auth\` and that you have access to that document.`,
        'aidocs_failed',
      )
    }
    text = normalizeText(htmlToText(res.stdout))
  }

  if (!text) throw new SpecIngestError('the specification is empty', 'empty')
  if (text.length > MAX_CHARS) {
    throw new SpecIngestError(
      `the specification is ${text.length} characters — Relay caps a single document at ${MAX_CHARS}. Import the relevant section instead.`,
      'too_large',
    )
  }

  return {
    kind: input.kind,
    title: (input.title?.trim() || deriveTitle(text, ref)) as string,
    ref,
    text,
    hash: hashSpec(text),
    ...(sourceUrl ? { sourceUrl } : null),
  }
}

/**
 * The GitHub path, end to end: parse the reference, list what it changed, take
 * the picked files (or the single auto-pick), fetch each one, concatenate.
 *
 * A human's `paths` selection is intersected with what the resolver actually
 * found — the browser cannot name an arbitrary path in a private repo and have
 * Relay fetch it, only one of the files the URL it pasted really points at.
 */
async function ingestFromGithub(
  ref: string,
  picked: string[],
  deps: GithubIngestDeps,
): Promise<{ text: string; ref: string; sourceUrl: string }> {
  if (!ref) throw new SpecIngestError('no GitHub URL given', 'bad_ref')
  const target = parseGithubRef(ref)
  if (!target) {
    throw new SpecIngestError(
      `"${ref}" is not a GitHub reference Relay recognises. Paste a compare URL, a pull-request URL, ` +
        `a file URL (…/blob/<ref>/<path>), or the terse form owner/repo@ref:path.`,
      'bad_ref',
    )
  }

  const resolve = deps.resolve ?? resolveGithubSource
  const fetchFile = deps.fetchFile ?? fetchGithubFile

  let resolved
  try {
    resolved = await resolve(target)
  } catch (err) {
    if (err instanceof GithubSourceError) throw new SpecIngestError(err.message, 'github_failed')
    throw err
  }

  const available = new Map(resolved.candidates.map((c) => [c.path, c]))
  const wanted = picked.length > 0 ? picked.filter((p) => available.has(p)) : []
  const chosen =
    wanted.length > 0 ? wanted : resolved.candidates.filter((c) => c.likelySpec).map((c) => c.path)

  if (chosen.length === 0) {
    throw new SpecIngestError(
      picked.length > 0
        ? `none of the files you picked are among the ${resolved.candidates.length} the reference changed.`
        : `${resolved.describe} — Relay could not tell which of these files is the specification. Pick one on the import screen.`,
      'github_failed',
    )
  }

  const files = []
  for (const path of chosen) {
    try {
      files.push(await fetchFile({ repo: target.repo, path, ref: available.get(path)!.ref }))
    } catch (err) {
      if (err instanceof GithubSourceError) throw new SpecIngestError(err.message, 'github_failed')
      throw err
    }
  }

  return {
    text: joinSpecFiles(files),
    ref: canonicalRef(files),
    sourceUrl: files.length === 1 ? files[0]!.htmlUrl : target.url,
  }
}
