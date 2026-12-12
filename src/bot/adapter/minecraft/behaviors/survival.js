// src/adapter/minecraft/behaviors/survival.js
//
// Automatic, LLM-independent survival micro-controllers — the same "reflex tier"
// as behaviors/reflex.js, but for two failure modes reflex.js does NOT cover:
//
//   1. DROWNING  — oxygen drops underwater and NOTHING in the codebase reacts
//      to bot.oxygenLevel (verified: no other usage). Sei drowned in a flooded
//      cave in the last live run. This loop swims her up before the bar empties.
//   2. CRITICAL-HP RETREAT — the model repeatedly chose attackEntity at 1-2 HP
//      instead of backing off (3 deaths in one run), so prompt advice alone is
//      demonstrably not enough. This loop force-disengages: it takes the
//      pathfinder and flees the nearest hostile until health recovers.
//
// Like reflex.js this lives ENTIRELY on the adapter side. It is a ~20 Hz
// physicsTick loop; it never enters src/bot/brain/fsm.js and never aborts an
// in-flight LLM action. It emits `sei:survival` (mirroring reflex's `sei:reflex`)
// so the brain CAN narrate — but the physical response never waits on the LLM.
//
// ── Goal-ownership rules (this file's contract) ──────────────────────────────
// reflex.js owns  bot._seiReflexActive / bot._seiSavedGoal  for its creeper flee.
// This file owns its OWN, DISJOINT slots so the two never collide:
//     bot._seiSurvivalActive    (bool)  — true while a survival controller owns
//                                          movement (swim-up OR critical flee)
//     bot._seiCriticalRetreat   (bool)  — true while the critical-HP flee is up
//     bot._seiSurvivalSavedGoal (goal)  — the action goal to restore on exit
// CREEPER FLEE WINS: whenever bot._seiReflexActive is set we stand DOWN entirely
// (release our control states, leave the goal to reflex) — a fusing creeper is
// the more urgent threat and reflex's flee already respects pathfind.js's mutex.
//
// ── Interaction with attack.js (documented per task) ─────────────────────────
// attack.js pursues a mob by calling goTo() (bot.pathfinder.goto) on a loop, and
// pathfind.js only yields to reflex's flag, NOT ours. So during a critical
// retreat the attack loop and our flee tug over the pathfinder. We WIN by
// re-asserting our flee goal whenever we detect the goal was stolen (a non-self
// goal_updated) — at 20 Hz that is far faster than attack's ~2.5 s per-pursuit
// goTo, so attack's goto() keeps getting GoalChanged-rejected, reads as
// cant_reach, and its loop times out while the bot flees. This is the intended
// outcome: at <=6 HP we do NOT let the model keep swinging.

import pkg from 'mineflayer-pathfinder'
import { Vec3 } from 'vec3'
import { HOSTILE_MOBS } from './hostiles.js'
import { airToLeave, findBreathPath, breathPathSideways, breathSteer } from './air.js'
import { startPowderSnowEscape } from './powderSnow.js'
const { goals } = pkg

