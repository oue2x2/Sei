// src/bot/adapter/minecraft/behaviors/doors.js
//
// 261212 (deep sweep): walking through doors and fence gates.
//
// mineflayer-pathfinder decides whether a cell can be walked through from the
// block TYPE's collision box, and every door and fence gate has one, open or
// not. Its own door support is off (canOpenDoors) and only knows fence gates.
// So for her every doorway was a wall: following the player into a house she
// stopped on the doorstep with the door standing open, goTo to a spot inside
// came back cant_reach, and a pen with an open gate could not be entered.
//
// passDoors() teaches a Movements about them:
//  - an OPEN wooden door or fence gate is a cell she can walk through;
//  - a CLOSED one is opened on the way (the pathfinder's "use this block"
//    step), never broken (doors are on the never-break list);
//  - iron doors stay walls: they only move with redstone.
// installDoorManners() closes what a walk of hers opened once she is through,
// so mobs do not follow her into the house and animals stay in the pen. A
// door the player opened is left as it is.

import { Vec3 } from 'vec3'

const DOOR = /_door$/
const GATE = /_fence_gate$/
const isHandDoor = (name) => typeof name === 'string' && DOOR.test(name) && !/^iron_/.test(name)
const isGate = (name) => typeof name === 'string' && GATE.test(name)
/** A door or gate she can open by hand. */
export const isPassableDoor = (name) => isHandDoor(name) || isGate(name)

function props(block) {
  try { return block?.getProperties?.() ?? null } catch { return null }
}
const truthy = (v) => v === true || v === 'true'

/** True when the door / gate block is open. */
export function isOpen(block) {
  return truthy(props(block)?.open)
}

/**
 * Let a Movements walk through open doors and gates and open closed ones.
 * Returns the same Movements.
 */
export function passDoors(bot, m) {
  if (!m || typeof m.getBlock !== 'function' || m._seiDoors) return m
  m._seiDoors = true
  m.canOpenDoors = true
  const blocks = bot?.registry?.blocksArray
  if (Array.isArray(blocks) && m.openable?.add) {
    for (const b of blocks) if (isPassableDoor(b?.name)) m.openable.add(b.id)
  }
  const base = m.getBlock.bind(m)
  m.getBlock = (pos, dx, dy, dz) => {
    const b = base(pos, dx, dy, dz)
    const name = b?.name
    if (!isPassableDoor(name)) return b
    const p = props(b)
    const open = truthy(p?.open)
    const upper = p?.half === 'upper'
    if (open || upper) {
      // Open: walk through. The upper half of a closed door is the head
      // cell of the step that opens the lower half first.
      b.safe = true
      b.physical = false
      b.openable = false
    } else {
      b.safe = false
      b.openable = true
    }
    return b
  }
  return m
}

/**
 * The pathfinder turns each path node into "the top of the block in that
 * cell". For a door cell that is the top of the door panel: one block up and
 * off to the side of the doorway, a point she can never stand on, so the walk
 * stopped on the doorstep as "stuck". Put those nodes back on the floor in
 * the middle of the doorway. Mutates and returns the path.
 */
export function fixDoorNodes(bot, path) {
  if (!Array.isArray(path)) return path
  for (const node of path) {
    if (!node || !Number.isInteger(node.y) || Number.isInteger(node.x)) continue
    const cx = Math.floor(node.x), cy = node.y - 1, cz = Math.floor(node.z)
    let b = null
    try { b = bot.blockAt(new Vec3(cx, cy, cz)) } catch { b = null }
    if (!b || !isHandDoor(b.name) || props(b)?.half === 'upper') continue
    node.x = cx + 0.5
    node.y = cy
    node.z = cz + 0.5
  }
  return path
}

// How far past a door she must be before closing it, and when to give up.
export const CLOSE_MIN_DIST = 1.6
export const CLOSE_MAX_DIST = 4.5
export const CLOSE_GIVE_UP_MS = 15_000
const CHECK_EVERY_TICKS = 5
// Standing still in a doorway this long: step on through (up to this long).
export const DOORWAY_REST_MS = 600
export const DOORWAY_STEP_MS = 1500

/** Anyone (but her) standing in or right at the doorway. */
function someoneInDoorway(bot, pos) {
  const cx = pos.x + 0.5, cz = pos.z + 0.5
  for (const e of Object.values(bot.entities ?? {})) {
    if (!e?.position || e === bot.entity) continue
    if (e.type === 'object' || e.name === 'item') continue
    if (Math.abs(e.position.y - pos.y) > 2) continue
    if (Math.hypot(e.position.x - cx, e.position.z - cz) < 1.3) return true
  }
  return false
}

