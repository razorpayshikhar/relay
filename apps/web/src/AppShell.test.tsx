import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { AppShell } from './routes/AppShell'

describe('AppShell', () => {
  beforeEach(() => {
    // AppShell now routes to real views that fetch on mount (IssueList etc.) —
    // stub fetch so this smoke test stays a pure render check, not a live
    // integration test (those live in the manual verification pass instead).
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, text: async () => '{}' } as Response),
    )
  })

  it('renders a navigation region and dark theme root', () => {
    render(<AppShell />)
    expect(screen.getByRole('navigation')).toBeTruthy()
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
  })
})
