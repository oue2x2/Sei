// src/bot/adapter/minecraft/behaviors/ladderDescent.js
//
// 261212: coming DOWN a ladder she sometimes hung at the top, bobbing up and
// down until the walk gave up as "stuck" (about one descent in three).
//
// The pathfinder holds "forward" toward the next node on every tick. On a
// ladder the next node is straight below, so the horizontal direction to it
// is noise around zero: whenever that noise points at the wall the ladder
// hangs on, forward pushes her into it, and pushing into a ladder climbs.
// She went up as fast as she slid down.
//
// While her route goes down the ladder she is on and she is lined up with it,
// forward is let go, and she slides down. Climbing up and stepping off at the
// bottom are left to the pathfinder.
import { Vec3 } from 'vec3'

const CLIMBABLE = /^(ladder|vine|twisting_vines(_plant)?|weeping_vines(_plant)?|cave_vines(_plant)?)$/
// How far below her a route node in this column must be, and how near the
// middle of the cell she must be, for the slide to take over.
export const BELOW_MIN = 0.9
export const CENTER_MAX = 0.35

/**
 * True when the recorded route runs DOWN the column she is in and still has a
 * node below her. (The recorded route keeps the nodes she has passed, so a
 * climb up also has nodes below her: the order they come in tells the two
 * apart.)
 */
export function routeGoesDownHere(path, pos) {
  if (!Array.isArray(path) || !pos) return false
  const cx = Math.floor(pos.x), cz = Math.floor(pos.z)
  const ys = []
  for (const n of path) {
    if (!n || Math.floor(n.x) !== cx || Math.floor(n.z) !== cz) { if (ys.length) break; continue }
    ys.push(n.y)
  }
  // One node in the column: a drop into it from above counts when she is over it.
  if (!ys.length) return false
  if (ys.length > 1 && ys[ys.length - 1] >= ys[0]) return false
  return ys[ys.length - 1] < pos.y - BELOW_MIN
}

/** Returns a dispose function. */
export function installLadderDescent(bot) {
  if (!bot || bot._seiLadderDescent) return () => {}
  bot._seiLadderDescent = true
  let path = []
  const onPath = (r) => { path = Array.isArray(r?.path) ? r.path.map((n) => ({ x: n.x, y: n.y, z: n.z })) : [] }
  const tick = () => {
    try {
      if (bot.pathfinder?.isMoving?.() !== true || !path.length) return
      const p = bot.entity?.position
      if (!p) return
      const feet = bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)))
      if (!feet || !CLIMBABLE.test(feet.name)) return
      if (Math.abs(p.x - (Math.floor(p.x) + 0.5)) > CENTER_MAX || Math.abs(p.z - (Math.floor(p.z) + 0.5)) > CENTER_MAX) return
      if (!routeGoesDownHere(path, p)) return
      bot.setControlState('forward', false)
      bot.setControlState('sprint', false)
      bot.setControlState('jump', false)
    } catch {}
  }
  bot.on('path_update', onPath)
  bot.on('physicsTick', tick)
  return () => {
    try { bot.off?.('path_update', onPath) } catch {}
    try { bot.off?.('physicsTick', tick) } catch {}
    bot._seiLadderDescent = false
    path = []
  }
}
