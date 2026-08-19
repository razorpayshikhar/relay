import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { handleMenuId, isDesktop } from './desktop'
import { installKeymap, useKeymap, _resetKeymapForTests } from './keymap'
import { renderHook } from '@testing-library/react'

describe('desktop menu bridge', () => {
  beforeEach(() => {
    _resetKeymapForTests()
    installKeymap()
    window.location.hash = ''
  })
  afterEach(() => {
    delete (window as { __RELAY_DESKTOP__?: boolean }).__RELAY_DESKTOP__
  })

  it('is inert unless the Tauri shell marked the window', () => {
    expect(isDesktop()).toBe(false)
    ;(window as { __RELAY_DESKTOP__?: boolean }).__RELAY_DESKTOP__ = true
    expect(isDesktop()).toBe(true)
  })

  it('routes a keymap-backed menu id to the handler the shortcut would hit', () => {
    const openPalette = vi.fn()
    renderHook(() => useKeymap('global', { 'palette.open': openPalette }))
    expect(handleMenuId('palette.open')).toBe(true)
    expect(openPalette).toHaveBeenCalledTimes(1)
  })

  it('navigates for menu ids that have no keymap binding', () => {
    expect(handleMenuId('nav.agents')).toBe(true)
    expect(window.location.hash).toBe('#/agents')
    expect(handleMenuId('nav.reports')).toBe(true)
    expect(window.location.hash).toBe('#/reports')
  })

  it('reports unhandled ids instead of throwing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(handleMenuId('does.not.exist')).toBe(false)
    // a real binding with no live scope registered is also just "unhandled"
    expect(handleMenuId('issue.create')).toBe(false)
    expect(warn).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })
})
