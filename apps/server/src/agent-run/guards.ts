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
 *   5. merging is narrower still — canMerge (real mode, sandbox only, every
 *      review unit cleared; no opt-in escape, ever)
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

/**
 * The one deliberate hole in `FORBIDDEN_OWNERS`, opened on an explicit,
 * informed decision by the repo owner for the DCS dynamic-proto-registry work.
 *
 * It is a single `owner/name`, not a pattern — widening this to `razorpay/*`
 * would defeat the guard entirely. Reaching it still requires everything else:
 * `GITHUB_MODE=real`, `RELAY_AGENT_AUTONOMY=pr`, a non-default branch, and
 * `RELAY_ALLOW_REAL_REPO` naming this exact repo, so no default configuration
 * and no stray click can push here.
 *
 * And it is capped at `branch` autonomy by `resolveAutonomy`: agents may push a
 * `relay/*` branch here, but Relay will not open a pull request against
 * production config infrastructure on its own. `openAsDraft` remains for the day
 * that cap is deliberately lifted. A default branch is never a push target at
 * any level.
 */
export const OPT_IN_REAL_REPOS = ['razorpay/dcs'] as const

/** True only when the operator named this exact repo in `RELAY_ALLOW_REAL_REPO`. */
export function isOptedInRealRepo(repo: string, allowEnv: string | undefined): boolean {
  const full = normalizeRepo(repo).toLowerCase()
  if (!OPT_IN_REAL_REPOS.includes(full as (typeof OPT_IN_REAL_REPOS)[number])) return false
  return (allowEnv ?? '')
    .split(',')
    .map((s) => normalizeRepo(s).toLowerCase())
    .includes(full)
}

/** Agent-authored PRs on an opted-in real repo open as drafts, always. */
export function openAsDraft(repo: string): boolean {
  return OPT_IN_REAL_REPOS.includes(normalizeRepo(repo).toLowerCase() as (typeof OPT_IN_REAL_REPOS)[number])
}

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

