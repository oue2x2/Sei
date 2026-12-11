// 261212 (MC sweep): walks never plan across portal blocks (they have no
// collision box, so the pathfinder read them as air).
import { describe, it, expect } from 'vitest'
import { avoidPortals } from './pathfind.js'

describe('avoidPortals', () => {
  it('adds the three portal blocks to blocksToAvoid', () => {
    const bot = { registry: { blocksByName: { nether_portal: { id: 7 }, end_portal: { id: 8 }, end_gateway: { id: 9 }, stone: { id: 1 } } } }
    const m = { blocksToAvoid: new Set([3]) }
    avoidPortals(bot, m)
    expect([...m.blocksToAvoid].sort()).toEqual([3, 7, 8, 9])
  })
  it('tolerates a bot without a registry', () => {
    const m = { blocksToAvoid: new Set() }
    avoidPortals({}, m)
    expect(m.blocksToAvoid.size).toBe(0)
  })
})
