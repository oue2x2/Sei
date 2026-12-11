// src/behaviors/attack.js — multi-swing attack on an entity (D-22, Pitfall 5)
import pkg from 'mineflayer-pathfinder'
import { resolveEntity, isStaleHandle, nearestNamedEntityBeyondBound, handleForEntity, pickHostileForOwner, ownerEntityOf, normalizeEntityName, isKnownEntityName, NAMED_ENTITY_MAX_DIST, NAMED_ENTITY_TRACK_RANGE } from '../observers/targeting.js'
import { HOSTILE_MOBS, NO_AUTO_ENGAGE } from './hostiles.js'
import { isDeadEntity, recentLossByName, noteFought } from '../observers/entities.js'
import { reason } from '../../../brain/errStrings.js'
import { staleGoneWhy, lowHpFoodText } from '../../../brain/promptLibrary.js'
import { equipBestWeapon, chooseWeapon, weaponScore, lostWeaponUnarmed } from './weaponSelect.js'
import { pickupAction } from './pickup.js'
import { droppedItemName } from '../observers/entities.js'
import { givenDropFor } from '../observers/givenDrops.js'
import { companionMovements } from './pathfind.js'
import { followMovements } from './follow.js'
import { noteCombat } from './autoEat.js'
import { deepWaterAt, inDeepWater, inWaterAt, swimToShore } from './swimOut.js'
import { noteUnreachableMob, unreachableMob, clearUnreachableMob, agoWords } from './unreachable.js'
import { facesToward } from '../observers/aggro.js'

const { goals } = pkg

export const DEFAULT_TIMEOUT_MS = 12000
const REACH = 3.5
// Dynamic GoalFollow range while closing on a MOVING target. Kept below REACH
// (3.5) so pathfinder actually parks the bot inside swing range on a kiting mob.
const PURSUE_FOLLOW_RANGE = 2
const PURSUE_POLL_MS = 100       // pursuit loop cadence: re-check distance / re-assert goal
const SWING_DELAY_MS = 600       // matches mob attack cooldown; faster spams hits without damage
const DEATH_PACKET_WAIT_MS = 250 // after the last swing, before calling the target alive
// A repeat call for the same fight gives the current target a fresh timeout
// window, but one attackEntity never runs past this many windows in total.
const MAX_ACTION_WINDOWS = 3

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// At or below this health a mob fight is two hits from death. 261011
// (combat_night eval): at 4hp she kept swinging at a skeleton while the
// player begged her to come back, and died. Critical-HP auto-retreat is off
// on purpose (survival.js, 260707), so the decision stays with the model;
// attackEntity just stops trading hits and says why.
export const CRITICAL_HP = 6

// 261204 (quality pass 74 rework): low health is advice, not a block, when
// walking off only hands the mob free hits. In the paired combat_night eval
// she quit a sword fight at 6 hp, was refused at 1-2 hp with the zombie on
// her, backed away from the player she was guarding, and died 21 times
// (0 in the run before). A zombie keeps pace with her walk (goTo and follow
// do not sprint), so a mob this close reaches her anyway, and one on the
// player is left to them. At critical health she fights a mob within
// CORNERED_M of her or LOW_HP_ON_OWNER_M of the player; one farther off she
// does not go after, and the result points her to the player's side.
export const CORNERED_M = 4
const LOW_HP_ON_OWNER_M = 5

/** Why she fights on at critical health: 'on you' (the mob is at her), 'on owner' (it is on the player), else null. */
export function lowHpMustFight(bot, target) {
  const at = target?.position
  const me = bot?.entity?.position
  if (!at || !me) return null
  let d = Infinity
  try { d = at.distanceTo(me) } catch { d = Infinity }
  if (Number.isFinite(d) && d <= CORNERED_M) return 'on you'
  const owner = ownerEntityOf(bot)
  if (owner?.position) {
    let o = Infinity
    try { o = at.distanceTo(owner.position) } catch { o = Infinity }
    if (Number.isFinite(o) && o <= LOW_HP_ON_OWNER_M) return 'on owner'
  }
  return null
}

const FOOD_FALLBACK = ['cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'cooked_salmon', 'cooked_cod', 'bread', 'baked_potato', 'golden_carrot', 'golden_apple', 'apple', 'carrot', 'melon_slice', 'sweet_berries', 'cookie', 'pumpkin_pie', 'beef', 'porkchop', 'mutton', 'chicken', 'potato']

/** The food in her bag she would eat first (the most filling one), else null. */
export function foodOnHand(bot) {
  let items = []
  try { items = bot?.inventory?.items?.() ?? [] } catch { items = [] }
  const foods = bot?.registry?.foodsByName
  let best = null
  let bestPts = -1
  for (const it of items) {
    const n = it?.name
    if (!n || n === 'rotten_flesh' || n === 'spider_eye' || n === 'poisonous_potato') continue
    const pts = foods ? foods[n]?.foodPoints : (FOOD_FALLBACK.includes(n) ? FOOD_FALLBACK.length - FOOD_FALLBACK.indexOf(n) : undefined)
    if (typeof pts === 'number' && pts > bestPts) { best = n; bestPts = pts }
  }
  return best
}

/**
 * Her state at low health for the prompt texts, read from the game: her best
 * weapon, the player's name and what is in their hand, her food bar and the
 * food she carries (promptLibrary lowHpGearText / lowHpFoodText).
 */
export function lowHpFacts(bot) {
  const facts = {}
  try { facts.weapon = chooseWeapon(bot)?.name ?? null } catch { facts.weapon = null }
  const owner = ownerEntityOf(bot)
  if (owner?.username) {
    facts.ownerName = owner.username
    let held
    try { held = owner.heldItem ?? (Array.isArray(owner.equipment) ? owner.equipment[0] : undefined) } catch { held = undefined }
    facts.ownerHeld = held?.name ?? 'nothing'
    facts.ownerArmed = weaponScore(held?.name) > 0
  }
  if (typeof bot?.food === 'number' && Number.isFinite(bot.food)) facts.food = bot.food
  facts.foodItem = foodOnHand(bot)
  return facts
}

/** What to do instead of going after a mob at critical health: the player's side, and what food can do. */
export function lowHpAdvice(bot) {
  const owner = ownerEntityOf(bot)
  let move
  if (owner?.position && bot?.entity?.position) {
    let d = Infinity
    try { d = owner.position.distanceTo(bot.entity.position) } catch { d = Infinity }
    move = Number.isFinite(d) && d > 3
      ? `Go to ${owner.username}'s side (goTo with player "${owner.username}") and stay there, so anything that comes meets you both and you fight it there`
      : `Stay at ${owner.username}'s side and fight what comes to you there`
  } else {
    move = 'Let it come to you rather than chase it, and fight it when it is on you'
  }
  return `${move}.${lowHpFoodText(lowHpFacts(bot))}`
}

function blocksFrom(bot, e) {
  try { return Math.max(1, Math.round(e.position.distanceTo(bot.entity.position))) } catch { return null }
}

// Anti-stuck movement tuning shared with goTo (pathfind.js): make digging a
// last resort so pursuit routes around obstacles rather than tunnelling.
// Sprinting stays ON here, unlike goTo/follow: a chase has to close distance
// on a mob that is moving away (a skeleton backs off to shoot). With pursuit
// at a walk, the pass-2 combat_night eval had four "couldn't catch ... it
// kept its distance" (pass 1b: none), and one 12s skeleton chase took her
// from 16 to 4 health before she died. The corner wedge that sprint causes
// costs a 3.5s path reset on a walk; on a chase the goal moves every tick.
//
// 261206 (quality pass 76): water costs a chase far more than land (the
// pathfinder default is 1, so a route through a lake was as good as the
// shore path). A drowned chase took her out into the sea; the player came
// after her and drowned. A mob that is out in deep water is not followed in
// at all (pursueUntilInReach 'water'); this keeps the route to a mob on land
// from cutting across water when the land path is longer.
export const CHASE_LIQUID_COST = 10
export function pursuitMovements(bot) {
  const m = companionMovements(bot)
  m.allowSprinting = true
  m.liquidCost = CHASE_LIQUID_COST
  return m
}

function inStaggerWindow(bot) {
  return bot._seiStaggerUntil != null && Date.now() < bot._seiStaggerUntil
}

/**
 * Close on a MOVING entity with a DYNAMIC follow goal until within `reach`, the
 * `deadline` elapses, or the target dies/despawns. The old code snapshotted a
 * STATIC coordinate and pathed to it for one 2.5s budget, so a kiting skeleton
 * outran the stale point and the bot gave up after a single chase. GoalFollow
 * with dynamic=true lets pathfinder recompute toward the LIVE entity every tick,
 * so the target is actually run down under the caller's overall timeout.
 *
 * Goal ownership (see attackEntityAction finally): the pursuit installs its own
 * goal, so it YIELDS to a creeper-flee that owns the goal (bot._seiReflexActive)
 * and to a player-knockback stagger window, re-asserting once either clears. The
 * caller's finally releases sprint + the goal.
 *
 * `deadline` is an epoch ms, or a function returning one (read every poll, so
 * a running attack that is extended mid-chase keeps chasing).
 *
 * `outside` (optional) is the guard check (see guardFor): when it says the
 * mob has left the area around the player, the chase returns 'out'.
 *
 * 261206 (quality pass 76): a chase never goes into deep water. It returns
 * 'water' when the target is out of reach in deep water (deepWaterAt), and
 * 'swimming' when she started on dry ground and is now in deep water
 * herself. Either way the follow goal is dropped before it returns, so she
 * does not keep walking in while the caller decides.
 *
 * `opts.followRange` / `opts.pollMs` tune the follow goal and the cadence
 * (the creeper approach stops farther out and checks more often), and
 * `opts.stopIf(live)` returns a reason string to stop on, or null.
 *
 * Returns 'reached' | 'gone' | 'timeout' | 'aborted' | 'out' | 'water' |
 * 'swimming' | whatever `opts.stopIf` returned.
 */
async function pursueUntilInReach(bot, entityId, reach, deadline, signal, outside = null, opts = {}) {
  const followRange = opts.followRange ?? PURSUE_FOLLOW_RANGE
  const pollMs = opts.pollMs ?? PURSUE_POLL_MS
  const stopIf = typeof opts.stopIf === 'function' ? opts.stopIf : null
  const startedWet = inDeepWater(bot)
  let goalOwned = false
  let ourGoal = null
  const dropGoal = (why) => {
    if (ourGoal && bot.pathfinder?.goal === ourGoal) {
      try { bot.pathfinder.setGoal(null) } catch (_) {}
    }
    return why
  }
  while (true) {
    if (signal?.aborted) return 'aborted'
    if (Date.now() > (typeof deadline === 'function' ? deadline() : deadline)) return 'timeout'
    const live = bot.entities?.[entityId]
    if (!live || !live.position) return 'gone'
    const dist = bot.entity?.position?.distanceTo?.(live.position)
    if (typeof dist === 'number' && dist <= reach) return 'reached'
    if (outside && outside(live)) return 'out'
    if (deepWaterAt(bot, live.position)) return dropGoal('water')
    if (!startedWet && inDeepWater(bot)) return dropGoal('swimming')
    const stop = stopIf ? stopIf(live) : null
    if (stop) return dropGoal(stop)
    // Yield the goal to a creeper-flee (Plan 01 mutex), a survival takeover
    // (drowning swim-up / critical-HP retreat — survival.js re-asserts its flee
    // goal on any foreign goal_updated, so fighting it would just waste the
    // pursuit budget), or a stagger window; don't fight them tick-for-tick.
    // Re-assert once they clear.
    if (bot._seiReflexActive || bot._seiSurvivalActive || bot._seiCriticalRetreat || inStaggerWindow(bot)) {
      goalOwned = false
      await sleep(pollMs)
      continue
    }
    // 261012: re-install when something else replaced or cleared the goal
    // (a pathfinder.stop() from another behavior used to leave the chase
    // parked until its timeout, since the goal was only ever set once).
    if (goalOwned && ourGoal && bot.pathfinder?.goal !== ourGoal) goalOwned = false
    if (!goalOwned) {
      try {
        ourGoal = new goals.GoalFollow(live, followRange)
        bot.pathfinder.setGoal(ourGoal, true)
        goalOwned = true
      } catch (_) {}
    }
    await sleep(pollMs)
  }
}

// 260708: a mob that survives the whole batch while the bot swings a stick is
// invisible ineffectiveness — the model happily reports "i'm fighting" while
// doing ~1 damage (Lyra fought a zombie and a skeleton with a stick, at 4hp,
// while the player died twice). When the target is still alive and the held
// item is not a real weapon, say so, and point at the better move: equip the
// weapon already in the inventory if there is one, otherwise craft one.
const WEAPON_RE = /sword|_axe|trident|mace/
export function weakWeaponNote(bot) {
  const held = bot.heldItem?.name ?? null
  if (held && WEAPON_RE.test(held)) return ''
  let owned = null
  try {
    owned = (bot.inventory?.items?.() ?? []).find(it => it?.name && WEAPON_RE.test(it.name))?.name ?? null
  } catch { /* inventory unavailable — keep the generic note */ }
  const fix = owned
    ? `equip your ${owned}`
    : 'craft a weapon when you get the chance'
  return `; you're fighting with ${held ?? 'bare hands'}, which is slow: ${fix}`
}

// 261011 (quality pass 2): "the target left the entity table" is not "it
// died". A mob that walks out of tracking range or despawns disappears the
// same way, and the old result called that "killed zombie (3 hits)" (or the
// bare "target gone", which the model also read as a kill): in the
// combat_night eval she told the player a zombie or skeleton was dead five
// times while it was still around. Death is now only what the server says:
// the entity_status death event (mineflayer 'entityDead') for that entity id.
// 261111 (pass 51): a creeper that leaves the entity table mid-fight blew up
// (mobs this close to a player do not despawn, and the tracking range is far
// past a fight). The result said "NOT confirmed dead, it may still be
// around" while the event text for the same creeper said "it most likely
// exploded" (staleGoneWhy), and the judge flagged her "creeper blew up".
export function goneResult(name, hits, died) {
  if (died) return hits ? `killed ${name} (${hits} hits)` : `${name} died before you hit it`
  const lost = name === 'creeper'
    ? `lost sight of creeper: ${staleGoneWhy('creeper')}, so it is gone`
    : `lost sight of ${name}: it moved out of range or despawned, NOT confirmed dead, it may still be around`
  return hits ? `${hits} hits on ${name}, then ${lost}` : lost
}

// 261022 (pass 24): what the fight cost her. After "killed zombie (4 hits)"
// at 20/20 health she kept telling the player "got hit a little" or "it hit
// me", a flag in most quality compares since pass 6. The hp line in her
// snapshot did not stop it; the result of the fight itself now says it.
// `startHp` is her health when the action began. She usually calls
// attackEntity after a mob has already hit her, so a fight that cost nothing
// can still start below 20; the note says so, or "nothing hurt you ... you
// are at 16/20" would read as a contradiction of the hit she was told about.
export function fightHealthNote(taken, hp, startHp) {
  if (!Number.isFinite(hp)) return ''
  const fmt = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1))
  const now = `${fmt(Math.max(0, hp))}/20`
  if (taken > 0) return `You took ${fmt(taken)} damage in this fight and are at ${now} health.`
  if (Number.isFinite(startHp) && startHp < 20) {
    return `Nothing hurt you in this fight. You were already at ${fmt(Math.max(0, startHp))}/20 health when it started, and you are at ${now} now.`
  }
  return `Nothing hurt you in this fight: you are at ${now} health.`
}

