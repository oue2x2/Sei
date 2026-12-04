// 261204 (quality pass 74 rework): consumeItem on a full food bar. In the
// paired combat_night eval she ate at 2 hp on a full bar, expecting it to
// heal her, and the equip put the bread in her hand in place of the sword.
import { describe, it, expect, vi } from 'vitest'
import { consumeItemAction } from './consume.js'

function bot(food) {
  const b = {
    food,
    heldItem: { name: 'stone_sword' },
    inventory: { items: () => [{ name: 'bread' }, { name: 'golden_apple' }] },
    consume: vi.fn(async () => {}),
    clearControlStates: vi.fn(),
  }
  b.equip = vi.fn(async (item) => { b.heldItem = { name: item.name } })
  return b
}

describe('consumeItem on a full food bar', () => {
  it('says the bar is full and what that means, without taking the weapon out of her hand', async () => {
    const b = bot(20)
    const r = await consumeItemAction({ item: 'bread' }, b, {})
    expect(r).toMatch(/^food bar full: you cannot eat until it drops/)
    expect(r).toContain('your health comes back by itself')
    expect(b.equip).not.toHaveBeenCalled()
    expect(b.heldItem.name).toBe('stone_sword')
  })

  it('eats when the bar has room, and a golden apple even on a full bar', async () => {
    const b = bot(14)
    expect(await consumeItemAction({ item: 'bread' }, b, {})).toBe('ate bread')
    const g = bot(20)
    expect(await consumeItemAction({ item: 'golden_apple' }, g, {})).toBe('ate golden_apple')
  })
})
