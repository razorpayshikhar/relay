/**
 * `window.localStorage` isn't guaranteed to exist in every environment this
 * bundle might run in (some test/jsdom setups omit it entirely, some
 * browsers throw in private-mode) — wrap it with an in-memory fallback so a
 * missing/blocked localStorage degrades gracefully (user switcher/sidebar
 * state/demo key just don't persist across reloads) instead of throwing and
 * taking the whole app down.
 */
const memory = new Map<string, string>()

function available(): boolean {
  try {
    return typeof window !== 'undefined' && !!window.localStorage
  } catch {
    return false
  }
}

export function getStorageItem(key: string): string | null {
  try {
    if (available()) return window.localStorage.getItem(key)
  } catch {
    /* fall through to memory */
  }
  return memory.get(key) ?? null
}

export function setStorageItem(key: string, value: string): void {
  try {
    if (available()) {
      window.localStorage.setItem(key, value)
      return
    }
  } catch {
    /* fall through to memory */
  }
  memory.set(key, value)
}
