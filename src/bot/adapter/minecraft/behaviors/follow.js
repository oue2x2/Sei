import pkg from 'mineflayer-pathfinder'
import { Vec3 } from 'vec3'
import { sessionActionStats } from '../../../brain/actionStats.js'
import { climbOut, escapeUp, pitInfo, MIN_PIT_DEPTH } from './climbOut.js'
import { goTo, protectBuiltBlocks, avoidPortals } from './pathfind.js'
import { passDoors } from './doors.js'
import { PORTAL_BLOCKS, portalAt, classifyLoss, nextStep, DEATH_RECENT_MS, PORTAL_WALK_MS, PORTAL_WAIT_MS, LAST_SEEN_WALK_MS } from './ownerTrail.js'
const { pathfinder, Movements, goals } = pkg

/**
 * The Movements the follow trail uses: the pathfinder defaults (follow keeps
 * digCost 1 so it can still tunnel after the player), minus sprinting.
 * 261011: a sprint-jump wedges the bot mid-air on block corners (see
 * companionMovements in pathfind.js for the measurement), which read as a
 * follow that stalled 20 blocks behind on a hillside.
 */
export function followMovements(bot) {
  const m = new Movements(bot)
  m.allowSprinting = false
  // 261016: the trail tunnels after the player, but not through a build.
  protectBuiltBlocks(bot, m)
  // 261212: trailing past a portal must not carry her through it.
  avoidPortals(bot, m)
  // 261212: and it goes through doors and gates after the player (doors.js).
  passDoors(bot, m)
  return m
}

// Catch-up sprint while trailing: a walking bot loses about a block a second
// to a sprinting player, so the trail sprints while it is far behind and
// walks again once close. The pathfinder reads allowSprinting live each tick.
export const FOLLOW_SPRINT_ON_DIST = 10
export const FOLLOW_SPRINT_OFF_DIST = 6

/** Sprint decision with hysteresis; returns the new allowSprinting value. */
export function followSprintFor(dist, current) {
  if (dist >= FOLLOW_SPRINT_ON_DIST) return true
  if (dist <= FOLLOW_SPRINT_OFF_DIST) return false
  return !!current
}

let _bot = null
let _config = null
let _interval = null

// Active follow target. Either { kind: 'player', username } or
// { kind: 'entity', entityId, label }. null = not following.
let _target = null

// No-progress / unreachable detection (260617). The bare Movements below can
// only climb by placing scaffolding blocks the bot is carrying, so a sheer
// slope with a dirt-poor inventory yields NO path and GoalFollow silently
// idles — the body sits still while the target walks away (the cliff freeze in
// the play log). follow had no timeout/unreachable signal at all (unlike goTo).
// These track last position + last forward progress so the 1s tick can flag
// `_stuck`, which the snapshot surfaces so the model reacts instead of
// narrating "the follow is working fine" for 55s.
const STUCK_MS = 6000
let _lastPos = null
let _lastProgressAt = 0
let _stuck = null // null | { stuckSec, dist, targetY, deltaY }

// 261015: the trail's own climb out of a 1x1 shaft (see climbOut.js). GoalFollow
// from the bottom of a shaft towered a block per ~5s or tunnelled along under
// the player (errands eval: 30s of follow, still 6 blocks down). The tick
// runs climbOut once instead, then resumes the trail from the rim.
let _climb = null // null | AbortController of the climb in progress
const CLIMB_BUDGET_MS = 20000
// After a climb that failed (no blocks, walls she cannot dig), leave the hole
// to GoalFollow for a while instead of re-running the same climb every tick.
const CLIMB_RETRY_MS = 30000
let _climbFailedAt = 0
// 261019: startFollow({keepMovements}) left another walk's movements in place.
let _movementsOwed = false

function cancelClimb() {
  if (_climb) { try { _climb.abort() } catch {} }
  _climb = null
}

