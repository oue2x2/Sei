// 261212 (MC sweep): she walks out of powder snow instead of freezing in it.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { Vec3 } from 'vec3'

vi.mock('./pathfind.js', () => ({ goTo: vi.fn(async () => 'reached') }))
const { inPowderSnow, snowExitCell, startPowderSnowEscape, wearsLeatherBoots } = await import('./powderSnow.js')

/** Floor at y=0, a 3x3x2 powder snow patch centred on 0,1,0. */
function world({ boots = false } = {}) {
  return {
    entity: { position: new Vec3(0.5, 1, 0.5) },
    inventory: { slots: { 8: boots ? { name: 'leather_boots' } : null } },
    blockAt(p) {
      if (p.y <= 0) return { name: 'grass_block', boundingBox: 'block' }
      if (Math.abs(p.x) <= 1 && Math.abs(p.z) <= 1 && p.y <= 2) return { name: 'powder_snow', boundingBox: 'empty' }
      return { name: 'air', boundingBox: 'empty' }
    },
  }
}

describe('powder snow', () => {
  afterEach(() => vi.useRealTimers())

  it('knows she is in it, and the nearest way out', () => {
    const bot = world()
    expect(inPowderSnow(bot)).toBe(true)
    const c = snowExitCell(bot)
    expect(Math.max(Math.abs(c.x), Math.abs(c.z))).toBe(2)
    expect(c.y).toBe(1)
  })

  it('walks out once a second, not with leather boots, not while paused', async () => {
    vi.useFakeTimers()
    const goTo = vi.fn(async () => 'reached')
    const bot = world()
    const stop = startPowderSnowEscape(bot, { goTo })
    await vi.advanceTimersByTimeAsync(1000)
    expect(goTo).toHaveBeenCalledTimes(1)
    expect(goTo.mock.calls[0].slice(1, 5)).toEqual([...Object.values(snowExitCell(bot)), 0])
    stop()

    const booted = world({ boots: true })
    expect(wearsLeatherBoots(booted)).toBe(true)
    const g2 = vi.fn(async () => 'reached')
    const stop2 = startPowderSnowEscape(booted, { goTo: g2 })
    const paused = world(); paused._seiPaused = true
    const g3 = vi.fn(async () => 'reached')
    const stop3 = startPowderSnowEscape(paused, { goTo: g3 })
    await vi.advanceTimersByTimeAsync(3000)
    expect(g2).not.toHaveBeenCalled()
    expect(g3).not.toHaveBeenCalled()
    stop2(); stop3()
  })

  it('not in snow: nothing', () => {
    const bot = world()
    bot.entity.position = new Vec3(5.5, 1, 5.5)
    expect(inPowderSnow(bot)).toBe(false)
  })
})
