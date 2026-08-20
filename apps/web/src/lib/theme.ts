import { useEffect, useState } from 'react'
import { getStorageItem, setStorageItem } from './safeStorage'

/**
 * Atelier ships a dual light+dark theme with **dark as the default** (the
 * mockup's own toggle reads "Light" while dark is active — the label names the
 * theme you'd switch *to*).
 *
 * The selector is a `data-theme` attribute on <html> so tokens.css can carry
 * both palettes as plain CSS custom properties with no runtime style
 * injection. Persisted through lib/safeStorage.ts, which degrades to memory
 * when localStorage is missing or blocked.
 */
export type Theme = 'dark' | 'light'

const KEY = 'relay:theme'

export function readTheme(): Theme {
  return getStorageItem(KEY) === 'light' ? 'light' : 'dark'
}

export function applyTheme(theme: Theme): void {
  if (typeof document === 'undefined') return
  document.documentElement.setAttribute('data-theme', theme)
  // Lets the browser paint native scrollbars/form controls and, in the Tauri
  // shell, the webview's own backdrop to match.
  document.documentElement.style.colorScheme = theme
}

/** Applied at module load in main.tsx, before React mounts, so there is no
 * light-then-dark flash on boot. */
export function initTheme(): Theme {
  const theme = readTheme()
  applyTheme(theme)
  return theme
}

const listeners = new Set<(t: Theme) => void>()

export function setTheme(theme: Theme): void {
  setStorageItem(KEY, theme)
  applyTheme(theme)
  for (const fn of listeners) fn(theme)
}

/** Reads the live theme and returns a toggle. Multiple mounted consumers stay
 * in sync via the module-level listener set. */
export function useTheme(): { theme: Theme; toggle: () => void } {
  const [theme, setLocal] = useState<Theme>(() => readTheme())

  useEffect(() => {
    applyTheme(theme)
    listeners.add(setLocal)
    return () => {
      listeners.delete(setLocal)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return { theme, toggle: () => setTheme(theme === 'dark' ? 'light' : 'dark') }
}