// 261212 (MC mechanics sweep): a followed player who left her view (portal,
// fast travel, teleport, death) and the catch-up step running for it. See
// ownerTrail.js.
let _lost = null // null | { kind, at, pos, dim, portalName, portalPos, tried, doing }
let _catchup = null // null | AbortController
const _trailBots = new WeakSet()
let _logger = null
const trailLog = (m) => { try { _logger?.info?.(`[sei/follow] ${m}`) } catch {} }

function cancelCatchup() {
  if (_catchup) { try { _catchup.abort() } catch {} }
  _catchup = null
}

// The step out of an arrival portal (scheduleArrivalStepOut). Its own
// controller: the player coming back into view, which ends a catch-up, must
// not end it (on the sweep it was cut every time she arrived next to them).
let _stepOut = null
function cancelStepOut() {
  if (_stepOut) { try { _stepOut.abort() } catch {} }
  _stepOut = null
}

/** The followed player's entity left her entity table: remember how. */
function onEntityGone(bot, e) {
  if (_bot !== bot || !_target || _target.kind !== 'player') return
  if (!e || e.username !== _target.username) return
  const goneAt = e.position?.clone?.() ?? null
  const selfAt = bot.entity?.position ?? null
  let portal = null
  try { portal = portalAt(bot, goneAt) } catch { portal = null }
  const death = bot._seiOwnerDeath
  const diedRecently = !!(death && Number.isFinite(death.at) && Date.now() - death.at <= DEATH_RECENT_MS)
  _lost = {
    kind: classifyLoss({ goneAt, selfAt, portal, diedRecently }),
    at: Date.now(),
    pos: goneAt,
    dim: bot.game?.dimension ?? null,
    portalName: portal?.name ?? null,
    portalPos: portal?.pos ?? null,
    tried: {},
    doing: 'wait',
  }
  try { sessionActionStats.noteOwnerLost(_lost.kind) } catch {}
  trailLog(`lost ${_target.username}: ${_lost.kind}${portal ? ` (${portal.name})` : ''}`)
}

/**
 * Follow info for the snapshot while the followed player is out of view:
 * null when they are in view (or nobody is followed).
 */
export function getFollowLostInfo() {
  if (!_target || _target.kind !== 'player' || !_lost) return null
  return {
    kind: _lost.kind,
    sinceSec: Math.max(0, Math.round((Date.now() - _lost.at) / 1000)),
    pos: _lost.pos,
    dim: _lost.dim,
    portalName: _lost.portalName,
    doing: _catchup ? (_lost.doing ?? 'wait') : (_lost.doing === 'no_way' ? 'no_way' : 'wait'),
  }
}

const sleepMs = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms)
  signal?.addEventListener?.('abort', () => { clearTimeout(t); resolve() }, { once: true })
})

/** Resolves true once her dimension differs from `from` (or false at the deadline). */
async function waitDimensionChange(bot, from, ms, signal) {
  const end = Date.now() + ms
  while (Date.now() < end && !signal.aborted) {
    if ((bot.game?.dimension ?? null) !== from) return true
    await sleepMs(250, signal)
  }
  return (bot.game?.dimension ?? null) !== from
}

function feetInPortal(bot) {
  const p = bot.entity?.position
  if (!p) return false
  for (const dy of [0, 1]) {
    try { if (PORTAL_BLOCKS.includes(bot.blockAt(p.offset(0, dy, 0))?.name)) return true } catch {}
  }
  return false
}

/**
 * The nearest open cell (feet and head clear and not a portal, a solid floor)
 * within 3 blocks that takes her out of the portal she stands in.
 * @returns {{x:number,y:number,z:number}|null}
 */
