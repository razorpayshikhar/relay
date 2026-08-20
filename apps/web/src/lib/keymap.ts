import { useEffect, useRef } from 'react'

/** Full keymap table — spec §5.10. This is both the data the engine matches
 * against AND what `ShortcutOverlay` renders, so the two can never drift.
 * `keys` lists every combo that fires the same `id` (e.g. `j`/`down`).
 * Two-word entries (`"g i"`) are chords: the first word is a *prefix* key
 * that never fires on its own (see `PREFIX_KEYS` below) — the engine buffers
 * it for up to 1s waiting for the second key. */
export interface KeyBinding {
  id: string
  keys: string[]
  description: string
  category: string
  /** Fires even while a text input/textarea/contenteditable is focused. */
  allowInInput?: boolean
}

export const KEYMAP: KeyBinding[] = [
  { id: 'palette.open', keys: ['cmd+k'], description: 'Command palette', category: 'General' },
  { id: 'search.open', keys: ['/'], description: 'Search', category: 'General' },
  { id: 'help.open', keys: ['?'], description: 'Shortcuts overlay', category: 'General' },
  { id: 'escape', keys: ['esc'], description: 'Clear selection / close', category: 'General', allowInInput: true },
  { id: 'form.submit', keys: ['cmd+enter'], description: 'Submit', category: 'General', allowInInput: true },

  { id: 'nav.ask', keys: ['g q'], description: 'Ask Relay', category: 'Navigation' },
  { id: 'nav.inbox', keys: ['g i'], description: 'Inbox', category: 'Navigation' },
  { id: 'nav.myIssues', keys: ['g m'], description: 'My Issues', category: 'Navigation' },
  { id: 'nav.active', keys: ['g a'], description: 'Active issues', category: 'Navigation' },
  { id: 'nav.backlog', keys: ['g b'], description: 'Backlog', category: 'Navigation' },
  { id: 'nav.allIssues', keys: ['g e'], description: 'All issues', category: 'Navigation' },
  { id: 'nav.board', keys: ['g d'], description: 'Board', category: 'Navigation' },
  { id: 'nav.projects', keys: ['g p'], description: 'Projects', category: 'Navigation' },
  { id: 'nav.settings', keys: ['g s'], description: 'Settings (stub)', category: 'Navigation' },

  { id: 'issue.create', keys: ['c'], description: 'New issue', category: 'Create' },
  { id: 'issue.createSub', keys: ['cmd+shift+o'], description: 'Create sub-issue', category: 'Create' },

  { id: 'issue.edit', keys: ['e'], description: 'Edit issue', category: 'Issue' },
  { id: 'issue.status', keys: ['s'], description: 'Set status', category: 'Issue' },
  { id: 'issue.assignee', keys: ['a'], description: 'Set assignee', category: 'Issue' },
  { id: 'issue.assignToMe', keys: ['i'], description: 'Assign to me', category: 'Issue' },
  { id: 'issue.priority', keys: ['p'], description: 'Set priority', category: 'Issue' },
  { id: 'issue.labelAdd', keys: ['l'], description: 'Add label', category: 'Issue' },
  { id: 'issue.labelRemove', keys: ['shift+l'], description: 'Remove label', category: 'Issue' },
  { id: 'issue.estimate', keys: ['shift+e'], description: 'Set estimate', category: 'Issue' },
  { id: 'issue.dueDate', keys: ['cmd+d'], description: 'Set due date', category: 'Issue' },
  { id: 'issue.rename', keys: ['r'], description: 'Rename', category: 'Issue' },
  { id: 'issue.archive', keys: ['#'], description: 'Archive (cancel)', category: 'Issue' },
  { id: 'issue.markBlocked', keys: ['m b'], description: 'Mark blocked', category: 'Issue' },
  { id: 'issue.markBlocking', keys: ['m x'], description: 'Mark blocking', category: 'Issue' },
  { id: 'issue.markRelated', keys: ['m r'], description: 'Mark related', category: 'Issue' },
  { id: 'issue.addToProject', keys: ['shift+p'], description: 'Add to project', category: 'Issue' },
  { id: 'issue.delegate', keys: ['d'], description: 'Delegate to agent', category: 'Issue' },
  { id: 'issue.comment', keys: ['cmd+m'], description: 'Comment', category: 'Issue' },
  { id: 'issue.copyId', keys: ['cmd+.'], description: 'Copy ID', category: 'Issue' },
  { id: 'issue.copyBranch', keys: ['cmd+shift+.'], description: 'Copy branch name', category: 'Issue' },

  { id: 'view.toggleBoard', keys: ['cmd+b'], description: 'Toggle list / board', category: 'View' },
  { id: 'sidebar.toggle', keys: ['cmd+\\'], description: 'Toggle sidebar', category: 'View' },
  { id: 'filter.open', keys: ['f'], description: 'Filter', category: 'View' },
  { id: 'filter.clearLast', keys: ['shift+f'], description: 'Clear last filter', category: 'View' },

  { id: 'list.select', keys: ['x'], description: 'Toggle select', category: 'List' },
  { id: 'list.moveDown', keys: ['j', 'down'], description: 'Move focus down', category: 'List' },
  { id: 'list.moveUp', keys: ['k', 'up'], description: 'Move focus up', category: 'List' },
  { id: 'list.extendDown', keys: ['shift+down'], description: 'Extend selection down', category: 'List' },
  { id: 'list.extendUp', keys: ['shift+up'], description: 'Extend selection up', category: 'List' },
  { id: 'list.peek', keys: ['space'], description: 'Peek', category: 'List' },
  { id: 'list.open', keys: ['enter', 'o'], description: 'Open', category: 'List' },

  // The Inbox reuses the List bindings for moving (`j`/`k`), for expanding the
  // focused decision (`space`, the same "look at it without leaving" gesture as
  // peek) and for opening the issue behind it (`enter`/`o`) — scopes give one
  // key one meaning per screen, so nothing new is invented for those. Only the
  // two verdicts need keys of their own; `y`/`n` were free in the whole table.
  { id: 'inbox.approve', keys: ['y'], description: 'Approve the focused decision', category: 'Inbox' },
  { id: 'inbox.reject', keys: ['n'], description: 'Send the focused decision back', category: 'Inbox' },
  { id: 'inbox.openPr', keys: ['shift+o'], description: 'Open the pull request on GitHub', category: 'Inbox' },
]

