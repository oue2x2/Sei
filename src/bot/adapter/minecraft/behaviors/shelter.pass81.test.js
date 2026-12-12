// 261212 (quality pass 81): shelter truth. In the 12-11 paired compare
// (combat_night) a shelter dug dirt for 45 s, then found the player on a wall
// cell and built nothing, and she later said "box is holding" with no box; a
// 2x2 pit shared with the player ran out of roof blocks because the player
// picked up their half of the dug dirt.

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('./build.js', async (importOriginal) => ({
  ...(await importOriginal()),
  buildAction: vi.fn(async () => 'built 16 placed, 0 skipped (already solid), of 16 cells'),
}))
vi.mock('./dig.js', () => ({
  digAction: vi.fn(async () => 'dug 2/2'),
}))
vi.mock('./digTool.js', () => ({
  digToolAction: vi.fn(async () => 'dug grass_block'),
}))

import { shelterAction, clearFootprint, insideRoom } from './shelter.js'
import { buildAction } from './build.js'
import { shelterStateLine, noteShelterResult, shelterOutcome, SHELTER_STATE_TTL_MS } from './shelterState.js'

function makeBot({ groundY = 63, inv = [], extra = {} } = {}) {
  return {
    version: '1.21.1',
    entity: { position: { x: 0.5, y: groundY + 1, z: 0.5 }, onGround: true },
    inventory: { items: () => inv },
    entities: {},
    blockAt(p) {
      const key = `${p.x},${p.y},${p.z}`
      if (extra[key]) return { name: extra[key], boundingBox: 'block', position: p }
      return p.y <= groundY ? { name: 'grass_block', boundingBox: 'block', position: p } : { name: 'air', boundingBox: 'empty', position: p }
    },
  }
}

function addAlex(bot, x, z, y = 64) {
  const alex = { id: 7, type: 'player', username: 'Alex', position: { x, y, z } }
  bot.entities = { ...bot.entities, 7: alex }
  return alex
}

beforeEach(() => { vi.clearAllMocks() })

describe('clearFootprint', () => {
  it('leaves the footprint alone when nobody stands on its walls', () => {
    const bot = makeBot()
    addAlex(bot, 0.5, 1.5) // inside the 2x2 room of a size 4 at 0,0
    expect(clearFootprint(bot, 0, 0, 64, 4)).toMatchObject({ cx: 0, cz: 0, baseY: 64, blocked: [], moved: null })
  })

  it('moves a size 4 so the player on a wall cell is inside the room, with her in it too', () => {
    const bot = makeBot()
    // size 4 at 0,0: walls x -1..2, z -1..2, room x 0..1, z 0..1.
    // Alex stands on the west wall line (-1, 0); she is in the room at 0,0.
    addAlex(bot, -0.5, 0.5)
    const spot = clearFootprint(bot, 0, 0, 64, 4)
    expect(spot.blocked).toEqual([])
    expect(spot.moved).toMatch(/^moved it 1 block from the spot asked for, so Alex ended up inside it/)
    expect(insideRoom({ x: -0.5, z: 0.5 }, spot.cx, spot.cz, 4)).toBe(true)
    expect(insideRoom(bot.entity.position, spot.cx, spot.cz, 4)).toBe(true)
  })

  it('does not move a 3x3: its room only holds her', () => {
    const bot = makeBot()
    addAlex(bot, 1.5, 0.5)
    const spot = clearFootprint(bot, 0, 0, 64, 3)
    expect(spot.cx).toBe(0)
    expect(spot.blocked.map((b) => b.who)).toEqual(['Alex'])
  })

  it('stays put when every nearby footprint drops off a ledge', () => {
    // Ground at 63 only under the asked middle column; everywhere else it is
    // two blocks lower, so a moved footprint would sit on other ground.
    const bot = makeBot({ groundY: 61 })
    bot.entity.position = { x: 0.5, y: 64, z: 0.5 }
    const base = bot.blockAt.bind(bot)
    bot.blockAt = (p) => ((p.x === 0 && p.z === 0 && p.y <= 63) ? { name: 'grass_block', boundingBox: 'block', position: p } : base(p))
    addAlex(bot, -0.5, 0.5)
    const spot = clearFootprint(bot, 0, 0, 64, 4)
    expect(spot.cx).toBe(0)
    expect(spot.blocked.length).toBe(1)
  })
})

