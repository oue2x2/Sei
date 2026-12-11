// shelter() convenience (MCRAFT-06) — composes build() (hollow walls + roof)
// and dig() (doorway) into a correct enclosed structure. The mocks let us
// assert the COMPOSITION shape (which cuboids, hollow vs solid, doorway carved)
// without standing up a real mineflayer world.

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

import { shelterAction, shelterBaseY, pitPlan, inPitShelter, insideRoom } from './shelter.js'
import { buildAction } from './build.js'
import { digAction } from './dig.js'
import { digToolAction } from './digTool.js'

// Flat ground: solid grass at y=63 and below, air from y=64 up. The bot
// stands ON the grass, so its feet (position.y) are at 64.
function makeBot({ groundY = 63, ground = 'grass_block', inv = [{ name: 'cobblestone', count: 64 }, { name: 'cobblestone', count: 64 }], extra = {} } = {}) {
  return {
    version: '1.21.1',
    entity: { position: { x: 0.4, y: groundY + 1, z: 0.6 } },
    inventory: { items: () => inv },
    blockAt(p) {
      const key = `${p.x},${p.y},${p.z}`
      if (extra[key]) return { name: extra[key], boundingBox: 'block', position: p }
      return p.y <= groundY ? { name: ground, boundingBox: 'block', position: p } : { name: 'air', boundingBox: 'empty', position: p }
    },
  }
}

beforeEach(() => { vi.clearAllMocks() })

