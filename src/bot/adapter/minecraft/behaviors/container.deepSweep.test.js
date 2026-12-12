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

// Like mineflayer: an open window holds its own copy of her inventory, and
// transfers change that copy. bot.inventory keeps what it had at open time
// until the window closes.
function makeBot({ chest = [], bag = [], above = { name: 'air', boundingBox: 'empty' } } = {}) {
  const live = bag.map((i) => ({ ...i }))
  const atOpen = bag.map((i) => ({ ...i }))
  const container = {
    inventoryStart: 27,
    live,
    items: () => live.filter((i) => i.count > 0),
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
    inventory: { items: () => atOpen },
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
  it('a chest that fills part way says how many went in', async () => {
    const { bot, container } = makeBot({ bag: [{ name: 'cobblestone', type: 35, count: 64 }] })
    // mineflayer picks the stack up, puts down what fits, and throws with
    // the rest still on the cursor.
    container.deposit = vi.fn(async () => { container.live[0].count = 0; container.selectedItem = { name: 'cobblestone', type: 35, count: 24 }; throw new Error('destination full') })
    await openContainerAction({ x: 5, y: -60, z: 2 }, bot, {})
    const r = await depositItemAction({ item: 'cobblestone', count: 64 }, bot, {})
    expect(r).toMatch(/^deposited 40 of 64 cobblestone, then the chest/)
    await closeContainerSession()
  })
  it('the part that did not fit goes back in her bag, and a second deposit sees it', async () => {
    const { bot, container } = makeBot({ bag: [{ name: 'cobblestone', type: 35, count: 64 }] })
    container.inventoryEnd = 63
    container.firstEmptySlotRange = () => 30
    bot.putSelectedItemRange = vi.fn(async () => { container.live[0].count = container.selectedItem.count; container.selectedItem = null })
    container.deposit = vi.fn(async () => { container.live[0].count = 0; container.selectedItem = { name: 'cobblestone', type: 35, count: 24 }; throw new Error('destination full') })
    await openContainerAction({ x: 5, y: -60, z: 2 }, bot, {})
    expect(await depositItemAction({ item: 'cobblestone', count: 64 }, bot, {})).toMatch(/^deposited 40 of 64 cobblestone/)
    expect(bot.putSelectedItemRange).toHaveBeenCalledWith(27, 63, container, null)
    container.deposit = vi.fn(async () => { container.selectedItem = { name: 'cobblestone', type: 35, count: container.live[0].count }; container.live[0].count = 0; throw new Error('destination full') })
    expect(await depositItemAction({ item: 'cobblestone', count: 24 }, bot, {})).toMatch(/the chest is full, nothing went in/)
    await closeContainerSession()
  })
  it('a stack that cannot be put back is named, not called missing', async () => {
    const { bot, container } = makeBot({ bag: [{ name: 'cobblestone', type: 35, count: 64 }] })
    container.deposit = vi.fn(async () => { container.live[0].count = 0; container.selectedItem = { name: 'cobblestone', type: 35, count: 24 }; throw new Error('destination full') })
    await openContainerAction({ x: 5, y: -60, z: 2 }, bot, {})
    await depositItemAction({ item: 'cobblestone', count: 64 }, bot, {})
    const r = await depositItemAction({ item: 'cobblestone', count: 24 }, bot, {})
    expect(r).toMatch(/the 24 cobblestone that did not fit before are still in your hand/)
    expect(r).not.toMatch(/^no cobblestone/)
    await closeContainerSession()
  })
  it('a withdraw that fills her bag part way says how many came out', async () => {
    const { bot, container } = makeBot({ chest: [{ name: 'bread', type: 3, count: 30 }], bag: [{ name: 'bread', type: 3, count: 2 }] })
    container.withdraw = vi.fn(async () => { container.live[0].count = 12; throw new Error('no room in inventory') })
    await openContainerAction({ x: 5, y: -60, z: 2 }, bot, {})
    expect(await withdrawItemAction({ item: 'bread', count: 30 }, bot, {})).toBe('withdrew 10 of 30 bread, then your inventory was full')
    await closeContainerSession()
  })
  it('nothing left to deposit after it all went in, though bot.inventory still lists it', async () => {
    const { bot, container } = makeBot({ bag: [{ name: 'oak_log', type: 9, count: 20 }] })
    container.deposit = vi.fn(async () => { container.live[0].count = 0 })
    await openContainerAction({ x: 5, y: -60, z: 2 }, bot, {})
    expect(await depositItemAction({ item: 'oak_log', count: 20 }, bot, {})).toBe('deposited 20 oak_log')
    expect(await depositItemAction({ item: 'oak_log', count: 20 }, bot, {})).toBe('no oak_log to deposit')
    await closeContainerSession()
  })
  it('a full chest says nothing went in', async () => {
    const { bot, container } = makeBot({ bag: [{ name: 'oak_log', type: 9, count: 20 }] })
    container.deposit = vi.fn(async () => { container.live[0].count = 0; container.selectedItem = { name: 'oak_log', type: 9, count: 20 }; throw new Error('destination full') })
    await openContainerAction({ x: 5, y: -60, z: 2 }, bot, {})
    expect(await depositItemAction({ item: 'oak_log', count: 20 }, bot, {})).toMatch(/the chest is full, nothing went in/)
    await closeContainerSession()
  })
})
