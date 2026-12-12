// src/behaviors/sleep.js — sleep in a bed (D-22, Pitfall 4)
import { resolveBlock, isStaleHandle } from '../observers/targeting.js'
import { reason } from '../../../brain/errStrings.js'
import { faceBlock } from './face.js'
import { goTo as realGoTo } from './pathfind.js'

export const DEFAULT_TIMEOUT_MS = 12000
// 261212 (MC sweep): the server lets a player use a bed from about 2 blocks
// away. sleep() never walked, so a bed 10 blocks off answered "cannot sleep:
// too far from bed" and the model had to goTo and call sleep again. It now
// walks up to the bed first, the way craft walks to a table.
const BED_REACH = 2
const BED_WALK_MS = 20_000

/** Whole-block distance (largest axis) from her feet to the bed. */
export function bedDistance(bot, pos) {
  const me = bot?.entity?.position
  if (!me || !pos) return Infinity
  return Math.max(Math.abs(Math.floor(me.x) - pos.x), Math.abs(Math.floor(me.y) - pos.y), Math.abs(Math.floor(me.z) - pos.z))
}

export async function sleepAction(args, bot, config, _deps) {
  const goTo = _deps?.goTo ?? realGoTo
  const signal = config?.signal
  if (signal?.aborted) return 'aborted'

  // 261212 (deep sweep): a bed used in the nether or the End EXPLODES (a
  // blast bigger than TNT, with fire). The time check below passes there at
  // night, so sleep() set the bed off next to the player.
  const dim = String(bot.game?.dimension ?? '')
  if (/nether|the_end/.test(dim)) {
    return `cannot sleep here: a bed explodes when it is used in ${/nether/.test(dim) ? 'the nether' : 'the End'}, and the blast can kill you both. Beds only work in the overworld, so do not use this one and tell the player if they are about to`
  }

  // Pitfall 4: refuse during day BEFORE calling bot.sleep. A thunderstorm
  // lets a player sleep at any hour (261212).
  if (bot.time?.isDay && !(bot.isRaining && bot.thunderState > 0)) return 'cannot sleep during day'

  const block = await resolveBlock(args, bot)
  if (!block) return isStaleHandle(args) ? 'stale bed handle' : 'no bed found'

  const isBed = (typeof bot.isBlockBed === 'function')
    ? bot.isBlockBed(block)
    : (typeof block.name === 'string' && block.name.endsWith('_bed'))
  if (!isBed) return `target is not a bed (${block.name ?? 'unknown'})`

  const timeoutMs = args.timeout_ms ?? config?.sleep_timeout_ms ?? DEFAULT_TIMEOUT_MS

  if (bedDistance(bot, block.position) > BED_REACH) {
    const p = block.position
    const walk = await goTo(bot, p.x, p.y, p.z, BED_REACH, BED_WALK_MS, signal)
    if (walk === 'aborted' || signal?.aborted) return 'aborted'
    if (bedDistance(bot, p) > BED_REACH + 1) return `cannot sleep: could not walk to the bed at ${p.x},${p.y},${p.z} (${walk})`
  }

  // Face the bed first — bot.sleep never looks, so the avatar used to climb
  // in while staring wherever it last walked (260708).
  await faceBlock(bot, block.position)
  if (signal?.aborted) return 'aborted'

  const op = bot.sleep(block)
    .then(() => 'sleeping')
    .catch((err) => {
      const r = reason(err)
      // Common mineflayer reasons: "monsterPresent", "tooFar", "obstructed"
      if (/monster/i.test(r)) return 'cannot sleep: monsters nearby'
      if (/far/i.test(r))     return 'cannot sleep: too far from bed'
      if (/obstruct/i.test(r))return 'cannot sleep: bed obstructed'
      return r ? `cannot sleep: ${r}` : 'cannot sleep'
    })

  const tmo = new Promise((r) => setTimeout(() => r('timeout sleeping'), timeoutMs))

  const abrt = new Promise((r) => {
    if (!signal) return
    signal.addEventListener('abort', () => r('aborted'), { once: true })
  })

  return Promise.race([op, tmo, abrt])
}