// Columns that drown you: open water/bubbles PLUS kelp and seagrass, which are
// waterlogged by definition — a bot submerged in a kelp/seagrass column loses
// oxygen just the same, so the swim-up must trigger there too.
const WATER = new Set(['water', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass'])
const AIR = new Set(['air', 'cave_air', 'void_air'])

function dist3(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

/** Resolve the survival thresholds from the minecraft config slice (all defaulted). */
export function resolveSurvivalThresholds(mc) {
  const num = (v, d) => (Number.isFinite(v) ? v : d)
  return {
    oxygen_flee_enter: num(mc?.oxygen_flee_enter, 10),
    oxygen_flee_exit: num(mc?.oxygen_flee_exit, 18),
    survival_blocked_ms: num(mc?.survival_blocked_ms, 3000),
    critical_hp_enter: num(mc?.critical_hp_enter, 6),
    critical_hp_exit: num(mc?.critical_hp_exit, 10),
    critical_hostile_enter_blocks: num(mc?.critical_hostile_enter_blocks, 8),
    critical_hostile_exit_blocks: num(mc?.critical_hostile_exit_blocks, 16),
    critical_flee_range: num(mc?.critical_flee_range, 14),
    survival_emit_cooldown_ms: num(mc?.survival_emit_cooldown_ms, 30_000),
  }
}

/** The floored cell the bot's HEAD occupies (feet.y + 1 for a ~1.8-tall entity). */
function headCell(pos) {
  return { x: Math.floor(pos.x), y: Math.floor(pos.y + 1), z: Math.floor(pos.z) }
}

/**
 * Install the survival loop. Returns a `dispose()` that removes the physicsTick
 * listener, releases any held control states, and clears our goal-ownership
 * flags. Mirrors startReflex's factory shape (config slice, NaN guard, dispose
 * on death) so connect.js can install/re-arm it exactly next to startReflex.
 *
 * Public contract surfaced to the brain:
 *   - bot._seiSurvivalActive   (bool)
 *   - bot._seiCriticalRetreat  (bool)
 *   - bot._seiSurvivalSavedGoal (goal)
 *   - bot.emit('sei:survival', { kind, threatLabel, count }) — one per engagement,
 *     at most once per kind per survival_emit_cooldown_ms (default 30s)
 */
export function startSurvival(bot, config, { logger = null } = {}) {
  const mc = config?.adapter?.minecraft ?? config ?? {}
  if (mc.survival_enabled === false) return () => {}

  // Idempotent re-arm: a dimension-change 'spawn' fires WITHOUT a 'death' and
  // connect.js re-arms on every non-first spawn — tear down any previous install
  // first, or each portal trip stacks a duplicate physicsTick loop.
  if (typeof bot._seiSurvivalDispose === 'function') { try { bot._seiSurvivalDispose() } catch (_) {} }

  const TH = resolveSurvivalThresholds(mc)
  // 260707: the hardcoded critical-HP auto-retreat is OFF by default. In live
  // play the walking flee lost footraces to night mobs, took the bot off drops,
  // and its movement mutex blocked better LLM survival calls. Disengaging is
  // now the model's decision (the attacked prompt offers explore/goTo/follow);
  // the drowning swim-up below stays fully automatic.
  const RETREAT_ENABLED = mc.critical_retreat_enabled === true

  let _disposed = false

  // ── Goal tracking (our own, disjoint from reflex's) ───────────────────────
  // We track the externally-set action goal via `goal_updated` (pathfinder ^2.4
  // does not expose bot.pathfinder.goal). `_selfSetting` masks our own set/clear
  // so we never snapshot our own flee goal as the goal to restore, and
  // `_goalStolen` flags that someone else (e.g. attack.js's goTo) grabbed the
  // pathfinder so an engaged controller can re-assert on the next tick.
  let _trackedGoal = null
  let _trackedDynamic = false
  let _selfSetting = false
  let _goalStolen = false

  function onGoalUpdated(goal, dynamic) {
    if (_selfSetting) return
    // While a controller owns movement, a foreign goal set is a STEAL, not the
    // action goal — record it for re-assert but do NOT overwrite the frozen
    // saved goal captured at engage time.
    if (bot._seiSurvivalActive) { _goalStolen = true; return }
    _trackedGoal = goal
    _trackedDynamic = Boolean(dynamic)
  }

  function setGoalSelf(goal, dynamic) {
    try {
      _selfSetting = true
      bot.pathfinder?.setGoal(goal, dynamic)
    } catch (_) {} finally { _selfSetting = false }
  }

  // ── Shared movement-takeover bookkeeping ──────────────────────────────────
  function beginOwnership() {
    if (!bot._seiSurvivalActive) {
      bot._seiSurvivalSavedGoal = _trackedGoal ?? null
      _savedDynamic = _trackedDynamic
      bot._seiSurvivalActive = true
    }
  }
  let _savedDynamic = false

  function endOwnership() {
    if (!bot._seiSurvivalActive) return
    setGoalSelf(bot._seiSurvivalSavedGoal ?? null, _savedDynamic)
    bot._seiSurvivalActive = false
    bot._seiSurvivalSavedGoal = null
    _goalStolen = false
  }

  function releaseControls() {
    for (const c of ['jump', 'forward', 'back', 'left', 'right', 'sneak']) {
      try { bot.setControlState(c, false) } catch (_) {}
    }
  }

  // ═══════════════════════ 1. DROWNING SWIM-UP ═════════════════════════════
  let _drownActive = false
  let _drownStartMs = 0
  let _drownStartY = 0
  let _lastAirScanMs = 0
  let _airDir = null
  // 261108 (pass 47): the way out of a flooded cave (air.js findBreathPath).
  // Straight up into a stone ceiling drowned her in the 02-B river bank.
  let _escape = null // { path, at }
  let _escaping = false

  function headInWater(pos) {
    try {
      const h = headCell(pos)
      const b = bot.blockAt(new Vec3(h.x, h.y, h.z))
      return !!(b && WATER.has(b.name))
    } catch (_) { return false }
  }

  // Bounded horizontal-escape heuristic: when the ascent is blocked by solid
  // blocks overhead, scan a small radius at head level for the nearest AIR cell
  // (a breathable pocket) and return a unit horizontal direction toward it.
  // Throttled (only runs while blocked, at most ~2 Hz) so per-tick cost stays
  // tiny. Returns null when no pocket is in reach (then we just keep swimming up).
  function findAirEscape(pos) {
    const h = headCell(pos)
    let best = null
    let bestD = Infinity
    for (let r = 1; r <= 4; r++) {
      for (let dx = -r; dx <= r; dx++) {
        for (let dz = -r; dz <= r; dz++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue // ring only
          let b
          try { b = bot.blockAt(new Vec3(h.x + dx, h.y, h.z + dz)) } catch (_) { continue }
          if (!b || !AIR.has(b.name)) continue
          const d = Math.hypot(dx, dz)
          if (d < bestD) { bestD = d; best = { x: dx, z: dz } }
        }
      }
      if (best) break // nearest ring with a pocket wins
    }
    if (!best) return null
    const len = Math.hypot(best.x, best.z) || 1
    return { x: best.x / len, z: best.z / len }
  }

  // Air to start the swim at: the configured level for open water above,
  // more when the way out goes sideways (a ceiling over her), so she leaves
  // a flooded cave while she still has the air to get out.
  function leaveAt(pos, oxy) {
    if (oxy <= TH.oxygen_flee_enter || oxy >= 20) return TH.oxygen_flee_enter
    const need = airToLeave(bot)
    return breathPathSideways(bot._seiBreathCache?.path, pos) ? Math.max(TH.oxygen_flee_enter, need) : TH.oxygen_flee_enter
  }

  function drownEngage() {
    _drownActive = true
    _escape = null
    _escaping = false
    // 261108 (pass 47): dig and gather read this and stand aside (air.js).
    bot._seiDrowning = true
    _drownStartMs = Date.now()
    _drownStartY = bot.entity.position.y
    _airDir = null
    beginOwnership()
    // Clear any action goal so pathfinder controls don't fight the jump/forward
    // we drive by hand. (Re-asserted below if something steals the pathfinder.)
    setGoalSelf(null, false)
    // 261109 (pass 48): the air she has left rides along, so the heads-up can
    // say how close it was. The swim starts at 10 of 20 air (up to 19 under a
    // ceiling), long before air hurts, and "almost drowned" at full health
    // read as made up.
    emitSurvival('drowning', 'deep water', 1, { air: typeof bot.oxygenLevel === 'number' ? bot.oxygenLevel : null })
  }

  function drownDisengage() {
    _drownActive = false
    bot._seiDrowning = false
    _airDir = null
    _escape = null
    _escaping = false
    releaseControls()
    try { bot.look(bot.entity.yaw, 0, false) } catch (_) {}
    endOwnership()
  }

  // Drive the swim-up. Returns true while it OWNS this tick (so retreat stands
  // down and the tick short-circuits).
  function updateDrown(pos, oxy) {
    if (_drownActive) {
      const stillWater = headInWater(pos)
      // Air does not come back under water, so a swim out of a cave that
      // started with high air runs until her head is out.
      if (!stillWater || (oxy >= TH.oxygen_flee_exit && !_escaping)) { drownDisengage(); return false }
    } else {
      if (typeof oxy !== 'number' || oxy >= 20) return false
      if (!headInWater(pos)) return false
      if (oxy > leaveAt(pos, oxy)) return false
      drownEngage()
    }

    // Foreign goal grabbed the pathfinder while we own movement — clear it again.
    if (_goalStolen) { setGoalSelf(null, false); _goalStolen = false }

    // The way to air: sideways when there is a ceiling over her.
    const now0 = Date.now()
    if (!_escape || now0 - _escape.at > 750) {
      const path = findBreathPath(bot)
      _escape = { path, at: now0 }
      // Any way out steers (it centers her under an open column too); the
      // plain swim-up below is for when nothing is found in reach.
      _escaping = Array.isArray(path) && path.length > 0
    }
    if (_escaping) {
      breathSteer(bot, _escape)
      return true
    }

    // Always hold jump: in water, jump = ascend.
    try { bot.setControlState('jump', true) } catch (_) {}

    const rose = bot.entity.position.y - _drownStartY
    const blocked = (Date.now() - _drownStartMs) > TH.survival_blocked_ms && rose < 0.5
    if (!blocked) {
      // Ascending fine — look straight up, no horizontal drift.
      try { bot.setControlState('forward', false) } catch (_) {}
      try { bot.look(bot.entity.yaw, -Math.PI / 2, false) } catch (_) {}
      return true
    }

    // Blocked overhead: swim horizontally toward the nearest air pocket.
    const now = Date.now()
    if (!_airDir || now - _lastAirScanMs > 500) {
      _lastAirScanMs = now
      _airDir = findAirEscape(pos)
    }
    if (_airDir) {
      // Match this codebase's yaw convention: yawToUnit(yaw) = [-sin, -cos], so
      // to face direction (dx, dz) the yaw is atan2(-dx, -dz).
      const yaw = Math.atan2(-_airDir.x, -_airDir.z)
      try { bot.look(yaw, 0, false) } catch (_) {}
      try { bot.setControlState('forward', true) } catch (_) {}
    } else {
      // No pocket found — keep jumping and hope the surface is straight up.
      try { bot.setControlState('forward', false) } catch (_) {}
      try { bot.look(bot.entity.yaw, -Math.PI / 2, false) } catch (_) {}
    }
    return true
  }

  // ═══════════════════════ 2. CRITICAL-HP RETREAT ══════════════════════════
  let _retreatActive = false
  let _retreatMobId = null

  function nearestHostile(pos, radius) {
    let best = null
    let bestD = Infinity
    for (const id in bot.entities) {
      const e = bot.entities[id]
      if (!e || e === bot.entity || !e.position) continue
      if (e.name !== 'creeper' && !HOSTILE_MOBS.has(e.name)) continue
      const d = dist3(e.position, pos)
      if (d <= radius && d < bestD) { bestD = d; best = e }
    }
    return best
  }

  function countHostiles(pos, radius) {
    let n = 0
    for (const id in bot.entities) {
      const e = bot.entities[id]
      if (!e || e === bot.entity || !e.position) continue
      if (e.name !== 'creeper' && !HOSTILE_MOBS.has(e.name)) continue
      if (dist3(e.position, pos) <= radius) n++
    }
    return n
  }

  function retreatSetFleeGoal(mob) {
    // Flee = invert a follow of the mob out to `critical_flee_range`, dynamic so
    // it keeps re-pathing as the mob (and we) move.
    const goal = new goals.GoalInvert(new goals.GoalFollow(mob, TH.critical_flee_range))
    setGoalSelf(goal, true)
  }

  function retreatEngage(mob, pos) {
    _retreatActive = true
    _retreatMobId = mob.id
    bot._seiCriticalRetreat = true
    beginOwnership()
    retreatSetFleeGoal(mob)
    emitSurvival('critical_retreat', mob.name ?? 'a hostile', countHostiles(pos, TH.critical_hostile_exit_blocks))
  }

  function retreatDisengage() {
    _retreatActive = false
    _retreatMobId = null
    bot._seiCriticalRetreat = false
    releaseControls()
    endOwnership()
  }

  function updateRetreat(pos, health) {
    if (_retreatActive) {
      // Hysteresis: keep fleeing until HP recovers OR no hostiles remain in the
      // (larger) exit radius.
      if (health > TH.critical_hp_exit) { retreatDisengage(); return }
      const near = nearestHostile(pos, TH.critical_hostile_exit_blocks)
      if (!near) { retreatDisengage(); return }
      // Re-target if our mob died/left; otherwise re-assert the same goal only
      // when the pathfinder was stolen (keeps us winning the tug with attack.js).
      if (near.id !== _retreatMobId) {
        _retreatMobId = near.id
        retreatSetFleeGoal(near)
      } else if (_goalStolen) {
        retreatSetFleeGoal(near)
        _goalStolen = false
      }
      return
    }
    // Not engaged: cheap HP gate — only scan entities when HP is actually low.
    if (health > TH.critical_hp_enter) return
    const near = nearestHostile(pos, TH.critical_hostile_enter_blocks)
    if (near) retreatEngage(near, pos)
  }

  // ── Emit (rising-edge, once per engagement; mirrors reflex's emitReflex) ──
  // 261011: at most once per kind per cooldown window. The swim-up flaps at
  // the surface: the head bobs out of the water (disengage), dips back in with
  // oxygen still low (engage), and every engage emitted. Quality eval
  // 2026-10-11 (building): sei:survival drowning every ~2s for 13s, each one a
  // forced narration turn ("ok that was close, almost drowned" x3, "you good
  // alex?" x4) that also cut into the running build. The swim-up itself still
  // re-engages every time; only the narration event is rate-limited.
  const _lastEmitAt = new Map()
  function emitSurvival(kind, threatLabel, count, extra = {}) {
    const now = Date.now()
    const last = _lastEmitAt.get(kind)
    if (last != null && now - last < TH.survival_emit_cooldown_ms) return
    _lastEmitAt.set(kind, now)
    try {
      bot.emit('sei:survival', { kind, threatLabel, count, ...extra })
    } catch (_) {}
  }

  // ═══════════════════════════════ TICK ════════════════════════════════════
  function tick() {
    if (_disposed) return
    // 260725 play/pause: the body is frozen, and a frozen player drowns like
    // any other AFK player. Stand fully down: release controls and drop our
    // takeover flags WITHOUT restoring a goal (pause.js cleared it on purpose).
    if (bot._seiPaused) {
      if (_drownActive || _retreatActive || bot._seiSurvivalActive) {
        _drownActive = false
        bot._seiDrowning = false
        _airDir = null
        _retreatActive = false
        _retreatMobId = null
        bot._seiCriticalRetreat = false
        bot._seiSurvivalActive = false
        bot._seiSurvivalSavedGoal = null
        _goalStolen = false
        releaseControls()
      }
      return
    }
    const pos = bot.entity?.position
    const vel = bot.entity?.velocity
    if (!pos || !vel) return
    // T-17-01: a malformed knockback packet can produce non-finite pos — skip
    // rather than read garbage (same guard as reflex.js).
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return
    if (bot.health != null && bot.health <= 0) return

    // CREEPER FLEE WINS: reflex owns movement — stand fully down.
    if (bot._seiReflexActive) {
      if (_drownActive) { _drownActive = false; bot._seiDrowning = false; _airDir = null; releaseControls() }
      if (_retreatActive) { _retreatActive = false; _retreatMobId = null; bot._seiCriticalRetreat = false }
      // Do NOT restore the goal here — reflex owns it and will restore its own
      // saved goal on flee exit. Just drop our ownership flag if we held it.
      if (bot._seiSurvivalActive) { bot._seiSurvivalActive = false; bot._seiSurvivalSavedGoal = null; _goalStolen = false }
      return
    }

    // Drowning has priority over the HP retreat — you die in seconds underwater.
    const oxy = bot.oxygenLevel
    if (updateDrown(pos, oxy)) {
      // Drowning just took over from an active critical retreat. Drop the
      // retreat's OWN state but do NOT call retreatDisengage() — its
      // endOwnership() would restore the pre-retreat action goal and clear
      // _seiSurvivalActive WHILE the swim-up is still running, steering the
      // pathfinder back toward the old goal and making follow/attack/gaze stop
      // yielding, so the bot fails to surface and drowns (the exact death this
      // reflex prevents). drownEngage()'s beginOwnership() was a no-op (retreat
      // already held ownership), so bot._seiSurvivalSavedGoal still holds the
      // original action goal — drowning keeps that ownership and restores it on
      // drownDisengage(). Mirrors the reflex-wins retreat sub-branch above; no
      // releaseControls() here because updateDrown() already set this tick's
      // swim-up controls.
      if (_retreatActive) {
        _retreatActive = false
        _retreatMobId = null
        bot._seiCriticalRetreat = false
      }
      return
    }

    if (RETREAT_ENABLED) updateRetreat(pos, typeof bot.health === 'number' ? bot.health : 20)
  }

  function dispose() {
    if (_disposed) return
    _disposed = true
    try { stopSnow?.() } catch (_) {}
    releaseControls()
    // Restore the goal if we still own it, then clear every flag so no consumer
    // deadlocks waiting on a survival takeover that will never end.
    if (bot._seiSurvivalActive) endOwnership()
    bot._seiCriticalRetreat = false
    _drownActive = false
    bot._seiDrowning = false
    _retreatActive = false
    try { bot.removeListener('physicsTick', tick) } catch (_) {}
    try { bot.removeListener('death', dispose) } catch (_) {}
    try { bot.removeListener('end', dispose) } catch (_) {}
    try { bot.removeListener('goal_updated', onGoalUpdated) } catch (_) {}
    if (bot._seiSurvivalDispose === dispose) bot._seiSurvivalDispose = null
  }

  // 261212 (MC sweep): walk out of powder snow (powderSnow.js).
  const stopSnow = startPowderSnowEscape(bot, { logger })
  bot.on('physicsTick', tick)
  // Dispose on BOTH death and end (kick/disconnect — no 'death' fires there).
  // dispose is _disposed-guarded, so firing on both is safe.
  bot.once('death', dispose)
  bot.once('end', dispose)
  bot.on('goal_updated', onGoalUpdated)
  bot._seiSurvivalDispose = dispose
  return dispose
}
