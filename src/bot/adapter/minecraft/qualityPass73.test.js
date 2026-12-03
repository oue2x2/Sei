// 261203 (quality pass 73): two action-level offs on the 12-01 scorecard.
//
// work_session-02: craft(stone_pickaxe) with 1 cobblestone came back "need 2
// more cobblestone (have 1)". She dug ONE stone, read "you have 2 now", took
// that as enough and crafted again into the same refusal. The refusal now
// names what the recipe takes in all, and the snapshot keeps the live gap in
// view after the dig.
//
// work_session-01: on "follow me" she said "leading the way, try to keep up"
// while calling follow(). The follow description and the snapshot's
// in_flight / idle lines now say she walks behind and the other one leads.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { createRequire } from 'module'
import { Vec3 } from 'vec3'
import { craftAction, craftShortLine } from './behaviors/craft.js'
import { __resetCraftableCache, maxRepetitions } from './observers/craftable.js'
import { composeSnapshot } from './observers/snapshot.js'
import { getInFlightLineForSnapshot, idleLineForSnapshot, describeArgs } from '../../brain/inflight.js'
import { ACTION_DESCRIPTIONS, ACTION_RULES } from '../../brain/promptLibrary.js'
import { ACTION_DESCRIPTIONS as DST_DESCRIPTIONS } from '../dontstarve/prompts.js'
import { ACTION_DESCRIPTIONS as STARDEW_DESCRIPTIONS } from '../stardew/prompts.js'

vi.mock('./behaviors/pathfind.js', async (orig) => ({ ...(await orig()), goTo: vi.fn(async () => 'reached') }))

const require = createRequire(import.meta.url)
const VERSION = '1.21.1'
const mcData = require('minecraft-data')(VERSION)
const Recipe = require('prismarine-recipe')(VERSION).Recipe
const id = (name) => mcData.itemsByName[name].id

// A bag whose counts the test can change between calls (a dig in between).
function bag(start) {
  const counts = new Map(Object.entries(start))
  const byId = () => {
    const m = new Map()
    for (const [n, c] of counts) if (c > 0) m.set(id(n), c)
    return m
  }
  return {
    counts,
    items: () => [...counts].filter(([, c]) => c > 0).map(([name, count]) => ({ name, type: id(name), count })),
    recipesFor: (itemId, meta, minResultCount, craftingTable) =>
      Recipe.find(itemId, meta).filter((r) => {
        if (r.requiresTable && !craftingTable) return false
        return maxRepetitions(r, byId()) * (r.result?.count ?? 1) >= (minResultCount ?? 1)
      }),
    recipesAll: (itemId, meta, craftingTable) =>
      Recipe.find(itemId, meta).filter((r) => !r.requiresTable || craftingTable),
  }
}

function craftBot(start) {
  const b = bag(start)
  return {
    b,
    bot: {
      version: VERSION,
      entity: { position: { x: 0, y: 64, z: 0 } },
      inventory: { items: b.items },
      findBlock: ({ matching }) => (matching === mcData.blocksByName.crafting_table.id ? { name: 'crafting_table' } : null),
      recipesFor: b.recipesFor,
      recipesAll: b.recipesAll,
      craft: vi.fn(async () => {}),
    },
  }
}

const now = 1_000_000
const refusedCraft = (result, endedAt = now - 2_000, item = 'stone_pickaxe') =>
  ({ name: 'craft', args: { item }, startedAt: endedAt - 10, endedAt, result, aborted: false })
const dug = { name: 'dig', args: { block: 'stone' }, startedAt: now - 1_500, endedAt: now - 1_000, result: 'dug stone; 1 cobblestone reached your inventory (you have 2 now)', aborted: false }

beforeEach(() => __resetCraftableCache())

describe('craft refusal names the total, what she has, and the gap', () => {
  it('stone_pickaxe with 1 cobblestone', async () => {
    const { bot } = craftBot({ cobblestone: 1, stick: 2 })
    const res = await craftAction({ item: 'stone_pickaxe' }, bot, {})
    expect(res).toBe('not enough materials to craft stone_pickaxe: it takes 3 cobblestone (you have 1, 2 more to get)')
    expect(bot.craft).not.toHaveBeenCalled()
  })

  it('names every short ingredient, including one she has none of', async () => {
    const { bot } = craftBot({ cobblestone: 1 })
    const res = await craftAction({ item: 'stone_pickaxe' }, bot, {})
    expect(res).toBe('not enough materials to craft stone_pickaxe: it takes 3 cobblestone (you have 1, 2 more to get) and 2 stick (you have none, 2 more to get)')
  })
})