describe('shelterAction: a player on a wall line (pass 81)', () => {
  it('moves the shelter so the player is inside, and builds there', async () => {
    const bot = makeBot({ inv: [{ name: 'dirt', count: 64 }] })
    // size 4 at 0,0: walls x -1..2. Alex stands on the east wall line (2,0),
    // out of the center snap (2 blocks from the asked center).
    addAlex(bot, 2.5, 0.5)
    const walk = vi.fn(async (b, x, y, z) => { b.entity.position = { x: x + 0.5, y, z: z + 0.5 }; return 'reached' })
    const res = await shelterAction({ size: 4, center: { x: 0, y: 64, z: 0 } }, bot, {}, { goTo: walk })
    const walls = buildAction.mock.calls.find((c) => c[0].hollow === true)[0]
    expect(insideRoom({ x: 2.5, z: 0.5 }, walls.from.x + 1, walls.from.z + 1, 4)).toBe(true)
    expect(res).toMatch(/^built shelter 4x4x2/)
    expect(res).toContain('so Alex ended up inside it instead of on a wall line')
  })

  it('moves after digging when the player walked onto a wall line meanwhile', async () => {
    const holes = new Set()
    let dirt = 0
    const inv = [{ name: 'dirt', get count() { return dirt } }]
    // Rock under the middle: no pit, so it digs its blocks first.
    const bot = makeBot({ inv, extra: { '0,62,0': 'stone', '1,62,1': 'stone', '0,62,1': 'stone', '1,62,0': 'stone' } })
    const base = bot.blockAt.bind(bot)
    bot.blockAt = (p) => (holes.has(`${p.x},${p.y},${p.z}`) ? { name: 'air', boundingBox: 'empty', position: p } : base(p))
    const alex = addAlex(bot, 8.5, 8.5)
    const digBlock = vi.fn(async ({ x, y, z }) => {
      holes.add(`${x},${y},${z}`); dirt++
      if (dirt === 20) alex.position = { x: 2.5, y: 64, z: 0.5 } // onto the east wall line
      return 'dug grass_block'
    })
    const walk = vi.fn(async (b, x, y, z) => { b.entity.position = { x: x + 0.5, y, z: z + 0.5 }; return 'reached' })
    const res = await shelterAction({ size: 4, center: { x: 0, y: 64, z: 0 } }, bot, {}, { digBlock, goTo: walk })
    expect(res).toMatch(/^built shelter 4x4x2/)
    expect(res).toContain('so Alex ended up inside it instead of on a wall line')
    const walls = buildAction.mock.calls.find((c) => c[0].hollow === true)[0]
    expect(walls.from.x).not.toBe(-1)
  })

  it('says the player is in the way BEFORE digging any blocks when it cannot move', async () => {
    vi.useFakeTimers()
    try {
      // Short of blocks (would dig ~27), size 3, Alex stays on a wall cell.
      const bot = makeBot({ inv: [], extra: { '0,61,0': 'stone' } })
      addAlex(bot, 1.5, 0.5)
      const dig = vi.fn(async () => 'dug')
      // No center: a center within a block of Alex would snap the shelter
      // onto Alex (pass 74), which is a different case.
      const p = shelterAction({ size: 3 }, bot, {}, { digBlock: dig })
      await vi.advanceTimersByTimeAsync(5000)
      const res = await p
      expect(dig).not.toHaveBeenCalled()
      expect(buildAction).not.toHaveBeenCalled()
      expect(res).toMatch(/^no shelter built yet: Alex is standing where a wall goes \(1,64,0\)/)
    } finally { vi.useRealTimers() }
  })
})

