import { useEffect, useState } from 'react'
import { Link, navigate } from '../lib/router'
import { useBootstrap } from '../lib/bootstrap'
import { useStore } from '../lib/store'
import { useLiveRefresh } from '../lib/ws'
import { apiGet } from '../lib/api'
import { Kbd } from './primitives'

function NavLink({ to, active, children }: { to: string; active: boolean; children: React.ReactNode }) {
  return (
    <Link to={to} className={`nav-link ${active ? 'active' : ''}`} style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
      {children}
    </Link>
  )
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ fontSize: 11, color: 'var(--text-faint)', textTransform: 'uppercase', letterSpacing: '0.06em', padding: '12px 10px 4px' }}>
      {children}
    </div>
  )
}

export function Sidebar({ path }: { path: string }) {
  const { data: boot } = useBootstrap()
  const { currentUser, setCurrentUser, openCreateDialog, setPaletteOpen, setShortcutsOpen } = useStore()
  const [inboxCount, setInboxCount] = useState(0)

  const loadInbox = () => {
    apiGet<{ items: unknown[] }>('/api/inbox')
      .then((r) => setInboxCount(r.items?.length ?? 0))
      .catch(() => {})
  }
  useEffect(loadInbox, [currentUser])
  useLiveRefresh(['attention'], loadInbox)

  const currentUserRow = boot.users.find((u) => u.handle === currentUser)

  return (
    <nav aria-label="Sidebar" style={{ background: 'var(--bg-sidebar)', borderRight: '1px solid var(--border-default)', padding: '10px 8px', display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div style={{ padding: '6px 10px 10px' }}>
        <div style={{ fontWeight: 590, fontSize: 13, color: 'var(--text-primary)', marginBottom: 8 }}>Razorpay · Relay</div>
        <select
          className="input"
          style={{ fontSize: 12, padding: '4px 8px' }}
          value={currentUser}
          onChange={(e) => setCurrentUser(e.target.value)}
          title="Switch user (seeded — no auth)"
        >
          {boot.users.map((u) => (
            <option key={u.id} value={u.handle}>
              {u.name}
              {u.is_oncall ? ' (on-call)' : ''}
            </option>
          ))}
        </select>
      </div>

      <div style={{ display: 'flex', gap: 6, padding: '0 2px 8px' }}>
        <button className="btn" style={{ flex: 1 }} onClick={() => setPaletteOpen(true)}>
          Search <span style={{ opacity: 0.6 }}>⌘K</span>
        </button>
        <button className="btn btn-primary" onClick={() => openCreateDialog({})} title="New issue (c)">
          +
        </button>
      </div>

      <div style={{ flex: 1, overflowY: 'auto' }}>
        <NavLink to="/inbox" active={path === '/inbox'}>
          <span>Inbox</span>
          {inboxCount > 0 && (
            <span className="pill" style={{ background: 'var(--accent)', color: '#fff' }}>
              {inboxCount}
            </span>
          )}
        </NavLink>
        <NavLink to="/my-issues" active={path === '/my-issues'}>
          My Issues
        </NavLink>

        <SectionLabel>Workspace</SectionLabel>
        <NavLink to="/board" active={path === '/board'}>
          Board
        </NavLink>
        <NavLink to="/projects" active={path.startsWith('/project')}>
          Projects
        </NavLink>
        <NavLink to="/agents" active={path.startsWith('/agent')}>
          Agents
        </NavLink>
        <NavLink to="/reports" active={path === '/reports'}>
          Reports
        </NavLink>
        <NavLink to="/triage" active={path === '/triage'}>
          Triage
        </NavLink>
        <NavLink to="/issues" active={path === '/issues' || path === '/'}>
          All Issues
        </NavLink>

        <SectionLabel>Teams</SectionLabel>
        {boot.teams.map((t) => (
          <div key={t.id} style={{ display: 'flex', alignItems: 'center' }}>
            <a
              href={`#/issues?team=${t.key}`}
              className="nav-link"
              style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 8 }}
              onClick={(e) => {
                e.preventDefault()
                navigate(`/issues?team=${t.key}`)
              }}
            >
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: t.color, display: 'inline-block', flexShrink: 0 }} />
              {t.name}
            </a>
            <button
              className="icon-btn"
              title={`${t.key} board`}
              onClick={() => navigate(`/board?team=${t.key}`)}
              style={{ marginRight: 4 }}
            >
              ▤
            </button>
          </div>
        ))}
      </div>

      <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 6 }}>
        <NavLink to="/demo" active={path === '/demo'}>
          Demo panel
        </NavLink>
        <div
          className="nav-link"
          style={{ cursor: 'pointer', display: 'flex', justifyContent: 'space-between' }}
          onClick={() => setShortcutsOpen(true)}
        >
          <span>Keyboard shortcuts</span>
          <Kbd>?</Kbd>
        </div>
        {currentUserRow && (
          <div style={{ fontSize: 11, color: 'var(--text-faint)', padding: '4px 10px' }}>
            Signed in as {currentUserRow.name}
          </div>
        )}
      </div>
    </nav>
  )
}
