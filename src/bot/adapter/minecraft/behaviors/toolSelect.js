// src/behaviors/toolSelect.js — pick and equip the right tool before a dig.
//
// 260731: nothing on the dig path ever equipped anything. bot.dig() swings
// whatever happens to be in hand, and mineflayer's canDigBlock() only checks
// diggability + reach — it never looks at the held item — so dig.js's
// "unbreakable or wrong tool" branch could not fire on a bare-handed stone.
// Two live failures came out of that:
//
//   1. Stone bare-handed is 7500ms against dig.js's 8000ms DEFAULT_TIMEOUT_MS,
//      so every hand-mined stone raced the timer and usually lost
//      ("timeout digging stone" three times in a row, then `dug stone` the
//      instant the model happened to equip a wooden_pickaxe).
//   2. Stone mined without a pickaxe DROPS NOTHING, so gather('cobblestone')
//      could never accumulate — it reported 0/6, 0/7, 0/8 forever.
//
// The whole burden sat on the LLM remembering to call equip() first, and Haiku
// forgot most turns. The adapter does it now, the same way place/build/consume
// already equip what they need before acting.
//
// Also exported: `harvestNote`, so a dig that still cannot harvest the block
// (no pickaxe anywhere in the inventory) SAYS so in its result string instead
// of silently returning nothing — the attack.js weakWeaponNote pattern.

import { seenContainers } from './container.js'

const WATER = new Set(['water', 'flowing_water'])

// Mirror the dig-speed context mineflayer's own bot.digTime() builds, so our
// estimate matches what bot.dig() will actually experience (helmet Aqua
// Affinity, submersion, airborne 5x penalty, Haste/Mining Fatigue).
function digContext(bot) {
  let helmet = []
  try {
    const slot = bot.getEquipmentDestSlot?.('head')
    helmet = (slot != null ? bot.inventory?.slots?.[slot]?.enchants : null) ?? []
  } catch (_) { helmet = [] }
  let inWater = false
  try { inWater = WATER.has(bot._getBlockAtEyeLevel?.()?.name) } catch (_) { inWater = false }
  return {
    creative: bot.game?.gameMode === 'creative',
    inWater,
    notOnGround: bot.entity?.onGround === false,
    helmet,
    effects: bot.entity?.effects ?? {},
  }
}

// ms to break `block` while holding `item` (null = bare hand). Infinity means
// unbreakable in survival (bedrock). null means we could not compute it.
export function digTimeWith(block, item, ctx) {
  if (typeof block?.digTime !== 'function') return null
  const ench = (item?.enchants ?? []).concat(ctx.helmet)
  try {
    return block.digTime(item ? item.type : null, ctx.creative, ctx.inWater, ctx.notOnGround, ench, ctx.effects)
  } catch (_) { return null }
}

// Whether the block will actually DROP its item when broken with this held
// item. Distinct from breakability: stone breaks bare-handed, it just yields
// nothing.
export function canHarvestWith(block, item) {
  if (typeof block?.canHarvest !== 'function') return true
  try { return !!block.canHarvest(item ? item.type : null) } catch (_) { return true }
}

function score(block, item, ctx) {
  const ms = digTimeWith(block, item, ctx)
  return {
    item,
    ms: ms == null ? Number.POSITIVE_INFINITY : ms,
    harvest: canHarvestWith(block, item),
  }
}

// A drops-the-block tool always beats a faster one that does not; ties on
// harvest go to the faster swing.
function better(a, b) {
  if (a.harvest !== b.harvest) return a.harvest
  return a.ms < b.ms
}

/**
 * Choose what should be in hand to break `block`. Returns
 * `{ item, ms, harvest, current }` where `item` is the winning inventory item
 * (possibly the one already held, possibly null for bare hand) and `current`
 * is the same shape for what is held right now.
 *
 * Pure apart from reading bot state — exported for the tests.
 */