export function portalExitCell(bot) {
  const p = bot.entity?.position
  if (!p) return null
  const fx = Math.floor(p.x), fy = Math.floor(p.y), fz = Math.floor(p.z)
  const open = (b) => b && b.boundingBox === 'empty' && !PORTAL_BLOCKS.includes(b.name) && b.name !== 'lava' && b.name !== 'fire'
  let best = null
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (const dy of [0, -1, 1]) {
    if (!dx && !dz) continue
    try {
      const c = new Vec3(fx + dx, fy + dy, fz + dz)
      const floor = bot.blockAt(c.offset(0, -1, 0))
      if (!floor || floor.boundingBox !== 'block') continue
      if (!open(bot.blockAt(c)) || !open(bot.blockAt(c.offset(0, 1, 0)))) continue
      const d = dx * dx + dz * dz + dy * dy
      if (!best || d < best.d) best = { x: c.x, y: c.y, z: c.z, d }
    } catch { /* unloaded */ }
  }
  return best ? { x: best.x, y: best.y, z: best.z } : null
}

/**
 * Step out of the portal she stands in. While any part of an entity is in a
 * portal its cooldown keeps restarting, so a companion who arrived and stayed
 * in the arrival portal could not use it again when the player went back.
 */
async function stepOutOfPortal(bot, signal) {
  if (!feetInPortal(bot)) return 'out'
  const c = portalExitCell(bot)
  if (!c) return 'no_exit'
  const r = await goTo(bot, c.x, c.y, c.z, 0, 5000, signal)
  return feetInPortal(bot) ? `still_in (walk to ${c.x},${c.y},${c.z}: ${r})` : 'out'
}

/**
 * After a dimension change (or any respawn) she may stand in the portal she
 * came out of. In it the portal cooldown restarts every tick, so it would
 * never take her back: step out once she has landed. A pause, a fight, a
 * reflex or a stop cancels it.
 */
export const ARRIVAL_STEP_OUT_MS = 1000
// Right after a dimension change the chunks around her may still be
// arriving (no exit found, or a walk with no path): try a few times.
export const ARRIVAL_STEP_OUT_TRIES = 4
function scheduleArrivalStepOut(bot, attempt = 1) {
  const t = setTimeout(() => {
    if (_bot !== bot || bot._seiPaused || _stepOut || !feetInPortal(bot)) return
    if (_catchup || bot._seiReflexActive || bot._seiSurvivalActive || bot._seiCriticalRetreat) {
      if (attempt < ARRIVAL_STEP_OUT_TRIES) scheduleArrivalStepOut(bot, attempt + 1)
      return
    }
    const ctl = new AbortController()
    _stepOut = ctl
    stepOutOfPortal(bot, ctl.signal)
      .catch((e) => `error: ${e?.message ?? e}`)
      .then((r) => {
        trailLog(`step out of the arrival portal: ${r}`)
        if (r !== 'out' && !ctl.signal.aborted && attempt < ARRIVAL_STEP_OUT_TRIES) scheduleArrivalStepOut(bot, attempt + 1)
      })
      .finally(() => {
        if (_stepOut === ctl) _stepOut = null
        _movementsOwed = true
        _lastProgressAt = Date.now()
      })
  }, ARRIVAL_STEP_OUT_MS * attempt)
  t.unref?.()
}

/** Walk into the portal the player used and wait to be moved. */
async function walkIntoPortal(bot, portalPos, signal) {
  const from = bot.game?.dimension ?? null
  // Already standing in it (she came through it): out first, let the
  // cooldown run down, then in.
  if (feetInPortal(bot)) {
    await stepOutOfPortal(bot, signal)
    await sleepMs(1500, signal)
    if (signal.aborted) return 'aborted'
  }
  // A portal block has no collision box, so the pathfinder can stand in it.
  await goTo(bot, portalPos.x, portalPos.y, portalPos.z, 0, PORTAL_WALK_MS, signal, { portals: true })
  if (signal.aborted) return 'aborted'
  if ((bot.game?.dimension ?? null) !== from) return 'moved'
  const center = new Vec3(portalPos.x + 0.5, portalPos.y + 0.5, portalPos.z + 0.5)
  if (!bot.entity?.position || bot.entity.position.distanceTo(center) > 3.5) return 'cant_reach'
  // Step in: face the portal cell and walk until the feet are in it. An
  // abort (a pause, a fight) lets go of the key at once, not at the next
  // loop turn: a held key keeps walking her for as long as it is held.
  try { bot.pathfinder?.setGoal?.(null) } catch {}
  const release = () => { try { bot.setControlState('forward', false) } catch {} }
  signal.addEventListener?.('abort', release, { once: true })
  try {
    const stepEnd = Date.now() + 3000
    while (Date.now() < stepEnd && !signal.aborted) {
      if (feetInPortal(bot)) break
      try { await bot.lookAt(center, true) } catch {}
      if (signal.aborted) break
      bot.setControlState('forward', true)
      await sleepMs(150, signal)
    }
  } finally {
    release()
    signal.removeEventListener?.('abort', release)
  }
  if (signal.aborted) return 'aborted'
  return (await waitDimensionChange(bot, from, PORTAL_WAIT_MS, signal)) ? 'moved' : 'not_moved'
}

