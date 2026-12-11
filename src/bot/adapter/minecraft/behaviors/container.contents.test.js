// 261212 (MC sweep): openContainer says what is inside, and a withdraw of a
// missing item names what the chest holds instead of "chest empty".
import { describe, it, expect, vi } from 'vitest'

vi.mock('../observers/targeting.js', () => ({
  resolveBlock: async (args) => ({ name: 'chest', position: { x: 5, y: -60, z: 2 } }),
  isStaleHandle: () => false,
}))

const { openContainerAction, withdrawItemAction, closeContainerSession, describeItems, seenContainers } = await import('./container.js')

function botWith(items) {
  const container = {
    inventoryStart: 27,
    containerItems: () => items,
    close: vi.fn(async () => {}),
    withdraw: vi.fn(async () => {}),
  }
  return {
    entity: { position: { distanceTo: () => 2 } },
    openContainer: vi.fn(async () => container),
    version: '1.21.1',
    inventory: { items: () => [] },
  }
}

describe('openContainer contents', () => {
  it('lists the items and slots used', async () => {
    const bot = botWith([{ name: 'stone_pickaxe', type: 2, count: 1 }, { name: 'bread', type: 3, count: 3 }, { name: 'bread', type: 3, count: 2 }])
    const r = await openContainerAction({ x: 5, y: -60, z: 2 }, bot, {})
    expect(r).toBe('opened chest: stone_pickaxe×1, bread×5 (3 of 27 slots used)')
    expect(seenContainers(bot)[0]).toMatchObject({ name: 'chest', pos: { x: 5, y: -60, z: 2 } })
    await closeContainerSession()
  })
  it('an empty chest says empty', async () => {
    const r = await openContainerAction({ x: 5, y: -60, z: 2 }, botWith([]), {})
    expect(r).toBe('opened chest: empty')
    await closeContainerSession()
  })
  it('withdraw of a missing item names what is there', async () => {
    const bot = botWith([{ name: 'bread', type: 3, count: 3 }])
    await openContainerAction({ x: 5, y: -60, z: 2 }, bot, {})
    expect(await withdrawItemAction({ item: 'stone_pickaxe' }, bot, {})).toBe('no stone_pickaxe in the chest (it holds bread×3)')
    await closeContainerSession()
  })
  it('describeItems caps long lists', () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ name: `item${i}`, count: 1 }))
    expect(describeItems(many)).toMatch(/and 3 more kinds$/)
  })
})
