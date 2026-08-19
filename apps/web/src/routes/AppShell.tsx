import '../styles/tokens.css'
import '../styles/app.css'
import { useHashPath, Link } from '../lib/router'
import { IssueList } from './IssueList'
import { IssueDetail } from './IssueDetail'
import { Inbox } from './Inbox'
import { DemoPanel } from './DemoPanel'

if (typeof document !== 'undefined') {
  document.documentElement.setAttribute('data-theme', 'dark')
}

/** App shell: sidebar + routed content, per spec §5.3. Routing is a tiny
 * hash router (lib/router.tsx) — no react-router dependency for a hackathon
 * build; see phase-2 UI deviations in BUILDLOG. */
export function AppShell() {
  const path = useHashPath()

  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: '200px 1fr',
        height: '100vh',
        background: 'var(--bg-app)',
      }}
    >
      <nav
        aria-label="Sidebar"
        style={{
          background: 'var(--bg-sidebar)',
          borderRight: '1px solid var(--border-default)',
          padding: '12px',
        }}
      >
        <div style={{ fontWeight: 590, fontSize: 13, color: 'var(--text-primary)', marginBottom: 16 }}>
          Razorpay · Relay
        </div>
        <Link to="/" className={`nav-link ${path === '/' ? 'active' : ''}`}>
          Issues
        </Link>
        <Link to="/inbox" className={`nav-link ${path === '/inbox' ? 'active' : ''}`}>
          Inbox
        </Link>
        <Link to="/demo" className={`nav-link ${path === '/demo' ? 'active' : ''}`}>
          Demo panel
        </Link>
      </nav>
      <main style={{ overflowY: 'auto', color: 'var(--text-secondary)' }}>
        <Content path={path} />
      </main>
    </div>
  )
}

function Content({ path }: { path: string }) {
  if (path === '/') return <IssueList />
  if (path === '/inbox') return <Inbox />
  if (path === '/demo') return <DemoPanel />
  const itemMatch = path.match(/^\/items\/([^/]+)$/)
  if (itemMatch) return <IssueDetail identifier={itemMatch[1]} />
  return <div style={{ padding: 24 }}>Not found.</div>
}
