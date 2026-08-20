import { describe, expect, it } from 'vitest'
import {
  buildDag,
  isSchedulable,
  isSettled,
  PlanCycleError,
  readyTasks,
  resolveGate,
  runOutcome,
  strandedBy,
  summarise,
  taskSatisfied,
  topoLayers,
  type DagTask,
  type TaskState,
} from '../src/spec-plan/scheduler'
import { clampConcurrency } from '../src/config'

/**
 * The scheduler's guarantees, as pure functions. No Postgres, no spawning —
 * these are the four properties the orchestrator is built on:
 *
 *   independent tasks run concurrently
 *   a dependent task waits for its blockers
 *   a cycle is refused by name, not deadlocked on
 *   a failure strands its dependents explicitly
 */

const t = (id: string, ...blockers: string[]): DagTask => ({ id, identifier: id.toUpperCase(), blockers })

function states(entries: Record<string, TaskState>, all: string[]): Map<string, TaskState> {
  const m = new Map<string, TaskState>()
  for (const id of all) m.set(id, entries[id] ?? 'pending')
  return m
}

describe('buildDag', () => {
  it('reverses blockers into dependents', () => {
    const { dag } = buildDag([t('a'), t('b', 'a'), t('c', 'a')])
    expect(dag.dependents.get('a')).toEqual(['b', 'c'])
    expect(dag.tasks.get('b')!.blockers).toEqual(['a'])
  })

  it('drops an edge to a task outside this run rather than stalling forever on it', () => {
    const { dag, droppedEdges } = buildDag([t('a', 'somewhere-else'), t('b', 'a')])
    expect(dag.tasks.get('a')!.blockers).toEqual([])
    expect(droppedEdges).toEqual([{ from: 'somewhere-else', to: 'a' }])
  })

  it('drops a self-edge — a cycle of one is always a decomposition slip', () => {
    const { dag, droppedEdges } = buildDag([t('a', 'a')])
    expect(dag.tasks.get('a')!.blockers).toEqual([])
    expect(droppedEdges).toEqual([{ from: 'a', to: 'a' }])
  })

  it('dedupes a repeated blocker', () => {
    const { dag } = buildDag([t('a'), t('b', 'a', 'a')])
    expect(dag.tasks.get('b')!.blockers).toEqual(['a'])
  })
})

describe('topological layers', () => {
  it('puts every independent task in layer 0', () => {
    const { dag } = buildDag([t('a'), t('b'), t('c')])
    expect(topoLayers(dag)).toEqual([['a', 'b', 'c']])
  })

  it('serialises a chain into one task per layer', () => {
    const { dag } = buildDag([t('a'), t('b', 'a'), t('c', 'b')])
    expect(topoLayers(dag)).toEqual([['a'], ['b'], ['c']])
  })

  it('widens a diamond back out', () => {
    const { dag } = buildDag([t('a'), t('b', 'a'), t('c', 'a'), t('d', 'b', 'c')])
    expect(topoLayers(dag)).toEqual([['a'], ['b', 'c'], ['d']])
  })

  it('keeps a layer in the caller order, so scheduling is reproducible', () => {
    const { dag } = buildDag([t('z'), t('m'), t('a')])
    expect(topoLayers(dag)).toEqual([['z', 'm', 'a']])
  })

  it('refuses a two-node cycle and names both members', () => {
    const { dag } = buildDag([t('a', 'b'), t('b', 'a')])
    expect(() => topoLayers(dag)).toThrow(PlanCycleError)
    try {
      topoLayers(dag)
    } catch (err) {
      const cycle = (err as PlanCycleError).cycle
      expect(cycle).toContain('A')
      expect(cycle).toContain('B')
      expect((err as Error).message).toMatch(/depend on each other in a loop/)
      expect((err as Error).message).toMatch(/refuses to schedule a cycle rather than deadlock/)
    }
    expect(isSchedulable(dag)).toBe(false)
  })

  it('refuses a three-node cycle even with schedulable tasks alongside it', () => {
    const { dag } = buildDag([t('ok'), t('a', 'c'), t('b', 'a'), t('c', 'b')])
    expect(() => topoLayers(dag)).toThrow(PlanCycleError)
  })

  it('accepts a graph that merely looks tangled', () => {
    const { dag } = buildDag([t('a'), t('b', 'a'), t('c', 'a'), t('d', 'b'), t('e', 'b', 'c'), t('f', 'd', 'e')])
    expect(isSchedulable(dag)).toBe(true)
    expect(topoLayers(dag).map((l) => l.length)).toEqual([1, 2, 2, 1])
  })
})