/**
 * Remember the doors a walk opens and close them behind her. Wraps
 * bot.activateBlock (the pathfinder calls it for its "use" step); a door the
 * model opens with the activateBlock tool while standing still is not
 * tracked, that one is the model's call. Returns a dispose function.
 */
export function installDoorManners(bot) {
  if (!bot || bot._seiDoorManners) return () => {}
  bot._seiDoorManners = true
  const opened = new Map() // "x,y,z" -> { pos, at }
  const realActivate = bot.activateBlock.bind(bot)
  let closing = false

  bot.activateBlock = async (block, ...rest) => {
    let track = false
    try {
      track = !closing && isPassableDoor(block?.name) && !isOpen(block) && bot.pathfinder?.isMoving?.() === true
    } catch { track = false }
    const r = await realActivate(block, ...rest)
    if (track && block?.position) {
      const p = block.position
      opened.set(`${p.x},${p.y},${p.z}`, { pos: new Vec3(p.x, p.y, p.z), at: Date.now() })
    }
    return r
  }

  // A walk that ends in a doorway (follow stops a few blocks short of the
  // player, and that can be the door cell) leaves her holding the door open
  // and standing in everyone's way. After a moment there she takes one more
  // step through.
  let restingSince = 0
  let stepping = false
  const stepOutOfDoorway = () => {
    const me = bot.entity?.position
    if (!me || stepping) return
    const cell = new Vec3(Math.floor(me.x), Math.floor(me.y), Math.floor(me.z))
    const here = (() => { try { return bot.blockAt(cell) } catch { return null } })()
    const still = bot.pathfinder?.isMoving?.() !== true && !bot.targetDigBlock
    if (!here || !isPassableDoor(here.name) || !still) { restingSince = 0; return }
    if (!restingSince) { restingSince = Date.now(); return }
    if (Date.now() - restingSince < DOORWAY_REST_MS) return
    restingSince = 0
    // The way she is facing, on the nearest axis; that cell must be open.
    const yaw = bot.entity.yaw ?? 0
    const fx = -Math.sin(yaw), fz = -Math.cos(yaw)
    const dir = Math.abs(fx) >= Math.abs(fz) ? [Math.sign(fx), 0] : [0, Math.sign(fz)]
    const open = (dy) => { try { return bot.blockAt(cell.offset(dir[0], dy, dir[1]))?.boundingBox === 'empty' } catch { return false } }
    const floor = (() => { try { return bot.blockAt(cell.offset(dir[0], -1, dir[1]))?.boundingBox === 'block' } catch { return false } })()
    if (!open(0) || !open(1) || !floor) return
    stepping = true
    const tx = cell.x + dir[0] + 0.5, tz = cell.z + dir[1] + 0.5
    const end = Date.now() + DOORWAY_STEP_MS
    const walk = () => {
      const p = bot.entity?.position
      const done = !p || Date.now() > end || bot.pathfinder?.isMoving?.() === true || Math.hypot(p.x - tx, p.z - tz) < 0.3
      if (done) {
        try { bot.setControlState('forward', false) } catch {}
        bot.off?.('physicsTick', walk)
        stepping = false
        return
      }
      try {
        bot.look(Math.atan2(-(tx - p.x), -(tz - p.z)), 0, true)
        bot.setControlState('forward', true)
      } catch {}
    }
    bot.on('physicsTick', walk)
  }

  let n = 0
  const tick = () => {
    if (++n % CHECK_EVERY_TICKS) return
    try { stepOutOfDoorway() } catch {}
    if (!opened.size || closing) return
    const me = bot.entity?.position
    if (!me) return
    for (const [key, rec] of opened) {
      const live = (() => { try { return bot.blockAt(rec.pos) } catch { return null } })()
      if (!live || !isPassableDoor(live.name) || !isOpen(live)) { opened.delete(key); continue }
      if (Date.now() - rec.at > CLOSE_GIVE_UP_MS) { opened.delete(key); continue }
      const d = Math.hypot(me.x - (rec.pos.x + 0.5), me.z - (rec.pos.z + 0.5))
      if (d < CLOSE_MIN_DIST) continue
      if (d > CLOSE_MAX_DIST) { opened.delete(key); continue }
      if (someoneInDoorway(bot, rec.pos)) continue
      opened.delete(key)
      closing = true
      Promise.resolve()
        .then(() => realActivate(live))
        .catch(() => {})
        .finally(() => { closing = false })
      return
    }
  }
  const onPath = (r) => { try { fixDoorNodes(bot, r?.path) } catch {} }
  bot.on('physicsTick', tick)
  bot.on('path_update', onPath)
  return () => {
    try { bot.off?.('physicsTick', tick) } catch {}
    try { bot.off?.('path_update', onPath) } catch {}
    bot.activateBlock = realActivate
    bot._seiDoorManners = false
    opened.clear()
  }
}
