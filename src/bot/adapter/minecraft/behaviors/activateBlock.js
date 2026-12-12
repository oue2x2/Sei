// src/behaviors/activateBlock.js — activate a world block: door / gate /
// trapdoor / button / lever (MCRAFT-05, D-09).
//
// Clones activate.js's handler shell (signal guard → timeout race → reason()
// formatting) but swaps the core call to bot.activateBlock(target). This uses
// the block-interact packet, NOT use_item, so it is unaffected by mineflayer
// #3742 (the broken bot.activateItem on MC 1.21+). The target is resolved via
// resolveBlock + a reach check, mirroring container.js.
import { resolveBlock, isStaleHandle } from '../observers/targeting.js'
import { reason } from '../../../brain/errStrings.js'

export const DEFAULT_TIMEOUT_MS = 2000
const REACH = 4
// How long the block gets to show its new state after the use packet.
const SETTLE_MS = 700

/** The open / powered state of the block at pos, null when it has neither. */
export function blockState(bot, pos) {
  let props = null
  try { props = bot.blockAt(pos)?.getProperties?.() ?? null } catch { props = null }
  if (!props) return null
  const flag = (v) => (v === true || v === 'true' ? true : v === false || v === 'false' ? false : null)
  const open = flag(props.open)
  const powered = flag(props.powered)
  if (open == null && powered == null) return null
  return { open, powered }
}

/** Wait (up to SETTLE_MS) for the state to differ from `before`, and return it. */
async function settledState(bot, pos, before, signal) {
  const end = Date.now() + SETTLE_MS
  let now = blockState(bot, pos)
  while (Date.now() < end && !signal?.aborted && sameState(before, now)) {
    await new Promise((r) => setTimeout(r, 50))
    now = blockState(bot, pos)
  }
  return now
}

const sameState = (a, b) => (a?.open ?? null) === (b?.open ?? null) && (a?.powered ?? null) === (b?.powered ?? null)

/**
 * 261212 (deep sweep): what the use did, read from the block afterwards.
 * Every use came back as "opened <block>": closing an open door, flipping a
 * lever and pressing a button all read as an opening, so the model believed a
 * door it had just shut was open. Exported for tests.
 */
export function describeUse(name, before, after) {
  if (after?.open != null && before?.open != null) {
    if (after.open === before.open) {
      return `used ${name}, but it did not move: it is still ${after.open ? 'open' : 'closed'} (something may be holding it, or this world does not let you use it)`
    }
    return after.open ? `opened ${name}` : `closed ${name} (it was open)`
  }
  if (after?.powered != null && before?.powered != null) {
    if (/_button$/.test(name)) return after.powered || before.powered ? `pressed ${name}` : `pressed ${name}, but it did not click (this world may not let you use it)`
    if (after.powered === before.powered) return `used ${name}, but it did not switch: it is still ${after.powered ? 'on' : 'off'}`
    return `switched ${name} ${after.powered ? 'on' : 'off'}`
  }
  // No state to read (an older block model, or not a door / switch at all).
  return `used ${name}`
}

export async function activateBlockAction(args, bot, config) {
  const signal = config?.signal
  if (signal?.aborted) return 'aborted'

  const target = await resolveBlock(args, bot)
  if (!target) return isStaleHandle(args) ? 'stale target' : 'no target'

  const dist = bot.entity?.position?.distanceTo?.(target.position)
  if (typeof dist === 'number' && dist > REACH) {
    return `target out of reach (${dist.toFixed(1)}m, need ≤${REACH})`
  }

  const targetName = target.name ?? 'block'
  const timeoutMs = args?.timeout_ms ?? config?.activateBlock_timeout_ms ?? DEFAULT_TIMEOUT_MS

  // 261212 (deep sweep): iron doors and iron trapdoors do not move by hand.
  // The use packet is accepted and nothing happens, which used to come back
  // as "opened iron_door".
  if (/^iron_(door|trapdoor)$/.test(targetName)) {
    return `cannot open ${targetName} by hand: iron ones only move with redstone (a button, lever or pressure plate next to it). Look for one, or ask the player to let you through`
  }

  const before = blockState(bot, target.position)
  const op = Promise.resolve()
    .then(() => bot.activateBlock(target))
    .then(() => settledState(bot, target.position, before, signal))
    .then((after) => describeUse(targetName, before, after))
    .catch((err) => {
      const r = reason(err)
      return r ? `cannot open ${targetName}: ${r}` : `cannot open ${targetName}`
    })

  const tmo = new Promise((r) => setTimeout(() => r(`timeout opening ${targetName}`), timeoutMs))

  const abrt = new Promise((r) => {
    if (!signal) return
    signal.addEventListener('abort', () => r('aborted'), { once: true })
  })

  return Promise.race([op, tmo, abrt])
}
