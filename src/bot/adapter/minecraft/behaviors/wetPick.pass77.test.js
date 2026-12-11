// 261207 (quality pass 77): blocks under water are left by dig and gather by
// name. In the 12-07 scorecard both gather_craft runs spawned by a lake and
// went for the stone on its bed: swim down, out of air mid-swing, the drop
// floated off, again 3 to 5 times.
import { describe, it, expect, vi } from 'vitest'
import { Vec3 } from 'vec3'
import { createRequire } from 'module'
import { isWetBlock, pickBlock } from './blockPick.js'
import { digToolAction } from './digTool.js'
import { gatherAction } from './mineVein.js'

const require = createRequire(import.meta.url)
const mcData = require('minecraft-data')('1.21.1')

/**
 * A lake over x -6..8 (water y 61..63 on a bed at y 60) and a shore from x 9
 * on, its top at y 63 with air above. `shore` names the shore's block, `bed`
 * the lake bed's; under both is `under`.
 */
function lakeWorld({ shore = 'stone', bed = 'stone', under = 'stone', extra = [], pos = new Vec3(0.5, 64, 0.5) } = {}) {
  const blocks = new Map()
  for (let x = -6; x <= 24; x++) for (let z = -3; z <= 3; z++) {
    for (let y = 52; y <= 59; y++) blocks.set(`${x},${y},${z}`, under)
    if (x <= 8) {
      blocks.set(`${x},60,${z}`, bed)
      for (let y = 61; y <= 63; y++) blocks.set(`${x},${y},${z}`, 'water')
    } else {
      for (let y = 60; y <= 63; y++) blocks.set(`${x},${y},${z}`, shore)
    }
  }
  for (const [x, y, z, name] of extra) blocks.set(`${x},${y},${z}`, name)
  const bot = {
    version: '1.21.1',
    entity: { position: pos, eyeHeight: 1.62, onGround: true },
    entities: {},
    inventory: { items: () => [] },
    blockAt(p) {
      const name = blocks.get(`${p.x},${p.y},${p.z}`) ?? 'air'
      return { name, position: new Vec3(p.x, p.y, p.z), boundingBox: name === 'air' || name === 'water' ? 'empty' : 'block' }
    },
    findBlocks({ matching, count, useExtraInfo }) {
      const hits = []
      for (const [k, name] of blocks) {
        const id = mcData.blocksByName[name]?.id
        if (!(Array.isArray(matching) ? matching.includes(id) : matching({ name }))) continue
        const v = new Vec3(...k.split(',').map(Number))
        if (typeof useExtraInfo === 'function' && !useExtraInfo({ position: v })) continue
        hits.push(v)
      }
      hits.sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))
      return hits.slice(0, count ?? 1)
    },
  }
  return { bot, blocks }
}

const stoneId = [mcData.blocksByName.stone.id]

describe('isWetBlock', () => {
  const { bot } = lakeWorld()
  it('the lake bed is wet', () => expect(isWetBlock(bot, new Vec3(0, 60, 0))).toBe(true))
  it('a block a few under the bed is wet too (dug from inside the water)', () => expect(isWetBlock(bot, new Vec3(0, 57, 0))).toBe(true))
  it('the lake wall below the water line is wet', () => expect(isWetBlock(bot, new Vec3(9, 62, 0))).toBe(true))
  it('the shore top with air above is dry', () => expect(isWetBlock(bot, new Vec3(9, 63, 0))).toBe(false))
  it('stone deep under the shore is dry', () => expect(isWetBlock(bot, new Vec3(14, 55, 0))).toBe(false))
})

describe('pickBlock prefers dry blocks', () => {
  it('takes the shore stone over the nearer lake bed, past the nearest 24 hits', () => {
    const { bot } = lakeWorld()
    const pick = pickBlock(bot, { matching: stoneId, maxDistance: 32, point: bot.entity.position })
    expect(pick.wet).toBe(false)
    expect(isWetBlock(bot, pick.pos)).toBe(false)
    expect(pick.pos.x).toBeGreaterThanOrEqual(9)
  })

  it('says `wet` when every one in range is under water', () => {
    const { bot } = lakeWorld({ shore: 'dirt', under: 'dirt' })
    const pick = pickBlock(bot, { matching: stoneId, maxDistance: 32, point: bot.entity.position })
    expect(pick.wet).toBe(true)
    expect(pick.pos.y).toBe(60)
  })
})

describe('dig by name and water', () => {
  it('digs the stone on the shore, not the one on the lake bed', async () => {
    const { bot } = lakeWorld()
    const goTo = vi.fn(async () => 'reached')
    const digAction = vi.fn(async () => 'dug stone')
    await digToolAction({ block: 'stone' }, bot, {}, { goTo, digAction, sleep: async () => {} })
    const t = digAction.mock.calls[0][0]
    expect(t.x).toBeGreaterThanOrEqual(9)
    expect(isWetBlock(bot, new Vec3(t.x, t.y, t.z))).toBe(false)
  })

  it('says the only stone in range is under water, and goes nowhere', async () => {
    const { bot } = lakeWorld({ shore: 'dirt', under: 'dirt' })
    const goTo = vi.fn(async () => 'reached')
    const digAction = vi.fn(async () => 'dug stone')
    const r = await digToolAction({ block: 'stone', maxDistance: 16 }, bot, {}, { goTo, digAction, sleep: async () => {} })
    expect(goTo).not.toHaveBeenCalled()
    expect(digAction).not.toHaveBeenCalled()
    expect(r).toMatch(/^the only stone within 16m is under water \(the nearest at -?\d+,60,-?\d+\)\. .*Look for stone on dry land/)
  })

  it('an explicit x,y,z under water is still dug, and its drop is looked for farther off', async () => {
    const { bot } = lakeWorld()
    // The drop floated up and drifted 9 blocks from the bed.
    const digAction = vi.fn(async () => {
      bot.entities[5] = { id: 5, name: 'item', position: new Vec3(0.5, 63.8, 8.5), metadata: [] }
      return 'dug stone'
    })
    const goTo = vi.fn(async () => 'timeout')
    const r = await digToolAction({ x: 0, y: 60, z: 0 }, bot, {}, { goTo, digAction, sleep: async () => {}, stepToDrop: async () => {} })
    expect(digAction).toHaveBeenCalledTimes(1)
    expect(goTo.mock.calls.at(-1).slice(1, 4)).toEqual([0, 63, 8])
    expect(r).toMatch(/still on the ground at 0,63,8/)
  })
})

describe('gather by name and water', () => {
  it('mines the dry part of a shore vein and leaves the part under water, saying so', async () => {
    // Coal on the shore top and two more down the lake wall.
    const { bot, blocks } = lakeWorld({ extra: [[9, 63, 0, 'coal_ore'], [9, 62, 0, 'coal_ore'], [9, 61, 0, 'coal_ore']] })
    const dug = []
    const deps = {
      goTo: vi.fn(async () => 'reached'),
      digAction: vi.fn(async ({ x, y, z }) => { dug.push(`${x},${y},${z}`); blocks.set(`${x},${y},${z}`, 'water'); return 'dug coal_ore' }),
      sleep: async () => {},
    }
    const r = await gatherAction({ name: 'coal_ore', count: 3 }, bot, {}, deps)
    expect(dug).toEqual(['9,63,0'])
    expect(r).toMatch(/under water/)
    expect(r).toMatch(/dry land/)
  })
})
