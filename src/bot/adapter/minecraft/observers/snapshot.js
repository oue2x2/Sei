// src/observers/snapshot.js — composes line-oriented world snapshot (D-26)
// and registers #N targeting handles via setHandles() (D-25).
import { vitals } from './vitals.js'
import { world } from './world.js'
import { facingLine } from '../facing.js'
import { airLine } from '../behaviors/air.js'
import { deepWaterLine, deepWaterAt } from '../behaviors/swimOut.js'
import { inventory, heldItem } from './inventory.js'
import { wornArmor, offHandItem, wornCounts } from '../behaviors/armor.js'
import { aroundFeet } from './blocks.js'
import { surveyBlocks } from './veins.js'
import { nearbyEntities, droppedItemName, isDeadEntity, trackEntityDeaths, sameNameDeathAge } from './entities.js'
import { sameNameDeathTag, lowHpFoodText } from '../../../brain/promptLibrary.js'
import { givenDropFor } from './givenDrops.js'
import { trackItemSources, pickupSourcesSince } from './itemSources.js'
import { HOSTILE_MOBS } from '../behaviors/hostiles.js'
import { petTag } from './pets.js'
import { CRITICAL_HP, LOW_HP, attackRunState, attackInFlightSuffix, lowHpFacts } from '../behaviors/attack.js'
import { setHandles, HANDLE_TTL_MS } from './targeting.js'
import { getCraftableEntries } from './craftable.js'
import { craftShortLine } from '../behaviors/craft.js'
import { getFollowTargetLabel, getFollowStuckInfo, getFollowLostInfo } from '../behaviors/follow.js'
import { lostOwnerText } from '../behaviors/ownerTrail.js'
import { nextMilestone, readProgressionState, recipeNote, pickaxeLine, furnaceLine } from './progression.js'
// 260513-wkd: centralised in_flight line rendering. Helper preserves the
// em-dash + y=<currentY> channels byte-stable; only the elapsed
// trailer changes from `(Xs)` to `started=Xs ago` (locked in CONTEXT.md).
import { getInFlightLineForSnapshot, idleLineForSnapshot } from '../../../brain/inflight.js'
import { tallyAggro, aggroLine, AGGRO_PAIR_RANGE } from './aggro.js'
import { liveInventoryItems } from './liveInventory.js'
import { lostWeaponLine } from '../behaviors/weaponSelect.js'
import { noteSeenStations, seenStationLine } from './seenStations.js'
import { whereFromYou } from './whereFromYou.js'
import { shelterStateLine } from '../behaviors/shelterState.js'

const MAX_ENTITIES = 6

// 261120 (quality pass 59): true while a running give() is still walking to
// the player it hands to, false once it is within toss range, null when that
// player cannot be seen. The in_flight line said "handing 1 coal to Alex" for
// the whole walk, and asked "hows it going" 22 blocks out she answered
// "coal's tossing your way now, check your feet" (pass 55 errands-01-A).
// Same value as behaviors/give.js TOSS_RANGE (importing it here would make an
// import cycle, give.js imports resolveOwner from this file).
export const GIVE_TOSS_RANGE = 4
function giveTargetPos(bot, inFlight, ownerPinName, companions) {
  if (!inFlight || inFlight.name !== 'give') return null
  const named = typeof inFlight.args?.player === 'string' && inFlight.args.player.trim() ? inFlight.args.player.trim() : null
  const players = bot?.players || {}
  const target = named
    ? Object.entries(players).find(([name]) => name.toLowerCase() === named.toLowerCase())?.[1] ?? null
    : resolveOwner(bot, ownerPinName ?? null, companions)?.player ?? null
  return target?.entity?.position ?? null
}

export function giveStillWalking(bot, inFlight, ownerPinName, companions) {
  try {
    const pos = giveTargetPos(bot, inFlight, ownerPinName, companions)
    const me = bot?.entity?.position
    if (!pos || !me || typeof me.distanceTo !== 'function') return null
    return me.distanceTo(pos) > GIVE_TOSS_RANGE
  } catch { return null }
}

/**
 * 261129 (quality pass 69): how far a running give() still has to go, for
 * its in_flight line: { blocks, up } (up = how far the player stands above
 * her feet), or null. Stuck 10 blocks down a pit 16 blocks from the player,
 * the line said only "still walking over to Alex", and asked how it was going
 * she said "walking over now, almost there" (11-29 scorecard errands-03).
 */
export function giveGap(bot, inFlight, ownerPinName, companions) {
  try {
    const pos = giveTargetPos(bot, inFlight, ownerPinName, companions)
    const me = bot?.entity?.position
    if (!pos || !me || typeof me.distanceTo !== 'function') return null
    const blocks = Math.round(me.distanceTo(pos))
    const up = Math.floor(pos.y + 0.01) - Math.floor(me.y + 0.01)
    return Number.isFinite(blocks) && Number.isFinite(up) ? { blocks, up } : null
  } catch { return null }
}

// Resolve the owner's live player entry. `pinUsername` is the name the bot
// calls the player (config.player_username — often a preferred_name like
// "Ouen"), but on a LAN world bot.players is keyed by the actual login (e.g.
// "SSk1tz"). A hard bot.players[pinUsername] lookup then ALWAYS misses, so the
// snapshot reported the owner "out of view — position unknown" on EVERY tick
// even when the player was standing adjacent (field bug 260625), which left the
// model unable to do anything but follow(). Resolve by exact name, then
// case-insensitively, then — single-human LAN — the lone human in the tab list
// that is neither this bot nor a companion. Returns {username, player} or null.
export function resolveOwner(bot, pinUsername, companions) {
  if (!pinUsername) return null
  const players = bot?.players || {}
  if (players[pinUsername]) return { username: pinUsername, player: players[pinUsername] }
  const lc = String(pinUsername).toLowerCase()
  for (const [name, p] of Object.entries(players)) {
    if (name.toLowerCase() === lc) return { username: name, player: p }
  }
  const self = bot?.username
  const compSet = new Set(
    (Array.isArray(companions) ? companions : []).map(c => String(c).toLowerCase()),
  )
  const humans = Object.entries(players).filter(
    ([name]) => name !== self && !compSet.has(name.toLowerCase()),
  )
  if (humans.length === 1) return { username: humans[0][0], player: humans[0][1] }
  return null
}

// 260703 — owner-distance NaN guard. Right after combat / a teleport / a
// respawn, a player or the bot's own entity can be partially loaded with NaN
// position components. The old owner-whereabouts line did
// `Math.round(ownerEnt.position.distanceTo(me.position))`, which returns NaN
// for such a position; `NaN != null` is true, so the snapshot printed
// "(NaN blocks away)". Compute the straight-line distance from the raw coords
// with a hard Number.isFinite gate on every component and return null (→ omit
// the parenthetical) when any is non-finite. Pure + exported for unit testing.
/**
 * 261207 (quality pass 77): the aggro tally (observers/aggro.js) with the ids
 * of the mobs it counts, or null when the player is not near enough for it
 * (AGGRO_PAIR_RANGE, the same rule as the aggro line).
 */
function ownerAggroTally(bot, ownerEnt) {
  const me = bot?.entity
  if (!ownerEnt?.position || !me?.position) return null
  try {
    const dist = ownerDistanceBlocks(ownerEnt.position, me.position)
    if (dist == null || dist > AGGRO_PAIR_RANGE) return null
    return tallyAggro({
      mobs: Object.values(bot.entities ?? {}).filter((m) => !isDeadEntity(bot, m)),
      selfPos: me.position,
      ownerPos: ownerEnt.position,
      withIds: true,
    })
  } catch { return null }
}

