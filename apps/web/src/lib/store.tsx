import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react'
import { getStorageItem, setStorageItem } from './safeStorage'

export interface Toast {
  id: number
  message: string
  actionLabel?: string
  onAction?: () => void
}

export interface CreateDialogOptions {
  teamId?: string
  parentId?: string
  projectId?: string
}

interface StoreState {
  currentUser: string
  setCurrentUser: (handle: string) => void

  sidebarCollapsed: boolean
  toggleSidebar: () => void

  paletteOpen: boolean
  setPaletteOpen: (open: boolean) => void

  shortcutsOpen: boolean
  setShortcutsOpen: (open: boolean) => void

  peekIdentifier: string | null
  setPeekIdentifier: (identifier: string | null) => void

  createDialog: CreateDialogOptions | null
  openCreateDialog: (opts?: CreateDialogOptions) => void
  closeCreateDialog: () => void

  toasts: Toast[]
  pushToast: (message: string, opts?: { actionLabel?: string; onAction?: () => void; durationMs?: number }) => void
  dismissToast: (id: number) => void
}

const StoreCtx = createContext<StoreState | null>(null)

const USER_KEY = 'relay:user'

/** The seeded workspace has no auth, so the "signed in" persona is just a
 * default. It is deliberately a team lead: the Inbox is a *personal* queue, and
 * decisions route to the accountable human or the team lead, so defaulting to
 * someone who leads nothing showed an empty Inbox next to seven live decisions
 * belonging to other people. Ridham leads Payments and holds five of them.
 * Switch users from the sidebar footer. */
const DEFAULT_USER = 'ridham'
const SIDEBAR_KEY = 'relay:sidebarCollapsed'

export function StoreProvider({ children }: { children: ReactNode }) {
  const [currentUser, setCurrentUserState] = useState<string>(() => getStorageItem(USER_KEY) || DEFAULT_USER)
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => getStorageItem(SIDEBAR_KEY) === '1')
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [peekIdentifier, setPeekIdentifier] = useState<string | null>(null)
  const [createDialog, setCreateDialog] = useState<CreateDialogOptions | null>(null)
  const [toasts, setToasts] = useState<Toast[]>([])
  const toastSeq = useRef(0)

  const setCurrentUser = useCallback((handle: string) => {
    setStorageItem(USER_KEY, handle)
    setCurrentUserState(handle)
  }, [])

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      setStorageItem(SIDEBAR_KEY, prev ? '0' : '1')
      return !prev
    })
  }, [])

  const openCreateDialog = useCallback((opts?: CreateDialogOptions) => setCreateDialog(opts ?? {}), [])
  const closeCreateDialog = useCallback(() => setCreateDialog(null), [])

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
  }, [])

  const pushToast = useCallback(
    (message: string, opts?: { actionLabel?: string; onAction?: () => void; durationMs?: number }) => {
      const id = ++toastSeq.current
      setToasts((prev) => [...prev, { id, message, actionLabel: opts?.actionLabel, onAction: opts?.onAction }])
      setTimeout(() => dismissToast(id), opts?.durationMs ?? 8000)
    },
    [dismissToast],
  )

  const value = useMemo<StoreState>(
    () => ({
      currentUser,
      setCurrentUser,
      sidebarCollapsed,
      toggleSidebar,
      paletteOpen,
      setPaletteOpen,
      shortcutsOpen,
      setShortcutsOpen,
      peekIdentifier,
      setPeekIdentifier,
      createDialog,
      openCreateDialog,
      closeCreateDialog,
      toasts,
      pushToast,
      dismissToast,
    }),
    [
      currentUser, setCurrentUser, sidebarCollapsed, toggleSidebar, paletteOpen, shortcutsOpen,
      peekIdentifier, createDialog, openCreateDialog, closeCreateDialog, toasts, pushToast, dismissToast,
    ],
  )

  return <StoreCtx.Provider value={value}>{children}</StoreCtx.Provider>
}

export function useStore(): StoreState {
  const ctx = useContext(StoreCtx)
  if (!ctx) throw new Error('useStore must be used within <StoreProvider>')
  return ctx
}
