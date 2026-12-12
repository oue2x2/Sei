// src/bot/adapter/minecraft/behaviors/digTool.js
//
// 261025 (quality pass 27): the `dig` TOOL the model calls. digAction (dig.js)
// stays the raw single-block dig that gather and cuboid digs call after their
// own walk; this wrapper is what a model-issued dig adds on top of it.
//
// Free-play evidence from the 2026-10-23..25 eval runs:
//  - 33 of 105 dig({block}) calls came back "out of range" (median 6.8m). The
//    tool offers `{block}` as "the nearest of that type" with a 32m search, but
//    it never walked, so the model had to goTo and dig again. A goTo with
//    `range` measures the feet, so the second dig was often still out of range
//    ("out of range (5.1m)" right after goTo "reached"), and the judge marked
//    both calls broken. The dig now walks into reach first, the way gather
//    does (eyes to block, GoalDigReach).
//  - A successful dig said only "dug stone". She could not tell whether the
//    cobblestone reached her bag, so she followed digs with pickup() calls
//    that answered "no cobblestone on the ground; you already have 5". The
//    result now says what reached the inventory, or where the drop still lies.
import { Vec3 } from 'vec3'
import mcDataLib from 'minecraft-data'
import { digAction as realDigAction, digReachDistance, DIG_REACH, closeInForDig } from './dig.js'
import { goTo as realGoTo, dropWalkOpts, VERTICAL_HINT_RE } from './pathfind.js'
import { noteUnreachable, isUnreachableResult, unreachableDetail, knownUnreachableLine } from './unreachable.js'
import { whereFromYou } from '../observers/whereFromYou.js'
import { inventoryCounts, stepToDrop as realStepToDrop } from './pickup.js'
import { dropItemsFor, underWaterText } from './mineVein.js'
import { droppedItemName } from '../observers/entities.js'
import { resolveBlock, isStaleHandle } from '../observers/targeting.js'
import { resolveTerm } from '../loose-terms.js'
import { pickBlock } from './blockPick.js'
import { isWaterBlock } from './air.js'
import { noHarvestToolText, noRoomText } from './toolSelect.js'

// An out-of-range dig only says something about the block when she ended up
// within this distance of it (the rule registry.js and unreachable.js keep).
export const UNREACHABLE_NEAR_M = 8
// A dig out of range with the block within this horizontal distance means she
// stands under it: walking closer would not have helped.
const DIG_UNDER_H = 2
// pathfind's vertical hint, which the dig result can carry as well.
const VERTICAL_HINT = VERTICAL_HINT_RE
// After the dig: how long to wait for the drop to land in the bag, and how far
// to look for it on the ground when it did not.
const DROP_WAIT_MS = 1000
const DROP_POLL_MS = 100
const DROP_LOOK_M = 6
// 261207 (quality pass 77): a drop in water floats up and drifts with the
// current (12-07 scorecard gather_craft-01: the one stone dug under water
// never reached the bag and was not found 6m from the bed), so a dug cell
// that filled with water is searched wider.
const DROP_LOOK_WET_M = 12
const DROP_WALK_MS = 3000

function isItemEntity(e) {
  return !!e && (e.name === 'item' || e.name === 'item_stack' || e.displayName === 'Item')
}

/** Ids of the item entities lying around right now. */
function itemIdsNow(bot) {
  const ids = new Set()
  for (const e of Object.values(bot.entities ?? {})) if (isItemEntity(e)) ids.add(e.id)
  return ids
}

/**
 * Whether an out-of-range dig after `walk` means the block cannot be reached
 * from here, so find, gather and name digs should skip it for a while.
 * 261025 review: only when she ended up near it, and only when the walk said
 * so. A timed-out walk says nothing about the block, and a walk that ended
 * for its own reason (stuck in a hole, aborted) is about her, not the block.
 */
function shouldMarkUnreachable(bot, pos, walk) {
  const p = bot.entity?.position
  if (!p) return false
  if (digReachDistance(bot, pos) > UNREACHABLE_NEAR_M) return false
  if (walk == null) {
    // No walk ran: she stands under it, or it is more than 2 above her feet.
    const horiz = Math.hypot(pos.x + 0.5 - p.x, pos.z + 0.5 - p.z)
    return horiz <= DIG_UNDER_H || pos.y > Math.floor(p.y + 0.01) + 2
  }
  const w = String(walk)
  if (w === 'reached') return true
  return isUnreachableResult(w) && !w.startsWith('timeout')
}

