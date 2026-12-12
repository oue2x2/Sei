// 261212 (MC sweep): a companion standing in the portal she arrived through
// steps out before walking back into it (in a portal the cooldown restarts
// every tick, so she never went back with the player).
import { describe, it, expect, vi } from 'vitest'
import { Vec3 } from 'vec3'

vi.mock('./pathfind.js', () => ({ goTo: vi.fn(async () => 'reached'), protectBuiltBlocks: (b, m) => m, avoidPortals: () => {} }))
vi.mock('mineflayer-pathfinder', () => {
  class Movements {}
  return { default: { pathfinder: {}, Movements, goals: {} } }
})

const { portalExitCell } = await import('./follow.js')

/** A floor at y=0 everywhere, air above, a portal column at x=0, z=-1..1. */
function world(extra = {}) {
  return {
    entity: { position: new Vec3(0.5, 1, 0.5) },
    blockAt(p) {
      const k = `${p.x},${p.y},${p.z}`
      if (extra[k]) return extra[k]
      if (p.y === 0) return { name: 'obsidian', boundingBox: 'block' }
      if (p.x === 0 && p.z >= -1 && p.z <= 1 && (p.y === 1 || p.y === 2)) return { name: 'nether_portal', boundingBox: 'empty' }
      return { name: 'air', boundingBox: 'empty' }
    },
  }
}

describe('portalExitCell', () => {
  it('picks the nearest open cell off the portal plane', () => {
    const c = portalExitCell(world())
    expect(Math.abs(c.x)).toBe(1)
    expect(c.z).toBe(0)
    expect(c.y).toBe(1)
  })
  it('skips lava and cells without a floor', () => {
    const c = portalExitCell(world({ '1,1,0': { name: 'lava', boundingBox: 'empty' }, '-1,0,0': { name: 'air', boundingBox: 'empty' } }))
    expect(c).not.toEqual({ x: 1, y: 1, z: 0 })
    expect(c).not.toEqual({ x: -1, y: 1, z: 0 })
    expect(Math.abs(c.x) + Math.abs(c.z)).toBe(2)
  })
  it('null when boxed in', () => {
    const bot = world()
    bot.blockAt = (p) => (p.y === 0 ? { name: 'obsidian', boundingBox: 'block' } : (p.x === 0 && p.z === 0) ? { name: 'nether_portal', boundingBox: 'empty' } : { name: 'netherrack', boundingBox: 'block' })
    expect(portalExitCell(bot)).toBeNull()
  })
})
