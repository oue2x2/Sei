// 261212 (MC sweep): sleep() walks to a bed out of reach before climbing in
// (it used to answer "cannot sleep: too far from bed" / "cant click the bed").
import { describe, it, expect, vi } from 'vitest'

vi.mock('../observers/targeting.js', () => ({
  resolveBlock: async () => ({ name: 'blue_bed', position: { x: 12, y: -60, z: 3 } }),
  isStaleHandle: () => false,
}))
vi.mock('./face.js', () => ({ faceBlock: async () => {} }))

const { sleepAction, bedDistance } = await import('./sleep.js')

const botAt = (x, y, z) => ({
  time: { isDay: false },
  entity: { position: { x, y, z } },
  isBlockBed: () => true,
  sleep: vi.fn(async () => {}),
})

describe('sleep walks to the bed', () => {
  it('bedDistance is whole blocks on the largest axis', () => {
    expect(bedDistance(botAt(2.5, -60, 3.5), { x: 12, y: -60, z: 3 })).toBe(10)
    expect(bedDistance(botAt(11.5, -60, 4.5), { x: 12, y: -60, z: 3 })).toBe(1)
  })
  it('walks first when far, then sleeps', async () => {
    const bot = botAt(2.5, -60, 3.5)
    const goTo = vi.fn(async () => { bot.entity.position = { x: 11.5, y: -60, z: 4.5 }; return 'reached' })
    expect(await sleepAction({ block: 'blue_bed' }, bot, {}, { goTo })).toBe('sleeping')
    expect(goTo).toHaveBeenCalledWith(bot, 12, -60, 3, 2, 20_000, undefined)
  })
  it('a failed walk says so instead of trying from afar', async () => {
    const bot = botAt(2.5, -60, 3.5)
    const goTo = vi.fn(async () => 'no_path')
    expect(await sleepAction({ block: 'blue_bed' }, bot, {}, { goTo })).toBe('cannot sleep: could not walk to the bed at 12,-60,3 (no_path)')
    expect(bot.sleep).not.toHaveBeenCalled()
  })
  it('in reach: no walk', async () => {
    const bot = botAt(11.5, -60, 4.5)
    const goTo = vi.fn()
    expect(await sleepAction({ block: 'blue_bed' }, bot, {}, { goTo })).toBe('sleeping')
    expect(goTo).not.toHaveBeenCalled()
  })
})
