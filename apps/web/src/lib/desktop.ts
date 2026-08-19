/**
 * Bridge to the native macOS shell (`apps/desktop`). Entirely inert in a
 * browser — every entry point below returns early unless the Tauri webview's
 * injected init script has set `window.__RELAY_DESKTOP__`.
 *
 * Two directions:
 *
 * - **menu -> app**: the Rust side dispatches a `relay:menu` DOM CustomEvent
 *   whose detail is a keymap binding id (`apps/desktop/src-tauri/src/menu.rs`).
 *   Those ids are handed straight to `fireBinding`, so a native menu item runs
 *   the *same* handler the keyboard shortcut does — no duplicated actions, and
 *   nothing to keep in sync when a handler changes. Menu items with no keymap
 *   equivalent (Agents / Reports / Demo panel) are plain route pushes.
 * - **app -> Dock**: the Inbox count is mirrored onto the Dock badge, refreshed
 *   off the existing WS live-update signal.
 *
 * Uses `window.__TAURI_INTERNALS__` (always injected by Tauri) rather than
 * `@tauri-apps/api`, so `apps/web` gains no dependency for any of this.
 */

import { apiGet } from './api'
import { fireBinding } from './keymap'
import { navigate } from './router'
import { subscribeWs } from './ws'

const MENU_EVENT = 'relay:menu'
/** Menu ids with no KEYMAP binding — routed directly. */
const MENU_ROUTES: Record<string, string> = {
  'nav.agents': '/agents',
  'nav.reports': '/reports',
  'nav.demo': '/demo',
}
const BADGE_FALLBACK_MS = 30_000

export function isDesktop(): boolean {
  return typeof window !== 'undefined' && (window as { __RELAY_DESKTOP__?: boolean }).__RELAY_DESKTOP__ === true
}

/** Resolves a native menu id against the app's existing actions. Exported for
 * tests; `installDesktopBridge` wires it to the DOM event. */
export function handleMenuId(id: string): boolean {
  const route = MENU_ROUTES[id]
  if (route) {
    navigate(route)
    return true
  }
  const handled = fireBinding(id)
  if (!handled) console.warn(`[relay-desktop] no handler for menu item "${id}"`)
  return handled
}

function invokeNative(command: string, args: Record<string, unknown>): void {
  const internals = (window as { __TAURI_INTERNALS__?: { invoke?: (c: string, a: unknown) => Promise<unknown> } })
    .__TAURI_INTERNALS__
  if (!internals?.invoke) return
  try {
    // Best-effort: a missing/renamed command must never break the UI.
    void Promise.resolve(internals.invoke(command, args)).catch(() => {})
  } catch {
    /* ignore */
  }
}

/** Installs both directions. Returns a teardown fn; no-op outside Tauri. */
export function installDesktopBridge(): () => void {
  if (!isDesktop()) return () => {}

  const onMenu = (event: Event) => {
    const id = (event as CustomEvent<string>).detail
    if (typeof id === 'string' && id) handleMenuId(id)
  }
  window.addEventListener(MENU_EVENT, onMenu)

  const syncBadge = () => {
    apiGet<{ items?: unknown[] }>('/api/inbox')
      .then((res) => invokeNative('set_attention_badge', { count: res.items?.length ?? 0 }))
      .catch(() => {})
  }
  syncBadge()
  // WS push keeps the badge live; the slow interval covers a dropped socket
  // (same belt-and-braces shape as `useLiveRefresh`).
  const unsubscribe = subscribeWs((msg) => {
    if (msg.entities.some((entity) => entity.kind === 'attention')) syncBadge()
  })
  const timer = window.setInterval(syncBadge, BADGE_FALLBACK_MS)

  return () => {
    window.removeEventListener(MENU_EVENT, onMenu)
    unsubscribe()
    window.clearInterval(timer)
  }
}
