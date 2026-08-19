import { describe, expect, it } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useSelection } from './selection'

describe('useSelection', () => {
  it('toggle adds and removes ids', () => {
    const { result } = renderHook(() => useSelection())
    act(() => result.current.toggle('a'))
    expect(result.current.isSelected('a')).toBe(true)
    expect(result.current.count).toBe(1)
    act(() => result.current.toggle('a'))
    expect(result.current.isSelected('a')).toBe(false)
    expect(result.current.count).toBe(0)
  })

  it('extendTo selects a contiguous range from the last anchor', () => {
    const ids = ['a', 'b', 'c', 'd', 'e']
    const { result } = renderHook(() => useSelection())
    act(() => result.current.toggle('b')) // anchor = b
    act(() => result.current.extendTo('d', ids))
    expect([...result.current.selected].sort()).toEqual(['b', 'c', 'd'])
  })

  it('extendTo works upward too', () => {
    const ids = ['a', 'b', 'c', 'd', 'e']
    const { result } = renderHook(() => useSelection())
    act(() => result.current.toggle('d'))
    act(() => result.current.extendTo('b', ids))
    expect([...result.current.selected].sort()).toEqual(['b', 'c', 'd'])
  })

  it('clear empties the selection and resets the anchor', () => {
    const { result } = renderHook(() => useSelection())
    act(() => result.current.toggle('a'))
    act(() => result.current.clear())
    expect(result.current.count).toBe(0)
  })
})