function assertOwnerAllowed(repo: string, label: string, allowEnv = process.env.RELAY_ALLOW_REAL_REPO): void {
  const { owner, full } = parseRepo(repo, label)
  // The narrow, explicitly-opted-in exception. Checked before the owner block so
  // the allowlist can override it — and only ever for an exact repo the operator
  // named in the environment.
  if (isOptedInRealRepo(full, allowEnv)) return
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
/**
 * `simulated` — nothing leaves the machine.
 * `local`     — commits to a branch in the clone; no push.
 * `branch`    — pushes the branch; **does not open a pull request.**
 * `pr`        — pushes and opens a pull request.
 *
 * `branch` exists because "push the work, don't file anything against the repo"
 * is a real position that previously had no way to be expressed: `local` never
 * shares the work and `pr` files a PR. It is also the hard ceiling for an
 * opted-in real repo.
 */
export type Autonomy = 'simulated' | 'local' | 'branch' | 'pr'

export function resolveAutonomy(input: {
  githubMode: 'sim' | 'real'
  autonomy: string | undefined
  repo?: string
}): Autonomy {
  if (input.githubMode !== 'real') return 'simulated'
  const asked: Autonomy =
    input.autonomy === 'pr' ? 'pr' : input.autonomy === 'branch' ? 'branch' : 'local'
  // An opted-in real repo is capped at `branch` no matter what was asked: agents
  // may push work there, but Relay does not open a pull request against
  // production config infrastructure on its own.
  if (
    asked === 'pr' &&
    input.repo &&
    OPT_IN_REAL_REPOS.includes(normalizeRepo(input.repo).toLowerCase() as (typeof OPT_IN_REAL_REPOS)[number])
  ) {
    return 'branch'
  }
  return asked
}

/** Pushing a branch is allowed from `branch` upwards. */
export function canReachGitHub(autonomy: Autonomy): boolean {
  return autonomy === 'branch' || autonomy === 'pr'
}

/** Filing a pull request requires `pr` specifically. */
export function canOpenPr(autonomy: Autonomy): boolean {
  return autonomy === 'pr'
}

/* ------------------------------------------------------------------------- *
 * Guard 5. Merging.
 *
 * Every guard above protects a *push*. Merging is a different animal: it is
 * outward-facing, it lands code on a base branch, and it is the hardest thing in
 * this product to undo. So it gets its own guard rather than an inline condition
 * at the callsite, it is strictly narrower than the push guards, and it is
 * checked twice — once to decide whether the UI may even offer the button, and
 * again in the pipeline immediately before the adapter call.
 *
 * Every one of these must hold. None of them has an escape hatch:
 *
 *   1. `GITHUB_MODE=real`. A simulated review never reached GitHub, so there is
 *      nothing there to merge; sim mode does not get a merge button at all.
 *   2. The repo owner is not in `FORBIDDEN_OWNERS` — with **no** opt-in
 *      exception. `OPT_IN_REAL_REPOS` (razorpay/dcs) may receive a pushed
 *      branch; it may never be merged by Relay.
 *   3. Autonomy resolves to `pr` *for this repo*. Reusing `resolveAutonomy` +
 *      `canOpenPr` is the point: an opted-in real repo is capped at `branch`, so
 *      a repo Relay may not open a pull request against can never be merged
 *      either. Widening merge would require widening the PR gate first.
 *   4. The repo is the configured sandbox (`assertSandboxRepo`).
 *   5. The PR is open, and GitHub says it is mergeable.
 *   6. Every review unit is resolved. This is the human gate: Relay does not
 *      merge work a person has not cleared.
 * ------------------------------------------------------------------------- */

export type MergeRefusalCode =
  | 'mode_simulated'
  | 'repo_forbidden'
  | 'autonomy_too_low'
  | 'repo_not_sandbox'
  | 'pr_not_open'
  | 'pr_not_mergeable'
  | 'units_unresolved'

export interface MergeRefusal {
  code: MergeRefusalCode
  /** Said in the product, verbatim. */
  message: string
}

export interface MergeContext {
  repo: string
  githubMode: 'sim' | 'real'
  /** Raw `RELAY_AGENT_AUTONOMY`, unresolved — the guard resolves it itself. */
  autonomy: string | undefined
  sandboxRepo: string
  prState: 'open' | 'merged' | 'closed'
  /** GitHub's answer. `null` = still computing; refused, but with a different
   * sentence, because retrying in a moment is the right move. */
  mergeable: boolean | null
  /** How many review units on this PR are neither approved nor changes-requested. */
  unresolvedUnits: number
}

export interface MergeVerdict {
  allowed: boolean
  refusals: MergeRefusal[]
}

/**
 * Pure. Returns *every* reason a merge is refused, not just the first — the UI
 * shows the whole list, because "you cannot merge" with one of three reasons
 * named is the kind of half-answer that sends people to the terminal.
 */
export function canMerge(ctx: MergeContext): MergeVerdict {
  const refusals: MergeRefusal[] = []
  const full = normalizeRepo(ctx.repo)
  const owner = full.split('/')[0]?.toLowerCase() ?? ''

  if (ctx.githubMode !== 'real') {
    refusals.push({
      code: 'mode_simulated',
      message:
        'This server is running GITHUB_MODE=sim, so the reviews on this pull request were recorded in the simulator and never sent to GitHub. There is nothing on GitHub to merge. Restart with GITHUB_MODE=real to work against the real pull request.',
    })
  }

  // No opt-in escape, deliberately: `OPT_IN_REAL_REPOS` opens a *push* for one
  // repo. It does not open a merge, and this check is what says so in code.
  if (FORBIDDEN_OWNERS.includes(owner as (typeof FORBIDDEN_OWNERS)[number])) {
    refusals.push({
      code: 'repo_forbidden',
      message: `"${full}" is owned by "${owner}" — Relay never merges into a razorpay repository, at any autonomy level and with any opt-in. Merge it yourself on GitHub.`,
    })
  }

  const autonomy = resolveAutonomy({ githubMode: ctx.githubMode, autonomy: ctx.autonomy, repo: full })
  if (!canOpenPr(autonomy)) {
    refusals.push({
      code: 'autonomy_too_low',
      message:
        `Autonomy for "${full}" resolves to \`${autonomy}\`, not \`pr\`. Relay will not merge a pull request into a repo it is not allowed to open one against` +
        (OPT_IN_REAL_REPOS.includes(full.toLowerCase() as (typeof OPT_IN_REAL_REPOS)[number])
          ? ' — this repo is capped at `branch` on purpose.'
          : '. Set RELAY_AGENT_AUTONOMY=pr.'),
    })
  }

  try {
    assertSandboxRepo({ target: full, sandboxRepo: ctx.sandboxRepo })
  } catch (err) {
    refusals.push({
      code: 'repo_not_sandbox',
      message:
        err instanceof AgentRunGuardError
          ? err.message
          : `"${full}" is not the configured sandbox repo "${normalizeRepo(ctx.sandboxRepo)}".`,
    })
  }

  if (ctx.prState !== 'open') {
    refusals.push({
      code: 'pr_not_open',
      message: `This pull request is already ${ctx.prState}.`,
    })
  }

  if (ctx.mergeable !== true) {
    refusals.push({
      code: 'pr_not_mergeable',
      message:
        ctx.mergeable === null
          ? 'GitHub has not finished testing the merge yet — it reports `mergeable: null`. Give it a moment and look again.'
          : 'GitHub says this pull request is not mergeable — there are conflicts or a failing required check. Resolve them on GitHub first.',
    })
  }

  if (ctx.unresolvedUnits > 0) {
    refusals.push({
      code: 'units_unresolved',
      message: `${ctx.unresolvedUnits} review unit${ctx.unresolvedUnits === 1 ? '' : 's'} still ${
        ctx.unresolvedUnits === 1 ? 'wants' : 'want'
      } a decision. Relay does not merge work nobody has cleared.`,
    })
  }

  return { allowed: refusals.length === 0, refusals }
}

export class MergeRefusedError extends Error {
  readonly code = 'merge_refused'
  constructor(readonly refusals: MergeRefusal[]) {
    super(`refusing to merge: ${refusals.map((r) => r.message).join(' ')}`)
    this.name = 'MergeRefusedError'
  }
}

/* ------------------------------------------------------------------------- *
 * What a run *was*, stated plainly.
 *
 * Guard 3 above answers "may this run push?". This section answers the
 * question a person watching a demo actually asks: **was any of that real?**
 * They are different questions, because the two ports move independently —
 * `LLM_MODE=real` with `GITHUB_MODE=sim` is a real model planning real work
 * with nothing written to GitHub, which is the most useful demo mode there is
 * and was previously indistinguishable in the UI from a canned script.
 *
 * Three answers, and a run must carry exactly one of them:
 *
 *   simulated                 narration from fixtures; nothing left this machine
 *   simulated, real reasoning LLM_MODE=real + GITHUB_MODE=sim; a real model
 *                             planned this; still no GitHub writes
 *   real                      a real Claude Code session, real branch, real PR
 * ------------------------------------------------------------------------- */

export type RunReasoning = 'simulated' | 'simulated_real_reasoning' | 'real'

export const REASONING_LABEL: Record<RunReasoning, string> = {
  simulated: 'simulated',
  simulated_real_reasoning: 'simulated, real reasoning',
  real: 'real',
}

/**
 * Pure. Derived from the two things that were true *when the run started*, both
 * of which are recorded on `agent.run.spawned` — so a historical run is
 * labelled by what it actually did, not by what the server happens to be
 * configured for now.
 */
export function resolveReasoning(input: { githubMode: 'sim' | 'real'; llmMode: string | undefined }): RunReasoning {
  if (input.githubMode === 'real') return 'real'
  return input.llmMode === 'real' ? 'simulated_real_reasoning' : 'simulated'
}

/** What the UI may ask for on a per-run basis. `simulated` is an *opt-down*. */
export type RequestedMode = 'simulated' | 'real'

export interface ModeAvailability {
  /** The mode a click with no explicit choice gets. */
  default: RequestedMode
  /** Whether this server can run a real, GitHub-writing session at all. */
  realAvailable: boolean
  /** Exactly what to set when it cannot — no guessing in the UI. */
  realBlockedBy: { env: string; need: string; got: string }[]
  /** Sim is always available; stated so the UI never has to assume it. */
  simulatedAvailable: true
  /** How a default run would be labelled. */
  reasoning: RunReasoning
}

/**
 * The per-run **opt-down**, and nothing more.
 *
 * The floor is unchanged: reaching GitHub still needs `GITHUB_MODE=real` *and*
 * `RELAY_AGENT_AUTONOMY=pr` in the server's environment. What this adds is the
 * other direction — a server configured for real autonomy may still be asked
 * for a simulated run, which is what makes a live demo safe to give on the same
 * process that just opened a real pull request.
 *
 * The UI can never escalate: a requested `real` on a server that is not
 * configured for it is *refused*, with the variables to set, rather than
 * silently simulated. Silently simulating is the failure this whole change is
 * about.
 */
export function describeModes(env: { githubMode: 'sim' | 'real'; autonomy: string | undefined; llmMode: string | undefined }): ModeAvailability {
  const blocked: { env: string; need: string; got: string }[] = []
  if (env.githubMode !== 'real') blocked.push({ env: 'GITHUB_MODE', need: 'real', got: env.githubMode })
  if (env.autonomy !== 'pr') blocked.push({ env: 'RELAY_AGENT_AUTONOMY', need: 'pr', got: env.autonomy ?? '(unset)' })
  const realAvailable = blocked.length === 0
  return {
    default: realAvailable ? 'real' : 'simulated',
    realAvailable,
    realBlockedBy: blocked,
    simulatedAvailable: true,
    reasoning: resolveReasoning({ githubMode: env.githubMode, llmMode: env.llmMode }),
  }
}

export class ModeUnavailableError extends Error {
  readonly code = 'real_unavailable'
  constructor(readonly blockedBy: { env: string; need: string; got: string }[]) {
    super(
      `a real run is not available on this server — set ${blockedBy
        .map((b) => `${b.env}=${b.need}`)
        .join(' and ')} before starting it (currently ${blockedBy.map((b) => `${b.env}=${b.got}`).join(', ')}). ` +
        `Relay will not silently simulate a run you asked to be real.`,
    )
    this.name = 'ModeUnavailableError'
  }
}

export interface ResolvedRunMode {
  /** The GitHub adapter set this run gets. Never wider than the server's. */
  githubMode: 'sim' | 'real'
  autonomy: Autonomy
  reasoning: RunReasoning
  /** True when the caller opted a real-capable server down to a sim run. */
  optedDown: boolean
}

/**
 * Resolves one run's mode from the server environment plus what the UI asked
 * for. Throws `ModeUnavailableError` on an attempted escalation — the request
 * is refused with instructions, never downgraded behind the caller's back.
 */
export function resolveRunMode(
  env: { githubMode: 'sim' | 'real'; autonomy: string | undefined; llmMode: string | undefined },
  requested?: RequestedMode,
): ResolvedRunMode {
  const modes = describeModes(env)
  if (requested === 'real' && !modes.realAvailable) throw new ModeUnavailableError(modes.realBlockedBy)

  // An opt-down forces the sim ports regardless of what the process could do.
  const githubMode = requested === 'simulated' ? 'sim' : env.githubMode
  return {
    githubMode,
    autonomy: resolveAutonomy({ githubMode, autonomy: env.autonomy }),
    reasoning: resolveReasoning({ githubMode, llmMode: env.llmMode }),
    optedDown: requested === 'simulated' && env.githubMode === 'real',
  }
}
