// src/bot/adapter/minecraft/behaviors/blockPick.js
//
// Which block of a type a name lookup means: the one `find` answers, and
// (261129, quality pass 69) the one dig({block}) goes for.
//
// Until pass 69 the two disagreed. find scored its candidates (exposed beats
// buried, depth below her costs extra, blocks she just failed to reach are
// skipped), but a dig by name took the plain nearest block she had not failed
// to reach. In the 2026-11-29 scorecard (errands-03) find answered the surface
// coal 24m off, the dig by name went for a buried coal under her feet, the
// walk dug a hole after it, and she spent the rest of the errand 10 blocks
// down failing to hand the coal over. A player who says "that ore over there"
// means the one she can see, so both now use this pick.
//
// 261130 (quality pass 70): gather({name}) too. Its anchor was the plain
// nearest block, so in the 11-29 compare (errands-02-A) "gather coal_ore"
// went for a buried seed coal under her, dug down to y=56, and the give from
// there timed out. gather passes `skip` (blocks a round already swept),
// `penalty` (under water last) and a bigger `count`.

import { Vec3 } from 'vec3'
import { isPassable } from './climbOut.js'
import { isUnreachable, nearestUnreachable } from './unreachable.js'

// 261015 (pass 10): look at this many hits, nearest first.
export const PICK_CANDIDATES = 24
// 261017 (pass 12): when the best of those is buried or deep, also look for
// the nearest few exposed ones, no farther than this.
const PICK_EXPOSED = 8
const PICK_EXPOSED_MAX_M = 32
// A buried block (no open face) counts as this much farther than it is: the
// walk to it is a tunnel, and a tunnel down is a shaft she has to climb out of.
const BURIED_PENALTY_M = 12
// Each block more than DEPTH_FREE_M below her adds this much.
const DEPTH_FREE_M = 3
const DEPTH_PENALTY_PER_M = 1.5
// 261123 (pass 62): a candidate this close (each axis) to a block she could
// not reach counts this much farther.
export const NEAR_FAILED_M = 3
const NEAR_FAILED_PENALTY_M = 16

const FACES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
/** The block has at least one face open to air (or water, a plant...). */
export function isExposed(bot, p) {
  for (const [dx, dy, dz] of FACES) {
    try {
      const b = bot.blockAt(new Vec3(p.x + dx, p.y + dy, p.z + dz))
      if (b && isPassable(b)) return true
    } catch {}
  }
  return false
}

/**
 * Pick the block a name lookup means.
 *
 * @param {object} bot
 * @param {{ matching: any, maxDistance: number, point?: any, count?: number,
 *   skip?: (h: Vec3) => boolean, penalty?: (h: Vec3) => number }} q
 *   `matching` as mineflayer findBlocks takes it; `point` the origin (her
 *   position), undefined to let mineflayer use the bot's own. `count` how
 *   many nearest hits to score (default PICK_CANDIDATES). `skip` drops a hit
 *   as if it were not there (gather: already swept); `penalty` adds metres
 *   to a hit's score (gather: under water).
 * @returns {{ pos: Vec3, skipped: number, unreachable: Vec3[], near: {d:number}|null, dist: number }
 *   | { none: 'empty' }
 *   | { none: 'unreachable', skipped: number, unreachable: Vec3[] }}
 */
export function pickBlock(bot, { matching, maxDistance, point, count = PICK_CANDIDATES, skip, penalty }) {
  const found = bot.findBlocks({ matching, maxDistance, count, point }) ?? []
  const hits = skip ? found.filter((h) => !skip(h)) : found
  if (!hits.length) return { none: 'empty' }
  const fresh = []
  const unreachable = []
  for (const h of hits) (isUnreachable(bot, h) ? unreachable : fresh).push(h)
  const skipped = unreachable.length
  if (!fresh.length) return { none: 'unreachable', skipped, unreachable }
  const distOf = (h) => (point && typeof h.distanceTo === 'function' ? h.distanceTo(point) : 0)
  // Depth below her counts extra: the walk down is a shaft she has to
  // come back up. An "exposed" ore 17 blocks down is usually on a cave
  // wall the walk cannot reach without digging (pass 10 compare,
  // errands-02-B: coal at y54 beat the surface coal 3 blocks farther).
  const depthOf = (h) => (point ? Math.max(0, point.y - h.y - DEPTH_FREE_M) : 0)
  // 261123 (pass 62): a block a few steps from one she could not reach
  // counts as farther too (gather_craft-02: find skipped the noted iron
  // and answered the next ore of the same vein, 2 blocks over, under the
  // same river; the walk failed the same way).
  const nearFailed = (c) => nearestUnreachable(bot, c, NEAR_FAILED_M)
  const scoreOf = (c) => distOf(c) + (isExposed(bot, c) ? 0 : BURIED_PENALTY_M) + DEPTH_PENALTY_PER_M * depthOf(c) +
    (nearFailed(c) ? NEAR_FAILED_PENALTY_M : 0) + (penalty ? penalty(c) : 0)
  let h = fresh[0]
  let best = Infinity
  for (const c of fresh) {
    const score = scoreOf(c)
    if (score < best) { best = score; h = c }
  }
  // 261017 (pass 12): the nearest 24 can all be buried. In the 261016
  // errands eval a seed coal vein 16 blocks down filled the whole list,
  // so the exposed coal on the surface 3 blocks farther was never
  // scored, and she dug a shaft after the buried one (the eval arena has
  // ~135 coal nearer than its surface coal, so no fixed count is enough).
  // When the winner carries a penalty, ask for the nearest exposed ones
  // too (mineflayer applies a function useExtraInfo on top of
  // `matching`). Bounded: an exposed-only search reads every block of
  // every section in range until it has its count, so it is capped at
  // PICK_EXPOSED_MAX_M, and at the winner's score, since nothing farther
  // than that can beat it.
  if (point && best > distOf(h) + 0.5) {
    const reach = Math.min(maxDistance, PICK_EXPOSED_MAX_M, Math.ceil(best))
    let open = []
    try {
      open = bot.findBlocks({ matching, maxDistance: reach, count: PICK_EXPOSED, point, useExtraInfo: (b) => !!b?.position && isExposed(bot, b.position) }) ?? []
    } catch {}
    for (const c of open) {
      if ((skip && skip(c)) || isUnreachable(bot, c)) continue
      const score = scoreOf(c)
      if (score < best) { best = score; h = c }
    }
  }
  return { pos: h, skipped, unreachable, near: nearFailed(h), dist: distOf(h) }
}
