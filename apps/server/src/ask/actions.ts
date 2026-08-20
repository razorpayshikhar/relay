import type { AskActionKind, AskOutput } from '@relay/shared'
import type { AskIndex } from './context'

/**
 * The trust boundary for "Ask Relay".
 *
 * The model **proposes** actions; Relay executes them, and only after every
 * payload has been re-checked against the real graph here. A proposal that
 * names an issue, person, agent, team, workflow state or attention item that
 * doesn't exist is *dropped*, not attempted and not repaired — silently
 * inventing a target is worse than offering one fewer button.
 *
 * The output of this module is what the browser gets. Note that ids in a
 * resolved payload were put there by this function from a validated name, so
 * the uuid the client eventually PATCHes was never in model output.
 */

export interface ResolvedAction {
  label: string
  kind: AskActionKind
  payload: Record<string, unknown>
}

const MAX_ACTIONS = 4
const MAX_LABEL_CHARS = 60

/** The only routes an answer may send someone to. Anything else is dropped —
 * `navigate` must not become an arbitrary-URL primitive. */
export const NAVIGABLE_ROUTES = [
  '/inbox',
  '/issues',
  '/my-issues',
  '/board',
  '/triage',
  '/projects',
  '/agents',
  '/reports',
  '/demo',
]

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null
}

function priority(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  return Number.isInteger(n) && n >= 1 && n <= 4 ? n : null
}

/** Accepts `PAY-3`, `pay-3`, ` PAY-3 ` — anything that resolves to a real row. */
function resolveIdentifier(index: AskIndex, v: unknown): { identifier: string; workItemId: string; teamKey: string } | null {
  const raw = str(v)
  if (!raw) return null
  const m = raw.match(/^([A-Za-z]{2,6})-(\d{1,6})$/)
  const key = m ? `${m[1].toUpperCase()}-${Number(m[2])}` : raw.toUpperCase()
  const hit = index.byIdentifier.get(key)
  return hit ? { identifier: key, workItemId: hit.workItemId, teamKey: hit.teamKey } : null
}

function resolveOne(raw: AskOutput['actions'][number], index: AskIndex): ResolvedAction | null {
  const label = str(raw.label)?.slice(0, MAX_LABEL_CHARS)
  if (!label) return null
  const p = (raw.payload ?? {}) as Record<string, unknown>

  switch (raw.kind) {
    case 'navigate': {
      const item = resolveIdentifier(index, p.identifier ?? p.issue ?? p.to)
      if (item) return { label, kind: 'navigate', payload: { to: `/issue/${item.identifier}`, identifier: item.identifier } }
      const to = str(p.to)
      if (to && NAVIGABLE_ROUTES.includes(to)) return { label, kind: 'navigate', payload: { to } }
      return null
    }

    case 'create_item': {
      const teamKeyRaw = str(p.teamKey ?? p.team)
      const teamKey = teamKeyRaw ? teamKeyRaw.toUpperCase() : null
      const team = teamKey ? index.teams.get(teamKey) : undefined
      const title = str(p.title)
      if (!team || !teamKey || !title || !team.defaultStateId) return null
      return {
        label,
        kind: 'create_item',
        payload: {
          teamKey,
          teamId: team.teamId,
          stateId: team.defaultStateId,
          title: title.slice(0, 200),
          ...(str(p.description) ? { description: str(p.description)!.slice(0, 2000) } : null),
          ...(priority(p.priority) ? { priority: priority(p.priority) } : null),
        },
      }
    }

    case 'patch_item': {
      const item = resolveIdentifier(index, p.identifier ?? p.issue)
      if (!item) return null
      const patch: Record<string, unknown> = {}
      const stateName = str(p.stateName ?? p.state)
      if (stateName) {
        const state = index.teams.get(item.teamKey)?.states.get(stateName.toLowerCase())
        if (!state) return null
        patch.stateId = state.id
        patch.stateCategory = state.category
        patch.stateName = stateName
      }
      if (priority(p.priority)) patch.priority = priority(p.priority)
      if (typeof p.blocked === 'boolean') patch.blocked = p.blocked
      if (Object.keys(patch).length === 0) return null
      return { label, kind: 'patch_item', payload: { identifier: item.identifier, workItemId: item.workItemId, ...patch } }
    }

    case 'assign': {
      const item = resolveIdentifier(index, p.identifier ?? p.issue)
      if (!item) return null
      const assignee = str(p.assignee ?? p.assigneeHandle)
      const delegate = str(p.delegate ?? p.agent)
      const userId = assignee ? index.users.get(assignee.toLowerCase()) : undefined
      const agentId = delegate ? index.agents.get(delegate.toLowerCase()) : undefined
      if (userId) {
        return {
          label,
          kind: 'assign',
          payload: { identifier: item.identifier, workItemId: item.workItemId, assignee: assignee!.toLowerCase(), assigneeUserId: userId },
        }
      }
      if (agentId) {
        return {
          label,
          kind: 'assign',
          payload: { identifier: item.identifier, workItemId: item.workItemId, delegate: delegate!.toLowerCase(), delegateAgentId: agentId },
        }
      }
      return null
    }

    case 'resolve_attention': {
      const ref = str(p.ref ?? p.attentionRef ?? p.attentionItemId)
      const id = ref ? index.attention.get(ref.toUpperCase()) : undefined
      if (!ref || !id) return null
      return { label, kind: 'resolve_attention', payload: { ref: ref.toUpperCase(), attentionItemId: id } }
    }

    default:
      return null
  }
}

/**
 * Validates, normalises, de-duplicates and caps the model's proposed actions.
 * Returns the survivors plus how many were thrown away, so the route can log
 * the drop rate rather than hide it.
 */
export function sanitizeActions(
  raw: AskOutput['actions'],
  index: AskIndex,
): { actions: ResolvedAction[]; dropped: number } {
  const out: ResolvedAction[] = []
  const seen = new Set<string>()
  let dropped = 0
  for (const candidate of raw ?? []) {
    const resolved = resolveOne(candidate, index)
    if (!resolved) {
      dropped++
      continue
    }
    const key = `${resolved.kind}:${JSON.stringify(resolved.payload)}`
    if (seen.has(key)) {
      dropped++
      continue
    }
    if (out.length >= MAX_ACTIONS) {
      dropped++
      continue
    }
    seen.add(key)
    out.push(resolved)
  }
  return { actions: out, dropped }
}

/** Citations render as clickable issue identifiers, so a citation to something
 * that doesn't exist would be a dead link — drop those too. */
export function sanitizeCitations(
  raw: AskOutput['citations'],
  index: AskIndex,
): { citations: { identifier: string; why: string }[]; dropped: number } {
  const out: { identifier: string; why: string }[] = []
  const seen = new Set<string>()
  let dropped = 0
  for (const c of raw ?? []) {
    const item = resolveIdentifier(index, c.identifier)
    if (!item || seen.has(item.identifier)) {
      dropped++
      continue
    }
    seen.add(item.identifier)
    out.push({ identifier: item.identifier, why: String(c.why ?? '').slice(0, 240) })
  }
  return { citations: out, dropped }
}
