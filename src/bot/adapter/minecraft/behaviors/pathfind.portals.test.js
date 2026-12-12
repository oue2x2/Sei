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

// 261212 review: a walk TO a portal is let in (the model sent her there).
import { createRequire } from 'module'
import { vi } from 'vitest'
import { portalNear, goTo } from './pathfind.js'

const mcData = createRequire(import.meta.url)('minecraft-data')('1.21.1')
const PORTAL = mcData.blocksByName.nether_portal

function portalBot(portalCells) {
  const set = new Set(portalCells)
  const calls = { movements: null, goal: null }
  const bot = {
    registry: mcData,
    entity: { position: { x: 0, y: 64, z: 0 } },
    blockAt: (p) => (set.has(`${p.x},${p.y},${p.z}`) ? { name: 'nether_portal', type: PORTAL.id } : { name: 'air', type: 0 }),
    pathfinder: {
      setMovements: (m) => { calls.movements = m },
      goto: vi.fn(async (g) => { calls.goal = g }),
      stop: () => {},
    },
  }
  return { bot, calls }
}

describe('portalNear', () => {
  it('on the portal, next to it, or away', () => {
    const { bot } = portalBot(['5,64,5', '5,65,5'])
    expect(portalNear(bot, 5, 64, 5)).toBe('on')
    expect(portalNear(bot, 5.5, 63, 5.5)).toBe('on') // standing under it counts (head in it)
    expect(portalNear(bot, 6, 64, 5)).toBe('next')
    expect(portalNear(bot, 9, 64, 5)).toBeNull()
  })
})

describe('goTo and portals', () => {
  it('a walk into a portal is allowed onto the portal cell', async () => {
    const { bot, calls } = portalBot(['5,64,5', '5,65,5'])
    await goTo(bot, 5, 64, 5, 1, 2000)
    expect(calls.movements.blocksToAvoid.has(PORTAL.id)).toBe(false)
    expect(calls.goal.rangeSq).toBe(0)
  })
  it('any other walk still avoids portals', async () => {
    const { bot, calls } = portalBot(['5,64,5', '5,65,5'])
    await goTo(bot, 20, 64, 5, 1, 2000)
    expect(calls.movements.blocksToAvoid.has(PORTAL.id)).toBe(true)
  })
})
