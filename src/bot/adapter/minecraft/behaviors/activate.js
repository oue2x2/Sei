// src/behaviors/activate.js — activate the held item (right-click) (D-22)
import { reason } from '../../../brain/errStrings.js'

export const DEFAULT_TIMEOUT_MS = 2000

export async function activateItemAction(args, bot, config) {
  const signal = config?.signal
  if (signal?.aborted) return 'aborted'

  const heldName = bot.heldItem?.name ?? 'nothing'
  if (heldName === 'nothing') return 'cannot activate: holding nothing'

  // 261212 (review): a rod in hand read as "I can fish". A cast is all a use
  // does; nothing watches the bobber or reels in, so no fish ever comes of it.
  if (heldName === 'fishing_rod') return 'cannot fish: using the rod only casts the line, and you have no way to notice a bite or reel in. Fishing is not something you can do yet. Tell the player so in your own words.'

  const timeoutMs = args?.timeout_ms ?? config?.activate_timeout_ms ?? DEFAULT_TIMEOUT_MS

  const op = Promise.resolve()
    .then(() => bot.activateItem())
    .then(() => `activated ${heldName}`)
    .catch((err) => {
      const r = reason(err)
      return r ? `cannot activate ${heldName}: ${r}` : `cannot activate ${heldName}`
    })

  const tmo = new Promise((r) => setTimeout(() => r(`timeout activating ${heldName}`), timeoutMs))

  const abrt = new Promise((r) => {
    if (!signal) return
    signal.addEventListener('abort', () => r('aborted'), { once: true })
  })

  return Promise.race([op, tmo, abrt])
}
