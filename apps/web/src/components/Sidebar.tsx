import { useEffect, useState } from 'react'
import { Link, navigate } from '../lib/router'
import { useBootstrap } from '../lib/bootstrap'
import { useStore } from '../lib/store'
import { useLiveRefresh } from '../lib/ws'
import { useTheme } from '../lib/theme'
import { apiGet } from '../lib/api'
import { getStorageItem, setStorageItem } from '../lib/safeStorage'
import { Micro } from './primitives'

/**
 * The shell's left aside, wearing the Atelier skin.
 *
 * The navigation is Relay's own — Inbox, My Issues, then the workspace and the
 * teams — not the mockup's. The mockup's five labels ("Wants you", "The
 * ledger", …) were sample content for a design comp; adopting them dropped
 * Projects, Triage, My Issues and per-team filtering out of the app entirely.
 * What we take from the mockup is the *look*: tracked micro-label section
 * headings, hairline rules, serif numerals, quiet footer controls.
 */

function NavRow({ to, active, label, count }: { to: string; active: boolean; label: string; count?: number | string }) {
  return (
    <Link to={to} className={`nav-link ${active ? 'active' : ''}`}>
      <span>{label}</span>
      {count !== undefined && count !== '' && <span className="count">{count}</span>}
    </Link>
  )
}

/** A collapsible section heading: the tracked micro-label plus a disclosure
 * caret and an optional count, so a collapsed section still tells you what is
 * inside it. */
function SectionHeader({
  label,
  count,
  open,
  onToggle,
}: {
  label: string
  count?: number
  open: boolean
  onToggle: () => void
}) {
  return (
    <button
      onClick={onToggle}
      aria-expanded={open}
      title={`${open ? 'Hide' : 'Show'} ${label}`}
      style={{
        appearance: 'none',
        background: 'transparent',
        border: 'none',
        cursor: 'pointer',
        width: '100%',
        display: 'flex',
        alignItems: 'center',
        gap: 7,
        padding: '22px 30px 8px',
        font: 'inherit',
      }}
    >
      <span
        aria-hidden
        style={{
          fontSize: 8,
          color: 'var(--ink-faint)',
          transform: open ? 'rotate(90deg)' : 'none',
          transition: 'transform 140ms var(--ease)',
          display: 'inline-block',
        }}
      >
        ▶
      </span>
      <Micro>{label}</Micro>
      {!open && count !== undefined && (
        <span style={{ fontSize: 10.5, color: 'var(--ink-faint)', fontVariantNumeric: 'tabular-nums' }}>{count}</span>
      )}
    </button>
  )
}

interface AgentRow {
  id: string
  name: string
  display_name: string
  trust_score: string
  status: string
  active_sessions: number
  last_seen_at: string | null
}

