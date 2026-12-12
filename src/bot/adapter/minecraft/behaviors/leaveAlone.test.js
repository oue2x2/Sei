// 261212 (deep sweep): a gather by name leaves builds and young crops alone.
import { describe, it, expect, vi } from 'vitest'
import { Vec3 } from 'vec3'

vi.mock('./pathfind.js', () => ({ BUILT_BLOCK: /(_planks|_door|glass|chest)$/ }))
const { isBuiltType, isYoungCrop, isBuiltLog, leaveAloneWhy, CROPS } = await import('./leaveAlone.js')

function world(cells) {
  const map = new Map(Object.entries(cells))
  return { blockAt: (p) => ({ name: map.get(`${p.x},${p.y},${p.z}`) ?? 'air', position: p }) }
}

describe('built types', () => {
  it('planks, glass and chests are built; logs, stone and ore are not', () => {
    expect(isBuiltType('oak_planks')).toBe(true)
    expect(isBuiltType('glass')).toBe(true)
    expect(isBuiltType('chest')).toBe(true)
    expect(isBuiltType('oak_log')).toBe(false)
    expect(isBuiltType('stone')).toBe(false)
  })
})

describe('young crops', () => {
  const wheat = (age) => ({ name: 'wheat', getProperties: () => ({ age }) })
  it('only ripe wheat is harvested', () => {
    expect(isYoungCrop(wheat(3))).toBe(true)
    expect(isYoungCrop(wheat(7))).toBe(false)
    expect(isYoungCrop({ name: 'beetroots', getProperties: () => ({ age: 3 }) })).toBe(false)
    expect(isYoungCrop({ name: 'oak_log', getProperties: () => ({}) })).toBe(false)
    expect(CROPS.wheat.item).toBe('wheat')
  })
})

describe('logs in a build', () => {
  it('a trunk with leaves on top is a tree, even next to a wall', () => {
    const bot = world({ '0,64,0': 'oak_log', '0,65,0': 'oak_log', '0,66,0': 'oak_leaves', '1,64,0': 'oak_planks' })
    expect(isBuiltLog(bot, new Vec3(0, 64, 0), 'oak_log')).toBe(false)
  })
  it('a cabin corner (no leaves, planks touching) is a build', () => {
    const bot = world({ '0,64,0': 'oak_log', '0,65,0': 'oak_log', '1,64,0': 'oak_planks', '0,66,0': 'oak_planks' })
    expect(isBuiltLog(bot, new Vec3(0, 64, 0), 'oak_log')).toBe(true)
    expect(leaveAloneWhy(bot, { name: 'oak_log', position: new Vec3(0, 64, 0) })).toBe('built')
  })
  it('a cobblestone wall next to it counts too', () => {
    const bot = world({ '0,64,0': 'spruce_log', '0,64,1': 'cobblestone' })
    expect(isBuiltLog(bot, new Vec3(0, 64, 0), 'spruce_log')).toBe(true)
  })
  it('a leafless log with nothing built around it (a fallen tree) can be taken', () => {
    const bot = world({ '0,64,0': 'oak_log', '1,64,0': 'oak_log' })
    expect(isBuiltLog(bot, new Vec3(0, 64, 0), 'oak_log')).toBe(false)
  })
})