function blockIdsFor(bot, name) {
  let mcData
  try { mcData = mcDataLib(bot.version) } catch { mcData = null }
  const exact = mcData?.blocksByName?.[name]?.id
  if (typeof exact === 'number') return [exact]
  // A loose term ("log", "iron") the way gather reads it.
  const ids = resolveTerm(name, (n) => !!mcData?.blocksByName?.[n]).map((n) => mcData?.blocksByName?.[n]?.id).filter((v) => typeof v === 'number')
  return ids
}

/**
 * The block a name asks for: the one find would answer (blockPick.js), so it
 * skips blocks she just failed to reach and prefers an open one over one
 * buried in rock. Returns { block } or { reason } when there is none to dig.
 *
 * 261129 (pass 69): this was the plain nearest block she had not failed to
 * reach. In the 11-29 scorecard errands-03 find answered the surface coal
 * 24m off, then dig({block:"coal_ore"}) went for a buried coal under her,
 * the walk dug down after it, and she was stuck 10 blocks below the player
 * for the rest of the errand.
 */
function findNamedBlock(bot, name, maxDistance) {
  const ids = blockIdsFor(bot, name)
  const origin = bot.entity?.position
  const point = origin && Number.isFinite(origin.x) ? origin : undefined
  const matching = ids.length ? ids : (b) => b?.name === name
  if (typeof bot.findBlocks !== 'function') {
    if (typeof bot.findBlock !== 'function') return { reason: `no ${name} within ${maxDistance}m` }
    const b = bot.findBlock({ matching, maxDistance })
    return b ? { block: b } : { reason: `no ${name} within ${maxDistance}m` }
  }
  let pick
  try { pick = pickBlock(bot, { matching, maxDistance, point }) } catch { pick = { none: 'empty' } }
  if (pick.none === 'empty') return { reason: nothingWithin(bot, name, ids, maxDistance, point) }
  if (pick.none === 'unreachable') {
    return { reason: `every ${name} nearby (${pick.skipped}) is one you could not reach in the last few minutes. Explore to find others, or build or dig your way to one` }
  }
  const p = pick.pos
  // 261207 (quality pass 77): every one in range is under water (blockPick.js
  // isWetBlock). In the 12-07 scorecard both gather_craft runs dug stone off a
  // lake bed by name, ran out of air, swam up and lost the drops. Said here
  // so the brain can look on dry land; an explicit x,y,z still digs it.
  if (pick.wet) return { reason: underWaterText(name, maxDistance, p) }
  const block = bot.blockAt?.(new Vec3(p.x, p.y, p.z))
  return block ? { block } : { reason: `no ${name} within ${maxDistance}m` }
}

// 261123 (pass 62): when nothing is within the asked distance, how far the
// nearest one is. In gather_craft-02 she asked for stone within 6m while
// swimming up: the stone her last snapshot put 4 blocks below her was 7
// below by the time the dig ran, and a bare "no stone within 6m" read as the
// tool being wrong about stone she could see.
const FARTHER_LOOK_M = 24
function nothingWithin(bot, name, ids, maxDistance, point) {
  const base = `no ${name} within ${maxDistance}m`
  if (!point || maxDistance >= FARTHER_LOOK_M || typeof bot.findBlocks !== 'function') return base
  try {
    const far = bot.findBlocks({ matching: ids.length ? ids : (b) => b?.name === name, maxDistance: FARTHER_LOOK_M, count: 1, point }) ?? []
    if (!far.length) return base
    const where = whereFromYou({ x: far[0].x + 0.5, y: far[0].y, z: far[0].z + 0.5 }, point)
    return where ? `${base} of where you are now; the nearest is ${where}` : base
  } catch { return base }
}

async function resolveTarget(args, bot) {
  if (typeof args.x === 'number' && typeof args.y === 'number' && typeof args.z === 'number') {
    const block = bot.blockAt?.(new Vec3(args.x, args.y, args.z))
    return block ? { block } : { reason: 'no target' }
  }
  if (typeof args.target === 'string' && args.target.startsWith('#')) {
    const block = await resolveBlock(args, bot)
    return block ? { block } : { reason: isStaleHandle(args) ? 'stale target' : 'no target' }
  }
  const name = (typeof args.block === 'string' && args.block) || (typeof args.target === 'string' && args.target) || ''
  if (!name) return { reason: 'no target' }
  return findNamedBlock(bot, name, args.maxDistance ?? 32)
}