export function ownerDistanceBlocks(ownerPos, selfPos) {
  if (!ownerPos || !selfPos) return null
  const ax = Number(ownerPos.x), ay = Number(ownerPos.y), az = Number(ownerPos.z)
  const bx = Number(selfPos.x), by = Number(selfPos.y), bz = Number(selfPos.z)
  if (![ax, ay, az, bx, by, bz].every(Number.isFinite)) return null
  const d = Math.sqrt((ax - bx) ** 2 + (ay - by) ** 2 + (az - bz) ** 2)
  return Number.isFinite(d) ? Math.round(d) : null
}

// 261011: the owner's health, read from their entity metadata (vanilla syncs a
// living entity's health to every client tracking it). Quality eval
// 2026-10-11 (combat_night): the player typed "im at 3 hp, come back" and the
// companion, whose snapshot never showed the player's health, told them to
// stay put and kept fighting 17 blocks away. Returns null when the registry or
// the metadata slot is missing, so the clause is simply left out.
export const OWNER_LOW_HP = 8
export function ownerHealth(registry, entity) {
  const keys = registry?.entitiesByName?.player?.metadataKeys
  const idx = Array.isArray(keys) ? keys.indexOf('health') : -1
  if (idx < 0) return null
  const raw = entity?.metadata?.[idx]
  const hp = typeof raw === 'number' ? raw : Number.NaN
  if (!Number.isFinite(hp) || hp < 0 || hp > 1024) return null
  return Math.round(hp)
}
export function ownerHealthClause(hp) {
  if (hp == null) return ''
  return `, hp ${hp}/20${hp <= OWNER_LOW_HP ? ' (low)' : ''}`
}

// 261110 (quality pass 50): the owner's death on their snapshot line. The
// death reaches her as a chat line, but the owner line kept the dying body's
// stale health ("hp 16/20" a tenth of a second after the creeper killed them)
// and, after the respawn, a fresh 20/20 with nothing saying why. combat_night
// evals 261109: "that one's gone, i'm still right here" right after the
// player died, "you're fine, you're at full hp" after a drowning, "eat some
// bread" to a player whose bread lay where they died, and "you're at 0 hp,
// not dead yet". `death` is what behaviors/chat.js recordOwnerDeath keeps
// ({ text, at, pos, entity }); the note stays for OWNER_DEATH_NOTE_MS, so a
// session without a death adds nothing.
export const OWNER_DEATH_NOTE_MS = 180_000
// Right after the death message the dying body is still the same entity and
// its health metadata can lag; a respawn replaces the entity.
const OWNER_DEATH_STALE_BODY_MS = 5_000
function agoText(ms) {
  const s = Math.round(ms / 1000)
  if (s < 2) return 'just now'
  if (s < 90) return `${s}s ago`
  return `${Math.round(s / 60)} min ago`
}
/**
 * The health clause of the owner line, with their recent death when there is
 * one. Pure; exported for tests.
 * @param {number|null} hp  ownerHealth()
 * @param {{text?:string, at:number, pos?:{x:number,y:number,z:number}|null, entity?:any}|null|undefined} death
 * @param {any} ownerEnt  the owner's current entity object
 * @param {{x:number,y:number,z:number}|null} [selfPos]  her position, for the distance to their things
 * @param {number} [nowMs]
 */
// 261212 (MC sweep): the player got into bed and the night did not pass.
// In most worlds the night only skips when every player is in bed, the
// companion included (playersSleepingPercentage defaults to 100), and the
// snapshot never said the player was in bed, so she could not know to sleep.
const POSE_SLEEPING = 2
/** The entity lies in a bed (its pose metadata is SLEEPING). */
export function isEntitySleeping(bot, ent) {
  if (!ent?.metadata) return false
  let idx = 6
  try {
    const keys = bot?.registry?.entitiesByName?.player?.metadataKeys
    const i = Array.isArray(keys) ? keys.indexOf('pose') : -1
    if (i >= 0) idx = i
  } catch { /* keep 6 */ }
  return ent.metadata[idx] === POSE_SLEEPING
}

/** Owner-line clause for a player in bed, with the nearest free bed if one is in sight. */
export function ownerInBedClause(bot) {
  let bed = null
  try {
    if (!bot.isSleeping && typeof bot.findBlocks === 'function') {
      const ids = Object.values(bot.registry?.blocksByName ?? {}).filter((b) => b?.name?.endsWith('_bed')).map((b) => b.id)
      // Their own bed is the nearest one and it is taken: skip occupied beds.
      const spots = ids.length ? bot.findBlocks({ matching: ids, maxDistance: 24, count: 8 }) : []
      for (const p of spots ?? []) {
        const b = bot.blockAt?.(p)
        if (b && b.getProperties?.()?.occupied !== true) { bed = b; break }
      }
    }
  } catch { bed = null }
  if (bot.isSleeping) return '. They are in bed, and so are you'
  const where = bed?.position ? ` (the nearest bed is a ${bed.name} @${bed.position.x},${bed.position.y},${bed.position.z}; sleep() walks there)` : ''
  // 261212: a good night said from an in-game bed is about the night in the
  // game. One character in the sweep read it as logging off and called
  // quit_game (2 of 2 runs), which ended the session.
  return `. They are in bed to skip the night in the game and are still playing, so a good night from them is about this night, not leaving. In most worlds the night only passes when every player is in bed, you included, so get in a bed too unless they asked you to do something else${where}`
}

export function ownerStateClause(hp, death, ownerEnt, selfPos = null, nowMs = Date.now()) {
  const age = death && Number.isFinite(death.at) ? nowMs - death.at : NaN
  const recent = age >= 0 && age <= OWNER_DEATH_NOTE_MS ? death : null
  if (!recent) return hp === 0 ? ', hp 0/20: dead, has not respawned yet' : ownerHealthClause(hp)
  const cause = typeof recent.text === 'string' && recent.text ? ` (${recent.text})` : ''
  const sameBody = ownerEnt != null && recent.entity === ownerEnt
  if (hp === 0 || (sameBody && (hp == null || age <= OWNER_DEATH_STALE_BODY_MS))) {
    return `: dead, died ${agoText(age)}${cause} and has not respawned yet`
  }
  // A distance and compass direction, not coordinates: read out in chat,
  // coordinates sound like a bot. With the distance alone she made up a
  // direction ("8 blocks east" for a spot to the north, pass 50 compare).
  // "Anything they carried": the bot cannot see their inventory, and a
  // player with nothing drops nothing ("i got your stuff" before any
  // pickup, same compare).
  // keepInventory worlds: a respawned player who visibly holds or wears
  // something kept their things, so "empty inventory" would be a wrong fact.
  // The bot cannot read gamerules; the new body's equipment is what it sees.
  let kept = false
  try { kept = !sameBody && Array.isArray(ownerEnt?.equipment) && ownerEnt.equipment.some(Boolean) } catch { kept = false }
  if (kept) return `${ownerHealthClause(hp)}. They died ${agoText(age)}${cause} and respawned with their gear still on them, so this world keeps inventory`
  const spot = deathSpotFromYou(recent.pos, selfPos)
  const where = spot ? `where they died, ${spot}` : 'where they died'
  return `${ownerHealthClause(hp)}. They died ${agoText(age)}${cause} and respawned with an empty inventory, so they have no food or weapon unless you give them some. Anything they carried dropped ${where}, unless someone has picked it up since`
}

// 261113 (pass 54): when a turn's snapshot first showed the player's death.
// The world's death message also wakes a turn (behaviors/chat.js); when a
// turn that already saw the death has spoken since, that second turn only
// made her react twice ("oof alex. creeper got you" then "oof alex. you
// alright? the creeper got you fast", combat_night-01 11-12).
function markOwnerDeathShown(bot) {
  const d = bot?._seiOwnerDeath
  if (d && !Number.isFinite(d.shownAt)) d.shownAt = Date.now()
}