/** Prefix keys are derived from the table itself (any first word of a
 * two-word chord) — never hardcoded — so a lone `g` or `m` always waits for
 * a second key instead of firing (they have no standalone binding of their
 * own). Non-prefix letters that happen to appear as a chord's *second* key
 * (`d` in `g d`, `s`/`a`/`p`/`l`/`b`/`e` elsewhere) still fire their own
 * standalone action immediately when pressed without a pending prefix. */
export const PREFIX_KEYS: ReadonlySet<string> = new Set(
  KEYMAP.flatMap((b) => b.keys).flatMap((k) => (k.includes(' ') ? [k.split(' ')[0]] : [])),
)

const bindingByKey = new Map<string, KeyBinding>()
for (const b of KEYMAP) for (const k of b.keys) bindingByKey.set(k, b)

export type MatchResult =
  | { kind: 'fire'; binding: KeyBinding }
  | { kind: 'pending' }
  | { kind: 'none' }

/** Pure resolution step, unit-testable without any DOM/timer plumbing.
 * `pendingPrefix` is the previously-buffered first key of a chord, or null. */
export function matchKey(pendingPrefix: string | null, key: string): MatchResult {
  const combo = pendingPrefix ? `${pendingPrefix} ${key}` : key
  const binding = bindingByKey.get(combo)
  if (binding) return { kind: 'fire', binding }
  if (!pendingPrefix && PREFIX_KEYS.has(key)) return { kind: 'pending' }
  return { kind: 'none' }
}

/** Normalizes a KeyboardEvent-like object into the canonical key strings
 * used by KEYMAP (`cmd+k`, `shift+e`, `g`, `space`, `esc`, `up`…). Ctrl is
 * treated as the `cmd` modifier so the same bindings work cross-platform. */
export function normalizeKey(e: {
  key: string
  metaKey?: boolean
  ctrlKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
}): string {
  const raw = e.key
  if (raw === 'Meta' || raw === 'Control' || raw === 'Shift' || raw === 'Alt') return ''
  // Shifted punctuation (shift+/ -> "?", shift+3 -> "#", shift+. -> ">"...) already
  // bakes the Shift into the reported character — the browser gives us key="?"
  // AND shiftKey=true simultaneously. Re-adding a "shift+" prefix here would
  // produce "shift+?", which can never match KEYMAP's bare "?" entry (this was
  // a real bug: the `?` shortcuts overlay never fired). Only letters and named
  // multi-char keys (ArrowDown, etc.) get a genuine independent "shift+" prefix;
  // a lone non-letter symbol character is left as-is.
  const isLetter = /^[a-z]$/i.test(raw)
  const isNamedKey = raw.length > 1
  const parts: string[] = []
  if (e.metaKey || e.ctrlKey) parts.push('cmd')
  if (e.shiftKey && (isLetter || isNamedKey)) parts.push('shift')
  if (e.altKey) parts.push('alt')
  let key = raw.length === 1 ? raw.toLowerCase() : raw
  switch (key) {
    case ' ':
      key = 'space'
      break
    case 'Escape':
      key = 'esc'
      break
    case 'ArrowUp':
      key = 'up'
      break
    case 'ArrowDown':
      key = 'down'
      break
    case 'ArrowLeft':
      key = 'left'
      break
    case 'ArrowRight':
      key = 'right'
      break
    case 'Enter':
      key = 'enter'
      break
    case 'Backspace':
      key = 'backspace'
      break
    default:
      key = key.toLowerCase()
  }
  parts.push(key)
  return parts.join('+')
}

