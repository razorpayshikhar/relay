import '../styles/tokens.css'
import '../styles/app.css'
import '@fontsource-variable/inter'
import '@fontsource/jetbrains-mono'
import { useEffect, useState } from 'react'
import { useHashPath, splitPath, matchRoute, navigate } from '../lib/router'
import { useStore, StoreProvider } from '../lib/store'
import { useKeymap, installKeymap } from '../lib/keymap'
import { startWs, getWsStatus, subscribeWsStatus, type WsStatus } from '../lib/ws'
import { Sidebar } from '../components/Sidebar'
import { CommandPalette } from '../components/CommandPalette'
import { ShortcutOverlay } from '../components/ShortcutOverlay'
import { CreateIssueDialog } from '../components/CreateIssueDialog'
import { PeekModal } from '../components/PeekModal'
import { ToastStack } from '../components/ToastStack'
import { IssueList, type IssueScope } from './IssueList'
import { Board } from './Board'
import { IssueDetail } from './IssueDetail'
import { Inbox } from './Inbox'
import { Projects } from './Projects'
import { ProjectDetail } from './ProjectDetail'
import { Agents } from './Agents'
import { AgentProfile } from './AgentProfile'
import { Reports } from './Reports'
import { DemoPanel } from './DemoPanel'

if (typeof document !== 'undefined') {
  document.documentElement.setAttribute('data-theme', 'dark')
}

/** App shell: sidebar + routed content + global overlays (spec §5.3).
 * Routing is a ~60-line hash router (lib/router.tsx) — no react-router
 * dependency for a hackathon build; see phase-2 UI deviations in BUILDLOG.
 * Wraps everything in <StoreProvider> for cross-cutting UI state (palette/
 * peek/toasts/create-dialog/sidebar-collapse/current user). */
export function AppShell() {
  return (
    <StoreProvider>
      <ShellBody />
    </StoreProvider>
  )
}

function ShellBody() {
  const raw = useHashPath()
  const { path, query } = splitPath(raw)
  const { sidebarCollapsed, toggleSidebar, setPaletteOpen, setShortcutsOpen, openCreateDialog, pushToast } = useStore()
  const [wsStatus, setWsStatus] = useState<WsStatus>(getWsStatus())

  useEffect(() => {
    installKeymap()
    startWs()
    return subscribeWsStatus(setWsStatus)
  }, [])

  const team = query.get('team') ?? undefined

  useKeymap('global', {
    'palette.open': () => setPaletteOpen(true),
    'search.open': () => setPaletteOpen(true),
    'help.open': () => setShortcutsOpen(true),
    'sidebar.toggle': () => toggleSidebar(),
    'issue.create': () => openCreateDialog({}),
    'issue.createSub': () => openCreateDialog({}),
    'nav.inbox': () => navigate('/inbox'),
    'nav.myIssues': () => navigate('/my-issues'),
    'nav.active': () => navigate('/issues?scope=active'),
    'nav.backlog': () => navigate('/issues?scope=backlog'),
    'nav.allIssues': () => navigate('/issues'),
    'nav.board': () => navigate(team ? `/board?team=${team}` : '/board'),
    'nav.projects': () => navigate('/projects'),
    'nav.settings': () => pushToast('Settings — not built (stub nav target per spec §5.10)'),
    'view.toggleBoard': () => {
      if (path.startsWith('/board')) navigate(team ? `/issues?team=${team}` : '/issues')
      else navigate(team ? `/board?team=${team}` : '/board')
    },
  })

  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: sidebarCollapsed ? '0px 1fr' : '244px 1fr',
        height: '100vh',
        background: 'var(--bg-app)',
        transition: 'grid-template-columns 120ms ease-out',
      }}
    >
      <div style={{ overflow: 'hidden' }}>{!sidebarCollapsed && <Sidebar path={path} />}</div>
      <main style={{ overflowY: 'auto', color: 'var(--text-secondary)', position: 'relative' }}>
        <div
          title={wsStatus === 'open' ? 'Live updates connected' : wsStatus === 'connecting' ? 'Reconnecting…' : 'Live updates disconnected — falling back to polling'}
          style={{ position: 'absolute', top: 10, right: 14, display: 'flex', alignItems: 'center', gap: 4, fontSize: 10, color: 'var(--text-faint)', zIndex: 5 }}
        >
          <span className="ws-dot" style={{ background: wsStatus === 'open' ? 'var(--green)' : wsStatus === 'connecting' ? 'var(--yellow)' : 'var(--red)' }} />
          {wsStatus === 'open' ? 'live' : wsStatus === 'connecting' ? 'connecting' : 'offline'}
        </div>
        <Content path={path} query={query} />
      </main>
      <CommandPalette />
      <ShortcutOverlay />
      <CreateIssueDialog />
      <PeekModal />
      <ToastStack />
    </div>
  )
}

function Content({ path, query }: { path: string; query: URLSearchParams }) {
  const team = query.get('team') ?? undefined
  const scope = (query.get('scope') as IssueScope | null) ?? undefined

  if (path === '/' || path === '/issues') return <IssueList scope={scope ?? 'all'} team={team} />
  if (path === '/my-issues') return <IssueList scope="mine" team={team} />
  if (path === '/triage') return <IssueList scope="triage" team={team} />
  if (path === '/inbox') return <Inbox />
  if (path === '/board') return <Board team={team} />
  if (path === '/projects') return <Projects />
  if (path === '/agents') return <Agents />
  if (path === '/reports') return <Reports />
  if (path === '/demo') return <DemoPanel />

  const issueMatch = matchRoute('/issue/:id', path)
  if (issueMatch) return <IssueDetail identifier={issueMatch.id} />
  const projectMatch = matchRoute('/project/:id', path)
  if (projectMatch) return <ProjectDetail id={projectMatch.id} />
  const agentMatch = matchRoute('/agents/:id', path)
  if (agentMatch) return <AgentProfile id={agentMatch.id} />

  return <div style={{ padding: 24, color: 'var(--text-muted)' }}>Not found.</div>
}
