import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import {
  codingCliArgs,
  createRealCodingAgent,
  createRealGit,
  createRealPullRequests,
  createSimCodingAgent,
  createSimGit,
  DEFAULT_ALLOWED_TOOLS,
  isExcludedFromCommit,
  narrateStreamEvent,
  parseNumstat,
  selectCommittablePaths,
  type CodingAgentNarration,
} from '../src/index'
import { GitHubApiError, type GhRest } from '../src/github/rest'

/**
 * The agent-work adapters, at their boundaries: the `claude` CLI argv and its
 * stream-json output, the `git` argv, and the GitHub REST call. Nothing here
 * spawns a process or opens a socket.
 */

describe('real coding agent · the claude CLI boundary', () => {
  const args = codingCliArgs({
    model: 'claude-sonnet-5',
    mcpConfigPath: '/repo/relay/.mcp.json',
    permissionMode: 'acceptEdits',
    allowedTools: DEFAULT_ALLOWED_TOOLS,
    systemPrompt: 'be careful',
    maxBudgetUsd: 5,
  })

  it('attaches Relay’s MCP server and only Relay’s', () => {
    expect(args).toContain('--mcp-config')
    expect(args[args.indexOf('--mcp-config') + 1]).toBe('/repo/relay/.mcp.json')
    // Without --strict-mcp-config the session would also pick up the user's own
    // registered MCP servers, which is not what Relay is granting it.
    expect(args).toContain('--strict-mcp-config')
  })

  it('runs headless and streams, so the run panel can be live', () => {
    expect(args).toContain('-p')
    expect(args.slice(args.indexOf('--output-format'))[1]).toBe('stream-json')
  })

  it('lets the session edit and narrate, and caps the spend', () => {
    const allowed = args[args.indexOf('--allowedTools') + 1]!
    expect(allowed).toContain('Edit')
    // Narration is the supervision surface — the MCP tools must be callable.
    expect(allowed).toContain('mcp__relay')
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('acceptEdits')
    expect(args[args.indexOf('--max-budget-usd') + 1]).toBe('5')
    expect(args).toContain('--no-session-persistence')
  })

  it('loads no settings, so the operator’s hooks/plugins/skills cannot derail the run', () => {
    // Empirically necessary: a probe run without this loaded five of this
    // machine's plugins and fired SessionStart hooks before touching the ticket.
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('')
    expect(args).toContain('--disable-slash-commands')
  })

  it('never grants blanket permission bypass by default', () => {
    expect(args.join(' ')).not.toMatch(/dangerously|bypassPermissions/)
  })

  it('turns stream-json into run-panel narration and ignores the rest', () => {
    expect(narrateStreamEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit' }] } }))
      .toEqual({ kind: 'log', note: '→ Edit' })
    expect(
      narrateStreamEvent({ type: 'assistant', message: { content: [{ type: 'text', text: 'Reading retry.ts\nmore' }] } }),
    ).toEqual({ kind: 'log', note: 'Reading retry.ts' })
    expect(narrateStreamEvent({ type: 'system', subtype: 'init' })).toBeNull()
  })

  it('reports a non-zero exit as a failed run rather than a silent success', async () => {
    const child = fakeChild()
    const agent = createRealCodingAgent({ spawnImpl: (() => child) as never })
    const promise = agent.run({
      cwd: '/tmp/sandbox',
      prompt: 'do the thing',
      mcpConfigPath: '/repo/.mcp.json',
      env: {},
      timeoutMs: 5_000,
    })
    child.stderr.emit('data', 'boom')
    child.emit('close', 2)
    const result = await promise
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/exited 2/)
    expect(result.error).toContain('boom')
  })

  it('surfaces the wall-clock cap as the failure reason, not a hang', async () => {
    vi.useFakeTimers()
    const child = fakeChild()
    const agent = createRealCodingAgent({ spawnImpl: (() => child) as never })
    const promise = agent.run({
      cwd: '/tmp/sandbox',
      prompt: 'do the thing',
      mcpConfigPath: '/repo/.mcp.json',
      env: {},
      timeoutMs: 1_000,
    })
    vi.advanceTimersByTime(1_100)
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    child.emit('close', null)
    const result = await promise
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/1000ms wall-clock cap/)
    vi.useRealTimers()
  })

  it('parses the final result envelope into a summary and a cost', async () => {
    const child = fakeChild()
    const narrated: CodingAgentNarration[] = []
    const agent = createRealCodingAgent({ spawnImpl: (() => child) as never })
    const promise = agent.run({
      cwd: '/tmp/sandbox',
      prompt: 'do the thing',
      mcpConfigPath: '/repo/.mcp.json',
      env: {},
      timeoutMs: 5_000,
      onNarrate: async (n) => void narrated.push(n),
    })
    // Split across chunks on purpose — stdout arrives in arbitrary slices.
    child.stdout.emit('data', '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read"}]}}\n{"type":"res')
    child.stdout.emit('data', 'ult","result":"Done: added jitter","total_cost_usd":0.31,"num_turns":7}\n')
    child.emit('close', 0)
    const result = await promise
    expect(result).toMatchObject({ ok: true, summary: 'Done: added jitter', costUsd: 0.31, turns: 7 })
    expect(narrated).toEqual([{ kind: 'log', note: '→ Read' }])
  })
})

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter
    stderr: EventEmitter
    stdin: EventEmitter & { end: (s: string) => void }
    kill: ReturnType<typeof vi.fn>
  }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  const stdin = new EventEmitter() as EventEmitter & { end: (s: string) => void }
  stdin.end = () => {}
  child.stdin = stdin
  child.kill = vi.fn()
  return child
}

