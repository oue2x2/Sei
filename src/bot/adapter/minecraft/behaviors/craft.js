// src/bot/adapter/minecraft/behaviors/craft.js
//
// craft(item, n) — craft N of a product item using mineflayer's built-in recipe
// API. Decisions in docs/design/craft-tool-260617.md:
//   - n is the number of the PRODUCT desired. Many recipes batch (1 log → 4
//     planks), so we craft ceil(n / batchSize) repetitions (may overshoot to the
//     batch boundary), capped by available materials, and report the ACTUAL
//     produced.
//   - 261011: walks to a crafting_table within 16 blocks and crafts missing
//     parts first (see "Crafting the parts first"). Before that: no auto-walk.
//     A 3×3 recipe needs a crafting_table in reach; if none is,
//     craft() fails with actionable guidance and the LLM moves itself (find/goTo)
//     or crafts a crafting_table first.
//
// Mirrors the timeout + abort race used across behaviors (container.js, equip.js).
import mcDataLib from 'minecraft-data'
import { reason } from '../../../brain/errStrings.js'
import { detectCraftingTable, maxRepetitions } from '../observers/craftable.js'
import { recordOwnStation } from '../observers/ownStations.js'
import { goTo } from './pathfind.js'
import { placeBlockAction } from './place.js'
import { digReachDistance, DIG_REACH } from './dig.js'
import { liveInventoryItems, liveCount, hasLiveInventory, waitInventoryQuiet } from '../observers/liveInventory.js'
import { droppedItemName } from '../observers/entities.js'
import { givenDropFor } from '../observers/givenDrops.js'

export const CRAFT_TIMEOUT_MS = 8000

function itemIdByName(bot, name) {
  try {
    return mcDataLib(bot.version)?.itemsByName?.[name]?.id ?? null
  } catch {
    return null
  }
}

function inventoryById(bot) {
  const out = new Map()
  const items = liveInventoryItems(bot)
  for (const it of items) {
    if (!it || typeof it.type !== 'number') continue
    out.set(it.type, (out.get(it.type) ?? 0) + (it.count ?? 0))
  }
  return out
}

function nameById(bot, id) {
  try { return mcDataLib(bot.version)?.items?.[id]?.name ?? `item_${id}` } catch { return `item_${id}` }
}

// What is the bot short on for the closest recipe of `item`? Uses recipesAll
// (inventory-independent) so we can name the gap even when nothing is craftable
// now. The old "not enough materials" left the model guessing, and it burned
// ~5 calls reverse-engineering that a stone pickaxe also needs sticks. Returns
// the missing ingredients ({ id, need, have, short }), or null if it can't
// tell. (260618)
//
// 261011: the closest variant is the one with the fewest missing ingredient
// kinds, then the fewest missing items. Ranking by kinds alone tied every
// wood variant, so a bot holding 2 oak_planks was told it needed
// "4x cherry_planks". Each missing ingredient also says how many the bot
// has and whether it can be crafted from the inventory right now.
function shortfallFor(bot, itemId, craftingTable) {
  let all = []
  try { all = bot.recipesAll?.(itemId, null, craftingTable ?? true) ?? [] } catch { all = [] }
  if (!all.length) return null
  const inv = inventoryById(bot)
  let best = null
  for (const r of all) {
    const consumed = (r?.delta ?? []).filter((d) => d && d.count < 0)
    if (!consumed.length) continue
    const miss = []
    let total = 0
    let makeable = 0
    for (const c of consumed) {
      const have = inv.get(c.id) ?? 0
      const need = -c.count
      if (have < need) {
        miss.push({ id: c.id, need, have, short: need - have })
        total += need - have
        if (canCraftNow(bot, c.id, craftingTable)) makeable++
      }
    }
    // Ties (every wood variant short the same planks) go to the variant whose
    // missing parts can be crafted from the bag: oak_planks for a bag of oak
    // logs, not the first wood in the recipe list (261011).
    const better = best === null ||
      miss.length < best.miss.length ||
      (miss.length === best.miss.length && makeable > best.makeable) ||
      (miss.length === best.miss.length && makeable === best.makeable && total < best.total)
    if (better) best = { miss, total, makeable }
  }
  if (!best || !best.miss.length) return null
  return best.miss
}