export function isEditableTarget(el: Element | null): boolean {
  if (!el) return false
  const tag = el.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if ((el as HTMLElement).isContentEditable) return true
  return false
}

type HandlerMap = Record<string, (() => void) | undefined>

interface ScopeEntry {
  name: string
  getHandlers: () => HandlerMap
  /** Overlay scopes (palette/dialogs/peek): anything not explicitly handled
   * here is swallowed rather than falling through to the view/list scope
   * underneath — otherwise e.g. arrow keys would leak into the background
   * list while a modal is open. */
  blockLower?: boolean
}

let scopeStack: ScopeEntry[] = []
let pendingPrefix: string | null = null
let pendingTimer: ReturnType<typeof setTimeout> | null = null
let installed = false

function clearPending() {
  if (pendingTimer) clearTimeout(pendingTimer)
  pendingPrefix = null
  pendingTimer = null
}

function dispatch(binding: KeyBinding): boolean {
  for (let i = scopeStack.length - 1; i >= 0; i--) {
    const scope = scopeStack[i]
    const fn = scope.getHandlers()[binding.id]
    if (fn) {
      fn()
      return true
    }
    if (scope.blockLower) return true // swallowed
  }
  return false
}

function onDocumentKeyDown(e: KeyboardEvent) {
  const editable = isEditableTarget(document.activeElement)
  const hasModifier = e.metaKey || e.ctrlKey
  if (editable && !hasModifier && e.key !== 'Escape') return // never touch prefix state either

  const key = normalizeKey(e)
  if (!key) return

  const result = matchKey(pendingPrefix, key)
  if (result.kind === 'pending') {
    pendingPrefix = key
    if (pendingTimer) clearTimeout(pendingTimer)
    pendingTimer = setTimeout(clearPending, 1000)
    e.preventDefault()
    return
  }
  clearPending()
  if (result.kind === 'none') return

  if (editable && !result.binding.allowInInput) return
  const handled = dispatch(result.binding)
  if (handled) e.preventDefault()
}

/** Fires the handler for `id` from the innermost scope that registered one,
 * exactly as a matching keypress would. Lets a non-keyboard trigger (the
 * desktop app's native menu bar — see `lib/desktop.ts`) reuse these handlers
 * instead of duplicating the actions they wrap. Returns false if the id is
 * unknown or no live scope handles it. */
export function fireBinding(id: string): boolean {
  const binding = KEYMAP.find((b) => b.id === id)
  if (!binding) return false
  return dispatch(binding)
}

/** Installs the single document-level keydown listener. Idempotent — call
 * from the app root once; safe to call from tests too (no-op after first). */
export function installKeymap(): () => void {
  if (installed) return () => {}
  installed = true
  document.addEventListener('keydown', onDocumentKeyDown)
  return () => {
    document.removeEventListener('keydown', onDocumentKeyDown)
    installed = false
  }
}

/** Registers a scope's handlers for the lifetime of the calling component.
 * `handlers` may reference fresh closures every render — the latest map is
 * always used (no stale-closure bugs) without re-subscribing the scope. */
export function useKeymap(scopeName: string, handlers: HandlerMap, opts?: { blockLower?: boolean }): void {
  const ref = useRef(handlers)
  ref.current = handlers
  useEffect(() => {
    const entry: ScopeEntry = { name: scopeName, getHandlers: () => ref.current, blockLower: opts?.blockLower }
    scopeStack.push(entry)
    return () => {
      scopeStack = scopeStack.filter((s) => s !== entry)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeName, opts?.blockLower])
}

/** Test-only: resets module-level state between test cases. */
export function _resetKeymapForTests(): void {
  scopeStack = []
  clearPending()
}