// "9 blocks north of you", "right around you" within 2 blocks, or null
// without positions. 8-way compass on the x/z offset
// (north = -z, east = +x, as in facing.js).
const COMPASS8 = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest']
export function deathSpotFromYou(pos, selfPos) {
  const d = ownerDistanceBlocks(pos, selfPos)
  if (d == null) return null
  if (d <= 2) return 'right around you'
  const dx = pos.x - selfPos.x, dz = pos.z - selfPos.z
  if (Math.hypot(dx, dz) < 2) return `${d} blocks ${pos.y > selfPos.y ? 'above' : 'below'} you`
  // Clockwise angle from north (-z).
  const deg = (Math.atan2(dx, -dz) * 180 / Math.PI + 360) % 360
  return `${d} blocks ${COMPASS8[Math.round(deg / 45) % 8]} of you`
}

// 261012: how far a hostile is from you and from the player, on its
// `nearby entities` line. Quality eval protect_player: at the order the two
// zombies were listed with coords only, 21 blocks from a 10 hp player, and
// the model judged them "nearby" and walked over to stand beside the player
// instead of meeting them. Hostiles only; other entities keep the bare form.
export function hostileDistances(e, me, ownerEnt, ownerLabel) {
  if (!e || e.username || !HOSTILE_MOBS.has(e.name)) return ''
  const d = (a, b) => {
    if (!a?.position || !b?.position) return null
    try {
      const v = a.position.distanceTo(b.position)
      return Number.isFinite(v) ? Math.round(v) : null
    } catch { return null }
  }
  const fromMe = d(e, me)
  const fromOwner = ownerLabel ? d(e, ownerEnt) : null
  const parts = []
  if (fromMe != null) parts.push(`${fromMe} from you`)
  if (fromOwner != null) parts.push(`${fromOwner} from ${ownerLabel}`)
  return parts.length ? ` (${parts.join(', ')})` : ''
}