/**
 * A long catch-up walk in legs. One walk that ends short (a path that kept
 * failing at a chunk edge that had not loaded yet, a leg timeout) used to end
 * the catch-up for good: on the sweep she stopped 128 blocks from a player who
 * had respawned at spawn. Another leg goes while the last one gained ground
 * (or once after the first), up to WALK_LEGS.
 */
export const WALK_LEGS = 5
export const WALK_LEG_MIN_GAIN = 4
export async function walkLegs(bot, target, signal, pauseMs = 1500) {
  const dist = () => {
    const p = bot.entity?.position
    return p ? Math.hypot(p.x - target.x, p.z - target.z) : Infinity
  }
  let r = 'skipped'
  for (let leg = 0; leg < WALK_LEGS && !signal.aborted; leg++) {
    const before = dist()
    r = await goTo(bot, target.x, target.y, target.z, 3, LAST_SEEN_WALK_MS, signal, { xz: true })
    if (signal.aborted) return 'aborted'
    if (dist() <= 4) return r
    if (leg > 0 && before - dist() < WALK_LEG_MIN_GAIN) return r
    await sleepMs(pauseMs, signal)
  }
  return r
}

/**
 * The /tp that only lands her next to a player standing on the ground. The
 * server checks it as it runs (`execute if entity @s[nbt={OnGround:1b}]`):
 * she cannot see a player out of view, and a player gliding with an elytra,
 * flying in creative or falling dropped her mid-air (a fall that kills,
 * retried every TP_RETRY_MS). A spectator is skipped too. Exported for tests.
 */
export function safeTeleportCommand(self, username) {
  return `/execute as ${username} if entity @s[nbt={OnGround:1b},gamemode=!spectator] run tp ${self} @s`
}

/** /tp to the followed player (worlds that let her use commands). */
async function teleportTo(bot, username, signal) {
  const from = bot.entity?.position?.clone?.()
  const dim = bot.game?.dimension ?? null
  // gamemode 3 = spectator (from the tab list): nowhere to stand.
  if (bot.players?.[username]?.gamemode === 3) return 'unsafe (spectator)'
  let moved = false
  const onMove = () => { moved = true }
  bot.once?.('forcedMove', onMove)
  try { bot.chat(safeTeleportCommand(bot.username, username)) } catch { return 'failed' }
  const end = Date.now() + 4000
  while (Date.now() < end && !signal.aborted && !moved) {
    if ((bot.game?.dimension ?? null) !== dim) { moved = true; break }
    const p = bot.entity?.position
    if (from && p && p.distanceTo(from) > 4) { moved = true; break }
    await sleepMs(200, signal)
  }
  try { bot.removeListener?.('forcedMove', onMove) } catch {}
  return moved ? 'moved' : 'not_moved'
}