describe('shelterAction', () => {
  it('builds hollow walls + a roof layer and carves a doorway', async () => {
    const res = await shelterAction({ size: 5, material: 'cobblestone' }, makeBot(), {})

    // Walls: a hollow:true cuboid of the requested material.
    const wallsCall = buildAction.mock.calls.find((c) => c[0].hollow === true)
    expect(wallsCall).toBeTruthy()
    expect(wallsCall[0].block).toBe('cobblestone')

    // Roof: a single-Y solid cuboid (from.y === to.y, not hollow) above the walls.
    const roofCall = buildAction.mock.calls.find((c) => c[0].from.y === c[0].to.y && !c[0].hollow)
    expect(roofCall).toBeTruthy()
    expect(roofCall[0].from.y).toBeGreaterThan(wallsCall[0].from.y)

    // Doorway carved open: one dig cuboid, two cells tall (head + feet).
    expect(digAction).toHaveBeenCalledTimes(1)
    const doorArgs = digAction.mock.calls[0][0]
    expect(doorArgs.to).toBeTruthy()
    expect(Math.abs(doorArgs.to.y - doorArgs.y)).toBe(1)

    expect(res).toMatch(/doorway/i)
  })

  // 261012 (quality eval build_shelter, direct 0/3): the base used to be
  // floor(bot.y) + 1, one layer ABOVE the ground. Every wall cell floated
  // with nothing under or beside it, and all 48 cells of a 5x5 failed.
  it('starts the walls on the ground layer the bot is standing in', async () => {
    await shelterAction({ size: 3 }, makeBot(), {})
    const wallsCall = buildAction.mock.calls.find((c) => c[0].hollow === true)
    // Ground is y=63, the bot's feet are at 64 → the walls start at 64.
    expect(wallsCall[0].from.y).toBe(64)
    // 261102 (pass 36): two layers of wall, the roof right on top.
    expect(wallsCall[0].to.y).toBe(65)
    const roofCall = buildAction.mock.calls.find((c) => !c[0].hollow)
    expect(roofCall[0].from.y).toBe(66)
    // The doorway is cut at ground level too, so it can be walked through.
    expect(digAction.mock.calls[0][0].y).toBe(64)
  })

  it('centers the footprint on the cell the bot stands in', async () => {
    await shelterAction({ size: 5 }, makeBot(), {})
    const w = buildAction.mock.calls.find((c) => c[0].hollow === true)[0]
    // bot x 0.4 → cell 0, z 0.6 → cell 0; a 5-wide footprint is -2..2.
    expect([w.from.x, w.to.x, w.from.z, w.to.z]).toEqual([-2, 2, -2, 2])
  })

  it('lands a model-given center on the ground whether it names the feet or the ground block', async () => {
    const bot = makeBot()
    expect(shelterBaseY(bot, 5, 64, 5)).toBe(64) // feet level (the pos: y)
    expect(shelterBaseY(bot, 5, 63, 5)).toBe(64) // the ground block itself
    expect(shelterBaseY(bot, 5, 66, 5)).toBe(64) // a couple of blocks up in the air
  })

  it('leaves the base alone when the column is not loaded', async () => {
    const bot = { blockAt: () => null }
    expect(shelterBaseY(bot, 0, 70, 0)).toBe(70)
  })

  it('switches the roof to another building block when the material runs short (261012)', async () => {
    // A 5x5 needs 32 wall cells + 25 roof cells = 57, more than 40 planks.
    // The walls use the planks; the roof uses the last 8 and then the
    // cobblestone she also carries.
    let planks = 40
    const inv = [{ name: 'oak_planks', get count() { return planks } }, { name: 'cobblestone', count: 64 }]
    buildAction
      .mockImplementationOnce(async () => { planks -= 32; return 'built 32 placed, 0 skipped (already solid), of 32 cells' })
      .mockImplementationOnce(async () => { planks = 0; return 'built 8 of ~25 needed, then ran out of oak_planks. Get more oak_planks (gather it, or ask the player for it) before finishing this build.' })
      .mockImplementationOnce(async () => 'built 17 placed, 8 skipped (already solid), of 25 cells')
    const res = await shelterAction({ size: 5, material: 'oak_planks' }, makeBot({ inv }), {})
    expect(buildAction.mock.calls.map((c) => c[0].block)).toEqual(['oak_planks', 'oak_planks', 'cobblestone'])
    expect(buildAction.mock.calls.every((c) => c[3]?.partial === true)).toBe(true)
    expect(res).toMatch(/^built shelter 5x5x2/)
    expect(res).toContain('roof in oak_planks and cobblestone')
  })

  // 261019 (pass 19, combat_night eval): 20 planks and plenty of dirt came
  // back "the walls need 21 blocks of one kind ... 1 short", and she retried
  // or crafted the planks away. Any mix of full blocks builds it now.
  it('builds the walls from two kinds when neither covers them alone', async () => {
    let planks = 12
    const inv = [{ name: 'oak_planks', get count() { return planks } }, { name: 'dirt', count: 30 }]
    buildAction
      .mockImplementationOnce(async () => { planks = 0; return 'built 12 of ~16 needed, then ran out of oak_planks. Get more oak_planks (gather it, or ask the player for it) before finishing this build.' })
      .mockImplementationOnce(async () => 'built 4 placed, 12 skipped (already solid), of 16 cells')
      .mockImplementationOnce(async () => 'built 9 placed, 0 skipped (already solid), of 9 cells')
    const res = await shelterAction({ size: 3, material: 'oak_planks' }, makeBot({ inv }), {})
    expect(buildAction.mock.calls.map((c) => [c[0].block, c[0].hollow])).toEqual([['oak_planks', true], ['dirt', true], ['dirt', false]])
    expect(res).toMatch(/^built shelter 3x3x2/)
    expect(res).toContain('walls in oak_planks and dirt')
  })

  // 261019 (pass 19): the shortfall is reported up front, for the whole
  // shelter, without walking or placing anything.
  it('reports the exact shortfall for the whole shelter when the blocks do not cover it', async () => {
    const inv = [{ name: 'oak_planks', count: 10 }, { name: 'dirt', count: 5 }, { name: 'diamond_block', count: 64 }]
    // Stone ground and no pickaxe: nothing she can dig by hand.
    const r = await shelterAction({ size: 3, material: 'oak_planks' }, makeBot({ inv, ground: 'stone' }), {})
    expect(buildAction).not.toHaveBeenCalled()
    expect(digToolAction).not.toHaveBeenCalled()
    // 3x3: 16 wall cells + 9 roof cells.
    expect(r).toMatch(/^no shelter built: it needs 25 full blocks \(16 for the walls, 9 for the roof\) and you have 15 building blocks \(10 oak_planks, 5 dirt\), 10 short\./)
    expect(r).toContain('There is no dirt or grass close by that you can dig for it.')
    expect(r).toContain('Gather at least 10 more')
    expect(r).toContain('3x3 is the smallest shelter')
    expect(r).not.toContain('smaller span')
    expect(r).not.toContain('\u2014')
  })

  it('a bigger shelter that does not fit suggests a smaller size', async () => {
    const inv = [{ name: 'cobblestone', count: 5 }]
    const r = await shelterAction({ size: 5 }, makeBot({ inv, ground: 'stone' }), {})
    expect(r).toContain('ask for a smaller shelter (size 4 or 3)')
  })

  it('defaults material to cobblestone and size to 3', async () => {
    await shelterAction({}, makeBot(), {})
    const wallsCall = buildAction.mock.calls.find((c) => c[0].hollow === true)
    expect(wallsCall[0].block).toBe('cobblestone')
    const span = Math.abs(wallsCall[0].to.x - wallsCall[0].from.x) + 1
    expect(span).toBe(3)
  })

  it('returns "aborted" without building when the signal is already aborted', async () => {
    const c = new AbortController()
    c.abort()
    const res = await shelterAction({}, makeBot(), { signal: c.signal })
    expect(res).toBe('aborted')
    expect(buildAction).not.toHaveBeenCalled()
    expect(digAction).not.toHaveBeenCalled()
  })

  it('does not claim a shelter when no wall went up (261011)', async () => {
    buildAction.mockResolvedValueOnce('no cobblestone in inventory')
    const res = await shelterAction({}, makeBot(), {})
    expect(res).toBe('no shelter built: walls: no cobblestone in inventory')
    expect(buildAction).toHaveBeenCalledTimes(1)
    expect(digAction).not.toHaveBeenCalled()
  })

  it('says UNFINISHED when the walls or roof ran out (261011)', async () => {
    buildAction
      .mockResolvedValueOnce('built 10 of ~24 needed, then ran out of cobblestone. Get more cobblestone (gather it, or ask the player for it) before finishing this build.')
      .mockResolvedValueOnce('no cobblestone in inventory')
    const res = await shelterAction({}, makeBot(), {})
    expect(res).toMatch(/^shelter UNFINISHED, it has gaps and is not safe yet/)
  })

  it('reports a finished shelter as built', async () => {
    const res = await shelterAction({}, makeBot(), {})
    expect(res).toMatch(/^built shelter 3x3x2 with a doorway/)
  })
})