/**
 * Our block's drops lying near `around`, nearest first. Items that were
 * already lying there before the dig (`before`, a set of entity ids) are not
 * ours, even when their name has not decoded.
 */
function dropsOnGround(bot, items, around, before, lookM = DROP_LOOK_M) {
  const out = []
  if (!around) return out
  for (const e of Object.values(bot.entities ?? {})) {
    if (!isItemEntity(e) || e.isValid === false || !e.position) continue
    if (before?.has(e.id)) continue
    const d = Math.hypot(e.position.x - around.x, e.position.y - around.y, e.position.z - around.z)
    if (d > lookM) continue
    const it = droppedItemName(e)
    // An item whose name has not decoded yet may be ours.
    if (it && !items.includes(it.name)) continue
    out.push({ e, d })
  }
  out.sort((a, b) => a.d - b.d)
  return out.map((x) => x.e)
}

function gainOf(before, bot, items) {
  const now = inventoryCounts(bot)
  if (!before || !now) return 0
  let n = 0
  for (const name of items) n += Math.max(0, (now.get(name) ?? 0) - (before.get(name) ?? 0))
  return n
}

function haveOf(bot, items) {
  const now = inventoryCounts(bot)
  let n = 0
  for (const name of items) n += now?.get(name) ?? 0
  return n
}

/**
 * The model-facing dig: walk into reach of a single block, dig it, and say
 * what reached the inventory. Cuboids pass straight through to digAction,
 * which walks per cell.
 *
 * @param {object} args  DigSchema args
 * @param {import('mineflayer').Bot} bot
 * @param {{ signal?: AbortSignal, pathfinder_timeout_ms?: number }} [config]
 * @param {{ goTo?: Function, digAction?: Function, sleep?: (ms:number)=>Promise<void>, stepToDrop?: Function }} [_deps]
 */
