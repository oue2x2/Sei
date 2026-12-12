// 261212 (deep sweep): breaks the server refuses, lava behind the block, and
// sand or gravel falling on her after an overhead dig.
import { describe, it, expect, vi } from 'vitest'
import { Vec3 } from 'vec3'

vi.mock('./pathfind.js', () => ({
  goTo: vi.fn(async () => 'reached'),
  stopPathfinderDig: vi.fn(),
  dropWalkOpts: () => ({}),
}))
vi.mock('./toolSelect.js', () => ({
  equipBestTool: vi.fn(async () => ({ ms: 500, harvest: true })),
  harvestNote: () => '',
}))

const { digAction, digCuboid, putBackByServer, lavaTouching, fallingOnto, digOffFallen, PROTECTED_PREFIX, LAVA_PREFIX } = await import('./dig.js')

/** A tiny world: a Map of "x,y,z" -> block name; everything else is air. */
function world(cells = {}) {
  const map = new Map(Object.entries(cells))
  const key = (p) => `${p.x},${p.y},${p.z}`
  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5), height: 1.62 },
    targetDigBlock: null,
    stopDigging: vi.fn(),
    canDigBlock: () => true,
    blockAt: (p) => ({ name: map.get(key(p)) ?? 'air', position: new Vec3(p.x, p.y, p.z) }),
    // A dig clears the block on the client, as mineflayer does.
    dig: vi.fn(async (b) => { map.delete(key(b.position)); bot.onDug?.(b) }),
    equip: vi.fn(async () => {}),
  }
  return { bot, map, key }
}

describe('a break the server refuses', () => {
  it('says the spot is protected when the block comes back', async () => {
    const { bot, map } = world({ '1,64,0': 'stone' })
    bot.onDug = () => setTimeout(() => map.set('1,64,0', 'stone'), 60)
    const r = await digAction({ x: 1, y: 64, z: 0 }, bot, {})
    expect(r.startsWith(PROTECTED_PREFIX)).toBe(true)
    expect(r).toMatch(/protected/)
    expect(r).not.toMatch(/^dug/)
  })

  it('still answers "dug" when the block stays gone', async () => {
    const { bot } = world({ '1,64,0': 'stone' })
    expect(await digAction({ x: 1, y: 64, z: 0 }, bot, {})).toMatch(/^dug stone/)
  })

  it('does not call gravel with more gravel on top protected (the next one falls in)', async () => {
    const { bot, map } = world({ '1,64,0': 'gravel', '1,65,0': 'gravel' })
    bot.onDug = () => map.set('1,64,0', 'gravel')
    expect(await putBackByServer(bot, new Vec3(1, 64, 0), 'gravel', Date.now(), null)).toBe(false)
  })

  it('gravel two high is dug, not protected: the top one has already fallen in when it looks', async () => {
    const { bot, map } = world({ '1,64,0': 'gravel', '1,65,0': 'gravel' })
    // The server drops the upper gravel into the hole right after the break.
    bot.onDug = () => setTimeout(() => { map.set('1,64,0', 'gravel'); map.delete('1,65,0') }, 20)
    const r = await digAction({ x: 1, y: 64, z: 0 }, bot, {})
    expect(r).toMatch(/^dug gravel/)
    expect(r).not.toMatch(/protected/)
  })

  it('a cuboid stops after two refused breaks and does not count them', async () => {
    const { bot, map } = world({ '1,64,0': 'stone', '1,65,0': 'stone', '1,66,0': 'stone' })
    bot.onDug = (b) => setTimeout(() => map.set(`${b.position.x},${b.position.y},${b.position.z}`, 'stone'), 30)
    const r = await digCuboid({ x: 1, y: 64, z: 0, to: { x: 1, y: 66, z: 0 } }, bot, {})
    expect(r).toMatch(/^dug 0\/3 \(stopped: .*protected/)
    expect(bot.dig).toHaveBeenCalledTimes(2)
  })
})

describe('lava behind the block', () => {
  it('finds lava on top or beside, and under only when she stands on the block', () => {
    const side = world({ '1,64,0': 'stone', '2,64,0': 'lava' })
    expect(lavaTouching(side.bot, new Vec3(1, 64, 0))).toEqual({ x: 2, y: 64, z: 0 })
    const under = world({ '3,63,0': 'stone', '3,62,0': 'lava' })
    expect(lavaTouching(under.bot, new Vec3(3, 63, 0))).toBe(null)
    under.bot.entity.position = new Vec3(3.5, 64, 0.5)
    expect(lavaTouching(under.bot, new Vec3(3, 63, 0))).toEqual({ x: 3, y: 62, z: 0 })
  })

  it('leaves the block alone and names the lava', async () => {
    const { bot } = world({ '1,64,0': 'stone', '2,64,0': 'lava' })
    const r = await digAction({ x: 1, y: 64, z: 0 }, bot, {})
    expect(r.startsWith(LAVA_PREFIX)).toBe(true)
    expect(r).toMatch(/lava at 2,64,0/)
    expect(bot.dig).not.toHaveBeenCalled()
  })

  it('a cuboid digs the rest and reports the cells it left', async () => {
    const { bot } = world({ '1,64,0': 'stone', '1,65,0': 'stone', '2,65,0': 'lava' })
    const r = await digCuboid({ x: 1, y: 64, z: 0, to: { x: 1, y: 65, z: 0 } }, bot, {})
    expect(r).toMatch(/^dug 1\/2 \(left 1 alone because lava is touching it, the first at 1,65,0/)
  })
})

describe('sand or gravel over her head', () => {
  it('fallingOnto is only her own column, at or above her feet', () => {
    const { bot } = world({ '0,66,0': 'stone', '0,67,0': 'gravel', '1,66,0': 'stone', '1,67,0': 'gravel' })
    expect(fallingOnto(bot, new Vec3(0, 66, 0))).toBe('gravel')
    expect(fallingOnto(bot, new Vec3(1, 66, 0))).toBe(null)
  })

  it('digs the gravel off as it lands on her', async () => {
    const { bot, map } = world({ '0,64,0': 'gravel', '0,65,0': 'gravel' })
    const n = await digOffFallen(bot, null, { budgetMs: 2000, clearMs: 100 })
    expect(n).toBe(2)
    expect(map.size).toBe(0)
  })
})

describe('adventure mode', () => {
  it('dig says the world does not allow it, without a swing', async () => {
    const { bot } = world({ '1,64,0': 'stone' })
    bot.game = { gameMode: 'adventure' }
    const r = await digAction({ x: 1, y: 64, z: 0 }, bot, {})
    expect(r.startsWith(PROTECTED_PREFIX)).toBe(true)
    expect(r).toMatch(/adventure mode/)
    expect(bot.dig).not.toHaveBeenCalled()
  })
})
