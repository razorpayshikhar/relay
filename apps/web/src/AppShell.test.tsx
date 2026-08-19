import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { AppShell } from './routes/AppShell'

describe('AppShell', () => {
  it('renders a navigation region and dark theme root', () => {
    render(<AppShell />)
    expect(screen.getByRole('navigation')).toBeTruthy()
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
  })
})
