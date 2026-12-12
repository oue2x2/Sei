// src/bot/adapter/minecraft/behaviors/doors.js
//
// 261212 (deep sweep): walking through doors and fence gates.
//
// mineflayer-pathfinder decides whether a cell can be walked through from the
// block TYPE's collision box, and every door and fence gate has one, open or
// not. So for her every doorway was a wall: following the player into a house
// she stopped on the doorstep with the door standing open, goTo to a spot
// inside came back cant_reach, and a pen with an open gate could not be
// entered.
//
// The pathfinder's own door support (canOpenDoors) stays OFF. Its "use the
// door" step leaves its placing state set with nothing left to place, and
// the next tick then reads a field of undefined whenever she carries a block
// it could scaffold with (dirt, cobblestone: almost always). That is an
// uncaught error in the physics tick.
//
// Instead:
//  - passDoors() tells a Movements that a wooden door or fence gate is a cell
//    she can walk through, open or closed. Iron doors stay walls (they only
//    move with redstone), and so does a door that would not open for her (a
//    land claim) for a minute.
//  - installDoorManners() opens a closed door that the route in hand goes
//    through as she gets to it, closes it once she is through, and steps her
//    out of a doorway a walk ended in. A door the player opened is left as it
//    is, and so is one the model opened with activateBlock.
//  - Doors are never broken (they are on the walks' never-break list).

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

const keyOf = (p) => `${p.x},${p.y},${p.z}`

/** Block ids of hand doors and gates for this bot's version (cached). */
function doorIds(bot) {
  if (bot._seiDoorIds) return bot._seiDoorIds
  const ids = new Set()
  for (const b of bot?.registry?.blocksArray ?? []) if (isPassableDoor(b?.name)) ids.add(b.id)
  if (bot && ids.size) bot._seiDoorIds = ids
  return ids
}

/** A door that would not open for her, still inside its time out. */
function refused(bot, pos) {
  const until = bot?._seiDoorsRefused?.get(keyOf(pos))
  return until != null && until > Date.now()
}

/**
 * Let a Movements walk through wooden doors and fence gates. Returns the same
 * Movements.
 *
 * Only the cells a body really passes are opened up: the lower half at feet
 * height and the upper half at head height. A door's upper half as the feet
 * cell of a step one block higher stays what it is, so no route is planned
 * through the top of a door.
 */
export function passDoors(bot, m) {
  if (!m || typeof m.getBlock !== 'function' || m._seiDoors) return m
  m._seiDoors = true
  const ids = doorIds(bot)
  // A doorway costs a few extra steps, so a walk goes round a house rather
  // than in one door and out the other, and still takes the door when that is
  // the way in. (Counted once per doorway: the lower half or the gate.)
  if (Array.isArray(m.exclusionAreasStep)) {
    m.exclusionAreasStep.push((block) => {
      try {
        if (!block || !ids.has(block.type)) return 0
        return props(block)?.half === 'upper' ? 0 : DOOR_STEP_COST
      } catch { return 0 }
    })
  }
  const base = m.getBlock.bind(m)
  m.getBlock = (pos, dx, dy, dz) => {
    const b = base(pos, dx, dy, dz)
    if (!b || !ids.has(b.type)) return b
    const p = props(b)
    const gate = isGate(b.name)
    const upper = p?.half === 'upper'
    // A gate at head height (gates stacked two high) is only a way through
    // while it stands open: the opener works the one at her feet.
    const fits = gate ? (dy === 0 || (dy === 1 && isOpen(b))) : (upper ? dy === 1 : dy === 0)
    if (!fits) return b
    // The lower half carries the refusal for both halves.
    const low = b.position ? (upper ? b.position.offset(0, -1, 0) : b.position) : null
    if (low && refused(bot, low)) return b
    b.safe = true
    b.physical = false
    b.openable = false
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
    if (!node || !Number.isFinite(node.y) || !Number.isFinite(node.x)) continue
    // A door panel tops out one block up (y + 1), a shut gate at y + 1.5.
    const cx = Math.floor(node.x), cz = Math.floor(node.z)
    for (const cy of [Math.floor(node.y), Math.floor(node.y) - 1]) {
      let b = null
      try { b = bot.blockAt(new Vec3(cx, cy, cz)) } catch { b = null }
      if (!b || !isPassableDoor(b.name) || props(b)?.half === 'upper') continue
      node.x = cx + 0.5
      node.y = cy
      node.z = cz + 0.5
      break
    }
  }
  return path
}

