// 261207 (quality pass 77): the walk onto a dug block's drop no longer goes
// down through water. An item in water floats up; the scan used to follow
// the water down to the bed, so she swam down after a drop rising away.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Vec3 } from 'vec3'

const goToMock = vi.fn(async () => 'reached')
vi.mock('./pathfind.js', async (orig) => ({ ...(await orig()), goTo: (...a) => goToMock(...a) }))
vi.mock('./toolSelect.js', async (orig) => ({
  ...(await orig()),
  equipBestTool: vi.fn(async () => ({ ms: 500, harvest: true })),
}))

const { digAction } = await import('./dig.js')

function world(blocks, pos = new Vec3(0.5, 65, 0.5)) {
  return {
    entity: { position: pos },
    blockAt: (p) => ({ name: blocks[`${p.x},${p.y},${p.z}`] ?? 'air', position: new Vec3(p.x, p.y, p.z) }),
    targetDigBlock: null,
    stopDigging: vi.fn(),
    dig: vi.fn(async () => { blocks.dug = true }),
  }
}

describe('dig pickup walk and water (pass 77)', () => {
  beforeEach(() => goToMock.mockClear())

  it('a log over a pond: the walk stops at the water surface, not the pond bed', async () => {
    // Log at y 66 over air at 65, water 61..64, bed at 60.
    const blocks = { '1,66,0': 'oak_log', '1,60,0': 'stone' }
    for (let y = 61; y <= 64; y++) blocks[`1,${y},0`] = 'water'
    const bot = world(blocks)
    const r = await digAction({ x: 1, y: 66, z: 0 }, bot, {})
    expect(r).toMatch(/^dug oak_log/)
    expect(goToMock.mock.calls[0].slice(1, 4)).toEqual([1, 65, 0])
  })

  it('a block dug under water: the walk goes to its own cell, no scan down', async () => {
    // Bed stone at y 60 with water above; a cave pocket under it.
    const blocks = { '1,60,0': 'stone', '1,61,0': 'water', '1,62,0': 'water', '1,58,0': 'stone' }
    const bot = world(blocks, new Vec3(0.5, 62, 0.5))
    const r = await digAction({ x: 1, y: 60, z: 0 }, bot, {})
    expect(r).toMatch(/^dug stone/)
    expect(goToMock.mock.calls[0].slice(1, 4)).toEqual([1, 60, 0])
  })

  it('a dry block still drops to the ground below it', async () => {
    const blocks = { '1,66,0': 'oak_log', '1,62,0': 'grass_block' }
    const bot = world(blocks)
    await digAction({ x: 1, y: 66, z: 0 }, bot, {})
    expect(goToMock.mock.calls[0].slice(1, 4)).toEqual([1, 63, 0])
  })
})
