// 261212 (MC sweep): a long catch-up walk (to where the player was last seen,
// or to spawn after they died) goes in legs, so one leg that ends short at a
// chunk that had not loaded yet does not end the catch-up 128 blocks away.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Vec3 } from 'vec3'

const goTo = vi.fn()
vi.mock('./pathfind.js', () => ({ goTo: (...a) => goTo(...a), protectBuiltBlocks: (b, m) => m, avoidPortals: () => {} }))
vi.mock('mineflayer-pathfinder', () => {
  class Movements {}
  return { default: { pathfinder: {}, Movements, goals: {} } }
})

const { walkLegs, WALK_LEGS } = await import('./follow.js')

const botAt = (x) => ({ entity: { position: new Vec3(x, -60, 0) } })
const signal = new AbortController().signal

describe('walkLegs', () => {
  beforeEach(() => goTo.mockReset())

  it('keeps walking while each leg gains ground', async () => {
    const bot = botAt(128)
    // Each leg stops 40 blocks closer (a path that fails at the loaded edge).
    goTo.mockImplementation(async () => { bot.entity.position.x = Math.max(2, bot.entity.position.x - 40); return bot.entity.position.x <= 2 ? 'reached' : 'stuck' })
    const r = await walkLegs(bot, { x: 0, y: -60, z: 0 }, signal, 0)
    expect(r).toBe('reached')
    expect(goTo).toHaveBeenCalledTimes(4)
  })

  it('gives up when a leg gains nothing', async () => {
    const bot = botAt(128)
    goTo.mockImplementation(async () => 'stuck')
    const r = await walkLegs(bot, { x: 0, y: -60, z: 0 }, signal, 0)
    expect(r).toBe('stuck')
    expect(goTo).toHaveBeenCalledTimes(2)
  })

  it('stops at the leg cap', async () => {
    const bot = botAt(1000)
    goTo.mockImplementation(async () => { bot.entity.position.x -= 10; return 'timeout' })
    await walkLegs(bot, { x: 0, y: -60, z: 0 }, signal, 0)
    expect(goTo).toHaveBeenCalledTimes(WALK_LEGS)
  })
})
