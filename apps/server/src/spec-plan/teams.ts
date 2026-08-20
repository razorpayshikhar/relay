import { sql } from 'drizzle-orm'
import { appendEvent } from '@relay/core'
import { newId } from '@relay/shared'
import type { Db } from '@relay/db'

/**
 * Creating a team from the import screen.
 *
 * A spec routinely belongs to a team that does not exist yet — the DCS dynamic
 * proto registry work belongs to "Common Platform", which nobody had created —
 * and filing forty tickets against whichever team sorted first is worse than not
 * filing them. So the review screen can make one, without leaving the flow.
 *
 * The workflow states are the same seven-plus-one ladder `packages/db/src/seed`
 * gives every seeded team, kept here rather than imported so that changing the
 * seed's defaults later cannot retroactively alter a team someone already made:
 * the list travels in the event payload, and the reducer writes it verbatim.
 *
 * Ids are allocated here, emitter-side, for the same reason everything else in
 * this module is — the reducer must have no randomness in it or `pnpm rebuild`
 * stops reproducing the workspace.
 */

/** Mirrors `DEFAULT_STATES` in packages/db/src/seed/index.ts. */
export const DEFAULT_TEAM_STATES: { name: string; category: string; color: string }[] = [
  { name: 'Triage', category: 'triage', color: '#f2994a' },
  { name: 'Backlog', category: 'backlog', color: '#bec2c8' },
  { name: 'Todo', category: 'unstarted', color: '#e2e2e2' },
  { name: 'In Progress', category: 'started', color: '#f2c94c' },
  { name: 'In Review', category: 'started', color: '#26b5ce' },
  { name: 'Done', category: 'completed', color: '#5e6ad2' },
  { name: 'Canceled', category: 'canceled', color: '#95a2b3' },
  { name: 'Duplicate', category: 'canceled', color: '#8a8f98' },
]

/** Palette a new team's swatch is picked from, so it reads as part of the set. */
const TEAM_COLORS = ['#5e6ad2', '#26b5ce', '#4cb782', '#f2994a', '#7c5cff', '#eb5757', '#f2c94c']

export class TeamCreateError extends Error {
  constructor(
    message: string,
    readonly code: 'bad_key' | 'bad_name' | 'key_taken',
  ) {
    super(message)
    this.name = 'TeamCreateError'
  }
}

/**
 * `Common Platform` → `CMN`. Team keys prefix every identifier a human ever
 * types, so they are short, uppercase and letters only.
 *
 * Multi-word names take the initials; a single word takes its first three
 * letters. Pure, so the UI can show the key it is about to get before it commits.
 */
export function suggestTeamKey(name: string): string {
  const words = name
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
  if (words.length === 0) return ''
  const letters = words.length > 1 ? words.map((w) => w[0]!).join('') : words[0]!
  return letters.replace(/[^A-Z]/g, '').slice(0, 4) || letters.slice(0, 4)
}

export function normalizeTeamKey(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6)
}

export interface CreateTeamInput {
  name: string
  key?: string
  color?: string
  slackChannel?: string
  /** Handle of the accountable human. Resolved to an id before the append. */
  lead?: string
}

export interface CreatedTeam {
  id: string
  key: string
  name: string
  color: string
  states: number
}

export async function createTeam(
  db: Db,
  input: CreateTeamInput,
  opts: { actorId: string },
): Promise<CreatedTeam> {
  const name = input.name.trim()
  if (name.length < 2) throw new TeamCreateError('a team needs a name', 'bad_name')

  const key = normalizeTeamKey(input.key?.trim() || suggestTeamKey(name))
  if (key.length < 2) {
    throw new TeamCreateError(
      `"${input.key ?? name}" does not give a usable team key — keys are 2-6 letters and prefix every identifier (PAY-1).`,
      'bad_key',
    )
  }

  const clash = await db.execute(sql`select key, name from teams where key = ${key}`)
  if (clash.rows[0]) {
    const row = clash.rows[0] as { key: string; name: string }
    throw new TeamCreateError(`the key ${row.key} is already ${row.name}. Pick another.`, 'key_taken')
  }

  const leadUserId = input.lead
    ? ((await db.execute(sql`select id from users where handle = ${input.lead}`)).rows[0] as
        | { id: string }
        | undefined)?.id ?? null
    : null

  const existing = (await db.execute(sql`select count(*)::int as n from teams`)).rows[0] as { n: number }
  const id = newId()
  const color = input.color?.trim() || TEAM_COLORS[existing.n % TEAM_COLORS.length]!

  await appendEvent(db, {
    source: 'ui',
    type: 'ui.team.created',
    actorType: 'human',
    actorId: opts.actorId,
    payload: {
      id,
      key,
      name,
      color,
      slackChannel: input.slackChannel?.trim() || '',
      leadUserId,
      states: DEFAULT_TEAM_STATES.map((s, i) => ({ id: newId(), ...s, position: i })),
    },
  })

  return { id, key, name, color, states: DEFAULT_TEAM_STATES.length }
}
