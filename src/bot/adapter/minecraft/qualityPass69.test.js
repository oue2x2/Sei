// 261129 (quality pass 69): the errands-03 pit chain on the 11-29 scorecard.
// find said the surface coal, a dig by name went for a buried one, she ended
// up 10 blocks down, give() timed out twice with "try build to Y=71", she
// pillared 4 then 2, said "almost there" and "i'm out of the pit".
import { describe, it, expect, vi } from 'vitest'
import { Vec3 } from 'vec3'
import { giveWalk, pillarHoleNote } from './registry.js'
import { giveAction } from './behaviors/give.js'
import { composeVerticalHint, VERTICAL_HINT_RE } from './behaviors/pathfind.js'
import { giveGap } from './observers/snapshot.js'
import { getInFlightLineForSnapshot } from '../../brain/inflight.js'

// Stone at or below `ground`, air above, minus `air` cells.
function world({ ground = 70, air = [] } = {}) {
  const airSet = new Set(air.map((c) => c.join(',')))
  return (p) => {
    const k = `${p.x},${p.y},${p.z}`
    return !airSet.has(k) && p.y <= ground
      ? { name: 'stone', boundingBox: 'block', position: p }
      : { name: 'air', boundingBox: 'empty', position: p }
  }
}

describe('give walks with goTo(x,y,z)', () => {
  it('giveWalk hands the player cell to the hole-aware walk', async () => {
    const walk = vi.fn(async () => 'reached')
    const bot = { entity: { position: new Vec3(0.5, 61, 0.5) } }
    const r = await giveWalk(bot, 4, 71, 0, 2, 12000, undefined, walk)
    expect(r).toBe('reached')
    expect(walk).toHaveBeenCalledWith(bot, { x: 4, y: 71, z: 0 }, 2, 12000, undefined)
  })

  it('a walk that answers in sentences is not squeezed into parentheses', async () => {
    const items = [{ name: 'coal', count: 1 }]
    const bot = {
      username: 'Sui',
      entity: { position: new Vec3(0, 61, 0) },
      inventory: { items: () => items },
      players: { Alex: { username: 'Alex', entity: { position: new Vec3(9, 71, 0) } } },
      lookAt: async () => {},
    }
    const line = 'timeout: you are still down in the hole at 0,61,0, 10 blocks below where you are going, so you are not on your way yet. Walking again from here will fail the same way.'
    const r = await giveAction({ item: 'coal', player: 'Alex' }, bot, { player_username: 'Alex' }, { goTo: async () => line, drop: vi.fn() })
    expect(r).toBe(`could not get to Alex (13.5m away), so nothing was given; you still have 1 coal. ${line}`)
  })
})

describe('vertical hint carries the pillar count', () => {
  it('says how many blocks up from her feet', () => {
    const bot = { entity: { position: new Vec3(0.5, 61, 0.5) } }
    const r = composeVerticalHint(bot, 4, 71, 0, 'timeout')
    expect(r).toBe('timeout — unreachable — try build to Y=71 (pillar up 10)')
    expect(r.replace(VERTICAL_HINT_RE, '')).toBe('timeout')
  })
})

describe('pillar result while still down a shaft', () => {
  const shaft = (feetY, ground = 70) => {
    const air = []
    for (let y = ground; y >= feetY; y--) air.push([0, y, 0])
    return { entity: { position: new Vec3(0.5, feetY, 0.5) }, blockAt: world({ ground, air }) }
  }

  it('says how far down she still is', () => {
    expect(pillarHoleNote(shaft(65))).toBe(', still 6 blocks down the hole you are in: the way out is at y=71')
  })

  it('says nothing once she can walk off', () => {
    const bot = { entity: { position: new Vec3(0.5, 71, 0.5) }, blockAt: world() }
    expect(pillarHoleNote(bot)).toBe('')
  })
})

describe('give in_flight line says how far there is to go', () => {
  const give = { name: 'give', args: { item: 'coal', count: 1, player: 'Alex' }, startedAt: 0 }
  const bot = {
    username: 'Sui',
    entity: { position: new Vec3(0, 61, 0) },
    players: { Alex: { username: 'Alex', entity: { position: new Vec3(12, 71, 9) } } },
  }

  it('gives blocks to go and the height when they are well above her', () => {
    const gap = giveGap(bot, give, 'Alex', [])
    expect(gap).toEqual({ blocks: 18, up: 10 })
    const l = getInFlightLineForSnapshot(give, 5_000, { giveWalking: true, giveGap: gap })
    expect(l).toContain('Nothing is tossed until you get there (18 blocks to go, and Alex is 10 blocks above you)')
    expect(l).not.toContain('—')
  })

  it('leaves the height out on level ground', () => {
    const l = getInFlightLineForSnapshot(give, 5_000, { giveWalking: true, giveGap: { blocks: 12, up: 0 } })
    expect(l).toContain('Nothing is tossed until you get there (12 blocks to go),')
  })
})