// 261012: say where the nearest one is when a name lookup comes up empty.
// 261202: the name lookup itself now goes out to NAMED_ENTITY_TRACK_RANGE for
// a mob she can see (targeting.js), so the one named here is usually out of
// her sight, and the note says so. A #N handle is not bounded at all.
export function fartherNote(asked, bot) {
  let far = null
  try { far = nearestNamedEntityBeyondBound(asked, bot) } catch { far = null }
  if (!far) return ''
  const p = far.entity.position
  const at = `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}`
  const hidden = far.inSight === false ? ', out of your sight (behind terrain or underground)' : ''
  const tag = handleForEntity(far.entity.id)
  const how = tag
    ? `To go after it, call attackEntity with target "${tag}"; it runs there on its own.`
    : 'To go after it, goTo near it first, then attackEntity.'
  return `. The nearest ${asked} is ${Math.round(far.distance)} blocks away at ${at}${hidden}. ${how}`
}

// 261202 (field report f385bd4a): the player said "kill the skeletons", she
// said there were none, and the player could see them. The result for a name
// that found nothing says how far she looked, so she can tell the player that
// plainly and offer to go look or follow them, instead of "there are none".
export function noTargetResult(asked, bot) {
  const players = Object.keys(bot?.players ?? {}).map((n) => n.toLowerCase())
  if (players.includes(String(asked).toLowerCase())) return `no ${asked} within ${NAMED_ENTITY_TRACK_RANGE} blocks to attack`
  const want = normalizeEntityName(asked, bot)
  if (isKnownEntityName(bot, want) === false) {
    return `no such mob as "${asked}" in Minecraft, so nothing was attacked. Name it by its English id, like zombie, skeleton or wither_skeleton`
  }
  const died = justDiedNote(want, bot)
  if (died) return `no ${want} within ${NAMED_ENTITY_MAX_DIST} blocks to attack${died}${fartherNote(want, bot)}`
  const far = fartherNote(want, bot)
  if (far) return `no ${want} in sight within ${NAMED_ENTITY_TRACK_RANGE} blocks to attack${far}`
  return `no ${want} within ${NAMED_ENTITY_TRACK_RANGE} blocks to attack. That is as far out as you can sense mobs from here, so any ${want} the player can see is farther away than that. Tell them how far you looked, and offer to go look for one or to follow them to it`
}

// 261019 (pass 18): when a mob of that name died or vanished next to her
// moments ago, say so. In the combat_night eval most "no zombie within 16
// blocks" results came from a turn written while the mob was there (her own
// swings, the chained fight or the player finished it during the model call,
// or a creeper blew up), and the bare result read as a failed attack.
export function justDiedNote(asked, bot) {
  let d = null
  try { d = recentLossByName(bot, asked) } catch { d = null }
  if (!d) return ''
  const s = Math.max(1, Math.round(d.age / 1000))
  return d.died
    ? `: the ${asked} that was near you died ${s}s ago, before this call, so that fight is already over`
    : `: the ${asked} that was near you disappeared ${s}s ago, before this call (${staleGoneWhy(asked)}), so there is nothing there to hit`
}

// 261204 (quality pass 74): combat_night 12-04, she had given her sword to
// the player, the player died and it lay 7 blocks from her, and she fought
// two zombies with bread down to 4 hp and died. With no weapon in her bag
// and one on the ground this close, with no hostile standing on it, the
// attack picks it up first (a few seconds' walk).
export const WEAPON_DETOUR_M = 8
const WEAPON_DROP_GUARD_M = 3

/** The nearest weapon lying on the ground within WEAPON_DETOUR_M of her that she may take, else null. */
export function weaponOnGround(bot, maxD = WEAPON_DETOUR_M) {
  const here = bot?.entity?.position
  if (!here) return null
  let best = null
  for (const e of Object.values(bot.entities ?? {})) {
    if (!e?.position || e.isValid === false) continue
    if (!(e.name === 'item' || e.name === 'item_stack')) continue
    const it = droppedItemName(e)
    if (!it || weaponScore(it.name) < 100) continue // a sword, trident or mace
    let d
    try { d = e.position.distanceTo(here) } catch { continue }
    if (!Number.isFinite(d) || d > maxD || e.position.y > here.y + 2) continue
    try { if (givenDropFor(bot, e)) continue } catch { /* not a given one */ }
    const guarded = Object.values(bot.entities).some((m) => m && m !== bot.entity && !m.username && HOSTILE_MOBS.has(m.name) && m.position
      && !isDeadEntity(bot, m) && m.position.distanceTo(e.position) <= WEAPON_DROP_GUARD_M)
    if (guarded) continue
    if (!best || d < best.d) best = { name: it.name, d, pos: e.position }
  }
  return best
}

async function grabNearbyWeapon(bot, config) {
  if (chooseWeapon(bot)) return null
  const drop = weaponOnGround(bot)
  if (!drop) return null
  const res = await pickupAction({ item: drop.name, maxDistance: Math.ceil(drop.d) + 1 }, bot, config)
  if (typeof res === 'string' && /^picked up/.test(res)) return `picked up the ${drop.name} lying ${Math.max(1, Math.round(drop.d))} blocks away first`
  return null
}

