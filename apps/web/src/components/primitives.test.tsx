import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import { StateIcon, PriorityIcon } from './icons'
import { AgentChip } from './Avatar'

describe('StateIcon', () => {
  it('completed variant contains a checkmark path', () => {
    const { container } = render(<StateIcon category="completed" color="#5e6ad2" />)
    expect(container.querySelector('path')).toBeTruthy()
  })

  it('unstarted variant has no path (just a hollow circle)', () => {
    const { container } = render(<StateIcon category="unstarted" color="#e2e2e2" />)
    expect(container.querySelector('circle')).toBeTruthy()
    expect(container.querySelector('path')).toBeFalsy()
  })
})

describe('PriorityIcon', () => {
  it('renders without throwing for every priority level', () => {
    for (const p of [0, 1, 2, 3, 4]) {
      const { container } = render(<PriorityIcon priority={p} />)
      expect(container.querySelector('svg')).toBeTruthy()
    }
  })
})

describe('AgentChip — AIG guard (agents must never render as humans)', () => {
  it('renders for a real agent shape', () => {
    const { getByText } = render(<AgentChip agent={{ id: 'a1', display_name: 'claude-payments', avatar_color: '#7c5cff' }} />)
    expect(getByText('claude-payments')).toBeTruthy()
    expect(getByText('Agent')).toBeTruthy()
  })

  it('throws when passed a user-shaped object (has handle, no display_name)', () => {
    const user = { id: 'u1', handle: 'ridham', name: 'Ridham', avatar_color: '#f2994a' }
    expect(() => render(<AgentChip agent={user as any} />)).toThrow(/expected an agent/i)
  })
})
