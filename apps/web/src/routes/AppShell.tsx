import '../styles/tokens.css'
import '../styles/app.css'
import '@fontsource-variable/inter-tight'
import '@fontsource/instrument-serif/400.css'
import '@fontsource/instrument-serif/400-italic.css'
import { useEffect, useState } from 'react'
import { useHashPath, splitPath, matchRoute, navigate } from '../lib/router'
import { useStore, StoreProvider } from '../lib/store'
import { useKeymap, installKeymap } from '../lib/keymap'
import { startWs, getWsStatus, subscribeWsStatus, type WsStatus } from '../lib/ws'
import { initTheme } from '../lib/theme'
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
import { SpecImport } from './SpecImport'
import { Ask } from './Ask'
import { DemoPanel } from './DemoPanel'

// Dark is the default; a persisted choice wins. Idempotent with main.tsx's
// call, and covers render paths (tests, the peek-only mount) that don't go
// through main.tsx.
initTheme()

/** App shell: the Atelier aside + routed content + global overlays. Routing is
 * a ~60-line hash router (lib/router.tsx) — no react-router dependency for a
 * hackathon build; see BUILDLOG. Wraps everything in <StoreProvider> for
 * cross-cutting UI state (palette/peek/toasts/create-dialog/sidebar-collapse/
 * current user). */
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
    'nav.ask': () => navigate('/ask'),
    'nav.inbox': () => navigate('/inbox'),
    'nav.myIssues': () => navigate('/my-issues'),
    'nav.active': () => navigate('/issues?scope=active'),
    'nav.backlog': () => navigate('/issues?scope=backlog'),
    'nav.allIssues': () => navigate('/issues'),
    'nav.board': () => navigate(team ? `/board?team=${team}` : '/board'),
    'nav.projects': () => navigate('/projects'),
    'nav.settings': () => pushToast('Settings — not built. The theme toggle and user switcher live at the foot of the aside.'),
    'view.toggleBoard': () => {
      if (path.startsWith('/board')) navigate(team ? `/issues?team=${team}` : '/issues')
      else navigate(team ? `/board?team=${team}` : '/board')
    },
  })

  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: sidebarCollapsed ? '0px 1fr' : '268px 1fr',
        height: '100vh',
        background: 'var(--paper)',
        color: 'var(--ink)',
        transition: 'grid-template-columns 160ms var(--ease)',
      }}
    >
      <div style={{ overflow: 'hidden' }}>{!sidebarCollapsed && <Sidebar path={path} />}</div>
      <main style={{ overflowY: 'auto', position: 'relative' }}>
        <LiveDot status={wsStatus} />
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

/** The live-updates indicator: a 4px square, not a glowing dot. Sage when the
 * socket is open, gold while reconnecting, faint when it has given up and
 * polling has taken over. */
function LiveDot({ status }: { status: WsStatus }) {
  const tone = status === 'open' ? 'var(--good)' : status === 'connecting' ? 'var(--flag)' : 'var(--ink-faint)'
  return (
    <div
      title={
        status === 'open'
          ? 'Live updates connected'
          : status === 'connecting'
            ? 'Reconnecting…'
            : 'Live updates disconnected — falling back to polling'
      }
      style={{
        position: 'absolute',
        top: 18,
        right: 22,
        display: 'flex',
        alignItems: 'center',
        gap: 7,
        zIndex: 5,
        pointerEvents: 'none',
      }}
    >
      <span style={{ width: 4, height: 4, background: tone, display: 'inline-block' }} />
      <span className="micro-tight">{status === 'open' ? 'live' : status === 'connecting' ? 'connecting' : 'polling'}</span>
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
  if (path === '/spec') return <SpecImport />
  if (path === '/ask') return <Ask initialQuestion={query.get('q') ?? undefined} />
  if (path === '/demo') return <DemoPanel />

  const issueMatch = matchRoute('/issue/:id', path)
  if (issueMatch) return <IssueDetail identifier={issueMatch.id} />
  const projectMatch = matchRoute('/project/:id', path)
  if (projectMatch) return <ProjectDetail id={projectMatch.id} />
  const agentMatch = matchRoute('/agents/:id', path)
  if (agentMatch) return <AgentProfile id={agentMatch.id} />

  return (
    <div className="screen">
      <div className="micro" style={{ marginBottom: 12 }}>
        No such route
      </div>
      <h1 className="display" style={{ fontSize: 40 }}>
        Nothing at that address.
      </h1>
    </div>
  )
}