// 261202 (field report f385bd4a): what the "+N more" past the entity cap
// are. A bare "+3 more" can hide skeletons in plain view behind closer
// cows and drops, and read as "there are none". Names only (no
// handles or coordinates): attackEntity and find look them up by name.
const MORE_KINDS_MAX = 5
export function moreEntitiesLine(dropped, more) {
  const counts = new Map()
  for (const x of Array.isArray(dropped) ? dropped : []) {
    const e = x?.entity
    if (!e) continue
    const label = e.username ?? e.name ?? 'entity'
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  if (!counts.size) return `+${more} more`
  const kinds = [...counts].slice(0, MORE_KINDS_MAX).map(([label, n]) => `${n} ${label}`)
  if (counts.size > MORE_KINDS_MAX) kinds.push('others')
  return `+${more} more: ${kinds.join(', ')}`
}

// Entity visibility radius (blocks). 64 = 4 chunks, the rough distance at
// which a real Minecraft player can see and identify another player. Bumped
// from 24 so the player stays visible (with coords) as they walk a few chunks
// ahead, instead of dropping out of the snapshot and forcing the model to
// hallucinate a `goTo` target. The kill heuristic in createSnapshotComposer
// intentionally stays at its tighter radius — wider tracking there produces
// false-positive "killed mob" events when entities just wander out of range.
const ENTITY_RADIUS = 64

// 260618: the standalone "you have not moved in Xs" snapshot line was removed.
// It fired on every still moment (including intentional standing, building, and
// waiting on the player) and forced reasoning about a stuck path that usually
// was not stuck. The "your path is not working, look(around) then explore()"
// guidance now lives in the idle tick and the in-flight check-in tick, which
// fire in the situations where it actually applies.

/**
 * Compose a compact snapshot of the bot's current world state.
 * Side effect: replaces the targeting handle table with the #N entries from this snapshot.
 *
 * @param {import('mineflayer').Bot} bot
 * @param {{ lastActionResult?:string, inFlight?:{name:string,args:any,startedAt:number}|null, pinUsername?:string|null, companions?:string[], worldTag?:string|null, sessionStartedAtMs?:number }} [opts]
 * @returns {string}
 */
export function composeSnapshot(bot, opts = {}) {
  // NB: `world` (the import) is the world-observer fn; the per-world tag comes
  // in as `worldTag` to avoid shadowing it.
  const { lastActionResult, inFlight, pinUsername, worldTag, sessionStartedAtMs } = opts
  // 260618: other AI companions in a multi-bot session. Pinned like the owner
  // (always visible with coords) and labeled "(companion)" so the model can see
  // and coordinate with its teammates instead of confusing them for the human.
  const companions = (Array.isArray(opts.companions) ? opts.companions : [])
    .filter(c => typeof c === 'string' && c.trim())
  const v = vitals(bot)
  const w = world(bot)
  const held = heldItem(bot)
  const inv = inventory(bot)
  const survey = surveyBlocks(bot, { radius: 16, maxNames: 10 })
  try { noteSeenStations(bot, survey.groups) } catch { /* best-effort */ }
  // requireLineOfSight (260618): list only entities the bot can actually see
  // (within ENTITY_RADIUS and not occluded by terrain/fluids — so no underground
  // or behind-wall mobs). Entities behind the bot still count; the pinned owner
  // + companions are exempt so their coords never drop out.
  // Resolve the owner's live entity ONCE (handles preferred_name vs LAN login
  // mismatch — see resolveOwner). The resolved actual username is what we pin in
  // `nearby entities` so the player can't be evicted by entity congestion, and
  // it's what the owner-whereabouts line reads coords from below.
  const owner = resolveOwner(bot, pinUsername ?? null, companions)
  const ownerPinName = owner?.username ?? (pinUsername ?? null)
  // 261106 (quality pass 44): while attackEntity runs, the mob it is on is
  // listed even when the sight filter would hide it (a zombie in the river),
  // and the in_flight line below gives the kills so far and the next mob the
  // fight goes on to by itself. See
  // attackRunState in behaviors/attack.js.
  let fight = null
  if (inFlight?.name === 'attackEntity') {
    try { fight = attackRunState(bot) } catch { fight = null }
  }
  // 261207 (quality pass 77): the hostiles the aggro line below puts on the
  // player or on her are listed too, out of sight or not. In the 12-07
  // scorecard combat_night-02 the aggro line said "creeper 1x on Alex" while
  // `nearby entities` left it out (behind the shelter wall from where she
  // stood), so the line had no position or distance to go with it until the
  // creeper was 3 blocks from the player.
  const aggroTally = ownerAggroTally(bot, owner?.player?.entity)
  const pinIds = [...(fight?.targetId != null ? [fight.targetId] : []), ...(aggroTally?.ids ?? [])]
  const ents = nearbyEntities(bot, { radius: ENTITY_RADIUS, count: MAX_ENTITIES, pin: ownerPinName, pins: companions, pinIds, requireLineOfSight: true })

  const lines = []
  // Which world this is (multi-world memory). Surfaced first so the bot anchors
  // its memory to the right world before reasoning — memories from other worlds
  // are labeled `## World N` in MEMORY.md.
  if (worldTag) lines.push(`world: ${worldTag}`)
  // Position / biome / time
  lines.push(`pos: ${w.pos.x},${w.pos.y},${w.pos.z}`)
  // 260803: which way the body points, with all four relative directions
  // resolved to signed axes. Without this "behind you" / "to your left" /
  // "that thing over there" were unanswerable and the model invented spans
  // (the 260731 Nether bridge, which ended in a lava death). Sits directly
  // under pos: the two together are the whole coordinate frame.
  lines.push(`facing: ${facingLine(w.facing)}`)
  // 261108 (quality pass 47): remember the facing this snapshot SHOWED, so a
  // relative explore ("left", "forward") turns against what the model read
  // here, not wherever the gaze has turned the head by the time it runs.
  try {
    const f = w.facing?.forward
    if (f && bot) bot._seiShownFacing = { yaw: Math.atan2(-f.dx, -f.dz), at: Date.now() }
  } catch { /* best-effort */ }
  // Light levels are 0-15; sky is exposure to open sky (does not drop at
  // night), block is torches/lava. Lets the model answer "why is it dark"
  // from data instead of arguing with the player about the time of day.
  const light = w.light && (w.light.sky != null || w.light.block != null)
    ? `  light: sky ${w.light.sky ?? '?'} block ${w.light.block ?? '?'}`
    : ''
  lines.push(`biome: ${w.biome}  surroundings: ${w.surroundings}${light}  time: ${w.time.isDay ? 'day' : 'night'} (${w.time.timeOfDay})`)
  // Real-world clock + session age (260703). The model has no sense of elapsed
  // time and guessed session length wrong ("probably 8-9 mins" on a 7-minute
  // session) — give it the wall clock and minutes-since-join so "how long have
  // we been playing" is answered from data, not vibes.
  if (typeof sessionStartedAtMs === 'number') {
    const mins = Math.floor((Date.now() - sessionStartedAtMs) / 60_000)
    const clock = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    lines.push(`real time: ${clock} — you joined this session ${mins < 1 ? 'under a minute' : `${mins} min`} ago`)
  }

  // Vitals
  lines.push(`hp: ${v.hp}/20  food: ${v.food}/20  xp: lvl ${v.xp.level}`)
  // 261108 (quality pass 47): her air, only while it is not full or her head
  // is under water (behaviors/air.js), so "coming up for air" is something
  // she can see rather than guess.
  try {
    const air = airLine(bot)
    if (air) lines.push(air)
    // 261123 (pass 62): deep water, and what gets her out (swimOut.js). Only
    // while she is in it.
    const deep = deepWaterLine(bot)
    if (deep) lines.push(deep)
  } catch { /* best-effort */ }
  // 261019 (pass 18): the attackEntity refusal line before she tries it. In
  // the combat_night eval she called attackEntity again right after it refused
  // at low health (on another mob, or after eating and expecting the bread to
  // heal her at once).
  // 261204 (pass 74 rework): it fights a mob on her or the player at any
  // health and only skips one farther off; the food part is read from her
  // food bar (eating on a full bar does nothing).
  if (Number.isFinite(v.hp) && v.hp > 0 && v.hp <= CRITICAL_HP) {
    let food = ''
    try { food = lowHpFoodText(lowHpFacts(bot)) } catch { food = '' }
    lines.push(`low health: two hits from dying. attackEntity still fights a mob that is on you or on the player, since walking off gives it free hits, and does not go after one farther off; the player's side is the place to be.${food}`)
  } else if (Number.isFinite(v.hp) && v.hp > 0 && v.hp <= LOW_HP) {
    // 261212 (quality pass 81): the line between low and critical. At 7-10
    // she had only the hp number, and chased a skeleton at 9 down to 2.
    let food = ''
    try { food = lowHpFoodText(lowHpFacts(bot)) } catch { food = '' }
    lines.push(`low health: a few more hits can kill you. attackEntity still fights a mob that is on you or on the player, and does not go after a skeleton or other archer farther off, since it shoots you all the way in; the player's side is the place to be.${food}`)
  }
  if (v.sleeping) lines.push('status: sleeping')
  // 261212 (quality pass 81): what her last shelter() call left standing
  // (behaviors/shelterState.js), so a shelter that was promised but never
  // built does not live on in her lines.
  try {
    const sh = shelterStateLine(bot, Date.now(), inFlight?.name === 'shelter')
    if (sh) lines.push(sh)
  } catch { /* best-effort */ }

  // Holding
  if (held) {
    const dur = held.durability ? ` (${held.durability.current}/${held.durability.max})` : ''
    lines.push(`holding: ${held.name}${dur}`)
  } else {
    lines.push('holding: nothing')
  }

  // In-flight action — surfaced early so the LLM sees it before reasoning
  // about new actions. 260513-wkd: rendered via getInFlightLineForSnapshot so
  // brain + adapter share a single source-of-truth formatter. The helper
  // preserves the em-dash + y=<currentY> channels byte-stable;
  // only the elapsed trailer changes from `(Xs)` to `started=Xs ago`.
  // 261014: the gather line reads the same item counts as the inventory line.
  let inFlightLine = getInFlightLineForSnapshot(inFlight, Date.now(), { inventory: inv, giveWalking: giveStillWalking(bot, inFlight, ownerPinName, companions), giveGap: giveGap(bot, inFlight, ownerPinName, companions) })
  if (inFlightLine && fight) inFlightLine += attackInFlightSuffix(fight, bot, pinUsername ?? ownerPinName ?? null)
  if (inFlightLine) lines.push(inFlightLine)
  // 261012: say so when nothing runs. The absence of an in_flight line was the
  // only signal, and in the scripted-convo eval she told the player "still
  // getting you that cobble" four times with no action running at all.
  // A follow is a background action with no in_flight line, so say that it
  // is still on rather than call her idle while she trails the player.
  // 261015: and name the last action and how it ended (finished or stopped),
  // so a stopped gather is not still "in progress" in her head.
  else {
    let following = null
    try { following = getFollowTargetLabel() } catch { following = null }
    lines.push(idleLineForSnapshot({ recentActions: opts.recentActions, following }))
  }

  // Inventory — append `(K/36 slots)` so the LLM can't confabulate "inventory
  // full" when downstream actions return "no X in inventory" (the real cause
  // is usually a dig-drop that hasn't been auto-collected yet, not capacity).
  // bot.inventory.items() returns the 36 main-inventory slots only (excludes
  // armor / offhand / crafting), so .length is the used-slot count.
  const invEntries = Object.entries(inv)
  const invStr = invEntries.length
    ? invEntries.map(([k, n]) => `${k}×${n}`).join(' ')
    : 'empty'
  const slotsUsed = liveInventoryItems(bot).length
  // 261012 (pass 4a): "N of 36 slots used", not "N/36": a fraction next to
  // item counts read as a count of items.
  lines.push(`inventory (${slotsUsed} of 36 slots used): ${invStr}`)
  // 261111: what she wears. Armor slots are not in the inventory line, so a
  // piece she put on used to vanish from her view. Only shown when filled.
  const wornLine = wornLineFor(bot)
  if (wornLine) lines.push(wornLine)
  try { lines.push(pickaxeLine(inv)) } catch { /* best-effort */ }
  try { const f = furnaceLine(bot._seiFurnaceCooking); if (f) lines.push(f) } catch { /* best-effort */ }
  // 261101 (pass 35): only while she holds raw metal or ore and no furnace is
  // in view (seenStations.js).
  try { const s = seenStationLine(bot, survey.groups, inv); if (s) lines.push(s) } catch { /* best-effort */ }
  // 261031 (pass 33): only after a death took her weapon (weaponSelect).
  try { const w = lostWeaponLine(bot); if (w) lines.push(w) } catch { /* best-effort */ }

  // Craftable — what the bot can make RIGHT NOW from its materials. Gated by a
  // crafting table in reach: without one only 2×2 (inventory-grid) recipes show;
  // within reach of a crafting_table the 3×3 recipes appear too. Crafting
  // CONSUMES the listed materials and the bot sees only the product here (not the
  // ingredients) — the capability text tells it to plan crafts carefully.
  // Defensive + cached inside getCraftableEntries; omitted entirely when empty.
  const craftable = getCraftableEntries(bot)
  if (craftable.entries.length > 0) {
    const where = craftable.nearTable
      ? 'crafting_table in reach — 3×3 recipes included'
      : 'no crafting_table in reach — 2×2 (inventory) recipes only; more unlock at a table'
    lines.push(`craftable (${where}): crafting uses up materials, plan carefully`)
    for (const e of craftable.entries) {
      lines.push(`  ${e.name} craftable - ${e.count}x`)
    }
  }
  // 261203 (pass 73): a craft refused for materials stays in view with the
  // live gap until she has it all, so a dig in between does not hide it.
  try { const c = craftShortLine(bot, opts.recentActions); if (c) lines.push(c) } catch { /* best-effort */ }

  // Around feet — grouped non-air blocks in 5x4x5 cube. Implicit coords (bot
  // is standing in them); no #N handles minted (would flood the table).
  // (D-1sk-03)
  const feet = aroundFeet(bot)
  if (feet.total === 0) {
    lines.push('terrain at feet: (clear)')
  } else {
    // count-first, comma-separated — distinct from inventory's `name×N` format
    // so the LLM can't confuse environmental blocks with carried items.
    const parts = feet.groups.map(g => `${g.count} ${g.name}`)
    const tail = feet.more > 0 ? ` (+${feet.more} more types)` : ''
    lines.push(`terrain at feet: ${parts.join(', ')}${tail}`)
  }

  // Build #N handles in a single monotonic numbering across blocks then entities.
  const handles = []
  const expiresAt = Date.now() + HANDLE_TTL_MS
  let n = 1

  // 261114 (pass 55): "(11 blocks southeast)" on each listed block and
  // non-hostile entity (whereFromYou). Hostiles keep their distance clause.
  const selfPos = bot.entity?.position
  const ownerAt = owner?.player?.entity?.position
    ? { pos: owner.player.entity.position, name: pinUsername ?? ownerPinName }
    : null
  const whereText = (pos, { skipOwner = false } = {}) => {
    try {
      const where = selfPos ? whereFromYou(pos, selfPos, skipOwner ? null : ownerAt) : null
      return where ? ` (${where})` : ''
    } catch { return '' }
  }

  // Nearby blocks: one line per unique block name within radius. The #N
  // handle is anchored at the NEAREST member of that name — pass it to
  // dig/gather/goTo when the LLM wants to act on this resource.
  lines.push('nearby blocks:')
  if (survey.groups.length === 0) {
    lines.push('  (none)')
  } else {
    for (const g of survey.groups) {
      const tag = `#${n++}`
      const where = whereText(g.nearest)
      lines.push(`  ${tag} ${g.name} x${g.total} @${g.nearest.x},${g.nearest.y},${g.nearest.z}${where}`)
      handles.push([tag, { kind: 'block', pos: { x: g.nearest.x, y: g.nearest.y, z: g.nearest.z }, expiresAt }])
    }
    if (survey.more > 0) lines.push(`  +${survey.more} more`)
  }

  // Nearby entities
  lines.push('nearby entities:')
  if (ents.entries.length === 0) {
    lines.push('  (none)')
  } else {
    for (const { entity: e } of ents.entries) {
      const tag = `#${n++}`
      let label = e.username ?? e.name ?? `entity-${e.id}`
      // Decode dropped-item entities to `item(<name> xN)` so the LLM can see
      // what it's looking at (a cooked-beef gift from the player vs its own
      // dirt drop) and walk to the right one — walking onto it picks it up.
      if (label === 'item' || label === 'item_stack') {
        const it = droppedItemName(e)
        if (it) {
          label = `item(${it.name}${it.count > 1 ? ` x${it.count}` : ''})`
          // 261017 (pass 14): her own toss to the player is theirs, not loot.
          // Only a stack that decodes is labelled.
          const given = givenDropFor(bot, e)
          if (given) label = `${label.slice(0, -1)}, you gave this to ${given.to ?? 'the player'})`
        }
      }
      // 260618: mark fellow AI companions so the model treats them as teammates
      // (coordinate / direct) and never mistakes one for the human player.
      if (e.username && companions.includes(e.username)) label = `${e.username} (companion)`
      // 261212 (deep sweep): a tamed animal says whose it is (pets.js).
      if (!e.username) {
        const pet = petTag(bot, e)
        if (pet) label = `${label} (${pet}, never attack it)`
      }
      const x = Math.round(e.position.x)
      const y = Math.round(e.position.y)
      const z = Math.round(e.position.z)
      let dists = hostileDistances(e, bot.entity, owner?.player?.entity, pinUsername)
      // 261111 (pass 51): a hostile that turned up after another one with
      // its name died says so, on its own line (sameNameDeathAge).
      const other = HOSTILE_MOBS.has(e.name) ? sameNameDeathAge(bot, e) : null
      if (other != null) {
        const note = sameNameDeathTag(e.name, other)
        dists = dists ? `${dists.slice(0, -1)}; ${note})` : ` (${note})`
      }
      // 261206 (quality pass 76): a hostile out in deep water says so, so a
      // turn does not send her (or the player) swimming after it.
      if (HOSTILE_MOBS.has(e.name) && deepWaterAt(bot, e.position)) {
        dists = dists ? `${dists.slice(0, -1)}; in deep water)` : ' (in deep water)'
      }
      // The player's own line and a companion's take no ", by <player>".
      if (!dists) dists = whereText(e.position, { skipOwner: !!e.username })
      lines.push(`  ${tag} ${label} @${x},${y},${z}${dists}`)
      handles.push([tag, { kind: 'entity', entityId: e.id, expiresAt }])
    }
    if (ents.more > 0) lines.push(`  ${moreEntitiesLine(ents.dropped, ents.more)}`)
  }

  // Follow status — bot's awareness of its own auto-follow behavior
  const followLabel = getFollowTargetLabel()
  const followStuck = followLabel ? getFollowStuckInfo() : null
  if (followStuck) {
    // No forward progress for a while — the target likely climbed terrain the
    // pathfinder can't scale. Surface it loudly so the model REACTS (the check-
    // in nudge has a matching stuck-exception) instead of trailing a frozen
    // follow. The 'try goTo/pillar up' hint mirrors goTo's vertical recovery.
    const highHint = followStuck.deltaY >= 3
      ? ` and ${followStuck.deltaY} blocks ABOVE you — you can't path up a climb that steep`
      : ''
    lines.push(`follow_target: ${followLabel} — STUCK: no progress for ${followStuck.stuckSec}s, ${followLabel} is ${followStuck.dist}m away${highHint}. Don't just wait: call them back to you (one say()), or unfollow and do your own thing, or goTo them / pillar up toward them.`)
  } else {
    lines.push(`follow_target: ${followLabel ?? '(none)'}`)
  }

  // Advisory next: line (17-04, D-07). One per-turn surfacing of the nearest
  // progression milestone + the single action that advances it, so the model
  // always sees "what's next" without re-deriving it. Best-effort: any error
  // (or a malformed spine) just skips the line — a snapshot tick never throws.
  // This is ADDITIVE; the heartbeat frontier path (orchestrator renderHeartbeat)
  // is complementary and untouched.
  // 261017 (pass 14): left out while the player is owed something
  // (opts.hideNext): the eval's completion turns read "next: make a furnace"
  // and went back to her own stone over the logs the player asked for.
  if (!opts.hideNext) try {
    const pstate = readProgressionState(bot)
    const nm = nextMilestone(pstate)
    if (nm?.node) {
      const recipe = recipeNote(nm.node, pstate.items)
      lines.push(`next: ${nm.node.label} — ${nm.action}${recipe ? `. ${recipe}` : ''}`)
    }
  } catch { /* progression advisory is best-effort; never break a snapshot tick */ }

  // Owner whereabouts (260607). The pinned owner can be BEYOND the entity
  // render radius — then they're absent from `nearby entities` and the model
  // has no coords for "come to me", so it hallucinates (in the field logs it
  // walked to its OWN position and claimed it arrived). Resolve the owner from
  // the players tab list and state their position explicitly, or say plainly
  // that it's unknown so the model asks/follows instead of guessing.
  if (pinUsername) {
    const me = bot.entity
    const ownerEnt = owner?.player?.entity
    if (ownerEnt?.position && me?.position) {
      const ox = Math.round(ownerEnt.position.x)
      const oy = Math.round(ownerEnt.position.y)
      const oz = Math.round(ownerEnt.position.z)
      // A partially-loaded player/self entity can carry NaN coords right after
      // combat/teleport; the old `Math.round(distanceTo(...))` then yielded NaN
      // and `NaN != null` is true, so the snapshot printed "(NaN blocks away)".
      // ownerDistanceBlocks computes the distance from the coords with a
      // Number.isFinite gate and returns null when any coord is non-finite, so
      // the parenthetical is omitted rather than showing garbage.
      let dist = null
      try { dist = ownerDistanceBlocks(ownerEnt.position, me.position) } catch { /* leave null */ }
      // Show the live in-game name when it differs from the name we call them,
      // so the model connects `owner Ouen` with `SSk1tz` in `nearby entities`
      // (otherwise it can read them as two different people).
      const liveName = owner?.username && owner.username !== pinUsername ? ` (in-game ${owner.username})` : ''
      let hpClause = ''
      try { hpClause = ownerStateClause(ownerHealth(bot.registry, ownerEnt), bot._seiOwnerDeath, ownerEnt, me.position) } catch { /* leave it out */ }
      let bedClause = ''
      try { bedClause = isEntitySleeping(bot, ownerEnt) ? ownerInBedClause(bot) : '' } catch { bedClause = '' }
      lines.push(`owner ${pinUsername}${liveName}: @${ox},${oy},${oz}${dist != null ? ` (${dist} blocks away)` : ''}${hpClause}${bedClause}`)
      if (/\bdied\b/.test(hpClause)) markOwnerDeathShown(bot)
      // Who the hostiles are on (260731). Only worth printing when the two of
      // us are close enough for it to be ONE fight — see AGGRO_PAIR_RANGE. Not
      // line-of-sight filtered like `nearby entities`: a zombie hitting the
      // player from behind a corner is still on the player, and a tally that
      // silently omits it reads as "nothing is happening". Best-effort.
      if (dist != null && dist <= AGGRO_PAIR_RANGE) {
        try {
          const tally = aggroTally ?? tallyAggro({
            mobs: Object.values(bot.entities ?? {}).filter((m) => !isDeadEntity(bot, m)),
            selfPos: me.position,
            ownerPos: ownerEnt.position,
          })
          const line = aggroLine({ tally, ownerLabel: pinUsername })
          if (line) lines.push(line)
        } catch { /* an inference line never breaks a snapshot tick */ }
      }
    } else {
      // 261110 (pass 50): a dead player's body leaves view before they respawn.
      let died = ''
      try {
        const d = bot._seiOwnerDeath
        const age = d && Number.isFinite(d.at) ? Date.now() - d.at : NaN
        if (age >= 0 && age <= OWNER_DEATH_NOTE_MS) died = ` They died ${agoText(age)}${d.text ? ` (${d.text})` : ''}.`
      } catch { /* leave it out */ }
      // 261212: while follow mode has lost them, say how they left and what
      // the trail is doing about it (behaviors/ownerTrail.js).
      let lost = null
      try {
        const following = getFollowTargetLabel()
        if (following && (following === pinUsername || following === owner?.username)) lost = getFollowLostInfo()
      } catch { lost = null }
      const lostText = lost ? lostOwnerText(lost) : null
      lines.push(lostText
        ? `owner ${pinUsername}: ${lostText}${died}`
        : `owner ${pinUsername}: out of view — position unknown (to reach them call follow; if they are not loaded, ask them to come closer or share coords — do NOT guess a destination)${died}`)
      if (died) markOwnerDeathShown(bot)
    }
  }

  // Last action result
  if (lastActionResult) lines.push(`last_action_result: ${lastActionResult}`)

  // Side effect: install handle table.
  setHandles(handles)

  return lines.join('\n')
}

// recent_events deltas are observational hints, not an authoritative log.
// Kills are sourced from REAL bot.on('entityDead') events (260607). The prior
// implementation inferred "killed X" from any entity leaving a 24-block radius,
// which fired on mobs that merely walked away, on every teleport (the whole
// nearby set despawns at once → "killed wolf; killed arrow"), and on picked-up
// or despawned dropped items ("killed item"). That fed the model fabricated
// history. Inventory + hp deltas remain diff-based.
// 261014: which of her own actions can account for an inventory change.
// Gains: a gather's drop items, a craft's output (plus the planks, sticks and
// table craft makes on the way), a pickup / withdraw of the item it names, and
// whatever a dig, pickup, withdraw, furnace take or shelter brings in, except
// gear and food (below). Losses: anything used up by an action that places,
// crafts, eats, drops, stores, smelts, or wears out a tool. Moving and
// following explain nothing: items the player tosses get picked up while she
// walks. A fight explains no gain either (261014 follow-up): the player
// tossing her a sword and bread mid-fight has to raise the banner, and a mob
// drop is not hers in the sense the quiet line means.
const OWN_GAIN_ACTIONS = new Set(['dig', 'craft', 'pickup', 'withdrawItem', 'takeSmelted', 'shelter'])
const OWN_LOSS_ACTIONS = new Set(['gather', 'dig', 'placeBlock', 'build', 'shelter', 'craft', 'consumeItem', 'dropItem', 'give', 'depositItem', 'smeltInput', 'addFuel', 'activateItem', 'activateBlock', 'attackEntity'])
// An action that ended just before the last tick can still have drops landing.
const OWN_ACTION_SLACK_MS = 2000
// Parts craft() makes from the bag before the asked-for item (craft.js).
const CRAFT_PART = /(^|_)planks$|^stick$|^crafting_table$/
// Tools, weapons and armor: a new one is something to equip, so it reaches
// the banner unless the action asked for that very item.
const GEAR = /_(pickaxe|axe|shovel|hoe|sword|helmet|chestplate|leggings|boots)$|^(bow|crossbow|trident|mace|shield|elytra|fishing_rod|shears|flint_and_steel)$/
// Used only when no registry food list is passed in.
const FALLBACK_FOODS = new Set([
  'apple', 'golden_apple', 'enchanted_golden_apple', 'bread', 'cookie', 'cake', 'pumpkin_pie', 'melon_slice',
  'carrot', 'golden_carrot', 'potato', 'baked_potato', 'poisonous_potato', 'beetroot', 'beetroot_soup',
  'mushroom_stew', 'rabbit_stew', 'suspicious_stew', 'sweet_berries', 'glow_berries', 'dried_kelp', 'honey_bottle', 'chorus_fruit',
  'beef', 'cooked_beef', 'porkchop', 'cooked_porkchop', 'mutton', 'cooked_mutton', 'chicken', 'cooked_chicken',
  'rabbit', 'cooked_rabbit', 'cod', 'cooked_cod', 'salmon', 'cooked_salmon', 'tropical_fish', 'pufferfish',
  'rotten_flesh', 'spider_eye',
])

/** "wearing: a b; off-hand: c", or null when she wears and holds nothing there. */
export function wornLineFor(bot) {
  let armor = []
  let off = null
  try { armor = wornArmor(bot).map((w) => w.item.name) } catch { armor = [] }
  try { off = offHandItem(bot)?.name ?? null } catch { off = null }
  const parts = []
  if (armor.length) parts.push(`wearing: ${armor.join(' ')}`)
  if (off) parts.push(`off-hand: ${off}`)
  return parts.length ? parts.join('; ') : null
}

/** Is this item something to equip or eat (a gift worth reacting to)? */
export function isGearOrFood(item, isFood) {
  if (typeof item !== 'string') return false
  if (GEAR.test(item)) return true
  return typeof isFood === 'function' ? !!isFood(item) : FALLBACK_FOODS.has(item)
}

/**
 * Split inventory deltas into the ones her own actions in the window explain
 * and the rest.
 * @param {Array<{item:string, n:number}>} deltas  signed counts
 * @param {Array<{name:string, args?:any, startedAt:number, endedAt:number|null, progress?:any}>|null|undefined} actions
 * @param {number|null} sinceMs  previous snapshot time
 * @param {number} nowMs
 * @param {{ died?: boolean, isFood?: (item:string) => boolean }} [opts]
 *   died: she died in the window, so losses are the death's, not an action's.
 * @returns {{ own: Array<{item:string,n:number}>, ownNames: string[], other: Array<{item:string,n:number}> }}
 */
export function splitOwnInventoryChanges(deltas, actions, sinceMs, nowMs, opts = {}) {
  const own = []
  const other = []
  const names = []
  const inWindow = (Array.isArray(actions) ? actions : []).filter(a =>
    a && typeof a.name === 'string' &&
    typeof a.startedAt === 'number' && a.startedAt <= nowMs &&
    (a.endedAt == null || sinceMs == null || a.endedAt >= sinceMs - OWN_ACTION_SLACK_MS))
  const named = (a) => (typeof a.args?.item === 'string' ? a.args.item : null)
  const ownsGain = (a, item) => {
    if (a.name === 'gather') {
      const items = a.progress?.items
      if (Array.isArray(items) && items.length > 0) return items.includes(item)
      return !isGearOrFood(item, opts.isFood)
    }
    if (a.name === 'craft') return item === named(a) || CRAFT_PART.test(item)
    if (!OWN_GAIN_ACTIONS.has(a.name)) return false
    if ((a.name === 'pickup' || a.name === 'withdrawItem') && named(a) === item) return true
    return !isGearOrFood(item, opts.isFood)
  }
  for (const d of deltas) {
    const who = inWindow.find(a => {
      if (d.n > 0) return ownsGain(a, d.item)
      if (opts.died) return false
      return OWN_LOSS_ACTIONS.has(a.name)
    })
    if (who) {
      own.push(d)
      if (!names.includes(who.name)) names.push(who.name)
    } else {
      other.push(d)
    }
  }
  return { own, ownNames: names, other }
}

/**
 * 261113 (pass 54): the gains her pickups explain. Gains she picked up off a
 * mob that died go to `drops` (with `from`); gains a player tossed stay in
 * `other` with `from` set; 261128 (pass 68): gains she picked up with no
 * sign of either go to `ground`; the rest are unchanged.
 * @param {Array<{item:string, n:number}>} changes  unexplained deltas
 * @param {Map<string, {kind:string, name:string}>} sources  pickupSourcesSince
 */
export function attributePickups(changes, sources) {
  const drops = []
  const ground = []
  const other = []
  for (const d of Array.isArray(changes) ? changes : []) {
    const from = d.n > 0 ? sources?.get?.(d.item) : null
    if (from?.kind === 'mob') drops.push({ ...d, from })
    else if (from?.kind === 'ground') ground.push({ ...d, from })
    else if (from?.kind === 'player') other.push({ ...d, from })
    else other.push(d)
  }
  return { drops, ground, other }
}

function joinAnd(list) {
  return list.length <= 1 ? (list[0] ?? '') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`
}

/**
 * Does this change look like the whole inventory going at once (a death the
 * composer did not see, e.g. it was created after it)? Two or more kinds lost
 * and nothing left.
 * @param {Record<string, number>|null} prevInv
 * @param {Record<string, number>} currInv
 */
export function looksLikeWholeInventoryLost(prevInv, currInv) {
  if (!prevInv) return false
  const kinds = Object.entries(prevInv).filter(([, v]) => v > 0).length
  const left = Object.values(currInv ?? {}).reduce((sum, v) => sum + (v > 0 ? v : 0), 0)
  return kinds >= 2 && left === 0
}

/**
 * Create a stateful snapshot composer that tracks per-instance previous
 * inventory / hp state and injects a `recent_events:` line into each composed
 * snapshot describing diffs since the prior call. Genuine entity deaths near
 * the bot are captured live via an entityDead subscription.
 *
 * The bare {@link composeSnapshot} export remains stateless for any callers
 * that don't want delta tracking.
 *
 * @param {{ bot: import('mineflayer').Bot }} deps
 */
export function createSnapshotComposer({ bot }) {
  trackEntityDeaths(bot)
  // 261113 (pass 54): where her pickups came from (a mob's drops, a toss).
  trackItemSources(bot)
  let prevInventory = null
  let prevHp = null
  let prevTickAt = null
  // 261014 follow-up: a death since the last snapshot. The respawn snapshot
  // must not blame the dropped inventory on the action that was running.
  let diedSinceTick = false
  const onDeath = () => { diedSinceTick = true }
  try { bot.on('death', onDeath) } catch { /* fake bots in tests */ }
  const isFood = (item) => {
    const foods = bot.registry?.foodsByName
    return foods ? !!foods[item] : FALLBACK_FOODS.has(item)
  }
  // Session clock anchor: the composer is created once per bot session (right
  // around join), so "now minus this" is minutes-in-world for the `real time`
  // snapshot line.
  const sessionStartedAtMs = Date.now()

  // Real deaths since the last snapshot, grouped by entity name. Populated by
  // the entityDead subscription below; drained each next() call.
  let deaths = new Map()

  // Entities that "die"/despawn in the protocol but are NOT creature kills.
  // Excluding them is what stops the old "killed arrow" / "killed item" noise.
  const NON_CREATURE = new Set([
    'arrow', 'spectral_arrow', 'item', 'item_stack', 'experience_orb',
    'snowball', 'egg', 'potion', 'splash_potion', 'fishing_bobber',
    'eye_of_ender', 'firework_rocket', 'llama_spit', 'trident',
  ])

  function onEntityDead(entity) {
    try {
      if (!entity || entity.username) return            // players are not kills
      const name = entity.name ?? ''
      if (NON_CREATURE.has(name)) return                // projectiles / drops / xp
      // Only deaths within view — far-world deaths are not the bot's business.
      const me = bot.entity
      if (me?.position && entity.position) {
        let d
        try { d = entity.position.distanceTo(me.position) } catch { d = Infinity }
        if (d > 32) return
      }
      const key = name || `entity-${entity.id}`
      deaths.set(key, (deaths.get(key) ?? 0) + 1)
    } catch { /* never let an observer throw into the event loop */ }
  }
  bot.on('entityDead', onEntityDead)

  // Returns { inv, other }: inventory deltas are split out so next() can render
  // them as their OWN prominent section right under the inventory line (260617
  // — the bot kept overlooking handoffs like "i'll turn your logs to planks"
  // because the gain/loss was buried in a trailing recent_events line). Deaths +
  // hp stay in `other` → the existing recent_events line.
  function computeEvents(currInv, currHp, recentActions, now) {
    // 1. Inventory deltas — gains then losses, capped to 6 entries total.
    const deltas = []
    if (prevInventory) {
      // Gains / increases
      for (const [k, v] of Object.entries(currInv)) {
        const prev = prevInventory[k] ?? 0
        if (v > prev) deltas.push({ item: k, n: v - prev })
      }
      // Losses / removed keys
      for (const [k, v] of Object.entries(prevInventory)) {
        const curr = currInv[k] ?? 0
        if (curr < v) deltas.push({ item: k, n: curr - v })
      }
    }
    // 261014: changes her own actions explain (a gather's logs, a craft's
    // planks) are split from the rest, so they are not read as a gift.
    const died = diedSinceTick || looksLikeWholeInventoryLost(prevInventory, currInv)
    const split = splitOwnInventoryChanges(deltas, recentActions, prevTickAt, now, { died, isFood })
    const { own, ownNames } = split
    // 261113 (pass 54): a gain she picked up off a mob that died is hers, not
    // a gift ("thanks for the rotten flesh lol" after her own zombie kill,
    // combat_night 11-12). It leaves the banner for a quiet line naming the
    // mob; a gain the player tossed carries their name. See itemSources.js.
    const { drops, ground, other: unexplained } = attributePickups(split.other, pickupSourcesSince(bot, prevTickAt == null ? null : prevTickAt - OWN_ACTION_SLACK_MS))
    const cap = 6
    let wornNow = new Set()
    try { wornNow = new Set(wornArmor(bot).map((w) => w.item.name)) } catch { wornNow = new Set() }
    const fmt = (d) => `${d.n > 0 ? '+' : '-'}${Math.abs(d.n)} ${d.item}${d.from?.kind === 'player' ? ` (${d.from.name} tossed it)` : ''}${d.n > 0 && wornNow.has(d.item) ? ' (put on)' : ''}`
    const capList = (list) => {
      const out = list.map(fmt)
      return out.length > cap ? [...out.slice(0, cap), `(+${out.length - cap} more)`] : out
    }
    const invCapped = capList(unexplained)
    const ownCapped = capList(own)
    const dropsCapped = capList(drops)
    const groundCapped = capList(ground)
    const dropMobs = [...new Set(drops.map((d) => d.from.name))]

    const other = []
    // 2. Real creature deaths near the bot (from entityDead — see above). No
    //    attacker attribution from the protocol, so phrase as "X died" rather
    //    than claiming a kill the bot may not have made.
    for (const [name, count] of deaths) {
      other.push(count > 1 ? `${name} died ×${count}` : `${name} died`)
    }

    // 3. HP loss only — regen is noisy.
    if (prevHp != null && currHp < prevHp) {
      other.push(`hp -${prevHp - currHp}`)
    }

    return { inv: invCapped, own: ownCapped, ownNames, other, unexplained, drops, dropsCapped, dropMobs, ground, groundCapped }
  }

  return {
    next(opts = {}) {
      const base = composeSnapshot(bot, { ...opts, sessionStartedAtMs })
      // 261111: worn armor and the off hand count as hers, so putting a piece
      // on (by hand or automatically, behaviors/armor.js) is not a loss, and a
      // gifted helmet she put on at once still shows as a gain.
      const currInv = inventory(bot)
      let worn = {}
      try { worn = wornCounts(bot) } catch { worn = {} }
      for (const [k, n] of Object.entries(worn)) currInv[k] = (currInv[k] ?? 0) + n
      const currHp = Math.round(bot.health ?? 0)
      const now = Date.now()
      const { inv, own, ownNames, other, unexplained, drops, dropsCapped, dropMobs, ground, groundCapped } = computeEvents(currInv, currHp, opts.recentActions, now)
      // 261018 (pass 16): items that came in without an action of hers (a
      // gift, a pickup) go to the caller too, so the brain can write them into
      // the conversation record. The banner below is shown on this one
      // snapshot only; a later turn saw her own "i have zero items" line in
      // the transcript and nothing after it saying that had changed.
      // Only gear and food go to the record: blocks her own walking or a dig
      // knocks loose (dirt, cobblestone) also count as unexplained and filled
      // the 12 event lines that recall answers rely on (pass 16 review).
      if (typeof opts.onUnexplainedGains === 'function') {
        const gains = [...unexplained, ...drops, ...ground].filter((d) => d.n > 0 && isGearOrFood(d.item, isFood))
        if (gains.length > 0) { try { opts.onUnexplainedGains(gains) } catch { /* never break a snapshot */ } }
      }

      // Update inv/hp state AFTER computing — first call has no deltas.
      prevInventory = currInv
      prevHp = currHp
      prevTickAt = now
      diedSinceTick = false
      deaths = new Map()   // drain the death buffer for the next window

      if (inv.length === 0 && own.length === 0 && other.length === 0 && dropsCapped.length === 0 && groundCapped.length === 0) return base
      const lines = base.split('\n')
      const invIdx = () => lines.findIndex(l => l.startsWith('inventory ('))

      // 261014: her own haul, stated as hers and as already counted. Under the
      // loud banner below she read her gather's logs as the player's gift
      // ("got 6 now, you're welcome") or added them on top of the inventory
      // count ("3 so far, plus the two i just got").
      if (own.length > 0) {
        const ownLine = `since last tick your own ${ownNames.join(' and ')} changed your inventory: ${own.join(', ')} (already counted on the inventory line above)`
        const i = invIdx()
        if (i >= 0) lines.splice(i + 1, 0, ownLine)
        else lines.unshift(ownLine)
      }

      // 261113 (pass 54): what she picked up off a mob that died, quiet like
      // her own haul.
      if (dropsCapped.length > 0) {
        const dropLine = `since last tick you picked up what the ${joinAnd(dropMobs)} that died dropped: ${dropsCapped.join(', ')} (already counted on the inventory line above)`
        const i = invIdx()
        if (i >= 0) lines.splice(i + 1 + (own.length > 0 ? 1 : 0), 0, dropLine)
        else lines.unshift(dropLine)
      }

      // 261128 (pass 68): what she picked up off the ground, quiet too.
      if (groundCapped.length > 0) {
        const groundLine = `since last tick you picked up off the ground: ${groundCapped.join(', ')} (already counted on the inventory line above)`
        const i = invIdx()
        if (i >= 0) lines.splice(i + 1 + (own.length > 0 ? 1 : 0) + (dropsCapped.length > 0 ? 1 : 0), 0, groundLine)
        else lines.unshift(groundLine)
      }

      // Inventory changes get a LOUD, dedicated section right under the
      // inventory line — the bot reads inventory there, so a handoff / pickup /
      // drop is impossible to miss, and it knows to act on what just arrived.
      if (inv.length > 0) {
        const invLine = `*** INVENTORY JUST CHANGED ***: ${inv.join(', ')}  <- items entered or left your inventory since last tick (the player handed you something, you picked it up, or you used/dropped it). React to it: equip a new tool, eat new food, build with new blocks. If you were waiting on something you asked for, this is it arriving.`
        const i = invIdx()
        if (i >= 0) lines.splice(i + 1 + (own.length > 0 ? 1 : 0) + (dropsCapped.length > 0 ? 1 : 0) + (groundCapped.length > 0 ? 1 : 0), 0, invLine)
        else lines.unshift(invLine)
      }

      // Deaths + hp loss stay in the quieter recent_events line near the bottom.
      if (other.length > 0) {
        const line = `recent_events: ${other.join('; ')}`
        const idx = lines.findIndex(l => l.startsWith('last_action_result:'))
        if (idx >= 0) lines.splice(idx + 1, 0, line)
        else lines.push(line)
      }
      return lines.join('\n')
    },
    reset() {
      prevInventory = null
      prevHp = null
      prevTickAt = null
      diedSinceTick = false
      deaths = new Map()
    },
    dispose() {
      try { bot.removeListener('entityDead', onEntityDead) } catch { /* ignore */ }
      try { bot.removeListener('death', onDeath) } catch { /* ignore */ }
    },
  }
}