describe('shelterAction — interrupted (261012)', () => {
  it('says it stopped partway instead of "no shelter built"', async () => {
    buildAction.mockResolvedValueOnce('aborted after 32 placed of 48 cells')
    const res = await shelterAction({ size: 5 }, makeBot(), {})
    expect(res).toBe('shelter stopped partway while building the walls, it is not finished (walls: aborted after 32 placed of 48 cells)')
    expect(digAction).not.toHaveBeenCalled()
  })
})

describe('shelterAction: bodies in the way (261019)', () => {
  function withPlayer(bot, pos) {
    const alex = { id: 7, type: 'player', username: 'Alex', position: { ...pos } }
    bot.entities = { 7: alex }
    return alex
  }

  it('waits for a player in a wall cell to step away, then builds', async () => {
    vi.useFakeTimers()
    try {
      const bot = makeBot()
      const alex = withPlayer(bot, { x: 1.5, y: 64, z: 0.5 })
      const p = shelterAction({ size: 3 }, bot, {})
      await vi.advanceTimersByTimeAsync(1000)
      expect(buildAction).not.toHaveBeenCalled()
      alex.position = { x: 5.5, y: 64, z: 0.5 }
      await vi.advanceTimersByTimeAsync(500)
      const res = await p
      expect(buildAction).toHaveBeenCalled()
      expect(res).toMatch(/^built shelter/)
    } finally { vi.useRealTimers() }
  })

  it('names the player and the way out when they stay in the ring', async () => {
    vi.useFakeTimers()
    try {
      const bot = makeBot()
      withPlayer(bot, { x: 1.5, y: 64, z: 0.5 })
      const p = shelterAction({ size: 3 }, bot, {})
      await vi.advanceTimersByTimeAsync(5000)
      const res = await p
      expect(buildAction).not.toHaveBeenCalled()
      expect(res).toMatch(/^no shelter built yet: Alex is standing where a wall goes \(1,64,0\)/)
      expect(res).toContain('build size 5 so you both fit inside (that needs 57 blocks, you have 128)')
      expect(res).not.toContain('\u2014')
    } finally { vi.useRealTimers() }
  })

  it('a player inside a 5x5 is not in the way', async () => {
    const bot = makeBot()
    withPlayer(bot, { x: 1.5, y: 64, z: 0.5 })
    const res = await shelterAction({ size: 5 }, bot, {})
    expect(res).toMatch(/^built shelter 5x5x2/)
  })

  it('steps to the middle of her block when she stands near its edge', async () => {
    const bot = makeBot()
    bot.entity.position = { x: 0.05, y: 64, z: 0.5 }
    let target = null
    const controls = {}
    bot.lookAt = vi.fn(async (t) => { target = t })
    bot.setControlState = vi.fn((k, v) => {
      controls[k] = v
      if (k === 'forward' && v && target) {
        const p = bot.entity.position
        const dx = target.x - p.x, dz = target.z - p.z, d = Math.hypot(dx, dz)
        const step = Math.min(0.06, d)
        bot.entity.position = { ...p, x: p.x + (dx / d) * step, z: p.z + (dz / d) * step }
      }
    })
    const res = await shelterAction({ size: 3 }, bot, {})
    const p = bot.entity.position
    expect(Math.hypot(p.x - 0.5, p.z - 0.5)).toBeLessThanOrEqual(0.15)
    expect(controls.forward).toBe(false)
    expect(controls.sneak).toBe(false)
    expect(res).toMatch(/^built shelter/)
  })
})