// How far past a door she must be before closing it, and when to give up.
export const CLOSE_MIN_DIST = 1.6
export const CLOSE_MAX_DIST = 4.5
export const CLOSE_GIVE_UP_MS = 15_000
const CHECK_EVERY_TICKS = 3
// Opening: how near she must be, how long the server gets to answer a use
// before another one (a second use too soon shuts the door again), how many
// unanswered uses make a door "will not open", and for how long.
export const OPEN_DIST = 2.2
// Extra path cost of a doorway. The pathfinder counts it twice on a plain
// step forward, so a doorway weighs about six blocks of walking.
export const DOOR_STEP_COST = 3
export const OPEN_RETRY_MS = 1200
const USE_WAIT_MS = 800
export const OPEN_MAX_TRIES = 3
export const REFUSED_MS = 60_000
// Standing still in a doorway this long: step on through (up to this long).
export const DOORWAY_REST_MS = 600
export const DOORWAY_STEP_MS = 1500
// Someone this close to the doorway keeps the door open: a player walking in
// behind her is a couple of blocks back.
export const DOORWAY_CLEAR_DIST = 2.2

/** Anyone (but her) standing in or coming up to the doorway. */
function someoneInDoorway(bot, pos) {
  const cx = pos.x + 0.5, cz = pos.z + 0.5
  for (const e of Object.values(bot.entities ?? {})) {
    if (!e?.position || e === bot.entity) continue
    if (e.type === 'object' || e.name === 'item') continue
    if (Math.abs(e.position.y - pos.y) > 2) continue
    const near = e.type === 'player' ? DOORWAY_CLEAR_DIST : 1.3
    if (Math.hypot(e.position.x - cx, e.position.z - cz) < near) return true
  }
  return false
}

/**
 * Open the doors her route goes through, close them behind her, and keep her
 * from resting in a doorway. Returns a dispose function.
 */
