// 261130 (T595): a rejoin inside one session is not a new arrival.
import { describe, it, expect } from 'vitest'
import { rejoinKind, markSpawned } from './rejoin.js'
import { REJOIN_NOTE } from './promptLibrary.js'

describe('rejoinKind', () => {
  it('the first join of a fresh session is not a rejoin', () => {
    expect(rejoinKind({})).toBe(null)
    expect(rejoinKind(null)).toBe(null)
  })

  it('a later spawn in the same process is a connection-drop rejoin (keepAlive kick)', () => {
    const config = {}
    expect(rejoinKind(config)).toBe(null)
    markSpawned(config)
    expect(rejoinKind(config)).toBe('connection_drop')
  })

  it('main restarting the bot after the world reopened is a world_reopened rejoin', () => {
    const config = { _seiRejoin: 'world_reopened' }
    expect(rejoinKind(config)).toBe('world_reopened')
    // A kick later in that same process is a blip again.
    markSpawned(config)
    expect(rejoinKind(config)).toBe('connection_drop')
  })
})

describe('REJOIN_NOTE', () => {
  it('a connection drop asks for no greeting and no "back"', () => {
    const t = REJOIN_NOTE('connection_drop')
    expect(t).toContain('do not greet them')
    expect(t).toContain('never left')
  })

  it('a reopened world allows at most one short line', () => {
    const t = REJOIN_NOTE('world_reopened')
    expect(t).toContain('do not greet them again')
    expect(t).toContain('one short natural line')
  })
})