export function chooseDigTool(bot, block) {
  const ctx = digContext(bot)
  const held = bot.heldItem ?? null
  const current = score(block, held, ctx)

  // Bare hand is a real candidate: it keeps a shovel from being "upgraded" to
  // whatever junk item happens to sit first in the inventory, since a non-tool
  // digs at exactly hand speed and would otherwise win an ms tie.
  let best = score(block, null, ctx)
  if (held && better(current, best)) best = current

  let items = []
  try { items = bot.inventory?.items?.() ?? [] } catch (_) { items = [] }
  for (const it of items) {
    if (!it) continue
    const cand = score(block, it, ctx)
    if (better(cand, best)) best = cand
  }
  return { ...best, current }
}

// Don't burn an equip round-trip on a marginal gain: a swap is worth it when it
// makes the block actually drop, or when it is meaningfully faster.
const SPEED_GAIN = 0.9

export function shouldSwap(best, current) {
  if (best.item == null) return false                      // never unequip
  if (current.item && best.item === current.item) return false
  if (best.harvest && !current.harvest) return true
  if (!best.harvest && current.harvest) return false
  if (!Number.isFinite(current.ms)) return Number.isFinite(best.ms)
  return best.ms < current.ms * SPEED_GAIN
}

const EQUIP_TIMEOUT_MS = 2000

/**
 * Equip the best available tool for `block`. Best-effort: an equip that fails
 * or hangs never blocks the dig, it just leaves whatever was in hand.
 *
 * Returns `{ equipped, ms, harvest }` — `equipped` is the item name we moved
 * into the hand (null if we kept what was there), `ms` the expected dig time
 * with what is now held, `harvest` whether the block will drop.
 */
export async function equipBestTool(bot, block, config) {
  const signal = config?.signal
  const { item, ms, harvest, current } = chooseDigTool(bot, block)
  if (signal?.aborted) return { equipped: null, ms: current.ms, harvest: current.harvest }
  if (!shouldSwap({ item, ms, harvest }, current)) {
    return { equipped: null, ms: current.ms, harvest: current.harvest }
  }

  const op = bot.equip(item, 'hand').then(() => true).catch(() => false)
  const tmo = new Promise((r) => setTimeout(() => r(false), EQUIP_TIMEOUT_MS))
  const ok = await Promise.race([op, tmo])
  if (!ok) return { equipped: null, ms: current.ms, harvest: current.harvest }
  return { equipped: item.name ?? null, ms, harvest }
}

/**
 * Suffix for a successful dig that produced no drop because nothing in the
 * inventory can harvest it. Tells the model WHY the count never moves, which
 * is otherwise invisible — a gather just reports 0/6 forever.
 */
export function harvestNote(blockName) {
  return ` (no drop — you have no tool that can harvest ${blockName}; craft the right pickaxe first)`
}

// 261212 (user report: "she mines stone without a pickaxe"): gather and a
// dig by name broke one block bare-handed (7.5 s for stone) before the
// result said it dropped nothing, and the model often asked again. Now they
// check first. Tier order for naming the cheapest tool that harvests.
const TOOL_TIERS = ['wooden', 'stone', 'copper', 'iron', 'diamond', 'netherite', 'golden']

/** The cheapest item name that harvests `block` (e.g. 'wooden_pickaxe'), or null. */
export function cheapestHarvestTool(bot, block) {
  const ids = Object.keys(block?.harvestTools ?? {})
  const names = ids.map((id) => bot?.registry?.items?.[id]?.name).filter(Boolean)
  if (!names.length) return null
  const rank = (n) => { const i = TOOL_TIERS.findIndex((t) => n.startsWith(`${t}_`)); return i < 0 ? 99 : i }
  return names.sort((a, b) => rank(a) - rank(b))[0]
}

/**
 * Null when something she carries (or her bare hand) harvests `block`; else
 * one plain sentence for the model: what it needs, her best pickaxe if any,
 * and what she has toward a wooden pickaxe, so the next step is clear.
 * Exported for tests.
 */
