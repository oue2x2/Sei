// src/bot/adapter/minecraft/behaviors/powderSnow.js: walk out of powder snow
// (261212, MC mechanics sweep).
//
// Standing in powder snow freezes a player without leather boots: the
// freeze meter fills in about 7 s and then it hurts every 2 s until she
// leaves (it can kill). On the sweep she stood in a 2-deep patch for 15 s
// and lost 3 hearts without moving: nothing in the body reacted, and the
// model is not asked every second. Like the drowning swim-up in survival.js
// this is a reflex: once a second, if her feet or head are in powder snow
// and she wears no leather boots, she walks to the nearest open cell with a
// floor (within 4 blocks). A pause, a reflex flee or a survival takeover
// owns the body first.

import { Vec3 } from 'vec3'
// pathfind.js loads on first use (it builds pathfinder goal classes at
// import, and survival.js, which starts this, is imported by light tests).
const realGoTo = (...a) => import('./pathfind.js').then((m) => m.goTo(...a))

export const SNOW_CHECK_MS = 1000
export const SNOW_ESCAPE_MS = 8000
const SNOW = 'powder_snow'
const HURTS = /lava|fire|magma|cactus|berry_bush|powder_snow|campfire/

/** Her feet or head are in powder snow. */
export function inPowderSnow(bot) {
  const p = bot?.entity?.position
  if (!p) return false
  for (const dy of [0, 1]) {
    try { if (bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y) + dy, Math.floor(p.z)))?.name === SNOW) return true } catch {}
  }
  return false
}

/** Leather boots let her stand on powder snow and stop the freeze. */
export function wearsLeatherBoots(bot) {
  try {
    const feet = bot.inventory?.slots?.[8] // armor slot: feet
    return feet?.name === 'leather_boots'
  } catch { return false }
}

/**
 * The nearest cell within 4 blocks where feet and head are open (no powder
 * snow, nothing that hurts) with a solid floor. Exported for tests.
 * @returns {{x:number,y:number,z:number}|null}
 */
export function snowExitCell(bot) {
  const p = bot?.entity?.position
  if (!p) return null
  const fx = Math.floor(p.x), fy = Math.floor(p.y), fz = Math.floor(p.z)
  const open = (b) => !!b && b.boundingBox === 'empty' && !HURTS.test(b.name) && !/water/.test(b.name)
  let best = null
  for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) for (const dy of [0, 1, -1, 2]) {
    if (!dx && !dz) continue
    try {
      const c = new Vec3(fx + dx, fy + dy, fz + dz)
      const floor = bot.blockAt(c.offset(0, -1, 0))
      if (!floor || floor.boundingBox !== 'block' || HURTS.test(floor.name)) continue
      if (!open(bot.blockAt(c)) || !open(bot.blockAt(c.offset(0, 1, 0)))) continue
      const d = dx * dx + dz * dz + dy * dy * 2
      if (!best || d < best.d) best = { x: c.x, y: c.y, z: c.z, d }
    } catch { /* unloaded */ }
  }
  return best ? { x: best.x, y: best.y, z: best.z } : null
}

/**
 * Start the reflex. Returns a dispose function.
 * @param {object} bot
 * @param {{ goTo?: Function, logger?: object, everyMs?: number }} [deps]
 */
export function startPowderSnowEscape(bot, { goTo = realGoTo, logger = null, everyMs = SNOW_CHECK_MS } = {}) {
  let running = null
  const tick = () => {
    if (running || bot._seiPaused || bot._seiReflexActive || bot._seiSurvivalActive || bot._seiCriticalRetreat) return
    if (!inPowderSnow(bot) || wearsLeatherBoots(bot)) return
    const c = snowExitCell(bot)
    if (!c) { try { logger?.info?.('[sei/survival] in powder snow, no way out found within 4 blocks') } catch {} return }
    const ctl = new AbortController()
    running = ctl
    Promise.resolve()
      .then(() => goTo(bot, c.x, c.y, c.z, 0, SNOW_ESCAPE_MS, ctl.signal, { canPlace: false }))
      .then((r) => { try { logger?.info?.(`[sei/survival] out of powder snow to ${c.x},${c.y},${c.z}: ${r}`) } catch {} })
      .catch(() => {})
      .finally(() => { if (running === ctl) running = null })
  }
  const iv = setInterval(() => { try { tick() } catch {} }, everyMs)
  iv.unref?.()
  return () => {
    clearInterval(iv)
    if (running) { try { running.abort() } catch {} }
    running = null
  }
}
