import { describe, expect, it } from 'vitest'
import { eventInputSchema } from '../src/events'

describe('eventInputSchema', () => {
  it('accepts a minimal event and defaults via=live', () => {
    const e = eventInputSchema.parse({
      source: 'ui',
      type: 'ui.item.created',
      actorType: 'human',
      actorId: 'shikhar',
      payload: {},
    })
    expect(e.via).toBe('live')
  })

  it('rejects unknown source', () => {
    expect(() =>
      eventInputSchema.parse({ source: 'jira', type: 'x', actorType: 'human', payload: {} }),
    ).toThrow()
  })
})