/** One catch-up step for a lost followed player (see ownerTrail.js nextStep). */
function lostTick(bot, me, yielding) {
  const username = _target.username
  // Logged off: nothing to chase; the trail resumes when they rejoin.
  if (!bot.players?.[username]) { _lost = null; cancelCatchup(); return }
  if (!_lost) _lost = { kind: 'unknown', at: Date.now(), pos: null, dim: bot.game?.dimension ?? null, tried: {}, doing: 'wait' }
  if (_catchup) { if (yielding) cancelCatchup(); return }
  if (_stepOut) { if (yielding) cancelStepOut(); return }
  if (yielding) return
  const sp = bot.spawnPoint
  const step = nextStep(_lost, {
    dim: bot.game?.dimension ?? null,
    now: Date.now(),
    canTeleport: bot._seiCanTeleport === true,
    spawnDist: sp && me?.position ? Math.hypot(me.position.x - sp.x, me.position.z - sp.z) : null,
  })
  _lost.doing = step
  if (step === 'wait') return
  if (step === 'no_way') {
    if (!_lost.noWayNoted) { _lost.noWayNoted = true; try { sessionActionStats.noteTrailStep('no_way') } catch {} }
    return
  }
  // Marked while it runs (so the tick does not start it twice) and kept only
  // if it ran to an end: a step a fight, a pause, a creeper flee or a
  // respawn cut short is tried again, not skipped for good (which left
  // 'no_way' after one hit during the walk).
  const stamp = Date.now()
  _lost.tried[step] = stamp
  try { sessionActionStats.noteTrailStep(step) } catch {}
  const ctl = new AbortController()
  _catchup = ctl
  const lost = _lost
  const run = async () => {
    if (step === 'portal' && lost.portalPos) {
      const r = await walkIntoPortal(bot, lost.portalPos, ctl.signal)
      if (r === 'moved' && _lost === lost) {
        // Through. Never walk back into the arrival portal; the respawn the
        // dimension change fires steps her out of it (startFollow).
        _lost = { kind: 'arrived', at: Date.now(), pos: null, dim: bot.game?.dimension ?? null, tried: { portal: Date.now() }, doing: 'wait' }
      }
      return r
    }
    if (step === 'walk_last_seen' && lost.pos) return walkLegs(bot, lost.pos, ctl.signal)
    if (step === 'walk_spawn' && bot.spawnPoint) return walkLegs(bot, bot.spawnPoint, ctl.signal)
    if (step === 'teleport') return teleportTo(bot, username, ctl.signal)
    return 'skipped'
  }
  trailLog(`catch-up: ${step}`)
  run()
    .catch((e) => `error: ${e?.message ?? e}`)
    .then((r) => {
      trailLog(`catch-up ${step}: ${r}`)
      if ((ctl.signal.aborted || r === 'aborted') && lost.tried?.[step] === stamp) delete lost.tried[step]
    })
    .finally(() => {
      if (_catchup === ctl) _catchup = null
      try { bot.clearControlStates?.() } catch {}
      // The walk swapped in goTo's movements; the trail puts its own back.
      _movementsOwed = true
      _lastProgressAt = Date.now()
      _stuck = null
    })
}

/** The follow tick is climbing out of a hole right now. */
export function isFollowClimbing() {
  return _climb != null
}

export function setFollowTarget(t) {
  // Reset the progress clock on every (re)assignment so a fresh follow never
  // inherits a stale stuck state.
  _stuck = null
  _lastPos = null
  _lastProgressAt = Date.now()
  cancelClimb()
  _climbFailedAt = 0
  // 261212 review: the same player again (they walked into a portal and
  // said "follow me", the model called follow(them)) keeps what she knows
  // about how they left and the catch-up already on its way. Rebuilding it
  // as 'unknown' lost the portal and left her with no way to follow.
  const samePlayer = t?.kind === 'player' && _target?.kind === 'player' && _target.username === t.username
  if (!samePlayer) {
    cancelCatchup()
    _lost = null
  }
  if (t == null) { _target = null; return }
  if (t.kind === 'player' && typeof t.username === 'string') {
    _target = { kind: 'player', username: t.username }
  } else if (t.kind === 'entity' && Number.isFinite(t.entityId)) {
    _target = { kind: 'entity', entityId: t.entityId, label: t.label || `entity-${t.entityId}` }
  }
}