export function noHarvestToolText(bot, block) {
  if (!block || typeof block.canHarvest !== 'function') return null
  let best
  try { best = chooseDigTool(bot, block) } catch { return null }
  if (best.harvest) return null
  const need = cheapestHarvestTool(bot, block)
  if (!need) return null
  let items = []
  try { items = bot.inventory?.items?.() ?? [] } catch { items = [] }
  if (mayBeModdedTool(bot, items, need)) return null
  const count = (re) => items.filter((it) => re.test(it?.name ?? '')).reduce((n, it) => n + (it.count ?? 0), 0)
  const kind = need.replace(/^[a-z]+_/, '') // pickaxe, shovel, ...
  const own = items.filter((it) => (it?.name ?? '').endsWith(`_${kind}`)).map((it) => it.name)
  const ownText = own.length ? `your ${[...new Set(own)].join(' and ')} cannot` : `you have no ${kind}`
  let craft = ''
  if (need === 'wooden_pickaxe') {
    const planks = count(/_planks$/)
    const sticks = count(/^stick$/)
    const logs = count(/(_log|_stem|_wood|_hyphae)$/)
    let table = false
    try {
      const id = bot.registry?.blocksByName?.crafting_table?.id
      table = count(/^crafting_table$/) > 0 || (id != null && !!bot.findBlock?.({ matching: id, maxDistance: 16 }))
    } catch { table = false }
    craft = ` You can craft one: 3 planks + 2 sticks at a crafting table (you have ${planks} planks, ${sticks} sticks, ${logs} logs, ${table ? 'a table in reach' : 'no table'}).`
  } else if (need === 'stone_pickaxe') {
    craft = ` You can craft one: 3 cobblestone + 2 sticks at a crafting table (you have ${count(/^(cobblestone|cobbled_deepslate|blackstone)$/)} cobblestone, ${count(/^stick$/)} sticks).`
  } else {
    craft = ' Craft or find one first.'
  }
  let chest = ''
  try {
    for (const c of seenContainers(bot)) {
      const hit = c.items.find((it) => it.type != null && it.name?.endsWith(`_${kind}`) && block.canHarvest(it.type))
      if (hit) {
        const ago = Math.max(1, Math.round((Date.now() - c.at) / 60_000))
        chest = ` The ${c.name ?? 'chest'} @${c.pos.x},${c.pos.y},${c.pos.z} had a ${hit.name} when you looked ${ago} min ago (openContainer it, then withdrawItem).`
        break
      }
    }
  } catch { chest = '' }
  return `${block.name} needs a ${need} or better to drop anything, and ${ownText}.${chest}${craft}`
}

/**
 * True when she may be carrying a tool the vanilla tables do not know: a
 * modded server (Fabric/Forge) sends item ids past the vanilla registry,
 * which mineflayer names 'unknown', or a name that is not a vanilla item but
 * reads as the needed kind ("copper_pickaxe" from a mod on an older version).
 * The refusal then stands aside and the dig decides, as before 261212.
 * Not a blanket "modded server" switch: many Fabric worlds only carry client
 * mods (skins, performance), and there the refusal is still right.
 */
export function mayBeModdedTool(bot, items, need) {
  const kind = String(need ?? '').replace(/^[a-z]+_/, '')
  const known = bot?.registry?.itemsByName
  const carried = [...(items ?? [])]
  try { if (bot?.heldItem) carried.push(bot.heldItem) } catch {}
  for (const it of carried) {
    const name = it?.name
    if (!name || name === 'unknown') return true
    if (kind && name.includes(kind) && known && !known[name]) return true
  }
  return false
}

/**
 * Null when the bag has room for at least one of `itemNames` (an empty slot,
 * or a stack of it that is not full); else one sentence for the model.
 * 261212 (MC sweep): with a full bag a gather broke 7 stone, none reached
 * her, and the result said "pickup collects them", which it never could.
 */
export function noRoomText(bot, itemNames) {
  const inv = bot?.inventory
  if (!inv || typeof inv.items !== 'function' || !itemNames?.length) return null
  let empty
  try { empty = typeof inv.emptySlotCount === 'function' ? inv.emptySlotCount() : null } catch { empty = null }
  if (empty == null || empty > 0) return null
  let items = []
  try { items = inv.items() } catch { return null }
  const room = items.some((it) => itemNames.includes(it?.name) && (it.count ?? 0) < (it.stackSize ?? 64))
  if (room) return null
  return `your inventory is full (no free slot, and no ${itemNames.join(' or ')} stack with room): drop, store or give away something first`
}
