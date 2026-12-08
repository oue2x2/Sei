// 261207 (quality pass 77): a hostile the aggro line puts on the player is
// listed in `nearby entities` even when she cannot see it.
//
// 12-07 scorecard combat_night-02: the snapshot said "aggro: none on you,
// creeper 1x on Alex" while the entity list left the creeper out (a wall
// between her and it), so the line had no position or distance with it until
// the creeper was 3 blocks from the player.

import { describe, it, expect } from 'vitest'
import { EventEmitter } from 'node:events'
import { Vec3 } from 'vec3'
import { composeSnapshot } from './snapshot.js'
import { tallyAggro } from './aggro.js'

// Yaw that makes a mob at `from` face `to` (forward is (-sin yaw, -cos yaw)).
const yawTo = (from, to) => Math.atan2(-(to.x - from.x), -(to.z - from.z))

function walledBot({ creeperFaces = 'alex' } = {}) {
  // A stone wall at x = 3 (y 64..67, z -6..6) between her and the creeper.
  const alex = { id: 2, username: 'Alex', type: 'player', position: new Vec3(5, 64, 0), height: 1.8 }
  const cPos = new Vec3(9, 64, 0)
  const creeper = {
    id: 31, name: 'creeper', type: 'hostile', position: cPos, height: 1.7,
    yaw: creeperFaces === 'alex' ? yawTo(cPos, alex.position) : yawTo(cPos, new Vec3(9, 64, 20)),
  }
  return Object.assign(new EventEmitter(), {
    entity: { position: new Vec3(0, 64, 0), yaw: 0, pitch: 0, eyeHeight: 1.6 },
    username: 'Sui',
    entities: { 2: alex, 31: creeper },
    players: { Alex: { username: 'Alex', entity: alex } },
    _seiOwnerNames: ['alex'],
    inventory: { items: () => [], slots: [] },
    findBlocks: () => [],
    findBlock: () => null,
    blockAt: (p) => (p.x === 3 && p.y >= 64 && p.y <= 67 && Math.abs(p.z) <= 6
      ? { name: 'stone', shapes: [[0, 0, 0, 1, 1, 1]], boundingBox: 'block', position: p }
      : { name: 'air', shapes: [], boundingBox: 'empty', position: p }),
    health: 20,
    food: 20,
    game: { dimension: 'overworld' },
    time: { timeOfDay: 14000 },
  })
}

describe('aggro mobs in nearby entities (261207)', () => {
  it('lists the creeper on Alex behind the wall, with its distances', () => {
    const snap = composeSnapshot(walledBot(), { pinUsername: 'Alex' })
    expect(snap).toMatch(/aggro: none on you, creeper 1x on Alex/)
    expect(snap).toMatch(/creeper @9,64,0 \(9 from you, 4 from Alex\)/)
  })

  it('a creeper behind the wall that is on nobody stays out of the list', () => {
    const snap = composeSnapshot(walledBot({ creeperFaces: 'away' }), { pinUsername: 'Alex' })
    expect(snap).not.toMatch(/creeper @9,64,0/)
  })
})

describe('tallyAggro withIds', () => {
  it('gives the ids of the mobs counted on either side, and only with withIds', () => {
    const bot = walledBot()
    const args = { mobs: Object.values(bot.entities), selfPos: bot.entity.position, ownerPos: bot.entities[2].position }
    expect(tallyAggro({ ...args, withIds: true }).ids).toEqual([31])
    expect(tallyAggro(args)).not.toHaveProperty('ids')
  })
})