describe('shelterAction: a pit shared with the player (pass 81)', () => {
  it('digs the roof blocks first when the player is down in the pit with her', async () => {
    const holes = new Set()
    let dirt = 0
    const inv = [{ name: 'dirt', get count() { return dirt } }]
    const bot = makeBot({ inv })
    // size 4 at 0,0: room x 0..1, z 0..1. She is at 0,0, Alex at 1,1.
    addAlex(bot, 1.5, 1.5)
    const base = bot.blockAt.bind(bot)
    bot.blockAt = (p) => (holes.has(`${p.x},${p.y},${p.z}`) ? { name: 'air', boundingBox: 'empty', position: p } : base(p))
    const bodies = () => [bot.entity, ...Object.values(bot.entities)]
    // The dug block drops to whoever stands in that column; Alex keeps his.
    const digPit = vi.fn(async ({ x, y, z }) => {
      holes.add(`${x},${y},${z}`)
      for (const e of bodies()) {
        const q = e.position
        if (Math.floor(q.x) === x && Math.floor(q.z) === z && Math.round(q.y) === y + 1) {
          e.position = { ...q, y }
          if (e === bot.entity) dirt++
        }
      }
      return 'dug grass_block'
    })
    const digBlock = vi.fn(async ({ x, y, z }) => { holes.add(`${x},${y},${z}`); dirt++; return 'dug grass_block' })
    const res = await shelterAction({ size: 4, center: { x: 0, y: 64, z: 0 } }, bot, {}, { digPit, digBlock })
    expect(digBlock).toHaveBeenCalled()
    expect(digBlock.mock.invocationCallOrder[0]).toBeLessThan(digPit.mock.invocationCallOrder[0])
    expect(res).toMatch(/^dug in: a 4x4 pit shelter/)
    expect(res).toContain('Inside: you and Alex,')
  })

  it('walks back into the pit after the roof digs took her out of it', async () => {
    let dirt = 0
    const inv = [{ name: 'dirt', get count() { return dirt } }]
    const bot = makeBot({ inv })
    addAlex(bot, 1.5, 1.5)
    // The supply dig walks her off to the dug cell (out of the footprint).
    const digBlock = vi.fn(async ({ x, z }) => { bot.entity.position = { x: x + 0.5, y: 64, z: z + 0.5 }; dirt++; return 'dug grass_block' })
    const goTo = vi.fn(async (b, x, y, z) => { bot.entity.position = { x: x + 0.5, y, z: z + 0.5 } })
    const at = []
    const digPit = vi.fn(async () => { at.push({ ...bot.entity.position }); return 'out of range' })
    await shelterAction({ size: 4, center: { x: 0, y: 64, z: 0 } }, bot, {}, { digPit, digBlock, goTo })
    expect(digBlock).toHaveBeenCalled()
    expect(goTo).toHaveBeenCalled()
    const p = at[0]
    expect(Math.floor(p.x) >= 0 && Math.floor(p.x) <= 1 && Math.floor(p.z) >= 0 && Math.floor(p.z) <= 1).toBe(true)
  })
})

