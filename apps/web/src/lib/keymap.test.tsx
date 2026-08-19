import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render } from '@testing-library/react'
import type { ReactNode } from 'react'
import {
  matchKey,
  normalizeKey,
  PREFIX_KEYS,
  installKeymap,
  useKeymap,
  _resetKeymapForTests,
} from './keymap'

describe('normalizeKey', () => {
  it('renders plain letters, modifiers, and named keys canonically', () => {
    expect(normalizeKey({ key: 'g' })).toBe('g')
    expect(normalizeKey({ key: 'k', metaKey: true })).toBe('cmd+k')
    expect(normalizeKey({ key: 'e', shiftKey: true })).toBe('shift+e')
    expect(normalizeKey({ key: ' ' })).toBe('space')
    expect(normalizeKey({ key: 'Escape' })).toBe('esc')
    expect(normalizeKey({ key: 'ArrowDown' })).toBe('down')
    expect(normalizeKey({ key: 'Control' })).toBe('') // bare modifier, ignored
  })

  it('treats ctrl as the cmd modifier', () => {
    expect(normalizeKey({ key: 'k', ctrlKey: true })).toBe('cmd+k')
  })

  it('does not double-count shift for shifted punctuation (regression: "?" shortcuts overlay never fired)', () => {
    // Browsers report key="?" AND shiftKey=true simultaneously for shift+/ —
    // the character already IS the shifted form, so the combo must stay "?",
    // not "shift+?" (which can never match KEYMAP's bare "?" entry).
    expect(normalizeKey({ key: '?', shiftKey: true })).toBe('?')
    expect(normalizeKey({ key: '#', shiftKey: true })).toBe('#')
  })
})

describe('"?" resolves to help.open end-to-end (regression)', () => {
  it('matchKey treats a shifted "?" keypress as the bare "?" binding', () => {
    const key = normalizeKey({ key: '?', shiftKey: true })
    const result = matchKey(null, key)
    expect(result).toEqual({ kind: 'fire', binding: expect.objectContaining({ id: 'help.open' }) })
  })
})

describe('matchKey — prefix-key ambiguity resolution (table-driven)', () => {
  it('a lone prefix key (g) never fires — it starts a pending sequence', () => {
    const result = matchKey(null, 'g')
    expect(result.kind).toBe('pending')
  })

  it('g then i within the window fires nav.inbox', () => {
    const result = matchKey('g', 'i')
    expect(result).toEqual({ kind: 'fire', binding: expect.objectContaining({ id: 'nav.inbox' }) })
  })

  it('g then an unknown second key resolves to nothing (silently discarded)', () => {
    const result = matchKey('g', 'z')
    expect(result.kind).toBe('none')
  })

  it('non-prefix single keys fire immediately even though they are also a chord\'s second key (d: delegate vs "g d")', () => {
    // "d" alone (no pending prefix) must resolve to issue.delegate, not be
    // swallowed just because "g d" (board) exists in the table.
    const result = matchKey(null, 'd')
    expect(result).toEqual({ kind: 'fire', binding: expect.objectContaining({ id: 'issue.delegate' }) })
  })

  it('g d resolves to nav.board when g is pending', () => {
    const result = matchKey('g', 'd')
    expect(result).toEqual({ kind: 'fire', binding: expect.objectContaining({ id: 'nav.board' }) })
  })

  it('s and a fire their standalone bindings with no pending prefix', () => {
    expect(matchKey(null, 's')).toEqual({ kind: 'fire', binding: expect.objectContaining({ id: 'issue.status' }) })
    expect(matchKey(null, 'a')).toEqual({ kind: 'fire', binding: expect.objectContaining({ id: 'issue.assignee' }) })
  })

  it('PREFIX_KEYS is derived from the table (g, m) — not hardcoded elsewhere', () => {
    expect(PREFIX_KEYS.has('g')).toBe(true)
    expect(PREFIX_KEYS.has('m')).toBe(true)
    expect(PREFIX_KEYS.has('s')).toBe(false)
    expect(PREFIX_KEYS.has('d')).toBe(false)
  })
})

describe('installKeymap + useKeymap — DOM integration, timing, scopes', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    _resetKeymapForTests()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  function press(key: string, opts: Partial<KeyboardEventInit> = {}) {
    document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts }))
  }

  it('g then i (within 1s) fires the registered handler; after 1.2s it does not', () => {
    installKeymap()
    const onInbox = vi.fn()
    function Probe() {
      useKeymap('global', { 'nav.inbox': onInbox })
      return null
    }
    render(<Probe />)

    press('g')
    press('i')
    expect(onInbox).toHaveBeenCalledTimes(1)

    press('g')
    vi.advanceTimersByTime(1200)
    press('i')
    expect(onInbox).toHaveBeenCalledTimes(1) // still 1 — the second "g i" expired
  })

  it('ignores keydown while an input is focused (no modifier, not Escape)', () => {
    installKeymap()
    const onCreate = vi.fn()
    function Probe() {
      useKeymap('global', { 'issue.create': onCreate })
      return null
    }
    render(<Probe />)

    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()
    press('c')
    expect(onCreate).not.toHaveBeenCalled()
    input.remove()
  })

  it('cmd+enter still fires while a textarea is focused (allowInInput)', () => {
    installKeymap()
    const onSubmit = vi.fn()
    function Probe() {
      useKeymap('global', { 'form.submit': onSubmit })
      return null
    }
    render(<Probe />)

    const ta = document.createElement('textarea')
    document.body.appendChild(ta)
    ta.focus()
    press('Enter', { metaKey: true })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    ta.remove()
  })

  it('an overlay scope with blockLower swallows list keys instead of leaking to the scope below', () => {
    installKeymap()
    const onListOpen = vi.fn()
    const onOverlayOnly = vi.fn()

    function ListScope() {
      useKeymap('list', { 'list.open': onListOpen })
      return null
    }
    function OverlayScope({ children }: { children: ReactNode }) {
      useKeymap('overlay', { 'help.open': onOverlayOnly }, { blockLower: true })
      return <>{children}</>
    }

    render(
      <ListScope>
        {/* list scope mounted first (lower priority) */}
      </ListScope>,
    )
    render(<OverlayScope>{null}</OverlayScope>)

    press('Enter') // should be swallowed by the overlay scope, not reach list.open
    expect(onListOpen).not.toHaveBeenCalled()
  })

  it('a scope pushed later takes priority over one pushed earlier for the same id', () => {
    installKeymap()
    const outer = vi.fn()
    const inner = vi.fn()
    function Outer() {
      useKeymap('outer', { 'list.open': outer })
      return null
    }
    function Inner() {
      useKeymap('inner', { 'list.open': inner })
      return null
    }
    render(<Outer />)
    render(<Inner />)
    press('Enter')
    expect(inner).toHaveBeenCalledTimes(1)
    expect(outer).not.toHaveBeenCalled()
  })
})
