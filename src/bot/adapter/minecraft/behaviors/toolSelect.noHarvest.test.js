// 261212 (user report: "she mines stone without a pickaxe"): gather and a dig
// by name now answer before breaking a block nothing she carries can harvest.
import { describe, it, expect } from 'vitest'
import { noHarvestToolText, cheapestHarvestTool, noRoomText } from './toolSelect.js'

const ITEMS = { 1: { name: 'wooden_pickaxe' }, 2: { name: 'stone_pickaxe' }, 3: { name: 'iron_pickaxe' }, 4: { name: 'golden_pickaxe' } }
const stone = { name: 'stone', harvestTools: { 1: true, 2: true, 3: true, 4: true }, canHarvest: (t) => [1, 2, 3, 4].includes(t), digTime: () => 1000 }
const ironOre = { name: 'iron_ore', harvestTools: { 2: true, 3: true }, canHarvest: (t) => [2, 3].includes(t), digTime: () => 1000 }
const dirt = { name: 'dirt', canHarvest: () => true, digTime: () => 500 }

const bot = (inv, { table = false } = {}) => ({
  registry: { items: ITEMS, blocksByName: { crafting_table: { id: 99 } } },
  heldItem: null,
  inventory: { items: () => inv.map(([name, count, type]) => ({ name, count, type: type ?? 0, enchants: [] })) },
  findBlock: () => (table ? { name: 'crafting_table' } : null),
})

describe('noHarvestToolText', () => {
  it('no pickaxe at all: names the wooden pickaxe and what she has toward it', () => {
    const t = noHarvestToolText(bot([['oak_planks', 8], ['stick', 2], ['oak_log', 1]]), stone)
    expect(t).toMatch(/^stone drops nothing unless mined with a wooden_pickaxe or better, and you have no pickaxe\./)
    expect(t).toContain('you have 8 planks, 2 sticks, 1 logs and no crafting table')
  })
  it('a crafting table nearby is mentioned', () => {
    expect(noHarvestToolText(bot([], { table: true }), stone)).toContain('a crafting table in reach')
  })
  it('a pickaxe of too low a tier: says hers cannot', () => {
    const t = noHarvestToolText(bot([['wooden_pickaxe', 1, 1]]), ironOre)
    expect(t).toContain('with a stone_pickaxe or better, and your wooden_pickaxe cannot')
    expect(t).toContain('A stone_pickaxe takes 3 cobblestone')
  })
  it('null when she can harvest it, or by hand', () => {
    expect(noHarvestToolText(bot([['wooden_pickaxe', 1, 1]]), stone)).toBeNull()
    expect(noHarvestToolText(bot([]), dirt)).toBeNull()
  })
  it('cheapest tool skips gold', () => {
    expect(cheapestHarvestTool(bot([]), stone)).toBe('wooden_pickaxe')
  })
})

describe('noHarvestToolText: a pickaxe seen in a chest', () => {
  it('points at the chest she looked into', () => {
    const b = bot([])
    b._seiSeenContainers = new Map([['5,-60,2', { name: 'chest', pos: { x: 5, y: -60, z: 2 }, at: Date.now(), items: [{ name: 'stone_pickaxe', type: 2, count: 1 }] }]])
    expect(noHarvestToolText(b, stone)).toContain('The chest @5,-60,2 had a stone_pickaxe when you looked 1 min ago')
  })
  it('a chest pickaxe too weak for the block is not offered', () => {
    const b = bot([])
    b._seiSeenContainers = new Map([['5,-60,2', { name: 'chest', pos: { x: 5, y: -60, z: 2 }, at: Date.now(), items: [{ name: 'wooden_pickaxe', type: 1, count: 1 }] }]])
    expect(noHarvestToolText(b, ironOre)).not.toContain('chest')
  })
})

describe('noRoomText', () => {
  const inv = (items, empty) => ({ inventory: { items: () => items, emptySlotCount: () => empty } })
  it('room when a slot is free', () => {
    expect(noRoomText(inv([], 3), ['cobblestone'])).toBeNull()
  })
  it('room when a stack of the drop has space', () => {
    expect(noRoomText(inv([{ name: 'cobblestone', count: 40, stackSize: 64 }], 0), ['cobblestone'])).toBeNull()
  })
  it('full: says so', () => {
    expect(noRoomText(inv([{ name: 'cobblestone', count: 64, stackSize: 64 }, { name: 'dirt', count: 3, stackSize: 64 }], 0), ['cobblestone']))
      .toMatch(/^your inventory is full .*no cobblestone stack with room/)
  })
})