export async function attackEntityAction(args, bot, config) {
  const signal = config?.signal
  if (signal?.aborted) return 'aborted'

  let entity = resolveEntity(args, bot)
  if (!entity) {
    if (isStaleHandle(args)) return 'stale target'
    const asked = typeof args?.entity === 'string' ? args.entity : (typeof args?.target === 'string' && !args.target.startsWith('#') ? args.target : null)
    if (!asked) return 'target gone'
    return noTargetResult(asked, bot)
  }

  // Refuse Players unless PvP mode is ON (bot._seiPvp, toggled by the setPvp
  // tool). When OFF this keeps the original refusal + message; when ON the
  // player is a legal target so the companion can spar (Task 2a).
  if ((entity.type === 'player' || entity.username) && !bot._seiPvp) return 'cannot attack player — PvP spar mode is off; if they asked to fight/spar, call setPvp({enabled:true}) first, then attack'

  // Refuse item-class entities. Dropped items, xp
  // orbs, and global entities (lightning) cannot die — the dispatch wastes
  // iterations chasing them and the model never learns they are non-targets
  // unless we surface a clear refusal here. The `entity.name === 'item'`
  // check covers mineflayer versions where dropped items report differently.
  if (entity.type === 'object' || entity.name === 'item') {
    const label = entity.name === 'item' ? 'item' : (entity.name ?? 'object')
    return `cannot attack ${label} (dropped item entity)`
  }
  if (entity.type === 'orb') {
    return 'cannot attack xp orb'
  }
  if (entity.type === 'global') {
    return 'cannot attack global entity'
  }

  // 261211 (quality pass 80): a mob she could not reach out in deep water a
  // moment ago and that is still in the water is not gone after again. A
  // call by type goes to another one of that type when there is one.
  if (!(entity.type === 'player' || entity.username) && stillUnreachable(bot, entity)) {
    const other = reachableSameName(bot, entity, args)
    if (!other) return knownUnreachableMobResult(bot, entity)
    entity = other
  }
  const name = entity.name ?? entity.displayName ?? 'entity'
  const mobTarget = !(entity.type === 'player' || entity.username)
  const startHp = bot.health
  // 261204 (pass 74 rework): at critical health she still fights a mob on
  // her or on the player (lowHpMustFight); one farther off she leaves.
  const lowAtStart = mobTarget && Number.isFinite(startHp) && startHp > 0 && startHp <= CRITICAL_HP
  const lowWhy = lowAtStart ? lowHpMustFight(bot, entity) : null
  if (lowAtStart && !lowWhy) {
    const d = blocksFrom(bot, entity)
    const owner = ownerLabelOf(bot)
    return `did not attack ${name}: you are at ${Math.round(startHp)} health, two hits from dying, and the ${name} is ${d != null ? `${d} blocks from you` : 'away from you'}${owner ? ` and not on ${owner}` : ''}, so you did not go after it. ${lowHpAdvice(bot)}${ownerGapNote(bot)}`
  }
  // 261204 (quality pass 74): no weapon on her and one lying close by: pick
  // it up before the first swing (mobs only).
  let weaponNote = null
  if (mobTarget) {
    try { weaponNote = await grabNearbyWeapon(bot, config) } catch { weaponNote = null }
    if (signal?.aborted) return 'aborted'
  }
  // 261204 (pass 74 rework): after a death took her weapon, a hostile that
  // is not on her or the player is not worth 1-damage punches. In the paired
  // eval she fist-fought zombies and spiders 20+ blocks from the player and
  // died each time. One on her or on the player she still hits (a mob turns
  // on whoever hits it).
  if (mobTarget && HOSTILE_MOBS.has(name) && !lowWhy) {
    let unarmed = false
    try { unarmed = lostWeaponUnarmed(bot) } catch { unarmed = false }
    if (unarmed && !lowHpMustFight(bot, entity)) {
      const d = blocksFrom(bot, entity)
      const owner = ownerLabelOf(bot)
      return `did not attack ${name}: you have no weapon since you died, so your swings do 1 damage, and the ${name} is ${d != null ? `${d} blocks from you` : 'away from you'}${owner ? ` and not on ${owner}` : ''}. Get your weapon back while nothing stands by it (the weapon line in your snapshot says where it lies)${owner ? `, and otherwise stay at ${owner}'s side` : ''}.${ownerGapNote(bot)}`
    }
  }
  // 261011: hold the best weapon owned before the first swing (mobs only).
  if (mobTarget) {
    try { await equipBestWeapon(bot) } catch {}
    if (signal?.aborted) return 'aborted'
  }
  const times = clampTimes(args.times)
  const timeoutMs = args.timeout_ms ?? config?.attack_timeout_ms ?? DEFAULT_TIMEOUT_MS
  const actionStartedAt = Date.now()
  // 261011 quality pass 2: death is only what the server says (entityDead),
  // tracked per entity id so a follow-on target (below) has its own record.
  const deadIds = new Set()
  const onDead = (e) => { if (e?.id != null) deadIds.add(e.id) }
  try { bot.on?.('entityDead', onDead) } catch (_) {}
  // Health lost during this action, summed per drop so regen mid-fight does
  // not hide a hit (fightHealthNote).
  // minHp catches a death mid-fight: the respawn puts health back to 20, and
  // the note would then read as a fight she walked away from.
  let lastHp = startHp
  let minHp = startHp
  let taken = 0
  const onHealth = () => {
    const hp = bot.health
    if (Number.isFinite(hp) && Number.isFinite(lastHp) && hp < lastHp) taken += lastHp - hp
    if (Number.isFinite(hp) && !(hp >= minHp)) minHp = hp
    lastHp = hp
  }
  try { bot.on?.('health', onHealth) } catch (_) {}
  let currentId = entity.id
  let run = null
  try {
    // Set anti-stuck movements once for the whole engagement (pursueUntilInReach
    // installs GoalFollow against these). goTo resets movements on its next call.
    try { bot.pathfinder?.setMovements?.(pursuitMovements(bot)) } catch (_) {}
    // Owner defense: the first target is a hostile and the owner is known.
    // Then a second hostile near her gets one hit on the way (see tagOther).
    const ownerMode = mobTarget && HOSTILE_MOBS.has(name) && ownerEntityOf(bot) != null
    // 261019 (pass 18): `budget` is the swings this whole action may take
    // (first target plus any it chains to) and `used` the swings so far. Both
    // live on ctx so a repeat call for the same fight can add swings and a
    // fresh time window (extendAttackRun) instead of aborting and restarting.
    const ctx = {
      bot, signal, timeoutMs, startHp, deadIds, ownerMode, tagged: new Set([entity.id]), tags: 0,
      guard: guardFor(bot, args, ownerMode), holding: false,
      budget: times, used: 0, fightStartedAt: actionStartedAt,
      hardDeadline: actionStartedAt + timeoutMs * MAX_ACTION_WINDOWS,
      currentId,
    }
    run = { open: true, ctx, name, mobTarget }
    bot._seiAttackRun = run
    let result = await fightOne(entity, ctx)
    // 261012 (pass 4a): a kill with swings left over while the player still
    // has a hostile on them goes straight on to that one. In the
    // protect_player eval the turn after the first kill took 1-2s (once it
    // only said "zombie's dead, you good?" and ended), and the second zombie
    // killed the 4 hp player in that gap.
    while ((result.died || result.switchTo) && ctx.used < ctx.budget && HOSTILE_MOBS.has(name) && !signal?.aborted) {
      // Past the action's hard cap a next target would time out before its
      // first swing and read as "timeout attacking zombie" on a mob in reach.
      if (Date.now() + SWING_DELAY_MS >= ctx.hardDeadline) break
      const switching = !!result.switchTo
      const next = switching ? result.switchTo : (pickHostileForOwner(bot, (e) => chainable(bot, e), {
        ownerRadius: CHAIN_OWNER_RADIUS, excludeIds: deadIds,
      }) ?? nearestTagged(bot, ctx))
      if (!next || next.id === currentId) break
      // At critical health only a mob on her or on the player (pass 74 rework).
      if (Number.isFinite(bot.health) && bot.health <= CRITICAL_HP && !lowHpMustFight(bot, next)) break
      // Guarding the player: the chain only goes on to a mob by them.
      if (!switching && ctx.guard && !nearPlayer(bot, next)) break
      if (switching) ctx.switches = (ctx.switches ?? 0) + 1
      currentId = next.id
      ctx.currentId = next.id
      ctx.tagged.add(next.id)
      const r = await fightOne(next, ctx)
      result = { ...r, text: switching ? `${result.text}: ${r.text}` : `${result.text}. Then went for the next ${next.name ?? 'mob'}: ${r.text}` }
    }
    run.open = false
    if (ctx.tags > 0) {
      const one = ctx.tags === 1
      result = { ...result, text: `${result.text.replace(/\.+$/, '')}. You also hit ${one ? 'another hostile' : `${ctx.tags} other hostiles`} once on the way, so ${one ? 'it should be' : 'they should be'} coming after you now` }
    }
    // A mob fight that ran its course says what it cost her. An abort or the
    // critical-health stop (which already names her health) does not.
    // A death during the action gets no note either.
    if (mobTarget && !signal?.aborted && !/^aborted|then stopped: you are down to/.test(result.text)) {
      onHealth()
      if (!bot.on && Number.isFinite(startHp) && Number.isFinite(bot.health)) taken = Math.max(0, startHp - bot.health)
      const died = Number.isFinite(minHp) && minHp <= 0
      const note = died ? '' : fightHealthNote(taken, bot.health, startHp)
      if (note) result = { ...result, text: `${result.text.replace(/\.+$/, '')}. ${note}` }
    }
    // 261204 (pass 74 rework): she fought at critical health because the mob
    // was on her or the player; say so, so the turn knows why it went ahead.
    if (lowWhy && !signal?.aborted) {
      const owner = ownerLabelOf(bot) ?? 'the player'
      result = { ...result, text: `${result.text.replace(/\.+$/, '')}. You fought at low health because the ${name} was ${lowWhy === 'on you' ? 'right on you' : `on ${owner}`}, and walking off would have given it free hits.` }
    }
    return weaponNote ? `${weaponNote}. ${result.text}` : result.text
  } finally {
    // Release the sprint + pursuit goal we installed. NEVER yank a creeper-flee's
    // goal (bot._seiReflexActive) OR a survival takeover's flee goal
    // (bot._seiSurvivalActive / _seiCriticalRetreat): those own the goal and
    // restore/re-assert it themselves, so nulling it here would just wipe an
    // active flee (survival re-asserts on goal_updated, but the wipe is a needless
    // race). When none is active, clearing to null lets the 1s follow tick
    // (follow.js) re-install GoalFollow(owner) if a follow target is set — the
    // single-owner restore convention.
    try { bot.setControlState?.('sprint', false) } catch (_) {}
    // Restore the default Movements. We swapped in pursuitMovements (digCost=8,
    // maxDropDown=4) globally for the chase; the pathfinder keeps whatever
    // Movements were last set, and follow.js installs its bare `new Movements`
    // only ONCE at startFollow (it re-installs GoalFollow each tick WITHOUT
    // resetting movements). So without this the companion would trail with
    // pursuit movements (permitting larger drops) after every fight until the
    // next goTo() reset them. Reset here so they never leak past the engagement.
    try { bot.pathfinder?.setMovements?.(followMovements(bot)) } catch (_) {}
    if (!bot._seiReflexActive && !bot._seiSurvivalActive && !bot._seiCriticalRetreat) {
      try { bot.pathfinder?.setGoal?.(null) } catch (_) {}
    }
    if (bot._seiOffensiveTarget === currentId) bot._seiOffensiveTarget = null
    if (run) run.open = false
    if (bot._seiAttackRun === run) bot._seiAttackRun = null
    try { bot.removeListener?.('entityDead', onDead) } catch (_) {}
    try { bot.removeListener?.('health', onHealth) } catch (_) {}
  }
}