// 261203 (pass 73): each part names what the recipe takes in all, what she
// holds, and the gap. "need 2 more cobblestone (have 1)" was read as "2 in
// all": she dug one stone, saw "you have 2 now", called it enough and crafted
// the stone pickaxe again into the same refusal (work_session-02).
function missingFor(bot, itemId, craftingTable) {
  const miss = shortfallFor(bot, itemId, craftingTable)
  if (!miss) return ''
  return miss.map((m) => {
    const name = nameById(bot, m.id)
    const parts = [`you have ${m.have > 0 ? m.have : 'none'}`, `${m.short} more to get`]
    if (canCraftNow(bot, m.id, craftingTable)) parts.push('you can craft it from what you have')
    return `${m.need} ${name} (${parts.join(', ')})`
  }).join(' and ')
}

function notEnoughText(bot, itemId, item, craftingTable) {
  const miss = missingFor(bot, itemId, craftingTable)
  const ground = groundPartsNote(bot, (shortfallFor(bot, itemId, craftingTable) ?? []).map((m) => m.id))
  return miss
    ? `not enough materials to craft ${item}: it takes ${miss}${ground}`
    : `not enough materials to craft ${item}${ground}`
}

// 261204 (quality pass 75): a refused craft says when what it is short of
// lies on the ground near her. In gather_craft-02 of the 12-04 scorecard the
// player said "here take 2 logs" and she called craft(crafting_table) twice
// and craft(oak_planks) once into "not enough materials" before ever
// calling pickup. A toss lands two or three blocks past her, outside the
// auto-pickup box, so offered items often wait on the ground. Counts the
// missing parts and what they are made from (logs for planks and sticks),
// within GROUND_PARTS_M and not far above her; items she tossed to the
// player herself stay theirs (givenDropFor).
export const GROUND_PARTS_M = 8
const GROUND_PARTS_ABOVE = 3
function partNames(bot, ids) {
  const out = new Set()
  const add = (id, depth) => {
    const name = nameById(bot, id)
    if (out.has(name)) return
    out.add(name)
    if (depth <= 0) return
    for (const v of recipeVariants(bot, id)) for (const sub of variantIngredients(v).keys()) add(sub, depth - 1)
  }
  for (const id of ids) add(id, MAX_PART_DEPTH)
  return out
}