describe('real git · what actually gets committed', () => {
  it('never sweeps agent scratch files into the commit', () => {
    const { paths, skipped } = selectCommittablePaths(
      [
        ' M src/retry.ts',
        '?? tmp/slit_logs.jsonl',
        '?? node_modules/x/index.js',
        ' M test/retry.test.ts',
        '?? debug.log',
        ' M .env.local',
        'R  src/old.ts -> src/new.ts',
      ].join('\n'),
    )
    expect(paths).toEqual(['src/retry.ts', 'test/retry.test.ts', 'src/new.ts'])
    // The exact file the first real agent run in this repo committed by accident.
    expect(skipped).toContain('tmp/slit_logs.jsonl')
    expect(isExcludedFromCommit('tmp/slit_logs.jsonl')).toBe(true)
  })

  it('parses numstat, including binary files', () => {
    expect(parseNumstat('18\t4\tsrc/retry.ts\n-\t-\tassets/logo.png\n')).toEqual([
      { path: 'src/retry.ts', additions: 18, deletions: 4 },
      { path: 'assets/logo.png', additions: 0, deletions: 0 },
    ])
  })

  it('branches off the remote default, and pushes only that branch', async () => {
    const calls: string[][] = []
    const git = createRealGit({
      run: async (_cwd, args) => {
        calls.push(args)
        if (args[0] === 'symbolic-ref') return 'origin/main\n'
        if (args[0] === 'status') return ' M src/retry.ts\n'
        if (args[0] === 'diff') return '18\t4\tsrc/retry.ts\n'
        if (args[0] === 'rev-parse') return 'abc1234\n'
        if (args[0] === 'show') return '18\t4\tsrc/retry.ts\n'
        return ''
      },
    })

    await git.startBranch('/tmp/sandbox', 'relay/PAY-3-x')
    expect(calls).toContainEqual(['fetch', 'origin', '--prune'])
    expect(calls).toContainEqual(['checkout', '-B', 'relay/PAY-3-x', 'origin/main'])

    const commit = await git.commitAll('/tmp/sandbox', 'PAY-3: x')
    expect(commit).toMatchObject({ sha: 'abc1234', files: [{ path: 'src/retry.ts', additions: 18, deletions: 4 }] })
    // Enumerated paths, not `git add -A`.
    expect(calls).toContainEqual(['add', '--', 'src/retry.ts'])
    expect(calls.some((c) => c[0] === 'add' && c.includes('-A'))).toBe(false)

    await git.push('/tmp/sandbox', 'relay/PAY-3-x')
    expect(calls).toContainEqual(['push', '--force-with-lease', '-u', 'origin', 'relay/PAY-3-x:relay/PAY-3-x'])
  })

  it('reports "nothing to commit" instead of making an empty commit', async () => {
    const git = createRealGit({ run: async (_c, args) => (args[0] === 'status' ? '' : '') })
    expect(await git.commitAll('/tmp/sandbox', 'noop')).toBeNull()
  })

  it('reports nothing to commit when every change was excluded', async () => {
    const git = createRealGit({
      run: async (_c, args) => {
        if (args[0] === 'status') return '?? tmp/junk.jsonl\n'
        return ''
      },
    })
    expect(await git.commitAll('/tmp/sandbox', 'noop')).toBeNull()
  })
})