export function getFollowTargetLabel() {
  if (!_target) return null
  return _target.kind === 'player' ? _target.username : _target.label
}

// Stuck info for the snapshot composer: null when following normally, or
// { stuckSec, dist, targetY, deltaY } when the bot has made no forward progress
// toward a still-distant target for STUCK_MS (e.g. the target climbed terrain
// the pathfinder can't scale).
export function getFollowStuckInfo() {
  return _stuck
}

function resolveTargetEntity() {
  if (!_target || !_bot) return null
  if (_target.kind === 'player') return _bot.players?.[_target.username]?.entity ?? null
  return _bot.entities?.[_target.entityId] ?? null
}

/**
 * Abort contract (260516-0yw; revised 260607): follow is an OPEN-ENDED
 * long-runner. The registry handler installs the follow target and BLOCKS on
 * the AbortSignal until the orchestrator aborts (player-chat preempt, R2/R3/R4
 * dispatch, or the model calls unfollow).
 *
 * 260607 — follow is now PERSISTENT state. The abort does NOT clear `_target`
 * anymore: an abort is almost always a player chat waking the suspended loop,
 * and clearing on it made every message cancel the follow (churn). The 1s
 * background tick below keeps trailing as long as `_target` is set, so the bot
 * stays on the owner while the model answers a chat. `_target` is cleared ONLY
 * by `unfollow` or by an explicit relocate (`goTo` and `explore`, which call
 * setFollowTarget(null) — explore added 260710 after a live run where the
 * follow tick yanked the bot straight back from every explore hop); incidental
 * actions (dig/gather/build) leave it set so the bot resumes trailing once
 * they finish. follow.js itself does not consume the signal — the registry
 * handler owns the long-running lifecycle.
 */