export function installDoorManners(bot) {
  if (!bot || bot._seiDoorManners) return () => {}
  bot._seiDoorManners = true
  if (!(bot._seiDoorsRefused instanceof Map)) bot._seiDoorsRefused = new Map()
  const opened = new Map() // "x,y,z" -> { pos, at }: doors SHE opened
  const tries = new Map() // "x,y,z" -> { n, at }: uses not answered yet
  let planned = [] // door cells (lower half / gate) on the route in hand
  let lastGoal = null
  let busy = false // one use at a time
  let goalDynamic = false // how the goal in hand was set (setGoal's second argument)
  const onGoal = (_goal, dynamic) => { goalDynamic = dynamic === true }

  const live = (pos) => { try { return bot.blockAt(pos) } catch { return null } }
  // A use turns her head to the door first. The walk turns it back every
  // tick, and a turn that never settles would leave the use (and with it
  // every later open and close) waiting for good: face it at once, and never
  // wait on one use longer than USE_WAIT_MS.
  const use = (block) => {
    busy = true
    let done = false
    const finish = () => { if (!done) { done = true; busy = false } }
    const timer = setTimeout(finish, USE_WAIT_MS)
    return Promise.resolve()
      .then(() => bot.lookAt?.(block.position.offset(0.5, 0.5, 0.5), true))
      .catch(() => {})
      .then(() => bot.activateBlock(block))
      .catch(() => {})
      .finally(() => { clearTimeout(timer); finish() })
  }

  const onPath = (r) => {
    try {
      fixDoorNodes(bot, r?.path)
      lastGoal = bot.pathfinder?.goal ?? lastGoal
      const cells = []
      const seen = new Set()
      for (const node of r?.path ?? []) {
        const pos = new Vec3(Math.floor(node.x), Math.floor(node.y), Math.floor(node.z))
        const k = keyOf(pos)
        if (seen.has(k)) continue
        seen.add(k)
        const b = live(pos)
        if (b && isPassableDoor(b.name) && props(b)?.half !== 'upper') cells.push(pos)
      }
      planned = cells
    } catch {}
  }

  /** Open the next closed door on the route once she is at it. */
  const openAhead = (me) => {
    if (busy || !planned.length || bot.pathfinder?.isMoving?.() !== true) return
    for (const pos of planned) {
      if (Math.abs(me.y - pos.y) > 1.5) continue
      if (Math.hypot(me.x - (pos.x + 0.5), me.z - (pos.z + 0.5)) > OPEN_DIST) continue
      const k = keyOf(pos)
      const b = live(pos)
      if (!b || !isPassableDoor(b.name)) continue
      if (isOpen(b)) { tries.delete(k); continue }
      if (refused(bot, pos)) continue
      const t = tries.get(k)
      if (t && Date.now() - t.at < OPEN_RETRY_MS) return // the last use is still in flight
      if (t && t.n >= OPEN_MAX_TRIES) {
        // Used it and it stays shut: a claim or a lock. Treat it as a wall
        // for a while so the next plan goes round or says it cannot get in.
        tries.delete(k)
        bot._seiDoorsRefused.set(k, Date.now() + REFUSED_MS)
        // Plan again with the door as a wall. Same goal, same kind: a follow
        // goal has to stay a moving one.
        try { bot.pathfinder?.setGoal?.(bot.pathfinder.goal ?? null, goalDynamic) } catch {}
        continue
      }
      tries.set(k, { n: (t?.n ?? 0) + 1, at: Date.now() })
      opened.set(k, { pos, at: Date.now() })
      use(b)
      return
    }
  }

  // An open door she is standing in is no longer a door AHEAD on this route.
  // Left on the list it would be opened again right after she shuts it behind
  // her (she is still within reach of it for a few steps).
  const dropPassed = (me) => {
    if (!planned.length) return
    planned = planned.filter((pos) => {
      if (Math.abs(me.y - pos.y) > 1.5) return true
      if (Math.hypot(me.x - (pos.x + 0.5), me.z - (pos.z + 0.5)) >= 0.9) return true
      const b = live(pos)
      return !(b && isPassableDoor(b.name) && isOpen(b))
    })
  }

  /** Close what she opened once she is through and the doorway is clear. */
  const closeBehind = (me) => {
    if (busy || !opened.size) return
    for (const [k, rec] of opened) {
      const b = live(rec.pos)
      const t = tries.get(k)
      const pending = t && Date.now() - t.at < OPEN_RETRY_MS
      // Not open (yet, or someone shut it): nothing to close. Once it has had
      // its time to open and is shut, it is no longer hers.
      if (!b || !isPassableDoor(b.name)) { opened.delete(k); continue }
      if (!isOpen(b)) { if (!pending) opened.delete(k); continue }
      const d = Math.hypot(me.x - (rec.pos.x + 0.5), me.z - (rec.pos.z + 0.5))
      // Only behind her: she has to have been in the doorway first, or the
      // door she just opened on the way up to it would be shut in her face.
      if (d < 0.9) rec.through = true
      // Opened and never walked through (the route changed): forget it. One
      // she did walk through stays hers while she is near, however long she
      // rests beside it, and is shut when she moves on.
      if (!rec.through && Date.now() - rec.at > CLOSE_GIVE_UP_MS) { opened.delete(k); continue }
      if (!rec.through || d < CLOSE_MIN_DIST) continue
      if (d > CLOSE_MAX_DIST) { opened.delete(k); continue }
      if (someoneInDoorway(bot, rec.pos)) continue
      opened.delete(k)
      tries.delete(k)
      use(b)
      return
    }
  }

  // A walk that ends in a doorway (follow stops a few blocks short of the
  // player, and that can be the door cell) leaves her standing in everyone's
  // way. After a moment there she takes one more step through. Not when the
  // doorway itself is where she was sent.
  let restingSince = 0
  let stepping = false
  const stepOutOfDoorway = (me) => {
    if (stepping) return
    const cell = new Vec3(Math.floor(me.x), Math.floor(me.y), Math.floor(me.z))
    const here = live(cell)
    const still = bot.pathfinder?.isMoving?.() !== true && !bot.targetDigBlock
    if (!here || !isPassableDoor(here.name) || !still) { restingSince = 0; return }
    const g = lastGoal
    if (g && Number.isFinite(g.x) && Number.isFinite(g.z) && Math.floor(g.x) === cell.x && Math.floor(g.z) === cell.z && (g.rangeSq ?? 0) <= 1) return
    if (!restingSince) { restingSince = Date.now(); return }
    if (Date.now() - restingSince < DOORWAY_REST_MS) return
    restingSince = 0
    // The way she is facing, on the nearest axis; that cell must be open.
    const yaw = bot.entity.yaw ?? 0
    const fx = -Math.sin(yaw), fz = -Math.cos(yaw)
    const dir = Math.abs(fx) >= Math.abs(fz) ? [Math.sign(fx), 0] : [0, Math.sign(fz)]
    const open = (dy) => live(cell.offset(dir[0], dy, dir[1]))?.boundingBox === 'empty'
    const floor = live(cell.offset(dir[0], -1, dir[1]))?.boundingBox === 'block'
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
    const me = bot.entity?.position
    if (!me) return
    try { dropPassed(me) } catch {}
    try { openAhead(me) } catch {}
    try { closeBehind(me) } catch {}
    try { stepOutOfDoorway(me) } catch {}
    if (bot._seiDoorsRefused.size > 32) {
      const now = Date.now()
      for (const [k, until] of bot._seiDoorsRefused) if (until <= now) bot._seiDoorsRefused.delete(k)
    }
  }
  bot.on('physicsTick', tick)
  bot.on('path_update', onPath)
  bot.on('goal_updated', onGoal)
  return () => {
    try { bot.off?.('goal_updated', onGoal) } catch {}
    try { bot.off?.('physicsTick', tick) } catch {}
    try { bot.off?.('path_update', onPath) } catch {}
    bot._seiDoorManners = false
    opened.clear()
    tries.clear()
    planned = []
  }
}