function groundPartsNote(bot, missIds) {
  if (!missIds?.length) return ''
  const here = bot?.entity?.position
  if (!here) return ''
  const want = partNames(bot, missIds)
  const found = new Map()
  let far = 0
  for (const e of Object.values(bot.entities ?? {})) {
    if (!e?.position || e.isValid === false) continue
    const it = droppedItemName(e)
    if (!it || !want.has(it.name)) continue
    const p = e.position
    if (p.y > here.y + GROUND_PARTS_ABOVE) continue
    const d = Math.hypot(p.x - here.x, p.y - here.y, p.z - here.z)
    if (d > GROUND_PARTS_M) continue
    try { if (givenDropFor(bot, e)) continue } catch { /* count it */ }
    found.set(it.name, (found.get(it.name) ?? 0) + it.count)
    far = Math.max(far, d)
  }
  if (!found.size) return ''
  const list = [...found].map(([name, n]) => `${n} ${name}`)
  const what = list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}` : list[0]
  const within = Math.max(1, Math.ceil(far))
  const one = found.size === 1 && [...found.values()][0] === 1
  return `. ${what} ${one ? 'lies' : 'lie'} on the ground within ${within} blocks of you: pickup collects ${one ? 'it' : 'them'}, then craft again`
}

const SHORT_LINE_MAX_AGE_MS = 5 * 60_000

/**
 * 261203 (pass 73): a snapshot line for the newest craft, when it was refused
 * for materials and she is still short. It is recomputed from the live
 * inventory, so after a dig in between it says what is left to get. The idle
 * line only names the newest action, so the craft's numbers dropped out of
 * view after the dig and she crafted again one cobblestone short.
 *
 * @param {any} bot
 * @param {Array<{ name:string, args:any, endedAt:number|null, result?:string|null }>} [recentActions]
 * @param {number} [now]
 * @returns {string} '' when there is nothing to say.
 */
export function craftShortLine(bot, recentActions = [], now = Date.now()) {
  const list = Array.isArray(recentActions) ? recentActions : []
  let last = null
  for (let i = list.length - 1; i >= 0; i--) {
    const a = list[i]
    if (a && a.name === 'craft' && a.endedAt != null) { last = a; break }
  }
  if (!last || now - last.endedAt > SHORT_LINE_MAX_AGE_MS) return ''
  if (typeof last.result !== 'string' || !last.result.startsWith('not enough materials to craft')) return ''
  const item = String(last.args?.item ?? '').trim()
  const itemId = item ? itemIdByName(bot, item) : null
  if (itemId == null) return ''
  const miss = missingFor(bot, itemId, true)
  if (!miss) return ''
  return `short for ${item} (your craft of it was refused): it takes ${miss}`
}

function canCraftNow(bot, itemId, craftingTable) {
  try {
    const rs = bot.recipesFor?.(itemId, null, 1, craftingTable ?? null)
    return Array.isArray(rs) && rs.length > 0
  } catch {
    return false
  }
}

// A recipe variant needs a crafting table when its shape doesn't fit the 2×2
// inventory grid: a shaped recipe taller/wider than 2, or a shapeless recipe
// with more than 4 ingredients. Mirrors prismarine-recipe's requiresTable
// derivation, computed straight from minecraft-data so this behavior depends
// only on minecraft-data (already imported across the adapter).
function variantNeedsTable(v) {
  if (Array.isArray(v?.inShape)) {
    const rows = v.inShape.length
    let cols = 0
    for (const row of v.inShape) if (Array.isArray(row)) cols = Math.max(cols, row.length)
    return rows > 2 || cols > 2
  }
  if (Array.isArray(v?.ingredients)) return v.ingredients.length > 4
  return false
}

// Why no craftable-now recipe? Inspect ALL recipe variants (inventory-independent)
// to tell the model whether it's a table-access problem or a materials problem.
function explainNoRecipe(bot, itemId, item, hadTable) {
  let variants = []
  try { variants = mcDataLib(bot.version)?.recipes?.[itemId] ?? [] } catch { variants = [] }
  if (variants.length === 0) return `can't craft ${item} (no crafting recipe)`
  // A recipe exists but none were craftable now. If every variant needs a table
  // and we weren't near one, that's the blocker; otherwise it's materials.
  const allNeedTable = variants.every(variantNeedsTable)
  if (allNeedTable && !hadTable) {
    return `can't craft ${item} here — it needs a crafting table. Go to a crafting_table (find/goTo one), or craft a crafting_table from planks first.`
  }
  return notEnoughText(bot, itemId, item, hadTable)
}

// ── Crafting the parts first (261011) ───────────────────────────────────────
// Asked for a wooden_pickaxe with only logs in the bag, craft used to answer
// "need 3 more oak_planks + 2 more stick (you can craft it from what you
// have)" and the model then spent two or three more calls (and as many
// failures) on planks and sticks; in the eval it often asked for the wrong
// wood. A player saying "make a pickaxe" expects the planks and sticks to
// happen on the way. So when the item cannot be crafted from the bag as is,
// craft plans the missing parts from minecraft-data's recipes against a
// simulated inventory (at most MAX_PART_DEPTH levels: logs -> planks ->
// sticks) and crafts them first. Only plain parts: it never spends a table
// it does not have, and the plan is all-or-nothing, so nothing is crafted
// unless the whole chain fits the bag.
export const MAX_PART_DEPTH = 2
const PART_MAX_STEPS = 6

