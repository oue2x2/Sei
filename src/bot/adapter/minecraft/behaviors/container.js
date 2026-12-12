// Chest/container session: open + deposit + withdraw.
//
// SESSION is module-scoped so the orchestrator can call closeContainerSession()
// on chain end / abort to enforce the "never overlap" invariant globally.
import mcDataLib from 'minecraft-data'
import { resolveBlock, isStaleHandle } from '../observers/targeting.js'
import { reason } from '../../../brain/errStrings.js'
import { wornArmor } from './armor.js'
import { goTo as realGoTo } from './pathfind.js'

export const OPEN_TIMEOUT_MS = 6000
export const TRANSFER_TIMEOUT_MS = 4000
const REACH = 4
// 261212 (MC sweep): a chest out of reach answered "target out of reach
// (6.8m, need ≤4)" and the deposit or withdraw that followed in the same
// turn failed with "no container open". It now walks there first, like
// sleep() does for a bed.
const OPEN_WALK_RANGE = 2
export const OPEN_WALK_MS = 20_000

const SESSION = { container: null, blockPos: null, name: null }

// 261212 (MC sweep, user report "she gets confused in her inventory"): an
// openContainer result said only "opened chest". The model never learned what
// was inside, so a pickaxe in the chest next to her stayed invisible and a
// withdraw of anything missing answered "chest empty" for a full chest. The
// open now lists the contents, and what she saw is kept for a while (by
// position) so a later "no pickaxe" answer can point at that chest.
const SEEN_MAX = 16
export const SEEN_CONTAINER_TTL_MS = 15 * 60_000

/** "stone_pickaxe×1, bread×3" (merged by name), or "empty". */
export function describeItems(items, max = 12) {
  const counts = new Map()
  for (const it of items ?? []) if (it?.name) counts.set(it.name, (counts.get(it.name) ?? 0) + (it.count ?? 1))
  if (!counts.size) return 'empty'
  const parts = [...counts].map(([n, c]) => `${n}×${c}`)
  return parts.length > max ? `${parts.slice(0, max).join(', ')} and ${parts.length - max} more kinds` : parts.join(', ')
}

function rememberContainer(bot, pos, name, items) {
  if (!bot || !pos) return
  const seen = bot._seiSeenContainers ?? (bot._seiSeenContainers = new Map())
  const key = `${pos.x},${pos.y},${pos.z}`
  seen.delete(key)
  seen.set(key, { name, pos: { x: pos.x, y: pos.y, z: pos.z }, at: Date.now(), items: (items ?? []).map((i) => ({ name: i.name, type: i.type, count: i.count })) })
  while (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value)
}

/** Containers she looked into recently, newest first. */
export function seenContainers(bot, now = Date.now()) {
  const seen = bot?._seiSeenContainers
  if (!seen) return []
  return [...seen.values()].filter((c) => now - c.at <= SEEN_CONTAINER_TTL_MS).reverse()
}

function sessionItems() {
  try { return SESSION.container?.containerItems?.() ?? [] } catch { return [] }
}

export async function closeContainerSession() {
  if (SESSION.container) {
    try { rememberContainer(SESSION.bot, SESSION.blockPos, SESSION.name, sessionItems()) } catch {}
    try { await SESSION.container.close() } catch {}
    SESSION.container = null
    SESSION.blockPos = null
    SESSION.name = null
    SESSION.bot = null
  }
}

// 261212 (review): mineflayer moves items in the OPEN WINDOW's copy of her
// inventory and only writes them back to bot.inventory when the window
// closes. With a container open, bot.inventory is the bag as it was before
// the open, so a count before and after a transfer always came out equal.
function bagItems(bot) {
  try {
    const w = SESSION.container
    if (w && typeof w.items === 'function') return w.items() ?? []
  } catch {}
  try { return bot.inventory.items() ?? [] } catch { return [] }
}

function countInBag(bot, name) {
  return bagItems(bot).filter((i) => i?.name === name).reduce((n, i) => n + (i.count ?? 0), 0)
}