describe('shelter state for the snapshot (pass 81)', () => {
  it('classifies results', () => {
    expect(shelterOutcome('built shelter 4x4x2 with a doorway at 1,64,-1 (walls: ...)')).toBe('built')
    expect(shelterOutcome('dug in: a 4x4 pit shelter, 3 blocks down')).toBe('built')
    expect(shelterOutcome('shelter UNFINISHED: dug a pit 3 deep at 181,61,8 (you and Alex in it), but the roof has gaps')).toBe('unfinished')
    expect(shelterOutcome('shelter stopped partway while building the roof, it is not finished')).toBe('unfinished')
    expect(shelterOutcome('no shelter built yet: Alex is standing where a wall goes (174,64,1)')).toBe('none')
    expect(shelterOutcome('shelter stopped while digging blocks for it, nothing is built yet (dug 10 dirt so far)')).toBe('none')
  })

  it('says no shelter stands after a call that built nothing, and why', () => {
    const bot = makeBot()
    noteShelterResult(bot, { cx: 175, cz: 2, baseY: 64, size: 4 }, 'no shelter built yet: Alex is standing where a wall goes (174,64,1), and a block cannot go where someone stands. Ask Alex to step into the middle with you or a few blocks away, then build it again.', 1000)
    bot.entity.position = { x: 173.5, y: 64, z: 3.5 }
    const line = shelterStateLine(bot, 1000 + 70_000)
    expect(line).toBe('shelter: none is built. Your last shelter() call (1 min ago) left nothing standing at 175,64,2: no shelter built yet: Alex is standing where a wall goes (174,64,1), and a block cannot go where someone stands.')
    expect(line).not.toContain('—')
  })

  it('says whether she is inside a shelter she built', () => {
    const bot = makeBot()
    noteShelterResult(bot, { cx: 0, cz: 0, baseY: 64, size: 4 }, 'built shelter 4x4x2 with a doorway at 0,64,-1 (walls: ...)', 0)
    expect(shelterStateLine(bot, 10_000)).toBe('shelter: you are inside the shelter you built at 0,64,0.')
    bot.entity.position = { x: 6.5, y: 64, z: 0.5 }
    expect(shelterStateLine(bot, 10_000)).toBe('shelter: you built one at 0,64,0 (under a minute ago), and you are outside it now.')
  })

  it('counts the floor of a pit as inside', () => {
    const bot = makeBot()
    noteShelterResult(bot, { cx: 0, cz: 0, baseY: 64, size: 4, pit: true }, 'dug in: a 4x4 pit shelter, 3 blocks down at 0,61,0', 0)
    bot.entity.position = { x: 0.5, y: 61, z: 0.5 }
    expect(shelterStateLine(bot, 1000)).toMatch(/^shelter: you are inside/)
  })

  it('says an unfinished one does not keep mobs out', () => {
    const bot = makeBot()
    noteShelterResult(bot, { cx: 0, cz: 0, baseY: 64, size: 4 }, 'shelter UNFINISHED, it has gaps and is not safe yet (walls: ...)', 0)
    expect(shelterStateLine(bot, 1000)).toMatch(/^shelter: the one at 0,64,0 is unfinished, with gaps, so it does not keep mobs out yet\. You are in it\./)
  })

  it('stays quiet when far away, long after, while a shelter runs, or after an abort', () => {
    const bot = makeBot()
    noteShelterResult(bot, { cx: 0, cz: 0, baseY: 64, size: 4 }, 'no shelter built: walls: no dirt in inventory', 0)
    expect(shelterStateLine(bot, 1000, true)).toBeNull()
    expect(shelterStateLine(bot, SHELTER_STATE_TTL_MS + 1)).toBeNull()
    bot.entity.position = { x: 40.5, y: 64, z: 0.5 }
    expect(shelterStateLine(bot, 1000)).toBeNull()
    noteShelterResult(bot, null, 'aborted', 0)
    expect(bot._seiShelter).toBeNull()
  })

  it('shelterAction records what it left', async () => {
    const bot = makeBot({ inv: [{ name: 'dirt', count: 64 }] })
    const res = await shelterAction({ size: 3 }, bot, {})
    expect(res).toMatch(/^built shelter 3x3x2/)
    expect(bot._seiShelter).toMatchObject({ status: 'built', plan: { cx: 0, cz: 0, baseY: 64, size: 3 } })
    expect(shelterStateLine(bot, Date.now())).toBe('shelter: you are inside the shelter you built at 0,64,0.')
  })
})
