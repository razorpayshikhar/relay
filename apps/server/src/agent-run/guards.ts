/**
 * The safety bounds on an autonomous agent run, as code.
 *
 * A spawned coding agent can write files, commit, push and open pull requests
 * with no human in the loop. These four guards are the only thing standing
 * between "useful" and "a bot force-pushed to a production repo", so they are
 * pure, individually tested, and called twice by the runner: once before the
 * session is spawned and again immediately before the push/PR step (config can
 * change while a 15-minute session is running).
 *
 *   1. sandbox repo only        — assertSandboxRepo
 *   2. never push a default br. — computeBranch + assertPushableBranch
 *   3. explicit autonomy gate   — resolveAutonomy / canReachGitHub
 *   4. event-sourced audit      — the runner, not this file
 */

export type GuardCode = 'repo_forbidden' | 'repo_mismatch' | 'repo_malformed' | 'branch_forbidden'

export class AgentRunGuardError extends Error {
  constructor(
    readonly code: GuardCode,
    message: string,
  ) {
    super(message)
    this.name = 'AgentRunGuardError'
  }
}

/** Owners a coding agent must never be able to push to, at any autonomy level. */
export const FORBIDDEN_OWNERS = ['razorpay'] as const

/** Used when nothing safe can be resolved from the environment. */
export const DEFAULT_SANDBOX_REPO = 'razorpayshikhar/relay-agent-sandbox'

/**
 * `owner/name`, whatever form it arrived in — a browse URL, an ssh remote, a
 * trailing `.git`. Normalizing before the owner check matters: `assertSandboxRepo`
 * compares owners, and `https://github.com/razorpay/x` has no owner at position 0.
 */
export function normalizeRepo(repo: string): string {
  return repo
    .trim()
    .replace(/^https?:\/\/[^/]+\//, '')
    .replace(/^git@[^:]+:/, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
}

function parseRepo(repo: string, label: string): { owner: string; name: string; full: string } {
  const full = normalizeRepo(repo)
  const parts = full.split('/')
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new AgentRunGuardError(
      'repo_malformed',
      `${label} "${repo}" is not a valid owner/name repository — refusing to run an agent against it.`,
    )
  }
  return { owner: parts[0]!, name: parts[1]!, full }
}

function assertOwnerAllowed(repo: string, label: string): void {
  const { owner, full } = parseRepo(repo, label)
  if (FORBIDDEN_OWNERS.includes(owner.toLowerCase() as (typeof FORBIDDEN_OWNERS)[number])) {
    throw new AgentRunGuardError(
      'repo_forbidden',
      `${label} "${full}" is owned by "${owner}" — Relay refuses to run an autonomous coding agent against a razorpay repository. ` +
        `Point RELAY_SANDBOX_REPO (and GITHUB_REPO in real mode) at a personal scratch repo.`,
    )
  }
}

/**
 * Guard 1. The run's target repo must be the configured sandbox, and the
 * sandbox itself must not be razorpay-owned. In real mode the ingest repo
 * (`GITHUB_REPO`, what the poller watches) is checked too — if it points
 * somewhere else the loop can't close and the operator has misconfigured
 * something, which is exactly when a silent fallback is most dangerous.
 */
export function assertSandboxRepo(input: { target: string; sandboxRepo: string; ingestRepo?: string }): void {
  assertOwnerAllowed(input.target, 'target repo')
  assertOwnerAllowed(input.sandboxRepo, 'configured sandbox repo')

  const target = parseRepo(input.target, 'target repo')
  const sandbox = parseRepo(input.sandboxRepo, 'configured sandbox repo')
  if (target.full.toLowerCase() !== sandbox.full.toLowerCase()) {
    throw new AgentRunGuardError(
      'repo_mismatch',
      `target repo "${target.full}" is not the configured sandbox "${sandbox.full}" — refusing to run.`,
    )
  }

  if (input.ingestRepo !== undefined) {
    assertOwnerAllowed(input.ingestRepo, 'GITHUB_REPO')
    const ingest = parseRepo(input.ingestRepo, 'GITHUB_REPO')
    if (ingest.full.toLowerCase() !== sandbox.full.toLowerCase()) {
      throw new AgentRunGuardError(
        'repo_mismatch',
        `GITHUB_REPO "${ingest.full}" does not match the sandbox "${sandbox.full}" — ` +
          `the PR would be opened in one repo and ingested from another. Refusing to run.`,
      )
    }
  }
}

/**
 * Resolution, not a guard: pick the repo an agent run targets. Deliberately
 * refuses to inherit a razorpay-owned `GITHUB_REPO` (the dev default is
 * `razorpay/pg-router`, which the sim fixtures reference) — an agent run's push
 * target is opt-in, never inherited from something aimed at a real org repo.
 */
export function resolveSandboxRepo(env: { sandboxRepo?: string; githubRepo?: string }): string {
  if (env.sandboxRepo && env.sandboxRepo.trim()) return normalizeRepo(env.sandboxRepo)
  const inherited = env.githubRepo ? normalizeRepo(env.githubRepo) : ''
  if (inherited && !FORBIDDEN_OWNERS.includes(inherited.split('/')[0]!.toLowerCase() as 'razorpay')) {
    return inherited
  }
  return DEFAULT_SANDBOX_REPO
}

/** Branch names that must never be a push target, whatever the repo says. */
export const PROTECTED_BRANCHES = [
  'main',
  'master',
  'trunk',
  'develop',
  'development',
  'default',
  'head',
  'release',
  'production',
  'prod',
] as const

export function slugify(title: string, maxWords = 5, maxLen = 32): string {
  const words = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, maxWords)
  const slug = words.join('-').slice(0, maxLen).replace(/-+$/, '')
  return slug || 'work'
}