describe('readyTasks — independent in parallel, dependents serialised', () => {
  const all = ['a', 'b', 'c', 'd']

  it('returns every independent task at once when concurrency allows', () => {
    const { dag } = buildDag([t('a'), t('b'), t('c')])
    expect(readyTasks(dag, states({}, ['a', 'b', 'c']), { concurrency: 3 })).toEqual(['a', 'b', 'c'])
  })

  it('caps at the concurrency limit', () => {
    const { dag } = buildDag([t('a'), t('b'), t('c'), t('d')])
    expect(readyTasks(dag, states({}, all), { concurrency: 2 })).toEqual(['a', 'b'])
  })

  it('counts already-running tasks against the cap', () => {
    const { dag } = buildDag([t('a'), t('b'), t('c'), t('d')])
    expect(readyTasks(dag, states({ a: 'running', b: 'running' }, all), { concurrency: 3 })).toEqual(['c'])
    expect(readyTasks(dag, states({ a: 'running', b: 'running', c: 'running' }, all), { concurrency: 3 })).toEqual([])
  })

  it('holds a dependent back until every blocker is done', () => {
    const { dag } = buildDag([t('a'), t('b'), t('c', 'a', 'b')])
    const all3 = ['a', 'b', 'c']
    expect(readyTasks(dag, states({}, all3), { concurrency: 5 })).toEqual(['a', 'b'])
    expect(readyTasks(dag, states({ a: 'done', b: 'running' }, all3), { concurrency: 5 })).toEqual([])
    expect(readyTasks(dag, states({ a: 'done', b: 'done' }, all3), { concurrency: 5 })).toEqual(['c'])
  })

  it('never releases a dependent whose blocker failed', () => {
    const { dag } = buildDag([t('a'), t('b', 'a')])
    expect(readyTasks(dag, states({ a: 'failed' }, ['a', 'b']), { concurrency: 5 })).toEqual([])
  })

  it('never re-dispatches a task that is not pending', () => {
    const { dag } = buildDag([t('a'), t('b')])
    expect(readyTasks(dag, states({ a: 'done', b: 'blocked' }, ['a', 'b']), { concurrency: 5 })).toEqual([])
  })
})

describe('strandedBy — a failure must not silently strand its dependents', () => {
  it('strands the direct dependent', () => {
    const { dag } = buildDag([t('a'), t('b', 'a')])
    expect(strandedBy(dag, ['a'], states({ a: 'failed' }, ['a', 'b']))).toEqual(['b'])
  })

  it('strands transitively, through the whole chain', () => {
    const { dag } = buildDag([t('a'), t('b', 'a'), t('c', 'b'), t('d', 'c')])
    expect(strandedBy(dag, ['a'], states({ a: 'failed' }, ['a', 'b', 'c', 'd']))).toEqual(['b', 'c', 'd'])
  })

  it('leaves an unrelated branch alone', () => {
    const { dag } = buildDag([t('a'), t('b', 'a'), t('x'), t('y', 'x')])
    expect(strandedBy(dag, ['a'], states({ a: 'failed' }, ['a', 'b', 'x', 'y']))).toEqual(['b'])
  })

  it('does not re-strand a task that already finished or is already running', () => {
    const { dag } = buildDag([t('a'), t('b', 'a'), t('c', 'a')])
    const s = states({ a: 'failed', b: 'done' }, ['a', 'b', 'c'])
    expect(strandedBy(dag, ['a'], s)).toEqual(['c'])
  })

  it('strands a task blocked by two failures only once', () => {
    const { dag } = buildDag([t('a'), t('b'), t('c', 'a', 'b')])
    expect(strandedBy(dag, ['a', 'b'], states({ a: 'failed', b: 'failed' }, ['a', 'b', 'c']))).toEqual(['c'])
  })
})