// 261102 (pass 36): 65 of 82 free-play shelter calls since 10-20 came back
// "no shelter built" for want of blocks (combat_night gives her none), and
// the gather('dirt') she ran next dug the pit she then built in.
describe('shelterAction: digs its own blocks when short (261102)', () => {
  function diggableBot(inv) {
    const holes = new Set()
    // 261128 (pass 67): rock two blocks under the middle (no pickaxe), so
    // it cannot dig in and digs its blocks from around the footprint.
    const bot = makeBot({ inv, extra: { '0,61,0': 'stone' } })
    const base = bot.blockAt.bind(bot)
    bot.blockAt = (p) => (holes.has(`${p.x},${p.y},${p.z}`) ? { name: 'air', boundingBox: 'empty', position: p } : base(p))
    return { bot, holes }
  }
  function dirtStack(inv) {
    let n = 0
    inv.push({ name: 'dirt', get count() { return n } })
    return { add: (k) => { n += k }, get n() { return n } }
  }

  it('digs dirt from outside the footprint, then builds with it', async () => {
    const inv = []
    const { bot, holes } = diggableBot(inv)
    const dirt = dirtStack(inv)
    const dig = vi.fn(async ({ x, y, z }) => { holes.add(`${x},${y},${z}`); dirt.add(1); return 'dug grass_block; 1 dirt reached your inventory' })
    const res = await shelterAction({ size: 3, center: { x: 0, y: 64, z: 0 } }, bot, {}, { digBlock: dig })
    // 25 for the shelter plus SUPPLY_MARGIN (2) spare.
    expect(dig).toHaveBeenCalledTimes(27)
    for (const [a] of dig.mock.calls) {
      // Not under the walls or the ring of ground around them.
      expect(Math.max(Math.abs(a.x), Math.abs(a.z))).toBeGreaterThanOrEqual(3)
      // Not on the way to the doorway (x=0, south of the front wall).
      expect(a.x === 0 && a.z < 0 && a.z >= -4).toBe(false)
      expect(a.y).toBe(63)
    }
    expect(buildAction.mock.calls[0][0].block).toBe('dirt')
    expect(res).toMatch(/^built shelter 3x3x2/)
    expect(res).toContain('dug 27 dirt nearby first')
  })

  it('goes back in the middle after digging around it', async () => {
    const inv = []
    const { bot, holes } = diggableBot(inv)
    const dirt = dirtStack(inv)
    const dig = vi.fn(async ({ x, y, z }) => {
      holes.add(`${x},${y},${z}`); dirt.add(1)
      bot.entity.position = { x: x + 0.5, y: 64, z: z + 1.5 }
      return 'dug'
    })
    const walk = vi.fn(async (b, x, y, z) => { b.entity.position = { x: x + 0.5, y, z: z + 0.5 }; return 'reached' })
    const res = await shelterAction({ size: 3 }, bot, {}, { digBlock: dig, goTo: walk })
    expect(walk).toHaveBeenCalledWith(bot, 0, 64, 0, 0, expect.any(Number), undefined)
    expect(walk.mock.invocationCallOrder[0]).toBeLessThan(buildAction.mock.invocationCallOrder[0])
    expect(res).toMatch(/^built shelter/)
  })

  it('digs only what is missing, plus two spare', async () => {
    const inv = [{ name: 'cobblestone', count: 20 }]
    const { bot, holes } = diggableBot(inv)
    const dirt = dirtStack(inv)
    const dig = vi.fn(async ({ x, y, z }) => { holes.add(`${x},${y},${z}`); dirt.add(1); return 'dug' })
    await shelterAction({ size: 3 }, bot, {}, { digBlock: dig })
    expect(dig).toHaveBeenCalledTimes(7)
  })

  it('says how far it got when the digs stop bringing blocks in', async () => {
    const inv = []
    const { bot, holes } = diggableBot(inv)
    const dirt = dirtStack(inv)
    const dig = vi.fn(async ({ x, y, z }) => {
      holes.add(`${x},${y},${z}`)
      if (dirt.n < 10) dirt.add(1)
      return 'dug'
    })
    const res = await shelterAction({ size: 3 }, bot, {}, { digBlock: dig })
    expect(buildAction).not.toHaveBeenCalled()
    expect(dig).toHaveBeenCalledTimes(14)
    expect(res).toMatch(/^no shelter built: it needs 25 full blocks .* you have 10 building blocks \(10 dirt\), 15 short\./)
    expect(res).toContain('You dug 10 dirt nearby first, then stopped: the last few digs brought nothing in.')
  })

  it('stops when interrupted while digging and says nothing is built', async () => {
    const inv = []
    const { bot, holes } = diggableBot(inv)
    const dirt = dirtStack(inv)
    const ctl = new AbortController()
    const dig = vi.fn(async ({ x, y, z }) => {
      holes.add(`${x},${y},${z}`); dirt.add(1)
      if (dirt.n === 3) { ctl.abort(); return 'aborted' }
      return 'dug'
    })
    const res = await shelterAction({ size: 3 }, bot, { signal: ctl.signal }, { digBlock: dig })
    expect(res).toBe('shelter stopped while digging blocks for it, nothing is built yet (dug 3 dirt so far)')
    expect(buildAction).not.toHaveBeenCalled()
  })

  it('never digs the block someone stands on', async () => {
    const inv = []
    const { bot, holes } = diggableBot(inv)
    const dirt = dirtStack(inv)
    bot.entities = { 7: { id: 7, type: 'player', username: 'Alex', position: { x: 3.5, y: 64, z: 0.5 } } }
    const dig = vi.fn(async ({ x, y, z }) => { holes.add(`${x},${y},${z}`); dirt.add(1); return 'dug' })
    await shelterAction({ size: 3 }, bot, {}, { digBlock: dig })
    expect(dig.mock.calls.some(([a]) => a.x === 3 && a.z === 0)).toBe(false)
  })
})

describe('shelterAction: pass 36 review (261102)', () => {
  function diggableBot(inv, holes = new Set()) {
    // 261128 (pass 67): rock two blocks under the middle (no pickaxe), so
    // it cannot dig in and digs its blocks from around the footprint.
    const bot = makeBot({ inv, extra: { '0,61,0': 'stone' } })
    const base = bot.blockAt.bind(bot)
    bot.blockAt = (p) => (holes.has(`${p.x},${p.y},${p.z}`) ? { name: 'air', boundingBox: 'empty', position: p } : base(p))
    return { bot, holes }
  }
  function dirtStack(inv) {
    let n = 0
    inv.push({ name: 'dirt', get count() { return n } })
    return { add: (k) => { n += k } }
  }

  it('skips a block someone walks onto after the dig list was made', async () => {
    const inv = []
    const { bot, holes } = diggableBot(inv)
    const dirt = dirtStack(inv)
    let target = null
    const dig = vi.fn(async ({ x, y, z }) => {
      if (!target) {
        // Alex walks onto a column next to the one she is digging.
        target = (x === 3 && z === 0) ? { x: -3, z: 0 } : { x: 3, z: 0 }
        bot.entities = { 7: { id: 7, type: 'player', username: 'Alex', position: { x: target.x + 0.5, y: 64, z: target.z + 0.5 } } }
      }
      holes.add(`${x},${y},${z}`); dirt.add(1)
      return 'dug'
    })
    await shelterAction({ size: 3 }, bot, {}, { digBlock: dig })
    expect(dig).toHaveBeenCalledTimes(27)
    expect(dig.mock.calls.slice(1).some(([a]) => a.x === target.x && a.z === target.z)).toBe(false)
  })

  it('does not dig a block with nothing solid under it (a thin roof over a cave)', async () => {
    const inv = []
    const { bot, holes } = diggableBot(inv, new Set(['3,62,0', '-3,62,0']))
    const dirt = dirtStack(inv)
    const dig = vi.fn(async ({ x, y, z }) => { holes.add(`${x},${y},${z}`); dirt.add(1); return 'dug' })
    await shelterAction({ size: 3 }, bot, {}, { digBlock: dig })
    expect(dig).toHaveBeenCalledTimes(27)
    expect(dig.mock.calls.some(([a]) => (a.x === 3 || a.x === -3) && a.z === 0)).toBe(false)
  })

  it('builds walls and roof with lowering off, so they stay in step', async () => {
    await shelterAction({ size: 3 }, makeBot(), {})
    expect(buildAction.mock.calls.length).toBeGreaterThanOrEqual(2)
    for (const call of buildAction.mock.calls) expect(call[3]).toMatchObject({ partial: true, _lowered: true })
  })

  it('counts rooted_dirt as a building block', async () => {
    const res = await shelterAction({ size: 3 }, makeBot({ inv: [{ name: 'rooted_dirt', count: 30 }] }), {})
    expect(buildAction.mock.calls[0][0].block).toBe('rooted_dirt')
    expect(res).toMatch(/^built shelter/)
  })
})

