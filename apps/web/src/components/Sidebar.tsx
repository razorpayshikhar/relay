import { useEffect, useState } from 'react'
import { Link, navigate } from '../lib/router'
import { useBootstrap } from '../lib/bootstrap'
import { useStore } from '../lib/store'
import { useLiveRefresh } from '../lib/ws'
import { useTheme } from '../lib/theme'
import { apiGet } from '../lib/api'
import { Micro } from './primitives'

/**
 * The Atelier shell's left aside. Nav copy is part of the design, not
 * decoration: "Wants you", "The ledger", "The board", "Delegates", "Reports"
 * — with live counts. Below the rule, the delegates themselves, each with a
 * status line and a serif trust numeral. At the bottom, the user row that
 * opens the palette.
 */

function NavRow({ to, active, label, count }: { to: string; active: boolean; label: string; count?: number | string }) {
  return (
    <Link to={to} className={`nav-link ${active ? 'active' : ''}`}>
      <span>{label}</span>
      {count !== undefined && count !== '' && <span className="count">{count}</span>}
    </Link>
  )
}

interface DelegateRow {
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
  const { currentUser, setCurrentUser, setPaletteOpen, setShortcutsOpen } = useStore()
  const { theme, toggle } = useTheme()
  const [inboxCount, setInboxCount] = useState(0)
  const [ledgerCount, setLedgerCount] = useState<number | ''>('')
  const [standupCount, setStandupCount] = useState<number | ''>('')
  const [delegates, setDelegates] = useState<DelegateRow[]>([])
  const [switching, setSwitching] = useState(false)

  const loadCounts = () => {
    apiGet<{ items: unknown[] }>('/api/inbox')
      .then((r) => setInboxCount(r.items?.length ?? 0))
      .catch(() => {})
    apiGet<{ items: { state_id: string }[] }>('/api/items')
      .then((r) => {
        // "Ten open threads" — open means not completed and not cancelled, so
        // the sidebar count and the ledger headline can never disagree.
        const closed = new Set(boot.states.filter((s) => s.category === 'completed' || s.category === 'canceled').map((s) => s.id))
        setLedgerCount((r.items ?? []).filter((i) => !closed.has(i.state_id)).length)
      })
      .catch(() => {})
    apiGet<{ agents: DelegateRow[] }>('/api/agents')
      .then((r) => setDelegates(r.agents ?? []))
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
      <div style={{ padding: '0 30px 34px' }}>
        <div className="serif" style={{ fontSize: 19 }}>
          Relay
        </div>
        <Micro style={{ marginTop: 5 }}>Razorpay · Payments</Micro>
      </div>

      <div style={{ padding: '0 18px', display: 'flex', flexDirection: 'column', gap: 1 }}>
        <NavRow to="/inbox" active={path === '/inbox'} label="Wants you" count={inboxCount} />
        <NavRow to="/issues" active={path === '/issues' || path === '/' || path.startsWith('/issue/') || path === '/my-issues' || path === '/triage'} label="The ledger" count={ledgerCount} />
        <NavRow to="/board" active={path === '/board'} label="The board" />
        <NavRow to="/agents" active={path.startsWith('/agent')} label="Delegates" count={delegates.length || ''} />
        <NavRow to="/reports" active={path === '/reports'} label="Reports" count={standupCount} />
      </div>

      <div className="rule" style={{ margin: '30px 30px' }} />

      <div style={{ padding: '0 30px', display: 'flex', flexDirection: 'column', gap: 16, overflowY: 'auto', minHeight: 0 }}>
        <Micro>Delegates</Micro>
        {delegates.length === 0 && <span style={{ fontSize: 11.5, color: 'var(--ink-faint)' }}>None registered.</span>}
        {delegates.map((d) => (
          <div
            key={d.id}
            role="button"
            tabIndex={0}
            onClick={() => navigate(`/agents/${d.name}`)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') navigate(`/agents/${d.name}`)
            }}
            style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10, cursor: 'pointer' }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
              <span style={{ fontSize: 12.5, color: 'var(--ink-2)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {d.display_name}
              </span>
              <span style={{ fontSize: 10.5, color: 'var(--ink-faint)' }}>{describeDelegate(d)}</span>
            </div>
            <span className="num" style={{ fontSize: 19 }}>
              {Math.round(Number(d.trust_score))}
            </span>
          </div>
        ))}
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
            <button className="btn-quiet" onClick={() => setPaletteOpen(true)} title="Say what you want (⌘K)">
              ⌘K
            </button>
          </div>
        )}
      </div>
    </nav>
  )
}

/** "active · 2 sessions" / "idle · 4h" / "active · waiting on you" — the
 * mockup's status line, derived from real session and attention state. */
function describeDelegate(d: DelegateRow): string {
  if (d.active_sessions > 0) {
    return `active · ${d.active_sessions} session${d.active_sessions === 1 ? '' : 's'}`
  }
  if (d.status === 'blocked' || d.status === 'waiting') return 'waiting on you'
  return 'idle'
}