function recipeVariants(bot, itemId) {
  try { return mcDataLib(bot.version)?.recipes?.[itemId] ?? [] } catch { return [] }
}

function variantIngredients(v) {
  const tally = new Map()
  const add = (x) => {
    const id = typeof x === 'number' ? x : (x && typeof x.id === 'number' ? x.id : null)
    if (id == null || id < 0) return
    tally.set(id, (tally.get(id) ?? 0) + 1)
  }
  if (Array.isArray(v?.inShape)) for (const row of v.inShape) for (const x of (row ?? [])) add(x)
  else if (Array.isArray(v?.ingredients)) for (const x of v.ingredients) add(x)
  return tally
}

/**
 * Plan to have `need` of itemId in the simulated inventory `inv` (mutated on
 * success). Returns the craft steps in order ([] when the bag already has
 * them), or null when it cannot be done from the bag within `depth` levels.
 */
export function planParts(bot, itemId, need, inv, depth, hasTable) {
  const have = inv.get(itemId) ?? 0
  if (have >= need) { inv.set(itemId, have - need); return [] }
  if (depth <= 0) return null
  const short = need - have
  for (const v of recipeVariants(bot, itemId)) {
    if (variantNeedsTable(v) && !hasTable) continue
    const perRep = v?.result?.count ?? 1
    const reps = Math.ceil(short / perRep)
    const sim = new Map(inv)
    sim.set(itemId, 0)
    const steps = []
    let ok = true
    for (const [ingId, n] of variantIngredients(v)) {
      const sub = planParts(bot, ingId, n * reps, sim, depth - 1, hasTable)
      if (!sub) { ok = false; break }
      steps.push(...sub)
    }
    if (!ok) continue
    sim.set(itemId, (sim.get(itemId) ?? 0) + reps * perRep - short)
    for (const k of [...inv.keys()]) if (!sim.has(k)) inv.delete(k)
    for (const [k, val] of sim) inv.set(k, val)
    return [...steps, { id: itemId, reps, perRep }]
  }
  return null
}

function craftWithTimeout(bot, recipe, reps, table, timeoutMs, signal) {
  const op = Promise.resolve().then(() => bot.craft(recipe, reps, table)).then(() => 'ok').catch((err) => reason(err) || 'failed')
  const tmo = new Promise((r) => setTimeout(() => r('timeout'), timeoutMs))
  const abrt = new Promise((r) => {
    if (!signal) return
    if (signal.aborted) return r('aborted')
    signal.addEventListener('abort', () => r('aborted'), { once: true })
  })
  return Promise.race([op, tmo, abrt])
}

// 261012 (quality pass 5): window clicks are not confirmed on 1.17+, so
// bot.craft resolves on the client's own prediction and the server can undo
// the craft 50-500 ms later (materials back in the bag, no product). The eval
// had "crafted 1 crafting_table" and then "no crafting_table in inventory"
// 1.3 s later, several times in a row. So: wait for slot updates to stop
// before crafting (a gather's pickups still landing make the server reject
// the clicks), wait again after, and count what actually arrived.
const SETTLE_BEFORE = { quietMs: 200, maxMs: 1000 }
const SETTLE_AFTER = { quietMs: 300, minMs: 400, maxMs: 2000 }
const withSignal = (o, signal) => ({ ...o, signal })

