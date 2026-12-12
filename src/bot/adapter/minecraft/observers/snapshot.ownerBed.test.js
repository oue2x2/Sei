// 261212 (MC sweep): the owner line says when the player is in bed, and
// points at a free bed (the owner's own is occupied).
import { describe, it, expect } from 'vitest'
import { isEntitySleeping, ownerInBedClause } from './snapshot.js'

const registry = {
  entitiesByName: { player: { metadataKeys: ['a', 'b', 'c', 'd', 'e', 'f', 'pose'] } },
  blocksByName: { red_bed: { id: 1, name: 'red_bed' }, blue_bed: { id: 2, name: 'blue_bed' }, stone: { id: 3, name: 'stone' } },
}
const bed = (name, x, occupied) => ({ name, position: { x, y: -60, z: 3 }, getProperties: () => ({ occupied }) })

describe('owner in bed', () => {
  it('reads the SLEEPING pose', () => {
    const ent = { metadata: [] }
    ent.metadata[6] = 2
    expect(isEntitySleeping({ registry }, ent)).toBe(true)
    ent.metadata[6] = 0
    expect(isEntitySleeping({ registry }, ent)).toBe(false)
    expect(isEntitySleeping({ registry }, {})).toBe(false)
  })
  it('names the nearest free bed, skipping the occupied one', () => {
    const blocks = { 2: bed('red_bed', 2, true), 12: bed('blue_bed', 12, false) }
    const bot = {
      registry,
      isSleeping: false,
      findBlocks: () => [{ x: 2 }, { x: 12 }],
      blockAt: (p) => blocks[p.x],
    }
    const t = ownerInBedClause(bot)
    expect(t).toContain('They are in bed to skip the night')
    expect(t).toContain('still playing')
    expect(t).toContain('the nearest bed is a blue_bed @12,-60,3; sleep() walks there')
  })
  it('already asleep herself', () => {
    expect(ownerInBedClause({ registry, isSleeping: true })).toBe('. They are in bed, and so are you')
  })
})