describe('shelterAction: her own body and walls already there (261102)', () => {
  it('walks to the middle before building when she stands where a wall goes', async () => {
    const bot = makeBot()
    // The model passed a center one block east of her: she is in the west wall.
    bot.entity.position = { x: 0.5, y: 64, z: 0.5 }
    const walk = vi.fn(async (b, x, y, z) => { b.entity.position = { x: x + 0.5, y, z: z + 0.5 }; return 'reached' })
    const res = await shelterAction({ size: 3, center: { x: 1, y: 64, z: 0 } }, bot, {}, { goTo: walk })
    expect(walk).toHaveBeenCalledWith(bot, 1, 64, 0, 0, expect.any(Number), undefined)
    expect(buildAction.mock.invocationCallOrder[0]).toBeGreaterThan(walk.mock.invocationCallOrder[0])
    expect(res).toMatch(/^built shelter/)
  })

  it('steps back in to the middle when the doorway dig left her in the doorway', async () => {
    const bot = makeBot()
    bot.entity.position = { x: 0.5, y: 64, z: 0.5 }
    // A dirt doorway drops an item and the dig walks onto it.
    digAction.mockImplementationOnce(async () => { bot.entity.position = { x: 0.5, y: 64, z: -0.5 }; return 'dug 1/2 (1 skipped air)' })
    const walk = vi.fn(async (b, x, y, z) => { b.entity.position = { x: x + 0.5, y, z: z + 0.5 }; return 'reached' })
    const res = await shelterAction({ size: 3 }, bot, {}, { goTo: walk })
    expect(walk).toHaveBeenCalledTimes(1)
    expect(walk).toHaveBeenCalledWith(bot, 0, 64, 0, 0, expect.any(Number), undefined)
    expect(walk.mock.invocationCallOrder[0]).toBeGreaterThan(digAction.mock.invocationCallOrder[0])
    expect(bot.entity.position).toEqual({ x: 0.5, y: 64, z: 0.5 })
    expect(res).toMatch(/^built shelter/)
  })

  it('does not walk when she is already clear of the walls', async () => {
    const walk = vi.fn(async () => 'reached')
    await shelterAction({ size: 3, center: { x: 0, y: 64, z: 0 } }, makeBot(), {}, { goTo: walk })
    expect(walk).not.toHaveBeenCalled()
  })

  it('in a pit whose sides are the walls, only the roof is built', async () => {
    // Every wall cell is dirt already: she stands at the bottom of a 2-deep hole.
    const extra = {}
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
      if (x === 0 && z === 0) continue
      for (const y of [64, 65]) extra[`${x},${y},${z}`] = 'dirt'
    }
    const res = await shelterAction({ size: 3 }, makeBot({ extra }), {})
    expect(buildAction).toHaveBeenCalledTimes(1)
    expect(buildAction.mock.calls[0][0].hollow).toBe(false)
    expect(res).toMatch(/^built shelter 3x3x2/)
  })
})