describe('real pull requests', () => {
  const rest = (impl: Partial<GhRest>): GhRest => ({
    request: impl.request ?? (async () => null as never),
    paginate: impl.paginate ?? (async () => []),
  })

  it('opens a PR against the computed branch', async () => {
    const seen: unknown[] = []
    const pr = createRealPullRequests({
      rest: rest({
        request: async (_m, _p, body) => {
          seen.push(body)
          return { number: 7, html_url: 'https://github.com/o/r/pull/7', head: { sha: 'deadbee' } } as never
        },
      }),
    })
    const created = await pr.createPR('o/r', { title: 'PAY-3: x', body: 'b', head: 'relay/PAY-3-x', base: 'main' })
    expect(created).toEqual({ number: 7, url: 'https://github.com/o/r/pull/7', headSha: 'deadbee', reused: false })
    expect(seen[0]).toMatchObject({ head: 'relay/PAY-3-x', base: 'main' })
  })

  it('reuses the open PR when a re-run pushes the same branch again', async () => {
    let call = 0
    const pr = createRealPullRequests({
      rest: rest({
        request: async (method) => {
          call++
          if (method === 'POST') {
            throw new GitHubApiError(422, '/pulls', 'A pull request already exists for o:relay/PAY-3-x.')
          }
          return [{ number: 4, html_url: 'https://github.com/o/r/pull/4', head: { sha: 'cafe' } }] as never
        },
      }),
    })
    const created = await pr.createPR('o/r', { title: 't', body: 'b', head: 'relay/PAY-3-x', base: 'main' })
    expect(created).toMatchObject({ number: 4, reused: true })
    expect(call).toBe(2)
  })

  it('rethrows anything that is not the already-exists case', async () => {
    const pr = createRealPullRequests({
      rest: rest({
        request: async () => {
          throw new GitHubApiError(403, '/pulls', 'Resource not accessible by integration')
        },
      }),
    })
    await expect(pr.createPR('o/r', { title: 't', body: 'b', head: 'h', base: 'main' })).rejects.toThrow(/403/)
  })
})

describe('sim agent work', () => {
  it('produces a deterministic diff that spans the policy’s verdict tiers', async () => {
    const agent = createSimCodingAgent({ stepMs: 0 })
    const notes: CodingAgentNarration[] = []
    const result = await agent.run({
      cwd: '/tmp/x',
      prompt: 'p',
      mcpConfigPath: '/x/.mcp.json',
      env: {},
      timeoutMs: 1000,
      task: { identifier: 'PAY-3', title: 'Webhook retries give up' },
      onNarrate: async (n) => void notes.push(n),
    })

    expect(result.ok).toBe(true)
    const paths = result.edits!.map((f) => f.path)
    // policy/risk.yaml: docs → auto_cleared, tests → agent_review,
    // **/auth/** → needs_human. A sim run therefore still yields a mixed
    // verdict set and an Inbox decision card.
    expect(paths).toEqual(['src/retry.ts', 'src/webhook.ts', 'test/retry.test.ts', 'README.md', 'src/auth/signature.ts'])
    expect(notes.every((n) => n.kind === 'progress')).toBe(true)
    expect(notes[0]!.note).toContain('PAY-3')
    expect(notes.at(-1)!.pct).toBe(88)

    const again = await agent.run({
      cwd: '/tmp/x',
      prompt: 'p',
      mcpConfigPath: '/x/.mcp.json',
      env: {},
      timeoutMs: 1000,
      task: { identifier: 'PAY-3', title: 'Webhook retries give up' },
    })
    expect(again.edits).toEqual(result.edits)
  })

  it('nothing leaves the machine: the sim git push is a no-op and the sha is derived', async () => {
    const git = createSimGit({ repo: 'me/sandbox' })
    expect(await git.originRepo('/x')).toBe('me/sandbox')
    expect(await git.defaultBranch('/x')).toBe('main')
    const a = await git.commitAll('/x', 'msg', [{ path: 'src/a.ts', additions: 1, deletions: 0 }])
    const b = await git.commitAll('/x', 'msg', [{ path: 'src/a.ts', additions: 1, deletions: 0 }])
    expect(a!.sha).toBe(b!.sha)
    expect(await git.commitAll('/x', 'msg', [])).toBeNull()
    await expect(git.push('/x', 'relay/x')).resolves.toBeUndefined()
  })

  it('honours an abort before the session even starts', async () => {
    const controller = new AbortController()
    controller.abort()
    const result = await createSimCodingAgent({ stepMs: 0 }).run({
      cwd: '/tmp/x',
      prompt: 'p',
      mcpConfigPath: '/x/.mcp.json',
      env: {},
      timeoutMs: 1000,
      signal: controller.signal,
    })
    expect(result).toMatchObject({ ok: false, error: 'cancelled' })
  })
})
