/**
 * The dependency scheduler, as pure functions.
 *
 * "Finish this story" means: run every child task, in parallel where they are
 * independent, in order where they are not. The DAG comes from the
 * `blocks`/`blocked_by` links between the children — the same link kinds the
 * rest of Relay already uses for cross-team dependencies, so a dependency drawn
 * by the decomposition and one raised by an agent are the same edge.
 *
 * Everything here is deterministic and side-effect free: no clock, no database,
 * no spawning. `orchestrator.ts` is the impure driver that calls these and then
 * calls the *existing* agent-run runner. Keeping the graph logic separable is
 * what makes "independent tasks run concurrently", "a dependent waits", "a
 * cycle is refused" and "a failure strands its dependents" testable without a
 * single spawned process.
 */

export type TaskState = 'pending' | 'running' | 'done' | 'failed' | 'blocked'

export interface DagTask {
  id: string
  identifier: string
  /** Ids of tasks that must be satisfied before this one may start. */
  blockers: string[]
}

export interface Dag {
  order: string[]
  tasks: Map<string, DagTask>
  /** id → ids it blocks (the reverse of `blockers`). */
  dependents: Map<string, string[]>
}

export class PlanCycleError extends Error {
  constructor(readonly cycle: string[]) {
    super(
      `these tasks depend on each other in a loop and can never start: ${cycle.join(' → ')}. ` +
        `Remove one of the blocking links, or merge the tasks — Relay refuses to schedule a cycle rather than deadlock on it.`,
    )
    this.name = 'PlanCycleError'
  }
}

/**
 * Builds the DAG. Edges pointing outside the task set are dropped rather than
 * treated as unsatisfiable: a task blocked by something in a *different* story
 * is a real situation, and stalling this run forever on it would be worse than
 * running it and letting review catch the ordering. Dropped edges are reported
 * so the caller can say so out loud.
 */
export function buildDag(tasks: DagTask[]): { dag: Dag; droppedEdges: { from: string; to: string }[] } {
  const known = new Set(tasks.map((t) => t.id))
  const dropped: { from: string; to: string }[] = []
  const map = new Map<string, DagTask>()
  const dependents = new Map<string, string[]>()

  for (const t of tasks) {
    const blockers: string[] = []
    for (const b of t.blockers) {
      if (b === t.id) {
        // A self-edge is a cycle of one. Report it as dropped rather than
        // refusing the whole run: it is always a decomposition slip, never a
        // real constraint.
        dropped.push({ from: b, to: t.id })
        continue
      }
      if (!known.has(b)) {
        dropped.push({ from: b, to: t.id })
        continue
      }
      if (!blockers.includes(b)) blockers.push(b)
    }
    map.set(t.id, { ...t, blockers })
  }
  for (const t of map.values()) {
    for (const b of t.blockers) {
      dependents.set(b, [...(dependents.get(b) ?? []), t.id])
    }
  }
  return { dag: { order: tasks.map((t) => t.id), tasks: map, dependents }, droppedEdges: dropped }
}

/**
 * Kahn's algorithm. Returns the topological layers — layer 0 is everything with
 * no blockers (all of which may run at once), layer 1 is everything unblocked
 * once layer 0 is satisfied, and so on. Throws `PlanCycleError` naming the
 * actual loop rather than returning a partial order, because a partial order is
 * exactly how you deadlock quietly.
 */
export function topoLayers(dag: Dag): string[][] {
  const remaining = new Map<string, Set<string>>()
  for (const t of dag.tasks.values()) remaining.set(t.id, new Set(t.blockers))

  const layers: string[][] = []
  while (remaining.size > 0) {
    const layer = [...remaining.entries()]
      .filter(([, blockers]) => blockers.size === 0)
      .map(([id]) => id)
      // Stable within a layer: the caller's order, so scheduling is reproducible.
      .sort((a, b) => dag.order.indexOf(a) - dag.order.indexOf(b))

    if (layer.length === 0) throw new PlanCycleError(findCycle(dag, [...remaining.keys()]))

    for (const id of layer) remaining.delete(id)
    for (const blockers of remaining.values()) for (const id of layer) blockers.delete(id)
    layers.push(layer)
  }
  return layers
}

/** True when `dag` has no cycle. */
export function isSchedulable(dag: Dag): boolean {
  try {
    topoLayers(dag)
    return true
  } catch {
    return false
  }
}

/** Walks the still-blocked remainder to name one concrete loop for the error. */
function findCycle(dag: Dag, candidates: string[]): string[] {
  const inStack = new Set<string>()
  const seen = new Set<string>()
  const path: string[] = []

  const visit = (id: string): string[] | null => {
    if (inStack.has(id)) return [...path.slice(path.indexOf(id)), id].map((i) => label(dag, i))
    if (seen.has(id)) return null
    seen.add(id)
    inStack.add(id)
    path.push(id)
    for (const b of dag.tasks.get(id)?.blockers ?? []) {
      const found = visit(b)
      if (found) return found
    }
    inStack.delete(id)
    path.pop()
    return null
  }

  for (const id of candidates) {
    const found = visit(id)
    if (found) return found
  }
  return candidates.map((i) => label(dag, i))
}

