// 261212 (deep sweep): a timed-out open must not close the next container,
// a chest under a solid block says why it will not open, and transfers
// report what really moved.
import { describe, it, expect, vi } from 'vitest'

let target = { name: 'chest', position: { x: 5, y: -60, z: 2, offset: (dx, dy, dz) => ({ x: 5 + dx, y: -60 + dy, z: 2 + dz }) } }
vi.mock('../observers/targeting.js', () => ({
  resolveBlock: async () => target,
  isStaleHandle: () => false,
}))

const { openContainerAction, withdrawItemAction, depositItemAction, closeContainerSession, blockedLid } = await import('./container.js')

function makeBot({ chest = [], bag = [], above = { name: 'air', boundingBox: 'empty' } } = {}) {
  const container = {
    inventoryStart: 27,
    containerItems: () => chest,
    close: vi.fn(async () => {}),
    withdraw: vi.fn(async () => {}),
    deposit: vi.fn(async () => {}),
  }
  const bot = {
    entity: { position: { distanceTo: () => 2 } },
    openContainer: vi.fn(async () => container),
    blockAt: () => above,
    version: '1.21.1',
    inventory: { items: () => bag },
  }
  return { bot, container }
}

describe('a late open does not close the next container', () => {
  it('the barrel opened after a timed-out chest stays open', async () => {
    const { bot, container } = makeBot({ bag: [{ name: 'oak_log', type: 9, count: 20 }] })
    // First open never answers until the next window opens (mineflayer
    // resolves every pending open on it).
    let release
    bot.openContainer = vi.fn(() => new Promise((r) => { release = () => r(container) }))
    expect(await openContainerAction({ x: 5, y: -60, z: 2, timeout_ms: 30 }, bot, {})).toBe('timeout')
    bot.openContainer = vi.fn(async () => { release(); return container })
    expect(await openContainerAction({ x: 5, y: -60, z: 2 }, bot, {})).toMatch(/^opened chest/)
    await new Promise((r) => setTimeout(r, 20))
    expect(container.close).not.toHaveBeenCalled()
    expect(await depositItemAction({ item: 'oak_log', count: 5 }, bot, {})).toBe('deposited 5 oak_log')
    await closeContainerSession()
  })
})

describe('a chest with a block on its lid', () => {
  it('says what is on top instead of timing out', async () => {
    const { bot } = makeBot({ above: { name: 'stone', boundingBox: 'block', transparent: false } })
    const r = await openContainerAction({ x: 5, y: -60, z: 2 }, bot, {})
    expect(r).toMatch(/^cannot open chest: the stone on top of it keeps the lid shut/)
    expect(bot.openContainer).not.toHaveBeenCalled()
  })
  it('glass, slabs, another chest and barrels do not block', () => {
    const at = (up) => ({ blockAt: () => up })
    const chest = target
    expect(blockedLid(at({ name: 'glass', boundingBox: 'block', transparent: true }), chest)).toBe(null)
    expect(blockedLid(at({ name: 'oak_slab', boundingBox: 'block', transparent: false }), chest)).toBe(null)
    expect(blockedLid(at({ name: 'chest', boundingBox: 'block', transparent: false }), chest)).toBe(null)
    expect(blockedLid(at({ name: 'stone', boundingBox: 'block', transparent: false }), { ...chest, name: 'barrel' })).toBe(null)
  })
})

describe('transfer counts', () => {
  it('withdraw takes what is there when asked for more, and says so', async () => {
    const { bot, container } = makeBot({ chest: [{ name: 'bread', type: 3, count: 5 }] })
    await openContainerAction({ x: 5, y: -60, z: 2 }, bot, {})
    const r = await withdrawItemAction({ item: 'bread', count: 10 }, bot, {})
    expect(container.withdraw).toHaveBeenCalledWith(3, null, 5)
    expect(r).toBe('withdrew 5 bread (the chest only had 5, so that is all of it)')
    await closeContainerSession()
  })
  it('deposit counts across stacks', async () => {
    const { bot, container } = makeBot({ bag: [{ name: 'oak_log', type: 9, count: 4 }, { name: 'oak_log', type: 9, count: 16 }] })
    await openContainerAction({ x: 5, y: -60, z: 2 }, bot, {})
    expect(await depositItemAction({ item: 'oak_log', count: 20 }, bot, {})).toBe('deposited 20 oak_log')
    expect(container.deposit).toHaveBeenCalledWith(9, null, 20)
    await closeContainerSession()
  })
  it('a full chest says nothing went in', async () => {
    const { bot, container } = makeBot({ bag: [{ name: 'oak_log', type: 9, count: 20 }] })
    container.deposit = vi.fn(async () => { throw new Error('destination full') })
    await openContainerAction({ x: 5, y: -60, z: 2 }, bot, {})
    expect(await depositItemAction({ item: 'oak_log', count: 20 }, bot, {})).toMatch(/the chest is full, nothing went in/)
    await closeContainerSession()
  })
})