/**
 * Guard 2, half one: the branch is *computed*, never taken from a caller, and
 * it is namespaced under `relay/` so a human scanning `git branch -a` can tell
 * at a glance which branches an agent made. The identifier stays in the name
 * because `extractRefs()` reads the head branch to link the PR to the ticket.
 */
export function computeBranch(identifier: string, title: string): string {
  return `relay/${identifier}-${slugify(title)}`
}

/** Guard 2, half two. Called again right before the push. */
export function assertPushableBranch(branch: string, opts: { defaultBranch?: string } = {}): void {
  const raw = branch.trim()
  const bare = raw.replace(/^refs\/heads\//, '')

  if (!bare || /\s/.test(raw) || bare.startsWith('-') || bare.includes('..') || bare.endsWith('/')) {
    throw new AgentRunGuardError('branch_forbidden', `computed branch "${branch}" is not a safe branch name.`)
  }

  const lower = bare.toLowerCase()
  const lastSegment = lower.split('/').pop() ?? lower
  if (
    PROTECTED_BRANCHES.includes(lower as (typeof PROTECTED_BRANCHES)[number]) ||
    PROTECTED_BRANCHES.includes(lastSegment as (typeof PROTECTED_BRANCHES)[number])
  ) {
    throw new AgentRunGuardError(
      'branch_forbidden',
      `refusing to push branch "${bare}" — it resolves to a protected/default branch. Agent runs always push a fresh branch.`,
    )
  }

  if (opts.defaultBranch && lower === normalizeRepo(opts.defaultBranch).toLowerCase()) {
    throw new AgentRunGuardError(
      'branch_forbidden',
      `refusing to push branch "${bare}" — it is the repository's default branch.`,
    )
  }
}

/**
 * Guard 3. What this run is allowed to do with its commits.
 *
 * - `pr`        real push + real PR. Needs BOTH `GITHUB_MODE=real` and
 *               `RELAY_AGENT_AUTONOMY=pr`, spelled exactly.
 * - `simulated` sim adapters only. A stray Delegate click during a sim-mode
 *               demo physically cannot reach GitHub — the adapters behind the
 *               runner write to `sim_state`, not the network.
 * - `local`     real mode without the flag: spawn, work, commit locally, then
 *               stop and report what it *would* have pushed.
 */
export type Autonomy = 'simulated' | 'local' | 'pr'

export function resolveAutonomy(input: { githubMode: 'sim' | 'real'; autonomy: string | undefined }): Autonomy {
  if (input.githubMode !== 'real') return 'simulated'
  return input.autonomy === 'pr' ? 'pr' : 'local'
}

/** True only for the one autonomy level whose adapters talk to real GitHub. */
export function canReachGitHub(autonomy: Autonomy): boolean {
  return autonomy === 'pr'
}