/**
 * 261019 (quality pass 18): a repeat attackEntity call for the fight that is
 * already running. In the combat_night eval she aborted her own running
 * attack 27 times in 10 runs by calling attackEntity again from a mid-action
 * turn (a player line or a hit), nearly always on the mob it was already
 * on. Each restart threw away the swing rhythm, and some came back as "no
 * zombie within 16 blocks" because the first call had already killed it.
 *
 * Same fight means the mob the run is on now: by #handle, entity_id, or its
 * name (a player's username in a spar). For that, the running attack gets
 * the new call's swings added (up to the same 10 cap) and a fresh timeout
 * window, and this returns the result line for the repeat call. Anything
 * else returns null, and the new call replaces the running one as before.
 *
 * @returns {string|null}
 */
export function continueAttack(bot, running, use) {
  if (running?.name !== 'attackEntity' || use?.name !== 'attackEntity') return null
  const run = bot?._seiAttackRun
  if (!run?.open) return null
  const ctx = run.ctx
  // An attack that is being torn down (stop, pause, preempt) or is about to
  // hit its hard cap cannot keep going: let the call start a fresh attack
  // instead of answering "it keeps going" for a fight that is ending.
  if (ctx.signal?.aborted) return null
  if (Date.now() + SWING_DELAY_MS >= ctx.hardDeadline) return null
  const live = bot.entities?.[ctx.currentId]
  if (!live || ctx.deadIds.has(ctx.currentId) || isDeadEntity(bot, live)) return null
  const args = use.input ?? {}
  const same = sameFight(bot, live, args)
  if (!same && !sameKindInReach(bot, live, args)) return null
  ctx.budget = Math.max(ctx.budget, ctx.used + clampTimes(args.times))
  ctx.fightStartedAt = Date.now()
  const label = live.username ?? live.name ?? 'mob'
  const left = ctx.budget - ctx.used
  const swings = `${ctx.used} ${ctx.used === 1 ? 'swing' : 'swings'} so far`
  if (same) return `your attackEntity is already on that ${label} (${swings}), so it keeps going with up to ${left} more instead of starting over. Its result comes when the fight ends.`
  const next = attackRunState(bot)?.next
  const owner = ownerLabelOf(bot)
  const after = next && owner ? `, and after this kill it goes on by itself to the next one near ${owner}` : ''
  return `your attackEntity is already swinging at ${aMob(label)} next to you (${swings}), so it keeps going with up to ${left} more instead of switching${after}. To go for one ${label} in particular, call attackEntity with its # handle. Its result comes when the fight ends.`
}

// 261106 (quality pass 44): a repeat call by mob name while the running attack
// is swinging at a mob of that name within reach, near the player. In the combat_night eval
// (11-03 scorecard and the 10-31/11-02 compares) 16 of 22 attacks she aborted
// herself were replaced by attackEntity on the same kind of mob, nearly
// always "zombie" while she was already hitting a zombie ("aborted after 1/8
// hits", "after 5/8 hits"). The name resolved to a second zombie nearer the
// player, so the swing rhythm restarted on a mob the running attack would
// have gone on to after the kill anyway. A # handle (or an entity_id) still
// names one mob and switches to it, and so does the name when the mob she is
// hitting is not near the player (she chased it away from them).
const SAME_KIND_NEAR_OWNER = 8
// Swing reach plus the knockback a hit gives a mob between two swings.
const SAME_KIND_REACH = 5
function sameKindInReach(bot, live, args) {
  if (!live || live.username || live.type === 'player') return false
  const asked = typeof args?.entity === 'string' ? args.entity
    : (typeof args?.target === 'string' && !args.target.startsWith('#') ? args.target : null)
  if (!asked || args?.entity_id != null) return false
  if (String(asked).trim().toLowerCase() !== String(live.name ?? '').toLowerCase()) return false
  let d = null
  try { d = bot.entity?.position?.distanceTo?.(live.position) } catch { d = null }
  if (!(typeof d === 'number' && Number.isFinite(d) && d <= SAME_KIND_REACH)) return false
  const owner = ownerEntityOf(bot)
  if (!owner?.position) return true
  let dOwner = null
  try { dOwner = live.position.distanceTo(owner.position) } catch { dOwner = null }
  return typeof dOwner === 'number' && Number.isFinite(dOwner) && dOwner <= SAME_KIND_NEAR_OWNER
}

function ownerLabelOf(bot) {
  const o = ownerEntityOf(bot)
  return o?.username ?? null
}

/**
 * 261106 (quality pass 44): the running attackEntity right now, for the
 * snapshot and the defend turn. Null when no attack is running.
 *
 * In the combat_night eval (11-03 scorecard, combat_night-01 02:29) the mob
 * her attack was chasing stood in the river, where the line-of-sight filter
 * hides it from the entity list. Her snapshot showed "in_flight:
 * attackEntity(zombie)", no zombie, "aggro: none" and "recent_events: zombie
 * died", so she told the player "zombies are down" and called goTo back to
 * them ("I'll head back toward them while the swing finishes"). The goTo
 * ended the fight with two zombies 8 blocks from the player.
 *
 * @returns {{ targetId:number|null, kills:number, next:any|null }|null}
 */
export function attackRunState(bot) {
  const run = bot?._seiAttackRun
  if (!run?.open || !run.ctx) return null
  const ctx = run.ctx
  if (ctx.signal?.aborted) return null
  const live = bot.entities?.[ctx.currentId]
  const alive = !!live && !ctx.deadIds.has(ctx.currentId) && !isDeadEntity(bot, live)
  let kills = 0
  for (const id of ctx.tagged) if (ctx.deadIds.has(id)) kills++
  // What the chain after a kill would pick now (see attackEntityAction).
  let next = null
  if (run.mobTarget && HOSTILE_MOBS.has(run.name) && ctx.used < ctx.budget) {
    try {
      next = pickHostileForOwner(bot, (e) => chainable(bot, e), {
        ownerRadius: CHAIN_OWNER_RADIUS, excludeIds: new Set([...ctx.deadIds, ctx.currentId]),
      })
    } catch { next = null }
  }
  return {
    targetId: alive ? ctx.currentId : null,
    kills,
    next,
    // Waiting by the player for this mob to come in (guard, see guardFor).
    holding: alive && ctx.holding ? { name: live.name ?? 'mob', zone: guardZone(bot, live) } : null,
  }
}

const blocks = (d) => { const n = Math.round(d); return `${n} ${n === 1 ? 'block' : 'blocks'}` }
const aMob = (label) => `${/^[aeiou]/i.test(String(label)) ? 'an' : 'a'} ${label}`

/**
 * The text the snapshot's in_flight line gets while attackEntity runs: the
 * kills so far and where the chain goes next. Empty string when there is
 * neither. The mob it is on is in the entity list (pinned there, see
 * snapshot.js). It leaves out the fight's distance and that a new action
 * replaces this one (the reply frame already says that): in the pass 44 probe
 * both made her finish a fight 19 blocks from a hurt player who asked her to
 * come back (goes to them 16/24 on dev, 8/24 with that text, 7/12 without).
 *
 * @param {ReturnType<typeof attackRunState>} state
 * @param {any} bot
 * @param {string|null} ownerLabel  the player's name as the snapshot shows it
 */
export function attackInFlightSuffix(state, bot, ownerLabel) {
  if (!state) return ''
  let text = state.kills > 0 ? `, ${state.kills} killed so far.` : ''
  if (state.holding && ownerLabel) {
    const lead = `back by ${ownerLabel}, waiting for the ${state.holding.name} to come within ${state.holding.zone} blocks of them again, then it fights it there.`
    text += text ? ` ${lead[0].toUpperCase()}${lead.slice(1)}` : `, ${lead}`
  }
  const nx = state.next
  if (nx?.position && ownerLabel) {
    let d = null
    try { d = nx.position.distanceTo(ownerEntityOf(bot)?.position) } catch { d = null }
    const where = typeof d === 'number' && Number.isFinite(d) ? `${blocks(d)} from ${ownerLabel}` : `near ${ownerLabel}`
    const lead = state.targetId != null ? 'after this kill it' : 'it'
    text += text ? ` ${lead[0].toUpperCase()}${lead.slice(1)}` : `, ${lead}`
    text += ` goes on by itself to the ${nx.name ?? 'mob'} ${where}.`
  }
  return text
}

/**
 * The defend turn's data when the turn is written (index.js eventAddendum):
 * a hit on the player by the mob her running attackEntity is on reads as
 * handled by that action, and says when the attack will go on to another one
 * on them. In the combat_night eval (11-03 scorecard, combat_night-02 02:17)
 * the defend event fired before her attack started and was read 0.1s after:
 * "you are ALREADY swinging at it ... 1 more hostile mob on them that nothing
 * is swinging at ... call attackEntity on another one". She did, which ended
 * the attack after 1 hit, and the next turn did the same again.
 */
export function withAttackRunState(bot, event, data) {
  if (event !== 'sei:attacked' || !data || typeof data !== 'object') return data
  if (data.attackerKind !== 'defend' || data.threat || data.unarmed) return data
  let state = null
  try { state = attackRunState(bot) } catch { state = null }
  if (!state || state.targetId == null) return data
  if (data.attacker?.id !== state.targetId) return data
  return { ...data, engaged: true, actionOnIt: true, runGoesOn: state.next != null }
}