// A deposit that stops part way (the chest filled up) leaves the rest of the
// stack on the cursor, in no slot at all. It is still hers: it goes back into
// her inventory when the window closes.
function onCursor(name) {
  try {
    const held = SESSION.container?.selectedItem
    return held?.name === name ? (held.count ?? 0) : 0
  } catch { return 0 }
}

// A transfer that stopped part way leaves a stack on the cursor. Put it back
// where it came from (her inventory after a deposit, the container after a
// withdraw) so the next call sees it in a slot. Only into a free slot:
// mineflayer throws a stack away when the range has no room for it.
const SETTLE_WAIT_MS = 1500
async function settleCursor(bot, where) {
  try {
    const w = SESSION.container
    if (!w?.selectedItem || typeof bot.putSelectedItemRange !== 'function') return
    const [start, end] = where === 'bag' ? [w.inventoryStart, w.inventoryEnd] : [0, w.inventoryStart]
    if (!Number.isFinite(start) || !Number.isFinite(end)) return
    if (typeof w.firstEmptySlotRange !== 'function' || w.firstEmptySlotRange(start, end) == null) return
    await Promise.race([
      bot.putSelectedItemRange(start, end, w, null),
      new Promise((r) => setTimeout(r, SETTLE_WAIT_MS)),
    ])
  } catch {}
}

function itemIdByName(bot, name) {
  try {
    const data = mcDataLib(bot.version)
    return data?.itemsByName?.[name]?.id ?? null
  } catch {
    return null
  }
}

// 261011: the open timeout used to be a bare setTimeout that was never
// cleared, so it closed the window OPEN_TIMEOUT_MS after every SUCCESSFUL
// open, and the next slot call found "no furnace open". The timer and the
// abort listener now apply only until the open settles.
function raceOpen(op, timeoutMs, signal, close) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => {
      if (done) return false
      done = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      resolve(v)
      return true
    }
    const timer = setTimeout(async () => {
      if (done) return
      done = true
      signal?.removeEventListener?.('abort', onAbort)
      try { await close() } catch {}
      resolve('timeout')
    }, timeoutMs)
    const onAbort = async () => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { await close() } catch {}
      resolve('aborted')
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    op.then((v) => {
      // A window that opens after the timeout or abort already answered is
      // closed again so it cannot leak into the next session.
      if (!finish(v)) close().catch(() => {})
    })
  })
}

function attachAbort(signal, onAbort) {
  return new Promise((r) => {
    if (!signal) return
    signal.addEventListener('abort', async () => {
      try { await onAbort() } catch {}
      r('aborted')
    }, { once: true })
  })
}