describe('isSettled', () => {
  it('is false while anything is running', () => {
    const { dag } = buildDag([t('a')])
    expect(isSettled(dag, states({ a: 'running' }, ['a']))).toBe(false)
  })

  it('is false while a dispatchable task is still pending', () => {
    const { dag } = buildDag([t('a')])
    expect(isSettled(dag, states({}, ['a']))).toBe(false)
  })

  it('is true once every task is terminal', () => {
    const { dag } = buildDag([t('a'), t('b', 'a')])
    expect(isSettled(dag, states({ a: 'done', b: 'done' }, ['a', 'b']))).toBe(true)
  })

  it('is true when the only pending task can never run — no infinite loop', () => {
    const { dag } = buildDag([t('a'), t('b', 'a')])
    expect(isSettled(dag, states({ a: 'failed' }, ['a', 'b']))).toBe(true)
  })
})

describe('runOutcome', () => {
  const base = { pending: 0, running: 0, done: 0, failed: 0, blocked: 0 }
  it('completed when every task landed', () => {
    expect(runOutcome({ ...base, done: 4 }, false)).toBe('completed')
  })
  it('partial when some landed and some did not — not a flat failure', () => {
    expect(runOutcome({ ...base, done: 3, failed: 1 }, false)).toBe('partial')
    expect(runOutcome({ ...base, done: 1, blocked: 2 }, false)).toBe('partial')
  })
  it('failed only when nothing got through', () => {
    expect(runOutcome({ ...base, failed: 2, blocked: 1 }, false)).toBe('failed')
  })
  it('cancelled wins over everything', () => {
    expect(runOutcome({ ...base, done: 4 }, true)).toBe('cancelled')
  })
})

describe('summarise', () => {
  it('counts every task exactly once, defaulting to pending', () => {
    const { dag } = buildDag([t('a'), t('b'), t('c')])
    expect(summarise(dag, states({ a: 'done', b: 'failed' }, ['a', 'b', 'c']))).toEqual({
      pending: 1,
      running: 0,
      done: 1,
      failed: 1,
      blocked: 0,
    })
  })
})

describe('the blocker gate', () => {
  it('defaults to pr and only accepts the exact spelling for merged', () => {
    expect(resolveGate(undefined)).toBe('pr')
    expect(resolveGate('pr')).toBe('pr')
    expect(resolveGate('Merged')).toBe('pr')
    expect(resolveGate('merged')).toBe('merged')
  })

  it('under `merged`, only a completed workflow state counts', () => {
    expect(taskSatisfied({ category: 'completed', agentRunStatus: null }, 'merged')).toBe(true)
    expect(taskSatisfied({ category: 'started', agentRunStatus: 'pr_opened' }, 'merged')).toBe(false)
    expect(taskSatisfied({ category: 'started', agentRunStatus: 'committed', agentRunHeld: true }, 'merged')).toBe(false)
  })

  it('under `pr`, an open pull request or a held local commit counts', () => {
    expect(taskSatisfied({ category: 'started', agentRunStatus: 'pr_opened' }, 'pr')).toBe(true)
    expect(taskSatisfied({ category: 'started', agentRunStatus: 'committed', agentRunHeld: true }, 'pr')).toBe(true)
    // A commit that was *not* held is mid-run — the push and PR are still ahead.
    expect(taskSatisfied({ category: 'started', agentRunStatus: 'committed', agentRunHeld: false }, 'pr')).toBe(false)
    expect(taskSatisfied({ category: 'started', agentRunStatus: 'failed' }, 'pr')).toBe(false)
    expect(taskSatisfied({ category: 'started', agentRunStatus: 'running' }, 'pr')).toBe(false)
    expect(taskSatisfied({ category: 'unstarted', agentRunStatus: null }, 'pr')).toBe(false)
  })

  it('a merged task is satisfied under either gate', () => {
    for (const gate of ['pr', 'merged'] as const) {
      expect(taskSatisfied({ category: 'completed', agentRunStatus: 'pr_opened' }, gate)).toBe(true)
    }
  })
})

describe('the concurrency cap', () => {
  it('defaults to 3 and clamps to 1..8 so a plan run can neither deadlock nor fork-bomb', () => {
    expect(clampConcurrency(undefined)).toBe(3)
    expect(clampConcurrency('')).toBe(3)
    expect(clampConcurrency('not a number')).toBe(3)
    expect(clampConcurrency('0')).toBe(1)
    expect(clampConcurrency('-4')).toBe(1)
    expect(clampConcurrency('1')).toBe(1)
    expect(clampConcurrency('5')).toBe(5)
    expect(clampConcurrency('50')).toBe(8)
    expect(clampConcurrency('2.9')).toBe(2)
  })
})