// The repeat call is on the running fight when a fresh attackEntity with the
// same arguments would pick the same mob: same id or #handle, or a name whose
// lookup (owner-threat first, then nearest) lands on it. With two zombies
// around, "zombie" can point at the one on the player; that call still
// switches targets as before.
function sameFight(bot, live, args) {
  let picked = null
  try { picked = resolveEntity(args, bot) } catch { picked = null }
  return !!picked && picked.id === live.id
}

// After a kill, attackEntity moves on to a hostile within this many blocks of
// the player (the owner-threat watch radius, combat.js).
const CHAIN_OWNER_RADIUS = 12
// What the chain after a kill may go on to: not a mob melee is unsafe on
// (NO_AUTO_ENGAGE), and (261206, pass 76) not one out in deep water, which
// she does not swim after.
function chainable(bot, e) {
  return !NO_AUTO_ENGAGE.has(e.name) && !deepWaterAt(bot, e.position)
}

// 261126 (quality pass 64c): a fight she starts by the player stays by them.
// combat_night free play: she told the scared player "i'm right here" or
// "i'm not going far, promise", then the attack chased a skeleton or spider
// that kept backing off until she was 23-28 blocks from them (11-25 pass 64b
// compare 03-A, 11-24 pass 63 01-A/02-A), or went on after a kill to a mob
// she had tagged far out. The judge's top off class was this
// say-then-do-opposite. A hard stop on the chase (pass 64b leash) read as
// giving up: the fight ended with the mob alive and coming back, and she
// called it again at once. Here the fight keeps going and only the place
// changes: when the mob gets farther from the player than its guard zone,
// she goes back to their side and waits there, and fights it when it comes
// back in (a skeleton comes back to shoot, a zombie walks to them).
//
// The zone is set the first time a fight goes for that mob: GUARD_RADIUS
// from the player (16 for a mob that shoots), or a few blocks past where the
// mob stood then, up to GUARD_MAX. So a mob she was sent out to is still
// reached; it just cannot pull her farther out than that, and calling the
// attack again on it keeps the same zone. On for owner defense (a hostile,
// player known) when she is within GUARD_RADIUS of the player as the attack
// starts. An entity_id (internal callers) is unguarded.
const GUARD_RADIUS = CHAIN_OWNER_RADIUS
// A skeleton shoots from about 15 blocks, so it is a threat that far out.
const GUARD_RADIUS_RANGED = 16
const GUARD_SLACK = 4
// 261204 (quality pass 74): 16, was 24. combat_night 12-04: from the scared
// player's side she ran 20 blocks out to two zombies still 19-21 blocks from
// them, hit two more on the way and came back at 10 hp. A zombie that far
// out walks in to the player; she meets it there.
const GUARD_MAX = 16
const GUARD_ZONE_TTL_MS = 60000
const RANGED_HOSTILES = new Set(['skeleton', 'stray', 'bogged', 'pillager', 'witch'])
const HOLD_FOLLOW_RANGE = 2

export function guardRadiusFor(name) {
  return RANGED_HOSTILES.has(name) ? GUARD_RADIUS_RANGED : GUARD_RADIUS
}

function ownerDistance(bot, pos) {
  const owner = ownerEntityOf(bot)
  if (!owner?.position || !pos) return null
  try {
    const d = pos.distanceTo(owner.position)
    return Number.isFinite(d) ? d : null
  } catch { return null }
}

function guardFor(bot, args, ownerMode) {
  if (!ownerMode) return false
  if (args?.entity_id != null) return false
  const d = ownerDistance(bot, bot.entity?.position)
  return d != null && d <= GUARD_RADIUS
}

/** This mob's guard zone (blocks from the player), set the first time a fight goes for it. */
function guardZone(bot, live) {
  const now = Date.now()
  const zones = bot._seiGuardZones instanceof Map ? bot._seiGuardZones : (bot._seiGuardZones = new Map())
  for (const [id, z] of zones) if (now - z.at > GUARD_ZONE_TTL_MS) zones.delete(id)
  const had = zones.get(live?.id)
  if (had) return had.zone
  const d = ownerDistance(bot, live?.position)
  const base = guardRadiusFor(live?.name)
  const zone = d == null ? base : Math.min(GUARD_MAX, Math.max(base, Math.ceil(d) + GUARD_SLACK))
  if (live?.id != null) zones.set(live.id, { zone, at: now })
  return zone
}

/** The mob is farther from the player than its guard zone. False when the player is not in view. */
function outsideGuard(bot, live) {
  const d = ownerDistance(bot, live?.position)
  return d != null && d > guardZone(bot, live)
}

/** The mob is within the plain guard radius of the player (a chain target after a kill). */
function nearPlayer(bot, e) {
  const d = ownerDistance(bot, e?.position)
  return d == null || d <= guardRadiusFor(e?.name)
}

/**
 * Stay at the player's side while the mob is out past the guarded area.
 * Returns 'in' once it is inside it (or in her reach, or the player is out
 * of view), else 'gone' | 'timeout' | 'aborted'. Same goal-ownership rules as
 * pursueUntilInReach.
 */
async function holdByOwner(bot, entityId, deadline, signal, leave = null) {
  let ourGoal = null
  while (true) {
    if (signal?.aborted) return 'aborted'
    if (Date.now() > deadline()) return 'timeout'
    if (leave && leave()) return 'switch'
    const live = bot.entities?.[entityId]
    if (!live || !live.position) return 'gone'
    const dist = bot.entity?.position?.distanceTo?.(live.position)
    if (typeof dist === 'number' && dist <= REACH) return 'in'
    if (!outsideGuard(bot, live)) return 'in'
    const owner = ownerEntityOf(bot)
    if (!owner) return 'in'
    if (bot._seiReflexActive || bot._seiSurvivalActive || bot._seiCriticalRetreat || inStaggerWindow(bot)) {
      ourGoal = null
      await sleep(PURSUE_POLL_MS)
      continue
    }
    if (!ourGoal || bot.pathfinder?.goal !== ourGoal) {
      try {
        ourGoal = new goals.GoalFollow(owner, HOLD_FOLLOW_RANGE)
        bot.pathfinder.setGoal(ourGoal, true)
      } catch (_) {}
    }
    // Face the mob while standing by them (not while walking: the
    // pathfinder steers by yaw).
    try {
      const dOwner = bot.entity.position.distanceTo(owner.position)
      if (dOwner <= HOLD_FOLLOW_RANGE + 1) bot.lookAt?.(live.position.offset(0, live.height ? live.height * 0.5 : 0.5, 0), true)
    } catch (_) {}
    await sleep(PURSUE_POLL_MS)
  }
}

function heldResult(bot, id, name, hits, of) {
  const owner = ownerLabelOf(bot) ?? 'the player'
  const d = ownerDistance(bot, bot.entities?.[id]?.position)
  const where = d != null ? `${blocks(d)} from ${owner}` : `away from ${owner}`
  if (hits) return `${hits}/${of} hits on ${name}, then it backed off to ${where}, so you went back to ${owner} and waited there instead of following it farther. It is still alive`
  return `the ${name} stayed out at ${where}, so you waited by ${owner} instead of following it farther. It is still alive`
}

// 261204 (quality pass 74): while she runs after a mob that is away from the
// player, another one reaches them. combat_night 12-04: she chased a
// drowned she never reached for 12s while a zombie killed the player beside
// her. A hostile this close to the player, while hers is farther out than
// ON_OWNER_M + ON_OWNER_SLACK, takes over the fight (the swings left go on
// to it, like the chain after a kill).
const ON_OWNER_M = 3
const ON_OWNER_SLACK = 2
const MAX_SWITCHES = 3

/** A live hostile on the player while the current target is away from them, else null. */
export function mobOnOwner(bot, currentId) {
  const owner = ownerEntityOf(bot)
  if (!owner?.position) return null
  const cur = bot.entities?.[currentId]
  let dCur = Infinity
  try { if (cur?.position) dCur = cur.position.distanceTo(owner.position) } catch { dCur = Infinity }
  if (dCur <= ON_OWNER_M + ON_OWNER_SLACK) return null
  let best = null
  for (const e of Object.values(bot.entities ?? {})) {
    if (!e?.position || e === bot.entity || e === owner || e.username || e.id === currentId) continue
    if (!HOSTILE_MOBS.has(e.name) || NO_AUTO_ENGAGE.has(e.name) || isDeadEntity(bot, e)) continue
    let d
    try { d = e.position.distanceTo(owner.position) } catch { continue }
    if (Number.isFinite(d) && d <= ON_OWNER_M && (!best || d < best.d)) best = { entity: e, d }
  }
  return best?.entity ?? null
}

// 261012 (pass 4a): a mob only turns on whoever hits it, so while she fights
// one, a second hostile walks on to the player. In the protect_player eval
// the second zombie reached the 10 hp player in every trial, and the
// successes ended with the player at 1-4 hp. One hit on it on the way moves
// it onto her as well.
const TAG_RADIUS = 6       // only a mob this close to her (a step or two away)
const TAG_CHASE_MS = 2000  // and only if she reaches it this fast

/**
 * Give one hit to a hostile near her that she has not hit yet in this action
 * and that is near the owner (pickHostileForOwner's radius). Returns true when
 * a swing landed. Restores this action's offensive-target flag either way.
 */
async function tagOther(currentId, ctx) {
  const { bot, signal, deadIds, tagged } = ctx
  const me = bot.entity?.position
  if (!me) return false
  const exclude = new Set([...deadIds, ...tagged, currentId])
  const other = pickHostileForOwner(bot, (e) => {
    if (NO_AUTO_ENGAGE.has(e.name)) return false
    try { return e.position.distanceTo(me) <= TAG_RADIUS } catch { return false }
  }, { excludeIds: exclude })
  if (!other) return false
  tagged.add(other.id)
  bot._seiOffensiveTarget = other.id
  try {
    const d = me.distanceTo(other.position)
    if (d > REACH) {
      const res = await pursueUntilInReach(bot, other.id, REACH, Date.now() + TAG_CHASE_MS, signal)
      if (res !== 'reached') return false
    }
    const live = bot.entities?.[other.id]
    if (!live || deadIds.has(other.id)) return false
    bot.lookAt?.(live.position.offset(0, live.height ? live.height * 0.5 : 0.5, 0), true)
    bot.attack(live)
    noteFought(bot, live.id)
    clearUnreachableMob(bot, live.id)
    noteCombat(bot)
    bot.swingArm?.()
    ctx.tags++
    return true
  } catch {
    return false
  } finally {
    // Only restore our own flag: a newer attack may have claimed it meanwhile.
    if (bot._seiOffensiveTarget === other.id) bot._seiOffensiveTarget = currentId
  }
}