// 261128 (quality pass 68): the in_flight line read "shelter() started=8.5s
// ago" and nothing else; she said "im almost done with the walls" while it
// was still digging dirt. The shelter reports its own stage instead.
describe('shelterAction: reports its stage (261128, pass 68)', () => {
  it('reports digging, then walls, roof and doorway, and keeps the hook from its parts', async () => {
    const inv = []
    let n = 0
    inv.push({ name: 'dirt', get count() { return n } })
    const holes = new Set()
    // Rock under the middle (no pickaxe), so it cannot dig in.
    const bot = makeBot({ inv, extra: { '0,61,0': 'stone' } })
    const base = bot.blockAt.bind(bot)
    bot.blockAt = (p) => (holes.has(`${p.x},${p.y},${p.z}`) ? { name: 'air', boundingBox: 'empty', position: p } : base(p))
    const dig = vi.fn(async ({ x, y, z }) => { holes.add(`${x},${y},${z}`); n += 1; return 'dug grass_block' })
    const seen = []
    const res = await shelterAction({ size: 3, center: { x: 0, y: 64, z: 0 } }, bot, { onProgress: (p) => seen.push(p.text) }, { digBlock: dig })
    expect(res).toMatch(/^built shelter 3x3x2/)
    expect(seen[0]).toBe('still digging up blocks to build it with, about 2s each (0 of the 25 it needs so far). Nothing is built yet: no wall or roof is placed')
    expect(seen).toContain('still digging up blocks to build it with, about 2s each (25 of the 25 it needs so far). Nothing is built yet: no wall or roof is placed')
    expect(seen).toContain('placing the walls (0 of the 16 wall blocks are in place, 16 still to go, and the roof goes on after them). It is not finished and keeps nothing out yet')
    expect(seen).toContain('the walls are up and it is putting on the roof (0 of 9 roof blocks in place). It is not finished yet')
    expect(seen.at(-1)).toBe('the walls and roof are up and it is cutting the doorway')
    // Stage order: digging before walls before roof before door.
    const stage = (t) => (t.startsWith('still digging') ? 'supply' : t.startsWith('placing the walls') ? 'walls' : t.startsWith('the walls are up') ? 'roof' : 'door')
    expect([...new Set(seen.map(stage))]).toEqual(['supply', 'walls', 'roof', 'door'])
    // The parts get a progress hook that reports in the shelter's words.
    const wallsCfg = buildAction.mock.calls.find((c) => c[0].hollow === true)[2]
    seen.length = 0
    wallsCfg.onProgress({ placed: 3, skipped: 0, total: 16, currentY: 64 })
    expect(seen).toEqual(['placing the walls (0 of the 16 wall blocks are in place, 16 still to go, and the roof goes on after them). It is not finished and keeps nothing out yet'])
    // Its digs (supply, doorway) never see the hook ("broke 0 of 2" would
    // replace the stage on the line).
    expect(dig.mock.calls[0][2]?.onProgress).toBeUndefined()
    expect(digAction.mock.calls[0][2]?.onProgress).toBeUndefined()
  })

  it('works without a progress hook', async () => {
    const res = await shelterAction({ size: 3 }, makeBot(), {})
    expect(res).toMatch(/^built shelter 3x3x2/)
    expect(buildAction.mock.calls[0][2]?.onProgress).toBeUndefined()
  })
})