/** Craft the planned part steps, in order. Returns the made list or an error. */
async function craftParts(bot, steps, table, timeoutMs, signal) {
  const made = []
  for (const st of steps) {
    if (signal?.aborted) return { error: 'aborted', made }
    const name = nameById(bot, st.id)
    let recipes = []
    try { recipes = bot.recipesFor(st.id, null, 1, table) ?? [] } catch { recipes = [] }
    const inv = inventoryById(bot)
    const recipe = recipes.find((r) => maxRepetitions(r, inv) >= st.reps) ?? null
    if (!recipe) return { error: `could not craft the ${name} it needs`, made }
    const r = await craftWithTimeout(bot, recipe, st.reps, table, timeoutMs, signal)
    if (r !== 'ok') return { error: r === 'aborted' ? 'aborted' : `crafting ${name} failed (${r})`, made }
    // 261012: let the server's answer land before the next step reads the bag.
    if (await waitInventoryQuiet(bot, withSignal(SETTLE_AFTER, signal)) === 'aborted') return { error: 'aborted', made }
    made.push(`${st.reps * st.perRep} ${name}`)
  }
  return { error: null, made }
}

// A crafting table the bot can walk to when none is in reach. 261011: the
// model was told "it needs a crafting table, go to one" with a table eight
// blocks away, and goTo then timed out. craft walks there itself.
const TABLE_WALK_RADIUS = 16
const TABLE_WALK_TIMEOUT_MS = 8000
// 261108: past this (eyes to table) a crafting_table in the bag is put down
// instead of walking to the one in the world.
const CARRIED_TABLE_WINS_M = 8

function nearbyCraftingTable(bot) {
  try {
    const tid = mcDataLib(bot.version)?.blocksByName?.crafting_table?.id
    if (tid == null || typeof bot?.findBlock !== 'function') return null
    return bot.findBlock({ matching: tid, maxDistance: TABLE_WALK_RADIUS }) ?? null
  } catch {
    return null
  }
}

function allVariantsNeedTable(bot, itemId) {
  const vs = recipeVariants(bot, itemId)
  return vs.length > 0 && vs.every(variantNeedsTable)
}

function holdsCraftingTable(bot) {
  try {
    return liveInventoryItems(bot).some((it) => it?.name === 'crafting_table')
  } catch {
    return false
  }
}

// 261011 (quality pass 2): "crafted 1 crafting_table" read as "the table is
// down": in the eval she told the player a crafted table or furnace was
// placed three times while it sat in her bag. Say where it is.
// 261109 (pass 48): and when it counts as down. The next turn she called
// placeBlock with "furnace is down" in the same turn, heard before the place
// ran (and failed); a brain probe of that turn went 7/30 -> 1/30.
const PLACEABLE_STATIONS = new Set(['crafting_table', 'furnace', 'blast_furnace', 'smoker', 'chest', 'barrel', 'bed', 'white_bed'])
export function placeNote(item) {
  if (!PLACEABLE_STATIONS.has(item) && !/_bed$/.test(item)) return ''
  return `; it is in your inventory, not placed yet (placeBlock ${item} to put it down; it is down once that result says placed)`
}