/** The nearest living mob she hit in this action (it is coming for her), within 16 blocks. */
function nearestTagged(bot, ctx) {
  const me = bot.entity?.position
  if (!me) return null
  let best = null
  for (const id of ctx.tagged) {
    if (ctx.deadIds.has(id)) continue
    const e = bot.entities?.[id]
    if (!e?.position || isDeadEntity(bot, e) || deepWaterAt(bot, e.position)) continue
    let d
    try { d = e.position.distanceTo(me) } catch { continue }
    if (Number.isFinite(d) && d <= 16 && (!best || d < best.d)) best = { e, d }
  }
  return best?.e ?? null
}

// ── 261206 (quality pass 76): water ────────────────────────────────────────
// pass74b combat_night: she chased a drowned out into the sea, the player
// came after her and drowned. A mob out in deep water is the water's, not
// hers: she waits on dry ground for it to come back out, and a chase that
// gets her into deep water ends with a swim back to shore.
const SHORE_HOLD_MS = 4000
const SWIM_BACK_MS = 8000

/** True when a safety behavior owns the pathfinder goal (never touch it then). */
function goalOwnedElsewhere(bot) {
  return !!(bot._seiReflexActive || bot._seiSurvivalActive || bot._seiCriticalRetreat)
}

/** Drop a follow goal still tracking this entity (a chase that reached it), so she does not walk in after it. */
function dropFollowOn(bot, entityId) {
  if (goalOwnedElsewhere(bot)) return
  const g = bot.pathfinder?.goal
  if (g instanceof goals.GoalFollow && g.entity?.id === entityId) {
    try { bot.pathfinder.setGoal(null) } catch (_) {}
  }
}

/**
 * Wait on dry ground while the target is out in deep water: up to
 * SHORE_HOLD_MS (and the fight's deadline). 'in' = it came into swing reach,
 * 'land' = it left the deep water, else 'gone' | 'aborted' | 'timeout'.
 */
async function holdAtShore(bot, entityId, deadline, signal) {
  dropFollowOn(bot, entityId)
  const until = Math.min(Date.now() + SHORE_HOLD_MS, deadline())
  while (true) {
    if (signal?.aborted) return 'aborted'
    const live = bot.entities?.[entityId]
    if (!live?.position) return 'gone'
    const d = bot.entity?.position?.distanceTo?.(live.position)
    if (typeof d === 'number' && d <= REACH) return 'in'
    if (!deepWaterAt(bot, live.position)) return 'land'
    if (Date.now() >= until) return 'timeout'
    const waited = await sleepOrAbort(PURSUE_POLL_MS, signal)
    if (waited === 'aborted') return 'aborted'
  }
}

/** The result when the target stayed out in deep water. */
export function inWaterResult(bot, entityId, name, hits, of) {
  const d = blocksFrom(bot, bot.entities?.[entityId])
  const owner = ownerLabelOf(bot)
  const where = `deep water${d != null ? ` ${d} blocks from you` : ''}`
  const head = hits ? `${hits}/${of} hits on ${name}, then it went out into ${where}` : `the ${name} is out in ${where}`
  return `${head}, so you stayed on dry ground instead of swimming after it. It is still alive. In deep water it has the upper hand and you could drown, so fight it if it comes back onto land${owner ? `, and keep ${owner} out of the water too` : ''}.${ownerGapNote(bot)}`
}

/**
 * 261211 (quality pass 80): " You are N blocks from Alex." for a fight
 * result that did not happen or ended early, or '' when the player is not in
 * view. In the 12-11 scorecard she said "i'm right here" and "almost to
 * you" while 20 blocks off; the line after a failed fight now has the real
 * gap to go on.
 */
export function ownerGapNote(bot) {
  const owner = ownerEntityOf(bot)
  if (!owner?.position || !bot?.entity?.position) return ''
  let d
  try { d = bot.entity.position.distanceTo(owner.position) } catch { return '' }
  if (!Number.isFinite(d)) return ''
  const label = owner.username ?? 'the player'
  return d < 2.5 ? ` You are right next to ${label}.` : ` You are ${Math.round(d)} blocks from ${label}.`
}

/** A fight that ended because the mob stayed out in deep water: note the mob (unreachable.js). */
function noteWaterEnd(bot, entityId, text) {
  if (!/^aborted/.test(String(text))) {
    const live = bot.entities?.[entityId]
    noteUnreachableMob(bot, live ?? { id: entityId }, 'deep water')
  }
  return text
}

/** The note on a mob that is still in the water and out of her reach, with her distance to it, else null. */
function stillUnreachable(bot, entity) {
  const note = unreachableMob(bot, entity)
  if (!note || note.why !== 'deep water' || !entity?.position) return null
  if (!inWaterAt(bot, entity.position) && !deepWaterAt(bot, entity.position)) return null
  let dist
  try { dist = bot.entity.position.distanceTo(entity.position) } catch { return null }
  if (!Number.isFinite(dist) || dist <= REACH) return null
  return { note, dist }
}

/**
 * 261211 (quality pass 80): the noted mob (a fight on it ended in the last
 * minute because it stayed out in deep water) is still in the water and out
 * of reach: the refusal, else null. The 12-11 scorecard combat_night-02 went
 * for the same drowned three times in 20 s (each a walk to the bank, a 4 s
 * wait and "still alive"), and a zombie 14 blocks out in deep water once.
 */
export function knownUnreachableMobResult(bot, entity) {
  const still = stillUnreachable(bot, entity)
  if (!still) return null
  const { note, dist } = still
  const ago = agoWords(Date.now() - note.last)
  noteUnreachableMob(bot, entity, note.why)
  const tries = note.tries + 1
  const name = entity.name ?? note.name
  const owner = ownerEntityOf(bot)
  let fromOwner = ''
  if (owner?.position) {
    try {
      const o = entity.position.distanceTo(owner.position)
      if (Number.isFinite(o)) fromOwner = ` and ${Math.max(1, Math.round(o))} from ${owner.username ?? 'the player'}`
    } catch { fromOwner = '' }
  }
  return `did not go after the ${name}: it is the one you could not reach out in deep water ${ago} ago (this is try ${tries}), and it is still in the water ${Math.max(1, Math.round(dist))} blocks from you${fromOwner}. Fight it when it comes onto land or into your reach.${ownerGapNote(bot)}`
}

/**
 * The call named a mob type and the one it resolved to is a noted mob still
 * out in the water: the nearest other mob of that type within the name
 * lookup bound that is not in deep water, else null.
 */
function reachableSameName(bot, entity, args) {
  const byName = typeof args?.entity === 'string' || (typeof args?.target === 'string' && !args.target.startsWith('#'))
  if (!byName || args?.entity_id != null || !entity?.name) return null
  const me = bot.entity?.position
  if (!me) return null
  let best = null
  let bestD = Infinity
  for (const e of Object.values(bot.entities ?? {})) {
    if (!e || e === entity || e === bot.entity || e.username || e.name !== entity.name || !e.position) continue
    if (isDeadEntity(bot, e) || deepWaterAt(bot, e.position)) continue
    if (stillUnreachable(bot, e)) continue
    let d
    try { d = e.position.distanceTo(me) } catch { continue }
    if (Number.isFinite(d) && d <= NAMED_ENTITY_MAX_DIST && d < bestD) { best = e; bestD = d }
  }
  return best
}

/**
 * She is in deep water herself: stop going after the target and swim back
 * to shore. `how` is 'chase' (the chase took her in) or 'in' (she was
 * already in the water with it out of reach).
 */
async function swimBackResult(bot, name, hits, of, signal, how) {
  dropFollowOn(bot, bot._seiOffensiveTarget)
  let status = 'not_needed'
  try { status = (await swimToShore(bot, null, { signal, budgetMs: SWIM_BACK_MS })).status } catch { status = 'stuck' }
  if (status === 'aborted' || signal?.aborted) return hits ? `aborted after ${hits}/${of} hits on ${name}` : 'aborted'
  const lead = hits ? `${hits}/${of} hits on ${name}, then ` : ''
  const why = how === 'chase'
    ? `the chase took you into deep water, so you stopped going after the ${name}`
    : `the ${name} is out in deep water and so are you, so you stopped going after it`
  const back = status === 'ashore' || status === 'not_needed'
    ? 'and swam back to dry ground'
    : 'and tried to swim back to shore, but you are still in the water'
  return `${lead}${why} ${back}. It is still alive; fight it if it comes onto land.${ownerGapNote(bot)}`
}

// ── 261206 (quality pass 76): creepers ─────────────────────────────────────
// pass74b combat_night: she walked up to a creeper and swung at it from 2-3
// blocks like at a zombie, and it blew up on her and the player. A creeper
// starts its fuse when its target is within 3 blocks, keeps it lit while the
// target stays within 7, and explodes 1.5 s after it starts. Her old chase
// parked her 2 blocks from it and swung every 600 ms, inside that range the
// whole time, and a stone sword needs four hits. So a creeper is fought
// hit-and-back: close to swing reach just outside its fuse range, hit once,
// step back out (away from the player too), and come in again when the swing
// is ready. A lit fuse is run from until it goes out.
const CREEPER_REACH = 4            // the server takes a hit out to ~6 blocks; the fuse starts inside 3
const CREEPER_FOLLOW_RANGE = 3.5
const CREEPER_POLL_MS = 50
const CREEPER_BACKOFF_M = 5.5
const CREEPER_BACKOFF_MS = 1500
const CREEPER_SAFE_M = 7.5         // a lit fuse goes out once its target is past 7 blocks
const CREEPER_RUN_MS = 3000
const OWNER_CLEAR_M = 6

/**
 * 261207 (quality pass 77): the creeper is going for the player: they are
 * within its fuse-keeping range (7) and either nearer to it than she is or
 * the one it faces (observers/aggro.js; with her standing between them it
 * faces both, and its target is still the player). A creeper's fuse follows its
 * target, so stepping back from this one keeps only her safe.
 */
export function creeperOnOwner(bot, creeper) {
  const owner = ownerEntityOf(bot)
  const me = bot.entity?.position
  if (!owner?.position || !me || !creeper?.position) return false
  let dOwner, dMe
  try { dOwner = creeper.position.distanceTo(owner.position); dMe = creeper.position.distanceTo(me) } catch { return false }
  if (!Number.isFinite(dOwner) || dOwner > CREEPER_SAFE_M) return false
  if (dOwner <= dMe) return true
  try { return facesToward(creeper, owner.position) } catch { return false }
}

