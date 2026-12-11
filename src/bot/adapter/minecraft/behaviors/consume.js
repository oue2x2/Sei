// src/behaviors/consume.js — eat the held food (D-22, Pitfall 3)
import { reason } from '../../../brain/errStrings.js'

export const DEFAULT_TIMEOUT_MS = 4000
// Eaten even on a full food bar (vanilla).
const ALWAYS_EDIBLE = new Set(['golden_apple', 'enchanted_golden_apple', 'chorus_fruit'])

export async function consumeItemAction(args, bot, config) {
  const signal = config?.signal
  if (signal?.aborted) return 'aborted'

  // Common case: food bar full means consume() will reject silently, so say
  // so. 261204 (pass 74 rework): checked before the equip, which used to put
  // the food in her hand in place of the sword mid-fight, and with what a
  // full bar means for her health (she ate on a full bar at 2 hp expecting
  // it to heal her).
  if (typeof bot.food === 'number' && bot.food >= 20 && !ALWAYS_EDIBLE.has(args?.item)) {
    return 'food bar full: you cannot eat until it drops, and while it stays full your health comes back by itself a little at a time'
  }

  if (args?.item) {
    const invItem = bot.inventory.items().find((i) => i.name === args.item)
    if (!invItem) return `no ${args.item} in inventory`
    try {
      await bot.equip(invItem, 'hand')
    } catch (err) {
      const r = reason(err)
      return r ? `cannot hold ${args.item} to eat: ${r}` : `cannot hold ${args.item} to eat`
    }
  }

  // Pitfall 3: clear control states so eat-while-moving doesn't silently fail.
  try { bot.clearControlStates() } catch {}

  const timeoutMs = args.timeout_ms ?? config?.consume_timeout_ms ?? DEFAULT_TIMEOUT_MS
  const heldName = bot.heldItem?.name ?? args?.item ?? 'food'

  const op = bot.consume()
    .then(() => `ate ${heldName}`)
    .catch((err) => {
      const r = reason(err)
      return r ? `cannot eat ${heldName}: ${r}` : `cannot eat ${heldName} (not edible?)`
    })

  const tmo = new Promise((r) => setTimeout(() => r(`timeout eating ${heldName}`), timeoutMs))

  const abrt = new Promise((r) => {
    if (!signal) return
    signal.addEventListener('abort', () => r('aborted'), { once: true })
  })

  return Promise.race([op, tmo, abrt])
}
