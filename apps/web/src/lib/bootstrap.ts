import { useEffect, useState } from 'react'
import { apiGet } from './api'

export interface BootstrapData {
  users: { id: string; handle: string; name: string; avatar_color: string; is_oncall: boolean }[]
  teams: { id: string; key: string; name: string; color: string; slack_channel: string }[]
  states: { id: string; team_id: string; name: string; category: string; color: string; position: number }[]
  labels: { id: string; name: string; color: string; team_id: string | null }[]
  agents: { id: string; name: string; display_name: string; avatar_color: string; trust_score: string; status: string }[]
  projects: { id: string; name: string; status: string; target_date: string | null }[]
}

const empty: BootstrapData = { users: [], teams: [], states: [], labels: [], agents: [], projects: [] }

let cache: BootstrapData | null = null

export function useBootstrap(): { data: BootstrapData; loading: boolean; reload: () => void } {
  const [data, setData] = useState<BootstrapData>(cache ?? empty)
  const [loading, setLoading] = useState(!cache)

  const load = () => {
    setLoading(true)
    apiGet<Partial<BootstrapData>>('/api/bootstrap')
      .then((d) => {
        const merged = { ...empty, ...d }
        cache = merged
        setData(merged)
      })
      .finally(() => setLoading(false))
  }

  useEffect(() => {
    if (!cache) load()
  }, [])

  return { data, loading, reload: load }
}

export const CATEGORY_ORDER: Record<string, number> = {
  triage: 0,
  backlog: 1,
  unstarted: 2,
  started: 3,
  completed: 4,
  canceled: 5,
}

export const PRIORITY_LABELS = ['No priority', 'Urgent', 'High', 'Medium', 'Low']

export function initials(name: string): string {
  return name.slice(0, 2).toUpperCase()
}

/** Postgres timestamptz comes back over the wire as `2026-08-19 16:53:47.551+00`
 * (space separator, no colon-less `Z`) — `new Date()` parses that inconsistently
 * across engines, so normalize to a real ISO string first. */
export function parseTimestamp(raw: string): Date {
  const s = raw.replace(' ', 'T')
  if (/[zZ]$/.test(s)) return new Date(s)
  const offsetMatch = s.match(/([+-]\d\d)(:?\d\d)?$/)
  if (offsetMatch) return new Date(offsetMatch[2] ? s : `${s}:00`)
  return new Date(`${s}Z`)
}

export function timeAgo(iso: string): string {
  const then = parseTimestamp(iso).getTime()
  const diffMs = Date.now() - then
  const mins = Math.floor(diffMs / 60000)
  if (mins < 1) return 'now'
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  return `${days}d`
}