/** The creeper's fuse is lit (swelling, or ignited). Same metadata as reflex.js. */
export function creeperFusing(e) {
  const md = e?.metadata
  return md != null && (Number(md[16]) === 1 || Boolean(md[18]))
}

/**
 * Pathfinder goal: at least `range` blocks (flat) from `from`, and at least
 * `keepRange` from `keep` when given (the player, so she does not back the
 * creeper onto them). Dynamic: replans when `from` moves a block.
 */
export class GoalClearOf extends goals.Goal {
  constructor(from, range, keep = null, keepRange = 0) {
    super()
    this.from = from
    this.range = range
    this.keep = keep?.position ? keep : null
    this.keepRange = keepRange
    this._last = from?.position ? { x: from.position.x, z: from.position.z } : null
  }
  _flat(node, p) { return Math.hypot(node.x + 0.5 - p.x, node.z + 0.5 - p.z) }
  heuristic(node) {
    const need = Math.max(0, this.range - this._flat(node, this.from.position))
    const keep = this.keep ? Math.max(0, this.keepRange - this._flat(node, this.keep.position)) : 0
    return need + keep
  }
  isEnd(node) {
    if (this._flat(node, this.from.position) < this.range) return false
    return !this.keep || this._flat(node, this.keep.position) >= this.keepRange
  }
  hasChanged() {
    const p = this.from?.position
    if (!p || !this._last) return false
    if (Math.hypot(p.x - this._last.x, p.z - this._last.z) < 1) return false
    this._last = { x: p.x, z: p.z }
    return true
  }
  isValid() { return this.from?.position != null }
}

/**
 * One creeper, hit-and-back. Same contract as fightOne (text, hits, died).
 * The guard hold and the switch to a mob on the player are skipped: a
 * creeper walking at the player is the one to go and meet.
 */
async function fightCreeper(entity, ctx) {
  const { bot, signal, timeoutMs, deadIds } = ctx
  const name = 'creeper'
  const entityId = entity.id
  const deadline = () => Math.min(ctx.fightStartedAt + timeoutMs, ctx.hardDeadline)
  let hits = 0
  let hisses = 0
  let lastSwing = 0
  // Hits landed while it was going for the player (no step back after them).
  let heldHits = 0
  const of = () => hits + Math.max(0, ctx.budget - ctx.used)
  const died = () => deadIds.has(entityId)
  const done = (text) => ({ text, hits, died: died() })
  const aborted = () => done(hits ? `aborted after ${hits}/${of()} hits on ${name}` : 'aborted')
  const distTo = (l) => {
    const d = bot.entity?.position?.distanceTo?.(l.position)
    return typeof d === 'number' ? d : Infinity
  }
  // Step out to `range` from it (and clear of the player), then wait until
  // she is there, `ms` runs out, or `until(live)` says stop.
  const stepBack = async (range, ms, until) => {
    const live = bot.entities?.[entityId]
    if (!live?.position) return 'gone'
    if (!goalOwnedElsewhere(bot)) {
      try { bot.pathfinder?.setGoal?.(new GoalClearOf(live, range, ownerEntityOf(bot), OWNER_CLEAR_M), true) } catch (_) {}
    }
    const stopAt = Math.min(Date.now() + ms, deadline())
    while (true) {
      if (signal?.aborted) return 'aborted'
      const l = bot.entities?.[entityId]
      if (died() || !l?.position) return 'gone'
      if (until(l)) return 'clear'
      if (Date.now() >= stopAt) return 'timeout'
      const waited = await sleepOrAbort(CREEPER_POLL_MS, signal)
      if (waited === 'aborted') return 'aborted'
    }
  }

  while (true) {
    if (ctx.used >= ctx.budget) {
      if (!died()) await sleepOrAbort(DEATH_PACKET_WAIT_MS, signal)
      if (died() || !bot.entities?.[entityId]) return done(goneResult(name, hits, died()))
      if (signal?.aborted) return aborted()
      if (ctx.used >= ctx.budget) break
    }
    if (signal?.aborted) return aborted()
    if (Date.now() > deadline()) {
      return done(hits ? `timeout after ${hits}/${of()} hits on ${name}` : `timeout attacking ${name}`)
    }
    if (died()) return done(goneResult(name, hits, true))
    const live = bot.entities?.[entityId]
    if (!live?.position) return done(goneResult(name, hits, false))

    // A creeper-flee (its fuse) or a survival takeover has the body: wait.
    if (goalOwnedElsewhere(bot) || inStaggerWindow(bot)) {
      if (await sleepOrAbort(CREEPER_POLL_MS, signal) === 'aborted') return aborted()
      continue
    }

    // Its fuse is lit: run out past 7 blocks and stay out until it goes out.
    if (creeperFusing(live)) {
      hisses++
      const r = await stepBack(CREEPER_SAFE_M, CREEPER_RUN_MS, (l) => !creeperFusing(l) && distTo(l) > CREEPER_SAFE_M)
      if (r === 'aborted') return aborted()
      continue
    }

    const dist = distTo(live)
    if (dist > CREEPER_REACH) {
      if (deepWaterAt(bot, live.position)) {
        if (inDeepWater(bot)) return done(noteWaterEnd(bot, entityId, await swimBackResult(bot, name, hits, of(), signal, 'in')))
        const held = await holdAtShore(bot, entityId, deadline, signal)
        if (held === 'aborted') return aborted()
        if (held === 'gone') return done(goneResult(name, hits, died()))
        if (held === 'timeout') return done(noteWaterEnd(bot, entityId, inWaterResult(bot, entityId, name, hits, of())))
        continue
      }
      const res = await pursueUntilInReach(bot, entityId, CREEPER_REACH, deadline, signal, null, {
        followRange: CREEPER_FOLLOW_RANGE,
        pollMs: CREEPER_POLL_MS,
        stopIf: (l) => (creeperFusing(l) ? 'fuse' : null),
      })
      if (res === 'aborted') return aborted()
      if (res === 'gone') return done(goneResult(name, hits, died()))
      if (res === 'swimming') return done(noteWaterEnd(bot, entityId, await swimBackResult(bot, name, hits, of(), signal, 'chase')))
      if (res === 'timeout') {
        return done(hits
          ? `${hits}/${of()} hits, then the ${name} stayed out of reach until time ran out`
          : `couldn't get to the ${name} in time`)
      }
      continue // reached, fuse or water: look again before the swing
    }

    // In reach. Swing only when the swing is ready; until then keep her
    // back (the creeper walks at her, and standing still lets it in).
    // 261207 (quality pass 77): unless it is going for the player. Its fuse
    // follows its target, so the step back only gave it free seconds on them
    // (12-07 scorecard combat_night-02: 3 hits in 5 s, then it blew up 3
    // blocks from the player). She stays in reach and swings as fast as the
    // swing allows; a lit fuse still sends her out (above).
    const onOwner = creeperOnOwner(bot, live)
    const wait = lastSwing + SWING_DELAY_MS - Date.now()
    if (wait > 0) {
      if (onOwner) {
        if (!goalOwnedElsewhere(bot) && bot.pathfinder?.goal instanceof GoalClearOf) {
          try { bot.pathfinder.setGoal(null) } catch (_) {}
        }
        if (await sleepOrAbort(Math.min(wait, CREEPER_POLL_MS), signal) === 'aborted') return aborted()
        continue
      }
      const r = await stepBack(CREEPER_BACKOFF_M, wait, () => false)
      if (r === 'aborted') return aborted()
      continue
    }
    dropFollowOn(bot, entityId)
    if (!bot.autoEat?.isEating) {
      try { await equipBestWeapon(bot) } catch {}
      if (signal?.aborted) return aborted()
    }
    try {
      bot.lookAt?.(live.position.offset(0, live.height ? live.height * 0.5 : 0.5, 0), true)
      bot.attack(live)
      noteFought(bot, live.id)
      clearUnreachableMob(bot, live.id)
      noteCombat(bot)
      bot.swingArm?.()
      hits++
      ctx.used++
      lastSwing = Date.now()
    } catch (err) {
      const r = reason(err)
      return done(hits
        ? `${hits}/${of()} hits then attack failed (${name}): ${r ?? 'unknown'}`
        : (r ? `attack failed (${name}): ${r}` : `attack failed (${name})`))
    }
    // Back out of its fuse range after every hit, the last one too, unless it
    // is going for the player (see above).
    if (onOwner) { heldHits++; continue }
    const r = await stepBack(CREEPER_BACKOFF_M, CREEPER_BACKOFF_MS, (l) => creeperFusing(l) || distTo(l) >= CREEPER_BACKOFF_M)
    if (r === 'aborted') return aborted()
  }

  const owner = ownerLabelOf(bot)
  const hissed = hisses ? `; it started to hiss ${hisses === 1 ? 'once' : `${hisses} times`} and you ran out of its blast range` : ''
  const how = heldHits === hits && hits > 0
    ? `stayed on it, since it was going for ${owner ?? 'the player'}`
    : heldHits > 0
      ? `stepped back out of its reach after some hits and stayed on it while it was going for ${owner ?? 'the player'}`
      : 'stepped back out of its reach after each hit'
  return done(`hit the ${name} ${hits}× and ${how} (it is still alive)${hissed}. A creeper lights its fuse when someone is within about 3 blocks of it and explodes a second and a half later, so keep it off you${owner ? ` and ${owner}` : ''}${weakWeaponNote(bot)}`)
}

/**
 * Swing at one entity until the action's swing budget (ctx.budget) is spent:
 * chase it into reach, swing, stop on
 * death, a lost target, the timeout, an abort or critical health. Returns the
 * result text, the swings landed and whether the server reported its death.
 */