function label(dag: Dag, id: string): string {
  return dag.tasks.get(id)?.identifier ?? id
}

/**
 * Which tasks may be dispatched *right now*.
 *
 * A task is ready when it is still pending, every blocker is `done`, and the
 * concurrency cap leaves room. Order is the DAG's own order so two runs over
 * the same plan dispatch in the same sequence.
 */
export function readyTasks(dag: Dag, states: Map<string, TaskState>, opts: { concurrency: number }): string[] {
  const running = [...states.values()].filter((s) => s === 'running').length
  const room = Math.max(0, opts.concurrency - running)
  if (room === 0) return []

  const ready: string[] = []
  for (const id of dag.order) {
    if (ready.length >= room) break
    if ((states.get(id) ?? 'pending') !== 'pending') continue
    const task = dag.tasks.get(id)
    if (!task) continue
    if (task.blockers.every((b) => states.get(b) === 'done')) ready.push(id)
  }
  return ready
}

/**
 * Every task that can no longer possibly run because something upstream
 * failed (or was blocked). Transitive: if A fails, B blocked by A is stranded,
 * and so is C blocked by B. Returned in DAG order.
 *
 * This is what stops a failed task from silently stranding its dependents —
 * the orchestrator marks each of these blocked *with the reason* and files a
 * decision card, instead of leaving them pending forever.
 */
export function strandedBy(dag: Dag, failedIds: string[], states: Map<string, TaskState>): string[] {
  const dead = new Set(failedIds)
  let grew = true
  while (grew) {
    grew = false
    for (const t of dag.tasks.values()) {
      if (dead.has(t.id)) continue
      if (t.blockers.some((b) => dead.has(b))) {
        dead.add(t.id)
        grew = true
      }
    }
  }
  return dag.order.filter(
    (id) => dead.has(id) && !failedIds.includes(id) && ((states.get(id) ?? 'pending') === 'pending'),
  )
}

/** Nothing left to dispatch and nothing in flight. */
export function isSettled(dag: Dag, states: Map<string, TaskState>): boolean {
  for (const id of dag.order) {
    const s = states.get(id) ?? 'pending'
    if (s === 'running') return false
    if (s === 'pending') {
      const blockers = dag.tasks.get(id)?.blockers ?? []
      // Still waiting on something that might yet succeed.
      if (blockers.every((b) => states.get(b) === 'done')) return false
      if (blockers.some((b) => (states.get(b) ?? 'pending') === 'pending' || states.get(b) === 'running')) return false
    }
  }
  return true
}

export function summarise(dag: Dag, states: Map<string, TaskState>): Record<TaskState, number> {
  const out: Record<TaskState, number> = { pending: 0, running: 0, done: 0, failed: 0, blocked: 0 }
  for (const id of dag.order) out[states.get(id) ?? 'pending']++
  return out
}

/**
 * How a plan run ended.
 *
 * `partial` is deliberately distinct from `failed`: some tasks landed their
 * pull requests and some did not, and reporting that as an outright failure
 * would hide real work. `failed` is reserved for "nothing got through".
 */
export function runOutcome(
  summary: Record<TaskState, number>,
  cancelled: boolean,
): 'completed' | 'partial' | 'cancelled' | 'failed' {
  if (cancelled) return 'cancelled'
  const bad = summary.failed + summary.blocked + summary.pending
  if (bad === 0) return 'completed'
  if (summary.done === 0) return 'failed'
  return 'partial'
}

/**
 * When does a blocker count as satisfied?
 *
 * The literal answer is "when it reaches Done", and `merged` is exactly that:
 * a completed workflow state, which in Relay only happens when a human merges
 * the task's pull request. That is the correct gate for real autonomous work.
 *
 * It is also a deadlock in every demo and in sim mode, where nothing is ever
 * merged: the first task would open its PR and its dependents would wait
 * forever. So the default gate is `pr` — a task is satisfied when its work has
 * landed somewhere a human can review it (its PR is open, or the autonomy gate
 * held it at a local commit), which is the point at which the *next* task can
 * genuinely be built on top of it. `RELAY_PLAN_GATE=merged` restores the strict
 * reading.
 */
export type PlanGate = 'pr' | 'merged'

export function resolveGate(raw: string | undefined): PlanGate {
  return raw === 'merged' ? 'merged' : 'pr'
}

export interface TaskOutcomeInput {
  /** Workflow category of the task's work item. */
  category: string | null
  /** Terminal status of the agent run Relay spawned for it, if any. */
  agentRunStatus: 'running' | 'committed' | 'pushed' | 'pr_opened' | 'failed' | null
  agentRunHeld?: boolean
}

/**
 * Does this task count as done under `gate`? Pure, so both gates are covered by
 * the same table-driven test.
 */
export function taskSatisfied(input: TaskOutcomeInput, gate: PlanGate): boolean {
  if (input.category === 'completed') return true
  if (gate === 'merged') return false
  if (input.agentRunStatus === 'pr_opened') return true
  // Real mode without RELAY_AGENT_AUTONOMY=pr stops at a local commit. The work
  // exists; there is just nothing to review yet. Treating that as satisfied is
  // what makes a `local`-autonomy plan run walk the whole DAG.
  return input.agentRunStatus === 'committed' && input.agentRunHeld === true
}
