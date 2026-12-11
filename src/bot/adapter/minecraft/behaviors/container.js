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

  const op = bot.openContainer(target)
    .then((container) => {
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

  return raceOpen(op, timeoutMs, signal, closeContainerSession)
}

export async function depositItemAction(args, bot, config) {
  const signal = config?.signal
  if (signal?.aborted) return 'aborted'
  if (!SESSION.container) return 'no container open'

  const { item } = args
  const count = args.count ?? 1
  const invItem = bot.inventory.items().find((i) => i.name === item)
  if (!invItem) {
    // 261111: armor is put on automatically, so say where it is.
    if (wornArmor(bot).some((w) => w.item.name === item)) return `no ${item} to deposit: you are wearing it`
    return `no ${item} to deposit`
  }

  const itemId = invItem.type ?? itemIdByName(bot, item)
  if (itemId == null) return `no ${item} to deposit`

  const actualCount = Math.min(count, invItem.count)
  const timeoutMs = args.timeout_ms ?? config?.depositItem_timeout_ms ?? TRANSFER_TIMEOUT_MS

  const op = SESSION.container.deposit(itemId, null, actualCount)
    .then(() => { try { rememberContainer(bot, SESSION.blockPos, SESSION.name, sessionItems()) } catch {} return `deposited ${actualCount} ${item}` })
    .catch((err) => {
      const r = reason(err)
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

  const op = SESSION.container.withdraw(itemId, null, count)
    .then(() => { try { rememberContainer(bot, SESSION.blockPos, SESSION.name, sessionItems()) } catch {} return `withdrew ${count} ${item}` })
    .catch((err) => {
      const msg = String(err?.message || err).toLowerCase()
      if (msg.includes('no room')) return `inventory full (could not withdraw ${item})`
      const r = reason(err)
      return r ? `withdraw ${item} failed: ${r}` : `withdraw ${item} failed`
    })

  const tmo = new Promise((r) => setTimeout(() => r('timeout'), timeoutMs))

  const abrt = attachAbort(signal, closeContainerSession)

  return Promise.race([op, tmo, abrt])
}