async function fightOne(entity, ctx) {
  const { bot, signal, timeoutMs, startHp, deadIds } = ctx
  const name = entity.name ?? entity.displayName ?? 'entity'
  const mobTarget = !(entity.type === 'player' || entity.username)
  const entityId = entity.id
  const isPlayerTarget = entity.type === 'player' || entity.username != null
  ctx.fightStartedAt = Date.now()
  // The guard zone is set from where this mob stands as the fight on it starts.
  if (ctx.guard) guardZone(bot, entity)
  // Read live: extendAttackRun moves both the budget and the window.
  const deadline = () => Math.min(ctx.fightStartedAt + timeoutMs, ctx.hardDeadline)
  let hits = 0
  // The swings planned for this target: those landed plus what the budget has left.
  const of = () => hits + Math.max(0, ctx.budget - ctx.used)
  const died = () => deadIds.has(entityId)
  const done = (text) => ({ text, hits, died: died() })

  // Mark this mob as the deliberate offensive target so the survival reflex
  // (reflex.js) suppresses its melee circle-strafe while we are actively
  // attacking it — otherwise the reflex fights our own lookAt/positioning.
  // Cleared by the caller's finally (guarded so a newer attack's flag is
  // never clobbered).
  bot._seiOffensiveTarget = entityId
  // Attacking a player IS a PvP exchange — lock them as the reflex opponent
  // (Task 2) so reflex.js kites this player and only this player. The `at`
  // refreshes on each swing below and decays ~10s after the last blow.
  if (isPlayerTarget && bot._seiPvp) bot._seiPvpOpponent = { id: entityId, at: Date.now() }

  // 261206 (quality pass 76): a creeper is fought hit-and-back (fightCreeper).
  if (mobTarget && name === 'creeper') return fightCreeper(entity, ctx)

  while (true) {
    if (ctx.used >= ctx.budget) {
      // The swings are spent. The last one can be the killing one: give the
      // death packet a moment so a kill is not reported as "still alive".
      if (!isPlayerTarget && !died()) await sleepOrAbort(DEATH_PACKET_WAIT_MS, signal)
      if (!isPlayerTarget && (died() || !bot.entities?.[entityId])) return done(goneResult(name, hits, died()))
      if (signal?.aborted) return done(`aborted after ${hits}/${of()} hits on ${name}`)
      // A repeat call for this fight may have added swings during that wait.
      if (ctx.used >= ctx.budget) break
      const waited = await sleepOrAbort(SWING_DELAY_MS - DEATH_PACKET_WAIT_MS, signal)
      if (waited === 'aborted') return done(`aborted after ${hits}/${of()} hits on ${name}`)
    }
    if (signal?.aborted) {
      return done(hits ? `aborted after ${hits}/${of()} hits on ${name}` : 'aborted')
    }
    if (Date.now() > deadline()) {
      return done(hits ? `timeout after ${hits}/${of()} hits on ${name}` : `timeout attacking ${name}`)
    }

    // A dead mob stays in the entity table for its ~1s death animation;
    // stop swinging at the corpse once the server has said it died.
    if (died()) return done(goneResult(name, hits, true))

    let live = bot.entities?.[entityId]
    if (!live) return done(goneResult(name, hits, died()))

    const dist = bot.entity?.position?.distanceTo?.(live.position)
    if (typeof dist === 'number' && dist > REACH) {
      // 261204 (pass 74 rework): at critical health she does not chase a mob
      // that has moved off her and is not on the player (261011: at 4 hp she
      // chased a skeleton away from the player and died).
      const hpNow = bot.health
      if (mobTarget && Number.isFinite(hpNow) && hpNow > 0 && hpNow <= CRITICAL_HP && !lowHpMustFight(bot, live)) {
        return done(`${hits}/${of()} hits on ${name}, then stopped: you are down to ${Math.round(hpNow)} health and it moved off, so you did not chase it. ${lowHpAdvice(bot)}${ownerGapNote(bot)}`)
      }
      // 261204 (pass 74): a mob on the player comes before this one.
      const onOwner = ctx.ownerMode && (ctx.switches ?? 0) < MAX_SWITCHES ? mobOnOwner(bot, entityId) : null
      if (onOwner) {
        const owner = ownerLabelOf(bot) ?? 'the player'
        return { ...done(`${hits ? `${hits}/${of()} hits on ${name}, then ` : ''}left the ${name} for the ${onOwner.name ?? 'mob'} on ${owner}`), switchTo: onOwner }
      }
      // 261206 (quality pass 76): a target out in deep water is not chased
      // in. She waits on dry ground a few seconds for it to come out.
      if (deepWaterAt(bot, live.position)) {
        if (inDeepWater(bot)) return done(noteWaterEnd(bot, entityId, await swimBackResult(bot, name, hits, of(), signal, 'in')))
        const held = await holdAtShore(bot, entityId, deadline, signal)
        if (held === 'aborted') return done(hits ? `aborted after ${hits}/${of()} hits on ${name}` : 'aborted')
        if (held === 'gone') return done(goneResult(name, hits, died()))
        if (held === 'timeout') return done(noteWaterEnd(bot, entityId, inWaterResult(bot, entityId, name, hits, of())))
        continue
      }
      const leave = ctx.ownerMode ? () => (ctx.switches ?? 0) < MAX_SWITCHES && mobOnOwner(bot, entityId) != null : null
      // Guarding the player (guardFor): a mob out past the area by them is
      // not chased. She waits at their side until it comes in.
      if (ctx.guard && outsideGuard(bot, live)) {
        ctx.holding = true
        const held = await holdByOwner(bot, entityId, deadline, signal, leave)
        ctx.holding = false
        if (held === 'switch') continue
        if (held === 'aborted') return done(hits ? `aborted after ${hits}/${of()} hits on ${name}` : 'aborted')
        if (held === 'gone') return done(goneResult(name, hits, died()))
        if (held === 'timeout') return done(heldResult(bot, entityId, name, hits, of()))
        continue
      }
      // Chase the LIVE entity with a dynamic follow goal until in reach. The
      // overall timeout (deadline) is the ONLY give-up condition — no more
      // single-budget surrender on a kiting mob.
      const outside = ctx.guard || leave ? (l) => (ctx.guard && outsideGuard(bot, l)) || (!!leave && leave()) : null
      const res = await pursueUntilInReach(bot, entityId, REACH, deadline, signal, outside)
      if (res === 'aborted') return done(hits ? `aborted after ${hits}/${of()} hits on ${name}` : 'aborted')
      if (res === 'gone') return done(goneResult(name, hits, died()))
      if (res === 'out' || res === 'water') continue
      if (res === 'swimming') return done(noteWaterEnd(bot, entityId, await swimBackResult(bot, name, hits, of(), signal, 'chase')))
      if (res === 'timeout') {
        return done(hits
          ? `${hits}/${of()} hits, then ${name} kept its distance until time ran out`
          : `couldn't catch ${name} — it kept its distance`)
      }
      // res === 'reached'
      live = bot.entities?.[entityId]
      if (!live) return done(goneResult(name, hits, died()))
    }

    // Owner defense: before the next swing at this mob (it already took one
    // and is after her now), give a second hostile near her one hit too.
    if (hits > 0 && ctx.ownerMode) {
      const tagged = await tagOther(entityId, ctx)
      if (signal?.aborted) return done(`aborted after ${hits}/${of()} hits on ${name}`)
      if (tagged) {
        const waited = await sleepOrAbort(SWING_DELAY_MS, signal)
        if (waited === 'aborted') return done(`aborted after ${hits}/${of()} hits on ${name}`)
        if (died()) return done(goneResult(name, hits, true))
        live = bot.entities?.[entityId]
        if (!live) return done(goneResult(name, hits, died()))
        const d2 = bot.entity?.position?.distanceTo?.(live.position)
        if (typeof d2 === 'number' && d2 > REACH) {
          const res = await pursueUntilInReach(bot, entityId, REACH, deadline, signal, ctx.guard ? (l) => outsideGuard(bot, l) : null)
          if (res === 'aborted') return done(`aborted after ${hits}/${of()} hits on ${name}`)
          if (res === 'gone') return done(goneResult(name, hits, died()))
          if (res === 'out' || res === 'water') continue
          if (res === 'swimming') return done(noteWaterEnd(bot, entityId, await swimBackResult(bot, name, hits, of(), signal, 'chase')))
          if (res === 'timeout') return done(`${hits}/${of()} hits, then ${name} kept its distance until time ran out`)
          live = bot.entities?.[entityId]
          if (!live) return done(goneResult(name, hits, died()))
        }
      }
    }

    // 261206 (pass 76): a mob in deep water but in reach is hit from the
    // bank. The chase's follow goal (range 2) would keep walking her in.
    if (deepWaterAt(bot, live.position)) dropFollowOn(bot, entityId)

    // 261204 (pass 74 rework): no stop at critical health here. The mob is
    // in swing reach, and turning away hands it free hits (she quit a stone
    // sword fight 4 hits in at 6 hp and the zombie followed and killed her).
    // Re-equip before every swing: auto-eat or a placed block may have
    // changed the hand since the first one (no-op when already held).
    if (mobTarget && !bot.autoEat?.isEating) {
      try { await equipBestWeapon(bot) } catch {}
      if (signal?.aborted) return done(hits ? `aborted after ${hits}/${of()} hits on ${name}` : 'aborted')
    }

    try {
      bot.lookAt?.(live.position.offset(0, live.height ? live.height * 0.5 : 0.5, 0), true)
      bot.attack(live)
      noteFought(bot, live.id)
      clearUnreachableMob(bot, live.id)
      noteCombat(bot)
      bot.swingArm?.()
      hits++
      ctx.used++
      // Refresh the PvP opponent lock on every swing so the reflex keeps
      // kiting this player through the exchange (decays ~10s after the last).
      if (isPlayerTarget && bot._seiPvp) bot._seiPvpOpponent = { id: entityId, at: Date.now() }
    } catch (err) {
      const r = reason(err)
      return done(hits
        ? `${hits}/${of()} hits then attack failed (${name}): ${r ?? 'unknown'}`
        : (r ? `attack failed (${name}): ${r}` : `attack failed (${name})`))
    }

    if (ctx.used < ctx.budget) {
      const waited = await sleepOrAbort(SWING_DELAY_MS, signal)
      if (waited === 'aborted') return done(`aborted after ${hits}/${of()} hits on ${name}`)
    }
  }

  // A spar against a player is a running exchange, not a completed task: frame
  // the result so the model keeps fighting instead of narrating an ending.
  if (isPlayerTarget) return done(`attacked ${name} ${hits}× — they're still standing and the spar is still ON; keep it going (attack again, reposition, trash-talk) until they say stop`)
  return done(`attacked ${name} ${hits}× (target still alive)${weakWeaponNote(bot)}`)
}

function clampTimes(t) {
  const n = Number.isFinite(t) ? Math.floor(t) : 1
  if (n < 1) return 1
  if (n > 10) return 10
  return n
}

function sleepOrAbort(ms, signal) {
  return new Promise((resolve) => {
    let done = false
    const timer = setTimeout(() => { if (!done) { done = true; resolve('done') } }, ms)
    if (signal) {
      const onAbort = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve('aborted')
      }
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}