export async function openContainerAction(args, bot, config, _deps) {
  const goTo = _deps?.goTo ?? realGoTo
  const signal = config?.signal
  if (signal?.aborted) return 'aborted'

  // Pitfall 6: never overlap sessions.
  await closeContainerSession()

  const target = await resolveBlock(args, bot)
  if (!target) return isStaleHandle(args) ? 'stale target' : 'no target'

  let dist = bot.entity?.position?.distanceTo?.(target.position)
  if (typeof dist === 'number' && dist > REACH) {
    const p = target.position
    const walk = await goTo(bot, p.x, p.y, p.z, OPEN_WALK_RANGE, OPEN_WALK_MS, signal)
    if (walk === 'aborted' || signal?.aborted) return 'aborted'
    dist = bot.entity?.position?.distanceTo?.(target.position)
    if (typeof dist === 'number' && dist > REACH) {
      return `cannot open ${target.name ?? 'container'}: could not walk to it at ${p.x},${p.y},${p.z} (${walk}; ${dist.toFixed(1)}m away, need ≤${REACH})`
    }
  }

  const timeoutMs = args.timeout_ms ?? config?.openContainer_timeout_ms ?? OPEN_TIMEOUT_MS
  const targetName = target.name ?? 'container'

  // 261212 (deep sweep): a chest with a solid block on its lid does not open.
  // The server ignores the click, so the open ran into its 6 s timeout and
  // answered only "timeout".
  const lid = blockedLid(bot, target)
  if (lid) return `cannot open ${targetName}: the ${lid} on top of it keeps the lid shut. Break or move that block first, or use another chest`

  // 261212 (deep sweep): mineflayer resolves EVERY pending open on the next
  // window that opens. An open that timed out (a blocked chest) was still
  // pending, got the window of the next container she opened, saw that it
  // had answered already and closed it: "opened barrel: empty", then "no
  // container open" on the deposit in the same turn. Each open now has a
  // number, and only the newest one may touch the session.
  const gen = ++OPEN_GEN
  const op = bot.openContainer(target)
    .then((container) => {
      if (gen !== OPEN_GEN) return LATE
      SESSION.container = container
      SESSION.blockPos = target.position
      SESSION.name = targetName
      SESSION.bot = bot
      let items = []
      try { items = container.containerItems?.() ?? [] } catch { items = [] }
      rememberContainer(bot, target.position, targetName, items)
      let slots = null
      try { slots = Number.isFinite(container.inventoryStart) ? container.inventoryStart : null } catch { slots = null }
      const used = items.length
      return `opened ${targetName}: ${describeItems(items)}${slots && used ? ` (${used} of ${slots} slots used)` : ''}`
    })
    .catch((err) => {
      const r = reason(err)
      return r ? `cannot open ${targetName}: ${r}` : `cannot open ${targetName}`
    })

  // Late (after the timeout or abort answered): close it only while no newer
  // open has started; a newer one owns whatever window is open now.
  const closeIfMine = async () => { if (gen === OPEN_GEN) await closeContainerSession() }
  return raceOpen(op, timeoutMs, signal, closeIfMine)
}

let OPEN_GEN = 0
const LATE = 'late'

/** The solid block sitting on a chest's lid, or null. Barrels and shulker boxes open anyway. */
export function blockedLid(bot, target) {
  if (!/^(chest|trapped_chest|ender_chest|copper_chest|.*_copper_chest)$/.test(target?.name ?? '')) return null
  let up = null
  try { up = bot.blockAt?.(target.position.offset(0, 1, 0)) ?? null } catch { return null }
  if (!up || up.boundingBox !== 'block' || up.transparent) return null
  // Another chest, or anything that is not a full cube, does not hold a lid down.
  if (/chest|shulker|slab|stairs|sign|banner|carpet|glass|leaves|ice$/.test(up.name)) return null
  return up.name
}

export async function depositItemAction(args, bot, config) {
  const signal = config?.signal
  if (signal?.aborted) return 'aborted'
  if (!SESSION.container) return 'no container open'

  const { item } = args
  const count = args.count ?? 1
  let invItem = bagItems(bot).find((i) => i.name === item)
  if (!invItem && onCursor(item) > 0) {
    // What an earlier deposit could not fit is still on the cursor.
    await settleCursor(bot, 'bag')
    invItem = bagItems(bot).find((i) => i.name === item)
    if (!invItem) return `deposit ${item} failed: the ${onCursor(item)} ${item} that did not fit before are still in your hand over the open ${SESSION.name ?? 'container'}. Close it (they go back in your inventory) and open another chest`
  }
  if (!invItem) {
    // 261111: armor is put on automatically, so say where it is.
    if (wornArmor(bot).some((w) => w.item.name === item)) return `no ${item} to deposit: you are wearing it`
    return `no ${item} to deposit`
  }

  const itemId = invItem.type ?? itemIdByName(bot, item)
  if (itemId == null) return `no ${item} to deposit`

  // 261212 (deep sweep): the count is across every stack of it she carries
  // (it was capped at the size of the first stack found).
  const carried = countInBag(bot, item)
  const actualCount = Math.min(count, Math.max(carried, invItem.count))
  const timeoutMs = args.timeout_ms ?? config?.depositItem_timeout_ms ?? TRANSFER_TIMEOUT_MS

  const op = SESSION.container.deposit(itemId, null, actualCount)
    .then(() => { try { rememberContainer(bot, SESSION.blockPos, SESSION.name, sessionItems()) } catch {} return `deposited ${actualCount} ${item}` })
    .catch(async (err) => {
      const r = reason(err)
      const moved = carried - countInBag(bot, item) - onCursor(item)
      await settleCursor(bot, 'bag')
      if (moved > 0) { try { rememberContainer(bot, SESSION.blockPos, SESSION.name, sessionItems()) } catch {} return `deposited ${moved} of ${actualCount} ${item}, then the ${SESSION.name ?? 'container'} was full. You still carry the rest` }
      if (/destination full/i.test(String(err?.message ?? err))) return `deposit ${item} failed: the ${SESSION.name ?? 'container'} is full, nothing went in. Use another chest`
      return r ? `deposit ${item} failed: ${r}` : `deposit ${item} failed`
    })

  // Per plan: do NOT close session on transfer timeout — let chain-end cleanup handle it.
  const tmo = new Promise((r) => setTimeout(() => r('timeout'), timeoutMs))

  const abrt = attachAbort(signal, closeContainerSession)

  return Promise.race([op, tmo, abrt])
}