export async function digToolAction(args, bot, config, _deps) {
  const goTo = _deps?.goTo ?? realGoTo
  const digAction = _deps?.digAction ?? realDigAction
  const sleep = _deps?.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  const stepToDrop = _deps?.stepToDrop ?? realStepToDrop
  const signal = config?.signal
  if (signal?.aborted) return 'aborted'
  if (args?.to != null) return digAction(args, bot, config)

  const target = await resolveTarget(args ?? {}, bot)
  if (!target.block) return target.reason
  const block = target.block
  const pos = block.position
  const name = block.name
  if (name === 'air' || name === 'cave_air' || name === 'void_air') {
    return `no block at ${pos.x},${pos.y},${pos.z} (target was ${name})`
  }
  const items = dropItemsFor(bot, name)

  // 261212: a dig BY NAME is for getting the block; with nothing that can
  // harvest it, say so instead of breaking one for nothing. A dig at a spot
  // (coords or a #handle) still breaks it: that may be clearing a way.
  const byName = !(typeof args.x === 'number' && typeof args.y === 'number' && typeof args.z === 'number') &&
    !(typeof args.target === 'string' && args.target.startsWith('#'))
  if (byName) {
    const noTool = noHarvestToolText(bot, block)
    if (noTool) return `cannot dig ${name}: ${noTool}`
    const noRoom = noRoomText(bot, items)
    if (noRoom) return `cannot dig ${name}: ${noRoom}`
  }

  // 261123 (pass 62): out of reach and already failed to reach a moment ago:
  // the walk would fail the same way (gather_craft-02 A38 walked at the same
  // buried iron a fourth time, from 17 blocks off, and ended in the river).
  if (digReachDistance(bot, pos) > DIG_REACH) {
    const known = knownUnreachableLine(bot, pos, 'digging')
    if (known) return known
  }

  // Walk into reach first, measured the way the dig measures it.
  let walk = null
  // Never scaffold with what she came to dig.
  const keep = items.length ? { keepItems: items } : {}
  if (digReachDistance(bot, pos) > DIG_REACH) {
    const timeoutMs = config?.pathfinder_timeout_ms ?? 12000
    walk = await goTo(bot, pos.x, pos.y, pos.z, 3, timeoutMs, signal, { reach: DIG_REACH - 0.3, ...keep })
    if (walk === 'aborted' || signal?.aborted) return 'aborted'
  }

  const before = inventoryCounts(bot)
  const itemsBefore = itemIdsNow(bot)
  const dig = () => digAction({ x: pos.x, y: pos.y, z: pos.z }, bot, config)
  let r = await dig()
  if (typeof r === 'string' && (r.startsWith('busy ') || /^dig failed: digging aborted/i.test(r))) {
    // The walk's pathfinder can still be finishing a dig of its own, or cancel
    // ours as it stops. Give it a moment and try once more, as gather does.
    await sleep(400)
    if (signal?.aborted) return 'aborted'
    r = await dig()
  }
  if (r === 'aborted') return 'aborted'

  // 261107 (pass 45): the walk said "reached" but stopped a step or two short
  // of reach: one more short walk, then the dig again. Not after a walk that
  // failed (that says the block is out of the way, and the close-in would
  // only fail the same way).
  if (typeof r === 'string' && r.startsWith('out of range') && walk === 'reached') {
    const step = await closeInForDig(bot, pos, goTo, signal, keep)
    if (step === 'aborted' || signal?.aborted) return 'aborted'
    if (step != null) {
      walk = step
      r = await dig()
      if (r === 'aborted') return 'aborted'
    }
  }

  if (typeof r === 'string' && r.startsWith('out of range')) {
    // She ended up near it and still could not reach it: the next find,
    // gather or dig should pick another block.
    if (shouldMarkUnreachable(bot, pos, walk)) noteUnreachable(bot, pos, 'out of reach', Date.now(), unreachableDetail(walk != null && walk !== 'reached' ? walk : r))
    if (walk != null) {
      // Say the vertical hint once.
      const w = VERTICAL_HINT.test(r) ? String(walk).replace(VERTICAL_HINT, '') : walk
      r = `${r} (the walk toward it ended: ${w})`
    }
    return r
  }
  if (typeof r !== 'string' || !r.startsWith('dug ')) return r
  // No drop without the right tool: dig.js already says so.
  if (r.includes('(no drop') || !items.length || !before) return r

  const deadline = Date.now() + DROP_WAIT_MS
  let got = gainOf(before, bot, items)
  while (got === 0 && Date.now() < deadline && !signal?.aborted) {
    await sleep(DROP_POLL_MS)
    got = gainOf(before, bot, items)
  }
  if (signal?.aborted) return 'aborted'
  // Still not in the bag: one short walk onto the drop where it actually lies
  // (it can bounce or roll off the spot the dig walked to).
  let wetDig = false
  try {
    wetDig = isWaterBlock(bot.blockAt?.(pos)) ||
      isWaterBlock(bot.blockAt?.(new Vec3(pos.x, pos.y + 1, pos.z)))
  } catch {}
  const lookM = wetDig ? DROP_LOOK_WET_M : DROP_LOOK_M
  let lying = got === 0 ? dropsOnGround(bot, items, pos, itemsBefore, lookM) : []
  if (got === 0 && lying.length && !signal?.aborted) {
    const ep = lying[0].position
    await goTo(bot, Math.floor(ep.x), Math.floor(ep.y), Math.floor(ep.z), 1, DROP_WALK_MS, signal, dropWalkOpts(name))
    if (signal?.aborted) return 'aborted'
    // 261130 (pass 70): that walk ends anywhere within a block of it, which
    // can be just outside the pickup box (and a drop in a 1-high cell under
    // the ore above has no cell to stand in). The last step goes straight at it.
    if (gainOf(before, bot, items) === 0) await stepToDrop(bot, lying[0], signal)
    if (signal?.aborted) return 'aborted'
    const until = Date.now() + DROP_WAIT_MS / 2
    got = gainOf(before, bot, items)
    while (got === 0 && Date.now() < until && !signal?.aborted) {
      await sleep(DROP_POLL_MS)
      got = gainOf(before, bot, items)
    }
    if (signal?.aborted) return 'aborted'
    lying = got === 0 ? dropsOnGround(bot, items, pos, itemsBefore, lookM) : []
  }

  const base = r.replace(' (pickup walk did not reach)', '')
  const what = items.length === 1 ? items[0] : 'drop'
  if (got > 0) {
    const label = items.length === 1 ? items[0] : 'of its drops'
    return `${base}; ${got} ${label} reached your inventory (you have ${haveOf(bot, items)} now)`
  }
  if (lying.length) {
    const ep = lying[0].position
    return `${base}, but the ${what} it dropped is still on the ground at ${Math.floor(ep.x)},${Math.floor(ep.y)},${Math.floor(ep.z)}, not in your inventory (pickup collects it)`
  }
  if (r.includes('(pickup walk did not reach)')) {
    return `${base}, but the ${what} it dropped did not reach your inventory`
  }
  return base
}
