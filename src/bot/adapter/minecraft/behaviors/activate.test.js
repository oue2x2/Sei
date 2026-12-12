// 261212: using a held item, and the one held item that leads nowhere.
import { describe, it, expect, vi } from 'vitest'
import { activateItemAction } from './activate.js'

describe('activateItemAction', () => {
  it('uses what she holds', async () => {
    const bot = { heldItem: { name: 'bow' }, activateItem: vi.fn(async () => {}) }
    expect(await activateItemAction({}, bot, {})).toBe('activated bow')
    expect(bot.activateItem).toHaveBeenCalledTimes(1)
  })
  it('says there is nothing in hand', async () => {
    expect(await activateItemAction({}, { heldItem: null }, {})).toBe('cannot activate: holding nothing')
  })
  it('a fishing rod is not cast: she cannot fish, and the result says so', async () => {
    const bot = { heldItem: { name: 'fishing_rod' }, activateItem: vi.fn(async () => {}) }
    const r = await activateItemAction({}, bot, {})
    expect(r).toMatch(/^cannot fish/)
    expect(bot.activateItem).not.toHaveBeenCalled()
  })
})