export function Sidebar({ path }: { path: string }) {
  const { data: boot } = useBootstrap()
  const { currentUser, setCurrentUser, setPaletteOpen, setShortcutsOpen, openCreateDialog } = useStore()
  const { theme, toggle } = useTheme()
  const [inboxCount, setInboxCount] = useState(0)
  const [openCount, setOpenCount] = useState<number | ''>('')
  const [standupCount, setStandupCount] = useState<number | ''>('')
  const [agents, setAgents] = useState<AgentRow[]>([])
  const [switching, setSwitching] = useState(false)
  // Collapsed sections persist — a sidebar that forgets what you folded away is
  // worse than one that doesn't fold at all.
  const [openWorkspace, setOpenWorkspace] = useState(() => getStorageItem('relay:nav:workspace') !== 'closed')
  const [openTeams, setOpenTeams] = useState(() => getStorageItem('relay:nav:teams') !== 'closed')

  function toggleSection(which: 'workspace' | 'teams') {
    const [value, set] = which === 'workspace' ? [openWorkspace, setOpenWorkspace] : ([openTeams, setOpenTeams] as const)
    const next = !value
    ;(set as (v: boolean) => void)(next)
    setStorageItem(`relay:nav:${which}`, next ? 'open' : 'closed')
  }

  const loadCounts = () => {
    apiGet<{ items: unknown[] }>('/api/inbox')
      .then((r) => setInboxCount(r.items?.length ?? 0))
      .catch(() => {})
    apiGet<{ items: { state_id: string }[] }>('/api/items')
      .then((r) => {
        // Open = not completed and not cancelled, so the sidebar count and the
        // list header can never disagree.
        const closed = new Set(boot.states.filter((s) => s.category === 'completed' || s.category === 'canceled').map((s) => s.id))
        setOpenCount((r.items ?? []).filter((i) => !closed.has(i.state_id)).length)
      })
      .catch(() => {})
    apiGet<{ agents: AgentRow[] }>('/api/agents')
      .then((r) => setAgents(r.agents ?? []))
      .catch(() => {})
    apiGet<{ standups: unknown[] }>('/api/standups')
      .then((r) => setStandupCount(r.standups?.length ?? 0))
      .catch(() => {})
  }

  useEffect(loadCounts, [currentUser, boot.states.length])
  useLiveRefresh(['attention', 'work_item', 'agent', 'standup'], loadCounts)

  const currentUserRow = boot.users.find((u) => u.handle === currentUser)

  return (
    <nav
      aria-label="Sidebar"
      style={{
        background: 'var(--paper-2)',
        borderRight: '1px solid var(--rule)',
        padding: '38px 0 26px',
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        overflow: 'hidden',
      }}
    >
      <div style={{ padding: '0 30px 22px' }}>
        <div className="serif" style={{ fontSize: 19 }}>
          Relay
        </div>
        {/* Derived, not hardcoded — the mockup's "Razorpay · Payments" was its
            own sample workspace. */}
        <Micro style={{ marginTop: 5 }}>{boot.teams.length === 1 ? `Razorpay · ${boot.teams[0].name}` : 'Razorpay'}</Micro>
      </div>

      <div style={{ padding: '0 26px 24px', display: 'flex', gap: 8 }}>
        <button className="btn" style={{ flex: 1 }} onClick={() => setPaletteOpen(true)} title="Search (⌘K)">
          Search <span style={{ opacity: 0.55, marginLeft: 4 }}>⌘K</span>
        </button>
        <button className="btn" onClick={() => openCreateDialog({})} title="New issue (c)" aria-label="New issue">
          +
        </button>
      </div>

      {/* One scroll container for all of the navigation. Previously the <nav>
          was `overflow: hidden` and only the Teams list scrolled, so once the
          Workspace rows pushed Teams past the fold there was no way to reach a
          team at all — the list had nowhere to scroll *into*. */}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
        <div style={{ padding: '0 18px', display: 'flex', flexDirection: 'column', gap: 1 }}>
          <NavRow to="/ask" active={path === '/ask'} label="Ask Relay" />
          <NavRow to="/spec" active={path === '/spec'} label="Import a spec" />
          <NavRow to="/inbox" active={path === '/inbox'} label="Inbox" count={inboxCount || ''} />
          <NavRow to="/my-issues" active={path === '/my-issues'} label="My Issues" />
        </div>

        <SectionHeader label="Workspace" open={openWorkspace} onToggle={() => toggleSection('workspace')} />
        {openWorkspace && (
          <div style={{ padding: '0 18px', display: 'flex', flexDirection: 'column', gap: 1 }}>
            <NavRow to="/issues" active={path === '/issues' || path === '/' || path.startsWith('/issue/')} label="All Issues" count={openCount} />
            <NavRow to="/board" active={path === '/board'} label="Board" />
            <NavRow to="/triage" active={path === '/triage'} label="Triage" />
            <NavRow to="/projects" active={path.startsWith('/project')} label="Projects" />
            <NavRow to="/agents" active={path.startsWith('/agent')} label="Agents" count={agents.length || ''} />
            <NavRow to="/reports" active={path === '/reports'} label="Reports" count={standupCount} />
          </div>
        )}

        {boot.teams.length > 0 && (
          <>
            <SectionHeader
              label="Teams"
              count={boot.teams.length}
              open={openTeams}
              onToggle={() => toggleSection('teams')}
            />
            {openTeams && (
              <div style={{ padding: '0 18px 8px', display: 'flex', flexDirection: 'column', gap: 1 }}>
                {boot.teams.map((t) => (
                  <div key={t.id} style={{ display: 'flex', alignItems: 'center' }}>
                    <Link to={`/issues?team=${t.key}`} className="nav-link" style={{ flex: 1, gap: 9 }}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                        <span style={{ width: 6, height: 6, background: t.color, display: 'inline-block', flexShrink: 0 }} />
                        <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{t.name}</span>
                      </span>
                    </Link>
                    <button
                      className="btn-quiet"
                      title={`${t.key} board`}
                      onClick={() => navigate(`/board?team=${t.key}`)}
                      style={{ marginRight: 10, flexShrink: 0 }}
                    >
                      {t.key}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      <div style={{ marginTop: 'auto', padding: '18px 30px 0' }}>
        <div className="rule" style={{ marginBottom: 18 }} />

        <div style={{ display: 'flex', gap: 14, marginBottom: 16 }}>
          <button className="btn-quiet" onClick={toggle} title={`Switch to the ${theme === 'dark' ? 'light' : 'dark'} theme`}>
            {theme === 'dark' ? 'Light' : 'Dark'}
          </button>
          <button className="btn-quiet" onClick={() => setShortcutsOpen(true)} title="Keyboard shortcuts (?)">
            Keys ?
          </button>
          <Link to="/demo" className="btn-quiet" style={{ color: path === '/demo' ? 'var(--ink)' : undefined }}>
            Demo
          </Link>
        </div>

        {switching ? (
          <select
            className="input"
            autoFocus
            style={{ fontSize: 12, padding: '5px 8px' }}
            value={currentUser}
            onChange={(e) => {
              setCurrentUser(e.target.value)
              setSwitching(false)
            }}
            onBlur={() => setSwitching(false)}
          >
            {boot.users.map((u) => (
              <option key={u.id} value={u.handle}>
                {u.name}
                {u.is_oncall ? ' · on-call' : ''}
              </option>
            ))}
          </select>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <button
              className="btn-quiet"
              onClick={() => setSwitching(true)}
              title="Switch user (seeded — no auth)"
              style={{ fontSize: 12, letterSpacing: 0, textTransform: 'none', color: 'var(--ink-mute)' }}
            >
              {currentUserRow?.name ?? currentUser}
            </button>
            <button className="btn-quiet" onClick={() => setPaletteOpen(true)} title="Search (⌘K)">
              ⌘K
            </button>
          </div>
        )}
      </div>
    </nav>
  )
}