export async function craftAction(args, bot, config) {
  const signal = config?.signal
  if (signal?.aborted) return 'aborted'

  const item = String(args?.item ?? '').trim()
  if (!item) return 'no item specified'
  const want = Math.max(1, Math.floor(Number(args?.count ?? 1)) || 1)

  const itemId = itemIdByName(bot, item)
  if (itemId == null) return `no item named ${item}`

  let tableBlock = detectCraftingTable(bot)
  const timeoutMs = args?.timeout_ms ?? config?.craft_timeout_ms ?? CRAFT_TIMEOUT_MS

  // Needs a table and none is in reach: walk to one that is close by.
  // 261108 (quality pass 46): with a table in the bag, a table more than a
  // few steps off (or one the walk cannot reach) loses to putting the carried
  // one down right here. She walked 20 blocks to an unreachable table on a
  // hill with one in her bag, timed out, and never crafted.
  let tableNote = ''
  if (!tableBlock && allVariantsNeedTable(bot, itemId)) {
    const near = nearbyCraftingTable(bot)
    const carried = holdsCraftingTable(bot)
    let walkFail = null
    if (near?.position && !(carried && digReachDistance(bot, near.position) > CARRIED_TABLE_WINS_M)) {
      const p = near.position
      const walk = await goTo(bot, p.x, p.y, p.z, 2, TABLE_WALK_TIMEOUT_MS, signal, { reach: 3.5 })
      if (walk === 'aborted' || signal?.aborted) return 'aborted'
      tableBlock = detectCraftingTable(bot)
      // 261025 (pass 27): detectCraftingTable measures from the feet (4m), the
      // walk from the eyes. A walk that "reached" a table on a ledge or in a
      // dip could still fail the feet test; the table is usable from the eyes.
      if (!tableBlock && digReachDistance(bot, p) <= DIG_REACH) {
        const live = bot.blockAt?.(p)
        if (live?.name === 'crafting_table') tableBlock = live
      }
      if (!tableBlock) walkFail = `the walk to the one at ${p.x},${p.y},${p.z} did not get there (${walk})`
    }
    if (!tableBlock && carried) {
      const put = await placeBlockAction({ block: 'crafting_table' }, bot, config)
      if (put === 'aborted' || signal?.aborted) return 'aborted'
      if (!/^placed /.test(put)) {
        return `can't craft ${item}: it needs a crafting table${walkFail ? `, ${walkFail},` : ''} and putting down the one in your inventory failed (${put})`
      }
      tableBlock = detectCraftingTable(bot)
      if (!tableBlock) return `can't craft ${item}: ${put}, but the table is not in reach to craft at`
      const tp = tableBlock.position
      tableNote = `; put down your crafting_table at ${tp.x},${tp.y},${tp.z} to craft at`
    } else if (walkFail) {
      return `can't craft ${item}: it needs a crafting table, and ${walkFail}`
    }
  }

  // 261204 (pass 75): what the craft used up, from the bag before and after.
  const startCounts = countsByName(bot)
  let recipes
  try { recipes = bot.recipesFor(itemId, null, 1, tableBlock) } catch { recipes = null }
  let partsMade = []
  if (!recipes || recipes.length === 0) {
    // Not craftable from the bag as is: make the parts first if they fit.
    // 261025 (pass 27): the plan is for `want` MORE of the item, so the copies
    // already in the bag must not count. Counting them made the top step
    // "already have it" and dropped the part steps it needed: with a wooden
    // pickaxe in the bag, a second one came back "need 2 more stick" while
    // the planks for the sticks were right there.
    const planInv = inventoryById(bot)
    planInv.set(itemId, 0)
    const steps = planParts(bot, itemId, want, planInv, MAX_PART_DEPTH + 1, tableBlock != null)
    if (!steps || steps.length < 2 || steps.length > PART_MAX_STEPS) {
      return explainNoRecipe(bot, itemId, item, tableBlock != null)
    }
    const res = await craftParts(bot, steps.slice(0, -1), tableBlock, timeoutMs, signal)
    if (res.error === 'aborted') return 'aborted'
    const madeNote = res.made.length ? ` (made ${res.made.join(', ')} first)` : ''
    if (res.error) return `can't craft ${item}: ${res.error}${madeNote}`
    partsMade = res.made
    try { recipes = bot.recipesFor(itemId, null, 1, tableBlock) } catch { recipes = null }
    if (!recipes || recipes.length === 0) {
      return `${explainNoRecipe(bot, itemId, item, tableBlock != null)}${madeNote}`
    }
  }
  const partsNote = partsMade.length ? `, made ${partsMade.join(', ')} for it first` : ''

  // Pick the craftable variant that yields the most per inventory.
  const invById = inventoryById(bot)
  let recipe = null
  let maxReps = 0
  for (const r of recipes) {
    const reps = maxRepetitions(r, invById)
    if (reps > maxReps) { maxReps = reps; recipe = r }
  }
  if (!recipe || maxReps <= 0) {
    return notEnoughText(bot, itemId, item, tableBlock)
  }

  const perRep = recipe.result?.count ?? 1
  const reps = Math.min(Math.ceil(want / perRep), maxReps)
  const produced = reps * perRep
  const over = produced > want ? ` (recipe makes ${perRep} at a time)` : ''

  // Without a live inventory (test fakes) there is nothing to wait on or
  // count, so report the craft as mineflayer did.
  const live = hasLiveInventory(bot)
  if (live && await waitInventoryQuiet(bot, withSignal(SETTLE_BEFORE, signal)) === 'aborted') return 'aborted'
  const before = liveCount(bot, itemId)

  const first = await craftWithTimeout(bot, recipe, reps, tableBlock, timeoutMs, signal)
  if (first === 'aborted') return 'aborted'
  if (first === 'timeout') return `timeout crafting ${item}`
  if (first !== 'ok') return first === 'failed' ? `cannot craft ${item}` : `cannot craft ${item}: ${first}`
  // 261017 (pass 14b): a table she crafted at counts as hers for the spine.
  if (tableBlock?.position) recordOwnStation(bot, 'crafting_table', tableBlock.position)
  if (!live) return `crafted ${produced} ${item}${over}${partsNote}${usedNote(bot, startCounts, item)}${tableNote}${placeNote(item)}`

  if (await waitInventoryQuiet(bot, withSignal(SETTLE_AFTER, signal)) === 'aborted') return 'aborted'
  let got = liveCount(bot, itemId) - before
  let retried = false
  if (got < produced) {
    // The server undid some or all of it. Try once more for what is missing,
    // from what the bag holds now.
    let again = []
    try { again = bot.recipesFor(itemId, null, 1, tableBlock) ?? [] } catch { again = [] }
    const inv = inventoryById(bot)
    const r2 = again.find((r) => maxRepetitions(r, inv) > 0) ?? null
    const reps2 = r2 ? Math.min(Math.ceil((produced - got) / (r2.result?.count ?? 1)), maxRepetitions(r2, inv)) : 0
    if (reps2 > 0) {
      retried = true
      const second = await craftWithTimeout(bot, r2, reps2, tableBlock, timeoutMs, signal)
      if (second === 'aborted') return 'aborted'
      if (await waitInventoryQuiet(bot, withSignal(SETTLE_AFTER, signal)) === 'aborted') return 'aborted'
      got = liveCount(bot, itemId) - before
    }
  }
  const have = liveCount(bot, itemId)
  if (got <= 0) {
    return `the craft of ${item} did not go through: the server put the materials back${retried ? ' twice' : ''}, and you have ${have} ${item}. Check your inventory and try craft again`
  }
  const used = usedNote(bot, startCounts, item)
  if (got < produced) {
    return `crafted ${got} ${item}, not ${produced}: the server undid the rest (you have ${have} ${item})${partsNote}${used}${tableNote}${placeNote(item)}`
  }
  return `crafted ${got} ${item}${over}${partsNote}${used}${tableNote}${placeNote(item)}`
}

// 261204 (quality pass 75): the craft result names what it used up. The
// result line is what the conversation transcript keeps of a craft ("game:
// you used craft: crafted 1 crafting_table, made 4 oak_planks for it
// first"), and nothing in it said the logs were gone: in work_session-02 of
// the 12-04 scorecard she said "six logs" four times while gathering, two
// crafts took three of them, and asked a minute later she said "still
// standing with six logs" with oak_log×3 in her snapshot. The clause sits
// before the first ';' so the transcript keeps it (sessionEvents clip). Net
// per item over the whole craft, parts included, so planks made from logs
// and then used read as the logs they came from.
function countsByName(bot) {
  const out = new Map()
  for (const it of liveInventoryItems(bot)) {
    if (!it?.name) continue
    out.set(it.name, (out.get(it.name) ?? 0) + (it.count ?? 0))
  }
  return out
}

function usedNote(bot, before, item) {
  if (!before) return ''
  const after = countsByName(bot)
  const parts = []
  for (const [name, n] of before) {
    if (name === item) continue
    const d = n - (after.get(name) ?? 0)
    if (d > 0) parts.push(`${d} ${name}`)
  }
  if (!parts.length) return ''
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0]
  return `, used up ${list}`
}