export async function withdrawItemAction(args, bot, config) {
  const signal = config?.signal
  if (signal?.aborted) return 'aborted'
  if (!SESSION.container) return 'no container open'

  const { item } = args
  const count = args.count ?? 1

  let chestItems = []
  try {
    chestItems = SESSION.container.containerItems().filter((i) => i.name === item)
  } catch {}
  if (chestItems.length === 0) {
    const all = sessionItems()
    const name = SESSION.name ?? 'container'
    return all.length ? `no ${item} in the ${name} (it holds ${describeItems(all)})` : `the ${name} is empty`
  }

  const itemId = chestItems[0].type ?? itemIdByName(bot, item)
  if (itemId == null) return 'chest empty'

  const timeoutMs = args.timeout_ms ?? config?.withdrawItem_timeout_ms ?? TRANSFER_TIMEOUT_MS

  // 261212 (deep sweep): asked for 10 with 5 in the chest, mineflayer moved
  // the 5 and then threw "Can't find bread in slots", so the 5 arrived under
  // a result that said the withdraw failed. Take what is there and say so.
  const there = chestItems.reduce((n, i) => n + (i.count ?? 0), 0)
  const take = Math.min(count, there)
  const shortNote = take < count ? ` (the ${SESSION.name ?? 'container'} only had ${there}, so that is all of it)` : ''
  const before = countInBag(bot, item)

  const op = SESSION.container.withdraw(itemId, null, take)
    .then(() => { try { rememberContainer(bot, SESSION.blockPos, SESSION.name, sessionItems()) } catch {} return `withdrew ${take} ${item}${shortNote}` })
    .catch(async (err) => {
      const msg = String(err?.message || err).toLowerCase()
      const gotSome = countInBag(bot, item) - before
      // What did not fit in her bag goes back in the container (left on the
      // cursor it would be thrown on the ground when the window closes).
      await settleCursor(bot, 'chest')
      if (msg.includes('no room')) return gotSome > 0 ? `withdrew ${gotSome} of ${take} ${item}, then your inventory was full` : `inventory full (could not withdraw ${item})`
      if (gotSome > 0) { try { rememberContainer(bot, SESSION.blockPos, SESSION.name, sessionItems()) } catch {} return `withdrew ${gotSome} of ${take} ${item} (the rest did not move: ${reason(err) || 'unknown'})` }
      const r = reason(err)
      return r ? `withdraw ${item} failed: ${r}` : `withdraw ${item} failed`
    })

  const tmo = new Promise((r) => setTimeout(() => r('timeout'), timeoutMs))

  const abrt = attachAbort(signal, closeContainerSession)

  return Promise.race([op, tmo, abrt])
}