describe('shelterAction: digs in when short of blocks (261128, pass 67)', () => {
  // Flat grass; a dug cell turns to air, and whoever stands on it drops into it.
  function pitWorld({ inv = [], extra = {}, me = { x: 0.5, z: 0.5 }, alex = null } = {}) {
    const holes = new Set()
    const bot = makeBot({ inv, extra })
    bot.entity.position = { x: me.x, y: 64, z: me.z }
    bot.entity.onGround = true
    if (alex) bot.entities = { 7: { id: 7, type: 'player', username: 'Alex', position: { x: alex.x, y: 64, z: alex.z } } }
    const base = bot.blockAt.bind(bot)
    bot.blockAt = (p) => (holes.has(`${p.x},${p.y},${p.z}`) ? { name: 'air', boundingBox: 'empty', position: p } : base(p))
    let dirt = 0
    inv.push({ name: 'dirt', get count() { return dirt } })
    const bodies = () => [bot.entity, ...Object.values(bot.entities ?? {})]
    const digPit = vi.fn(async ({ x, y, z }) => {
      holes.add(`${x},${y},${z}`)
      let caught = false
      for (const e of bodies()) {
        const p = e.position
        if (Math.floor(p.x) === x && Math.floor(p.z) === z && Math.round(p.y) === y + 1) {
          e.position = { ...p, y }
          if (e === bot.entity) caught = true
        }
      }
      if (caught) dirt++
      return 'dug grass_block'
    })
    const digBlock = vi.fn(async ({ x, y, z }) => { holes.add(`${x},${y},${z}`); dirt++; return 'dug grass_block; 1 dirt reached your inventory' })
    return { bot, holes, digPit, digBlock, dirt: () => dirt }
  }

  it('digs the middle 3 down under her and puts the top block back as the roof', async () => {
    const w = pitWorld()
    const res = await shelterAction({ size: 3 }, w.bot, {}, { digPit: w.digPit, digBlock: w.digBlock })
    expect(w.digPit.mock.calls.map(([a]) => a.y)).toEqual([63, 62, 61])
    for (const [a, , cfg] of w.digPit.mock.calls) { expect(a.x).toBe(0); expect(a.z).toBe(0); expect(cfg.noDropWalk).toBe(true) }
    expect(w.digBlock).not.toHaveBeenCalled()
    expect(buildAction).toHaveBeenCalledTimes(1)
    const [roofArgs] = buildAction.mock.calls[0]
    expect(roofArgs.from).toEqual({ x: 0, y: 63, z: 0 })
    expect(roofArgs.to).toEqual({ x: 0, y: 63, z: 0 })
    expect(roofArgs.block).toBe('dirt')
    expect(digAction).not.toHaveBeenCalled() // no doorway
    expect(res).toMatch(/^dug in: a 3x3 pit shelter, 3 blocks down at 0,61,0/)
    expect(res).toContain('Inside: you,')
  })

  it('digs in the player the model centered it on, roof blocks first, and stays on top', async () => {
    const w = pitWorld({ me: { x: 2.5, z: 0.5 }, alex: { x: 0.5, z: 0.5 } })
    const walk = vi.fn(async () => 'reached')
    const res = await shelterAction({ size: 3, center: { x: 0, y: 64, z: 0 } }, w.bot, {}, { digPit: w.digPit, digBlock: w.digBlock, goTo: walk })
    expect(walk).not.toHaveBeenCalled()
    expect(w.digBlock).toHaveBeenCalledTimes(2) // 1 for the roof + 1 spare
    expect(w.digBlock.mock.invocationCallOrder[0]).toBeLessThan(w.digPit.mock.invocationCallOrder[0])
    expect(w.digPit).toHaveBeenCalledTimes(3)
    expect(res).toContain('Inside: Alex,')
    expect(res).toContain('You are outside, on top of it.')
  })

  // 261204 (quality pass 74): combat_night 12-04, 2 of 2 sessions: the
  // shelter was centered on the scared player's rounded snapshot position,
  // the dug column was the one beside them, and she roofed herself in alone.
  it('with the player by her and no size, digs a 2x2 where they really stand and both go in', async () => {
    const w = pitWorld({ me: { x: 3.5, z: 0.5 }, alex: { x: -0.4, z: 0.6 } })
    // Snapshot said Alex @0,64,1 (rounded); Alex's block is -1,64,0.
    const walk = vi.fn(async (bot, x, y, z) => { bot.entity.position = { x: x + 0.5, y, z: z + 0.5 }; return 'reached' })
    const res = await shelterAction({ center: { x: 0, y: 64, z: 1 } }, w.bot, {}, { digPit: w.digPit, digBlock: w.digBlock, goTo: walk })
    expect(walk).toHaveBeenCalledTimes(1)
    const [, wx, , wz] = walk.mock.calls[0]
    expect([wx, wz]).not.toEqual([-1, 0])
    expect(wx === -1 || wx === 0).toBe(true)
    expect(wz === 0 || wz === 1).toBe(true)
    expect(w.digPit).toHaveBeenCalledTimes(12)
    expect(res).toMatch(/^dug in: a 4x4 pit shelter/)
    expect(res).toContain('Inside: you and Alex,')
    expect(res).toContain('room for two')
  })

  // 261204 (pass 74 rework): the shelter benchmark slowed from 33s to 77s
  // when a 5x5 whose room already held the player was moved a block.
  it('keeps the given center when its room already holds the player', async () => {
    const w = pitWorld({ me: { x: 3.5, z: 0.5 }, alex: { x: -0.4, z: 0.6 } })
    const walk = vi.fn(async (bot, x, y, z) => { bot.entity.position = { x: x + 0.5, y, z: z + 0.5 }; return 'reached' })
    await shelterAction({ center: { x: 0, y: 64, z: 1 }, size: 5 }, w.bot, {}, { digPit: w.digPit, digBlock: w.digBlock, goTo: walk })
    const xs = [...new Set(w.digPit.mock.calls.map(([a]) => a.x))].sort((a, b) => a - b)
    const zs = [...new Set(w.digPit.mock.calls.map(([a]) => a.z))].sort((a, b) => a - b)
    expect(xs).toEqual([-1, 0, 1])
    expect(zs).toEqual([0, 1, 2])
  })

  it('insideRoom: the cells inside the walls only', () => {
    expect(insideRoom({ x: -0.4, z: 0.6 }, 0, 1, 5)).toBe(true)
    expect(insideRoom({ x: -0.4, z: 0.6 }, 0, 1, 4)).toBe(false)
    expect(insideRoom({ x: 0.5, z: 1.5 }, 0, 1, 3)).toBe(true)
    expect(insideRoom({ x: 1.5, z: 1.5 }, 0, 1, 3)).toBe(false)
  })

  it('with no center, goes to the player near her', async () => {
    const w = pitWorld({ me: { x: 3.5, z: 0.5 }, alex: { x: 0.5, z: 0.5 } })
    const walk = vi.fn(async (bot, x, y, z) => { bot.entity.position = { x: x + 0.5, y, z: z + 0.5 }; return 'reached' })
    const res = await shelterAction({}, w.bot, {}, { digPit: w.digPit, digBlock: w.digBlock, goTo: walk })
    expect(res).toContain('Inside: you and Alex,')
  })

  it('does not dig a pit for herself alone while the player stands by in the open', async () => {
    const w = pitWorld({ me: { x: 0.5, z: 0.5 }, alex: { x: 3.5, z: 0.5 } })
    const res = await shelterAction({ size: 3 }, w.bot, {}, { digPit: w.digPit, digBlock: w.digBlock })
    expect(w.digPit).not.toHaveBeenCalled()
    expect(buildAction).not.toHaveBeenCalled()
    expect(res).toMatch(/^no shelter dug: Alex is 3 blocks from you/)
    expect(res).toContain("Call shelter with Alex's position (3,64,0) as center and no size")
    expect(res).not.toContain('\u2014')
  })

  it('waits for her to drop out of the roof cell before roofing (live 261128)', async () => {
    const w = pitWorld()
    let n = 0
    // The last dig leaves her mid-fall, head still in the roof cell, and
    // onGround still true from before the dig (as mineflayer reports it for
    // a tick); she lands 300 ms later.
    const digPit = vi.fn(async (a, b, c) => {
      const r = await w.digPit(a, b, c)
      if (++n === 3) {
        w.bot.entity.position = { ...w.bot.entity.position, y: 61.6 }
        setTimeout(() => { w.bot.entity.position = { ...w.bot.entity.position, y: 61 } }, 300)
      }
      return r
    })
    let yAtRoof = null
    buildAction.mockImplementationOnce(async (args, bot) => { yAtRoof = bot.entity.position.y; return 'built 1 placed, 0 skipped (already solid), of 1 cells' })
    const res = await shelterAction({ size: 3 }, w.bot, {}, { digPit, digBlock: w.digBlock })
    expect(yAtRoof).toBe(61)
    expect(res).toMatch(/^dug in:/)
  })

  it('marks the pit so a walk out of it gets the longer budget', async () => {
    const w = pitWorld()
    expect(inPitShelter(w.bot)).toBe(false)
    await shelterAction({ size: 3 }, w.bot, {}, { digPit: w.digPit, digBlock: w.digBlock })
    w.holes.delete('0,63,0') // the roof the (mocked) build put back
    expect(inPitShelter(w.bot)).toBe(true)
    w.holes.add('0,63,0') // she dug the roof to climb out
    expect(inPitShelter(w.bot)).toBe(false)
    w.holes.delete('0,63,0')
    w.bot.entity.position = { x: 5.5, y: 64, z: 0.5 } // walked off
    expect(inPitShelter(w.bot)).toBe(false)
  })

  it('goes on from a pit an earlier call left half dug', async () => {
    const w = pitWorld()
    const ctl = new AbortController()
    let n = 0
    const digPit = vi.fn(async (a, b, c) => { const r = await w.digPit(a, b, c); if (++n === 2) ctl.abort(); return r })
    const first = await shelterAction({ size: 3 }, w.bot, { signal: ctl.signal }, { digPit, digBlock: w.digBlock })
    expect(first).toMatch(/^shelter stopped while digging in, dug 2 of 3 blocks of the pit/)
    expect(buildAction).not.toHaveBeenCalled()
    const second = await shelterAction({ size: 3 }, w.bot, {}, { digPit: w.digPit, digBlock: w.digBlock })
    expect(w.digPit.mock.calls.slice(2).map(([a]) => a.y)).toEqual([61])
    expect(second).toMatch(/^dug in:/)
  })

  it('puts no roof on a pit nobody is in', async () => {
    const w = pitWorld({ me: { x: 2.5, z: 0.5 }, alex: { x: 0.5, z: 0.5 } })
    // Alex walks off while she digs.
    const digPit = vi.fn(async (a, b, c) => { w.bot.entities[7].position = { x: 5.5, y: 64, z: 5.5 }; return w.digPit(a, b, c) })
    const res = await shelterAction({ size: 3, center: { x: 0, y: 64, z: 0 } }, w.bot, {}, { digPit, digBlock: w.digBlock })
    expect(buildAction).not.toHaveBeenCalled()
    expect(res).toMatch(/^no roof put on: the pit at 0,61,0 is dug 3 deep, but nobody is in it now/)
  })

  it('builds walls the old way where the ground cannot take a pit (water beside it)', async () => {
    const w = pitWorld({ extra: {} })
    const base = w.bot.blockAt
    w.bot.blockAt = (p) => (p.x === 1 && p.y === 62 && p.z === 0 ? { name: 'water', boundingBox: 'empty', position: p } : base(p))
    await shelterAction({ size: 3 }, w.bot, {}, { digPit: w.digPit, digBlock: w.digBlock })
    expect(w.digPit).not.toHaveBeenCalled()
    expect(w.digBlock).toHaveBeenCalledTimes(27)
  })

  it('pitPlan: rock needs a pickaxe, a cave under the floor rules it out', () => {
    const g = { baseY: 64, minX: -1, maxX: 1, minZ: -1, maxZ: 1 }
    expect(pitPlan(makeBot({ inv: [], extra: { '0,61,0': 'stone' } }), g)).toBeNull()
    expect(pitPlan(makeBot({ inv: [{ name: 'stone_pickaxe', count: 1 }], extra: { '0,61,0': 'stone' } }), g)?.cells).toHaveLength(3)
    const cave = makeBot({ inv: [] })
    const base = cave.blockAt.bind(cave)
    cave.blockAt = (p) => (p.x === 0 && p.y === 60 && p.z === 0 ? { name: 'cave_air', boundingBox: 'empty', position: p } : base(p))
    expect(pitPlan(cave, g)).toBeNull()
  })

  it('reports where it is on the in_flight line', async () => {
    const w = pitWorld()
    const seen = []
    await shelterAction({ size: 3 }, w.bot, { onProgress: (p) => seen.push(p.text) }, { digPit: w.digPit, digBlock: w.digBlock })
    // 261128 (pass 68): the pit says how deep it is, never walls going up.
    expect(seen[0]).toBe('digging the pit (0 of 3 deep so far, 0 of 3 blocks dug). The ground around it will be its walls, nothing is placed and there is no roof on it yet')
    expect(seen).toContain('digging the pit (1 of 3 deep so far, 1 of 3 blocks dug). The ground around it will be its walls, nothing is placed and there is no roof on it yet')
    expect(seen).toContain('digging the pit (3 of 3 deep so far, 3 of 3 blocks dug). The ground around it will be its walls, nothing is placed and there is no roof on it yet')
    expect(seen.at(-1)).toBe('the pit is dug 3 deep and it is putting the roof on. It is not closed yet')
    expect(seen.some((t) => /wall blocks|walls are up/.test(t))).toBe(false)
    expect(w.digPit.mock.calls.every(([, , cfg]) => cfg.onProgress === undefined)).toBe(true)
  })
})