describe('craftShortLine keeps the live gap in view after a dig', () => {
  it('after the dig it says one more, from the live bag', () => {
    const { bot, b } = craftBot({ cobblestone: 1, stick: 2 })
    const refused = refusedCraft('not enough materials to craft stone_pickaxe: it takes 3 cobblestone (you have 1, 2 more to get)')
    b.counts.set('cobblestone', 2)
    expect(craftShortLine(bot, [refused, dug], now))
      .toBe('short for stone_pickaxe (your craft of it was refused): it takes 3 cobblestone (you have 2, 1 more to get)')
  })

  it('goes away once she holds it all', () => {
    const { bot } = craftBot({ cobblestone: 3, stick: 2 })
    expect(craftShortLine(bot, [refusedCraft('not enough materials to craft stone_pickaxe: x'), dug], now)).toBe('')
  })

  it('says nothing after a craft that worked, or a refusal for something else', () => {
    const { bot } = craftBot({ cobblestone: 1, stick: 2 })
    expect(craftShortLine(bot, [refusedCraft('crafted 1 stone_pickaxe')], now)).toBe('')
    expect(craftShortLine(bot, [refusedCraft("can't craft stone_pickaxe here — it needs a crafting table.")], now)).toBe('')
    expect(craftShortLine(bot, [dug], now)).toBe('')
    expect(craftShortLine(bot, [], now)).toBe('')
    expect(craftShortLine(bot, undefined, now)).toBe('')
  })

  it('only the newest craft counts', () => {
    const { bot } = craftBot({ cobblestone: 1, stick: 2 })
    const older = refusedCraft('not enough materials to craft stone_pickaxe: x', now - 20_000)
    const newer = { ...refusedCraft('crafted 4 oak_planks', now - 5_000, 'oak_planks') }
    expect(craftShortLine(bot, [older, newer], now)).toBe('')
  })

  it('drops it after five minutes', () => {
    const { bot } = craftBot({ cobblestone: 1, stick: 2 })
    expect(craftShortLine(bot, [refusedCraft('not enough materials to craft stone_pickaxe: x', now - 5 * 60_000 - 1)], now)).toBe('')
  })

  it('shows on the snapshot', () => {
    const { b } = craftBot({ cobblestone: 2, stick: 2 })
    const bot = Object.assign(new EventEmitter(), {
      version: VERSION,
      entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0 },
      username: 'Sei',
      entities: {},
      players: {},
      inventory: { items: b.items, slots: [] },
      findBlocks: () => [],
      findBlock: () => null,
      blockAt: (p) => ({ name: 'air', boundingBox: 'empty', shapes: [], position: p }),
      recipesFor: b.recipesFor,
      recipesAll: b.recipesAll,
      health: 20,
      food: 20,
      game: { dimension: 'overworld' },
      time: { timeOfDay: 1000 },
    })
    const refused = refusedCraft('not enough materials to craft stone_pickaxe: x', Date.now() - 2_000)
    const snap = composeSnapshot(bot, { recentActions: [refused] })
    expect(snap).toContain('short for stone_pickaxe (your craft of it was refused): it takes 3 cobblestone (you have 2, 1 more to get)')
    expect(composeSnapshot(bot, { recentActions: [] })).not.toContain('short for')
  })
})

describe('follow says she walks behind and they lead', () => {
  it('the in_flight line names who and which way round', () => {
    const entry = { id: 1, name: 'follow', args: { player: 'Alex' }, startedAt: now - 4_000, progress: null }
    expect(getInFlightLineForSnapshot(entry, now))
      .toBe('in_flight: follow(Alex) started=4.0s ago, you are walking behind Alex wherever they go. Alex leads the way and you come after')
  })

  it('an unnamed target still reads right', () => {
    const entry = { id: 1, name: 'follow', args: {}, startedAt: now, progress: null }
    expect(getInFlightLineForSnapshot(entry, now)).toMatch(/follow\(\) started=0\.0s ago, you are walking behind them wherever they go\. They lead the way/)
  })

  it('goTo({player}) names the player too', () => {
    expect(describeArgs('goTo', { player: 'Alex' })).toBe('Alex')
    expect(describeArgs('give', { item: 'coal', player: 'Alex' })).toBe('coal')
  })

  it('the idle line while following says the same', () => {
    expect(idleLineForSnapshot({ following: 'Alex', now }))
      .toBe('idle: no action is running, but you are still following Alex: you are walking behind Alex wherever they go. Alex leads the way and you come after')
  })

  it('the tool descriptions say who leads, in every game', () => {
    for (const d of [ACTION_DESCRIPTIONS.follow, DST_DESCRIPTIONS.follow, STARDEW_DESCRIPTIONS.follow]) {
      expect(d).toMatch(/behind them/)
      expect(d).toMatch(/They lead the way and you come after them/)
      expect(d).not.toMatch(/—/)
    }
    expect(ACTION_DESCRIPTIONS.follow).not.toMatch(/entity_id/)
    expect(ACTION_RULES).toMatch(/walks you over to them and then keeps you behind them/)
  })
})