export function startFollow(bot, config, { keepMovements = false, logger = null } = {}) {
  _bot = bot
  if (logger) _logger = logger
  // Resolve the minecraft adapter slice — the caller passes the top-level
  // config, but follow_range lives at config.adapter.minecraft.follow_range.
  // Without this resolution we silently pass `undefined` to GoalFollow and
  // get mineflayer-pathfinder's built-in default (1), so the configured
  // range never takes effect.
  const mc = config?.adapter?.minecraft ?? config ?? {}
  const range = Number.isFinite(mc.follow_range) ? mc.follow_range : 3
  _config = { follow_range: range }

  if (!bot.hasPlugin(pathfinder)) bot.loadPlugin(pathfinder)
  // 261019: keepMovements leaves a walk that owns the pathfinder (a goTo,
  // a reflex flee) on its own movements; the tick puts the trail's back
  // when it next installs GoalFollow.
  _movementsOwed = keepMovements
  if (!keepMovements) bot.pathfinder.setMovements(followMovements(bot))

  // No default target — the LLM decides whether to call follow(player) on the
  // join event. Hardcoding it caused the body to drift toward the player
  // between every gap in LLM-issued movement.

  // GoalFollow with dynamic=true tracks the entity itself, so we don't need
  // to recompute paths each tick. We only re-install when the pathfinder is
  // idle and our goal isn't currently set — this yields naturally to any
  // LLM-issued movement action (goTo, dig, etc.) without an explicit pause.
  if (!_trailBots.has(bot) && typeof bot.on === 'function') {
    _trailBots.add(bot)
    bot.on('entityGone', (e) => { try { onEntityGone(bot, e) } catch {} })
  }
  // A respawn or a dimension change re-runs startFollow: a catch-up walk
  // from before it is stale.
  cancelCatchup()
  cancelStepOut()
  const dimNow = bot.game?.dimension ?? null
  if (_lost && _lost.kind === 'portal' && _lost.dim != null && dimNow != null && _lost.dim !== dimNow) {
    // Through the portal after them (the dimension change re-ran this and
    // cut the catch-up before it could note it): never walk back into it.
    _lost = { kind: 'arrived', at: Date.now(), pos: null, dim: dimNow, tried: { portal: Date.now() }, doing: 'wait' }
  }
  scheduleArrivalStepOut(bot)

  clearInterval(_interval)
  _interval = setInterval(() => {
    // 260725 play/pause: the body is frozen, so do not re-install the follow
    // goal or judge progress. `_target` is KEPT — the player pressing play
    // resumes trailing where it left off. The progress clock is held at "now"
    // so a long pause never surfaces as a bogus stuck report on resume.
    // A climb out of a hole stops too (261016 review): left running, its
    // staircase kept digging and its scaffold kept jumping through the pause.
    if (bot._seiPaused) { cancelClimb(); cancelCatchup(); cancelStepOut(); _stuck = null; _lastPos = null; _lastProgressAt = Date.now(); return }
    if (!_target) { _stuck = null; _lastPos = null; return }
    const ent = resolveTargetEntity()
    const me = bot?.entity
    if (!me) return // self not loaded
    if (!ent) {
      // 261212: the followed player is out of view: catch up (ownerTrail.js).
      if (_target.kind === 'player') {
        const busy = bot._seiReflexActive || bot._seiSurvivalActive || bot._seiCriticalRetreat || bot._seiHoldPosition > 0
        try { lostTick(bot, me, !!busy) } catch {}
      }
      return
    }
    if (_lost) {
      // Back in view: the trail takes over again.
      try { sessionActionStats.noteTrailStep('found') } catch {}
      trailLog(`${_target.username} back in view after ${Math.round((Date.now() - _lost.at) / 1000)}s`)
      _lost = null
      cancelCatchup()
    }
    // The step out of an arrival portal is a short walk of its own.
    if (_stepOut) {
      if (bot._seiReflexActive || bot._seiSurvivalActive || bot._seiCriticalRetreat) cancelStepOut()
      return
    }
    // Re-install the follow goal when the pathfinder has gone idle (yields to
    // any LLM-issued movement without an explicit pause). Also yield while a
    // reflex creeper-flee owns the goal (bot._seiReflexActive, Plan 01 mutex):
    // re-installing GoalFollow here would fight the flee tick-for-tick. The flee
    // restores the prior goal when it clears, and this tick resumes naturally.
    // Also yield to a survival takeover (bot._seiSurvivalActive / _seiCriticalRetreat,
    // survival.js — the drowning swim-up / critical-HP flee): re-installing here
    // would tug against the flee whenever the pathfinder momentarily idles.
    // Also hold off while digIn is holding position (bot._seiHoldPosition > 0):
    // re-installing GoalFollow(owner) between dig primitives walks the bot out of
    // the half-dug hole (Fix 5). And hold off during a player-knockback stagger
    // window (Task 3): while bot._seiStaggerUntil is in the future, re-installing
    // GoalFollow would path the bot straight back and walk off the knockback the
    // stagger is meant to let play out. The window is ~350ms; the next tick resumes.
    const staggering = bot._seiStaggerUntil != null && Date.now() < bot._seiStaggerUntil
    const holding = bot._seiHoldPosition > 0
    const yielding = bot._seiReflexActive || bot._seiSurvivalActive || bot._seiCriticalRetreat || holding || staggering
    if (_climb) {
      // A reflex or survival takeover owns the body: drop the climb, the
      // next tick starts a fresh one if she is still in the hole.
      if (yielding) cancelClimb()
      return
    }
    // 261015: in a 1x1 shaft with the target above the rim, climb out first.
    if (!yielding && ent.position.y >= me.position.y + MIN_PIT_DEPTH && me.onGround !== false && !me.isInWater &&
        Date.now() - _climbFailedAt >= CLIMB_RETRY_MS) {
      const pit = pitInfo(bot)
      const inPit = pit && pit.rimY != null && pit.depth >= MIN_PIT_DEPTH
      // Any other hole: only once the trail has stalled (the stuck clock
      // below), since GoalFollow may still be on its way out.
      const stalled = _stuck && ent.position.y >= me.position.y + MIN_PIT_DEPTH + 1
      if (inPit || stalled) {
        const ctl = new AbortController()
        _climb = ctl
        try { bot.pathfinder.setGoal(null) } catch {}
        const climb = inPit
          ? climbOut(bot, ent.position, { signal: ctl.signal, budgetMs: CLIMB_BUDGET_MS })
          : escapeUp(bot, ent.position, { signal: ctl.signal, budgetMs: CLIMB_BUDGET_MS, goTo })
        climb
          // Anything but a climb (failed, or climbOut judged it no pit after
          // all) backs off, so the tick does not restart it every second and
          // starve GoalFollow.
          .then((r) => { if (r?.status !== 'climbed' && r?.status !== 'aborted') _climbFailedAt = Date.now() })
          .catch(() => {})
          .finally(() => {
            if (_climb === ctl) _climb = null
            _lastProgressAt = Date.now()
            _stuck = null
            // escapeUp's walk to the open column swaps in no-dig, no-place
            // goTo movements on the shared pathfinder. Put the trail's own
            // back while the trail still owns the body (not after a goTo or
            // unfollow took over, nor under a reflex flee).
            const owned = _target && _bot === bot &&
              !bot._seiReflexActive && !bot._seiSurvivalActive && !bot._seiCriticalRetreat
            if (owned) { try { bot.pathfinder.setMovements(followMovements(bot)) } catch {} }
          })
        return
      }
    }
    if (!bot.pathfinder.isMoving() && !yielding) {
      if (_movementsOwed) {
        _movementsOwed = false
        try { bot.pathfinder.setMovements(followMovements(bot)) } catch {}
      }
      bot.pathfinder.setGoal(new goals.GoalFollow(ent, _config.follow_range), true)
    }
    // No-progress tracking: stuck = not moving AND still far from the target
    // for STUCK_MS. Cleared the instant we move or get within range.
    const pos = me.position
    const dist = pos.distanceTo(ent.position)
    // Only touch the movements while the trail owns the goal, never a goTo's.
    const goal = bot.pathfinder.goal
    const mv = bot.pathfinder.movements
    if (mv && goal instanceof goals.GoalFollow && goal.entity === ent) {
      mv.allowSprinting = followSprintFor(dist, mv.allowSprinting)
    }
    const moved = _lastPos ? pos.distanceTo(_lastPos) : 99
    const t = Date.now()
    if (moved > 0.6 || dist <= _config.follow_range + 2) {
      _lastProgressAt = t
      _stuck = null
    } else if (t - _lastProgressAt >= STUCK_MS) {
      // 261011: count each fresh stuck episode once (telemetry).
      if (!_stuck) { try { sessionActionStats.noteStuck() } catch {} }
      _stuck = {
        stuckSec: Math.round((t - _lastProgressAt) / 1000),
        dist: Math.round(dist),
        targetY: Math.round(ent.position.y),
        deltaY: Math.round(ent.position.y - pos.y),
      }
    }
    _lastPos = pos.clone()
  }, 1000)
}

/**
 * 261019 (quality pass 19): stop the trail's tick for a moment WITHOUT
 * forgetting who she follows. combat.js used stopFollow() whenever a mob hit
 * her, which cleared the target for good: after one zombie hit she stopped
 * trailing the player while the follow action still said "still trailing
 * them" (combat_night eval: follow_target "(none)" for most of each night).
 * startFollow() resumes the tick with the target intact.
 */
export function pauseFollow() {
  cancelClimb()
  cancelCatchup()
  cancelStepOut()
  clearInterval(_interval)
  _interval = null
  _stuck = null
  _lastPos = null
}

export function stopFollow() {
  cancelClimb()
  cancelCatchup()
  cancelStepOut()
  _lost = null
  clearInterval(_interval)
  _interval = null
  _target = null
  _bot = null
  _config = null
  _stuck = null
  _lastPos = null
}
