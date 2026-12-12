// src/bot/adapter/minecraft/behaviors/ownerTrail.js: keep up with a followed
// player who left her view (261212, MC mechanics sweep).
//
// The follow tick (follow.js) only works while the target's entity is loaded.
// When the player walked through a nether portal, stepped into an end portal,
// rode or flew out of tracking range, or was teleported, mineflayer drops the
// entity and the trail silently idled: she stood where she was for the rest
// of the session, and the snapshot told the model to "call follow", which
// did nothing. Measured on the headless sweep (scripts/mc-sweep): nether
// portal, 300-block teleport and death-respawn far away all left her behind.
//
// What this module does, all while she is in follow mode only (any other
// action ends follow mode and this with it):
//   - remembers how the player left: the 'entityGone' position, whether a
//     portal block was at their feet, how far they were, whether they had
//     just died;
//   - a portal: she walks into the same portal and waits for the dimension
//     change (a nether portal needs about 4 s of standing in it);
//   - out of range (fast travel): she walks to where they were last seen,
//     which brings them back into view if they stopped nearby;
//   - died: with /tp allowed she teleports to them (they may have come back
//     at a bed she cannot know about); otherwise, in the overworld only and
//     when the world spawn is within SPAWN_WALK_MAX, she walks there (where a
//     player without a bed comes back). Spawn coordinates mean nothing in the
//     nether or the End, and a walk of a thousand blocks to a spot they may
//     not even be at is worse than asking;
//   - anything else, or when the walk did not find them: when the world lets
//     her use commands (an "Allow Cheats" LAN world, an op), she teleports to
//     them with /tp, which also crosses dimensions. Otherwise she stays put
//     and the snapshot says she lost them and has no way to follow.
//
// Pure helpers are exported for tests; the runner takes the bot and a goTo.

import { Vec3 } from 'vec3'

/** Blocks that move whoever stands in them to another place. */
export const PORTAL_BLOCKS = Object.freeze(['nether_portal', 'end_portal', 'end_gateway'])
const PORTAL_SET = new Set(PORTAL_BLOCKS)

/** Gone further than this from her: they outran the tracking range. */
export const OUT_OF_RANGE_DIST = 40
/** How long a fresh loss waits before a teleport (a respawn or rejoin may bring them back). */
export const TP_GRACE_MS = 5000
/** At most one /tp attempt this often. */
export const TP_RETRY_MS = 30_000
/** An owner death this recent explains a vanish. */
export const DEATH_RECENT_MS = 60_000
/** How long she stands in a portal waiting to be moved. */
export const PORTAL_WAIT_MS = 9000
/** Walk budgets. */
export const PORTAL_WALK_MS = 45_000
export const LAST_SEEN_WALK_MS = 60_000
/** Past this (blocks, flat) the walk to the world spawn is not tried. */
export const SPAWN_WALK_MAX = 256

/** 'overworld' or 'minecraft:overworld' (mineflayer has used both). */
export const isOverworld = (dim) => dim == null || /(^|:)overworld$/.test(String(dim))

const finite = (p) => p != null && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)

/**
 * The portal block at or right around an entity's last position (its feet,
 * head and the blocks it touches), or null.
 * @param {object} bot
 * @param {{x:number,y:number,z:number}} pos
 * @returns {{ name: string, pos: {x:number,y:number,z:number} } | null}
 */
export function portalAt(bot, pos) {
  if (!bot?.blockAt || !finite(pos)) return null
  const fx = Math.floor(pos.x), fy = Math.floor(pos.y), fz = Math.floor(pos.z)
  // Feet, head and the block under the feet, then the side cells a 0.6-wide
  // body overlaps (within 0.3 of that side of its own cell).
  const cells = [[0, 0, 0], [0, 1, 0], [0, -1, 0]]
  const xs = [0], zs = [0]
  if (pos.x - fx > 0.7) xs.push(1)
  if (pos.x - fx < 0.3) xs.push(-1)
  if (pos.z - fz > 0.7) zs.push(1)
  if (pos.z - fz < 0.3) zs.push(-1)
  for (const dx of xs) for (const dz of zs) if (dx || dz) { cells.push([dx, 0, dz]); cells.push([dx, 1, dz]) }
  for (const [dx, dy, dz] of cells) {
    let b = null
    try { b = bot.blockAt(new Vec3(fx + dx, fy + dy, fz + dz)) } catch { b = null }
    if (b && PORTAL_SET.has(b.name)) return { name: b.name, pos: { x: fx + dx, y: fy + dy, z: fz + dz } }
  }
  return null
}

/**
 * How the followed player left view.
 * @param {object} o
 * @param {{x:number,y:number,z:number}|null} o.goneAt   their last position
 * @param {{x:number,y:number,z:number}|null} o.selfAt   hers at that moment
 * @param {{name:string,pos:object}|null} o.portal  portalAt(goneAt)
 * @param {boolean} o.diedRecently
 * @returns {'portal'|'died'|'out_of_range'|'vanished'}
 */
export function classifyLoss({ goneAt, selfAt, portal, diedRecently }) {
  if (portal) return 'portal'
  if (diedRecently) return 'died'
  if (finite(goneAt) && finite(selfAt)) {
    const d = Math.hypot(goneAt.x - selfAt.x, goneAt.y - selfAt.y, goneAt.z - selfAt.z)
    if (d >= OUT_OF_RANGE_DIST) return 'out_of_range'
  }
  return 'vanished'
}

/**
 * The next thing to try for a lost owner. Pure: the runner does it.
 * @param {object} lost   the loss record (see createOwnerTrail)
 * @param {object} o
 * @param {string|null} o.dim        her dimension now
 * @param {number} o.now
 * @param {boolean} o.canTeleport    the world lets her run /tp
 * @param {number|null} [o.spawnDist] her flat distance to the world spawn, null when unknown
 * @returns {'portal'|'walk_last_seen'|'walk_spawn'|'teleport'|'wait'|'no_way'}
 */
export function nextStep(lost, { dim, now, canTeleport, spawnDist = null }) {
  if (!lost) return 'wait'
  const sameDim = lost.dim == null || dim == null || lost.dim === dim
  const tried = lost.tried ?? {}
  if (lost.kind === 'portal' && sameDim && !tried.portal) return 'portal'
  if (lost.kind === 'out_of_range' && sameDim && !tried.walk_last_seen && lost.pos) return 'walk_last_seen'
  // A death: /tp finds them wherever they came back (bed or spawn), so it
  // goes first when allowed. Else the walk to the world spawn, only in the
  // overworld and only when it is a walk, not a trek.
  if (lost.kind === 'died' && !canTeleport && sameDim && isOverworld(dim) && Number.isFinite(spawnDist) &&
      spawnDist <= SPAWN_WALK_MAX && !tried.walk_spawn) return 'walk_spawn'
  // A fresh vanish waits a moment: a respawn or a short hop often brings
  // them back into view on its own.
  if (now - lost.at < TP_GRACE_MS) return 'wait'
  if (canTeleport) {
    if (tried.teleport && now - tried.teleport < TP_RETRY_MS) return 'wait'
    return 'teleport'
  }
  return 'no_way'
}

/**
 * Whether the server's command tree (declare_commands) offers /tp to her. A
 * non-op player gets a tree without it; an "Allow Cheats" LAN world or an op
 * gets it. Exported for tests.
 * @param {{ nodes?: any[], rootIndex?: number }} packet
 */
export function treeHasTeleport(packet) {
  const nodes = packet?.nodes
  if (!Array.isArray(nodes)) return false
  const root = nodes[packet.rootIndex ?? 0]
  for (const i of root?.children ?? []) {
    const name = nodes[i]?.extraNodeData?.name
    if (name === 'tp' || name === 'teleport') return true
  }
  return false
}

/** Track whether she may teleport (bot._seiCanTeleport). Install right after createBot. */
export function trackCommandAccess(bot) {
  if (!bot?._client?.on) return
  bot._seiCanTeleport = false
  bot._client.on('declare_commands', (packet) => {
    try { bot._seiCanTeleport = treeHasTeleport(packet) } catch { /* keep the last answer */ }
  })
}

/** Snapshot text for the owner line while follow mode has lost them. */
export function lostOwnerText(info) {
  if (!info) return null
  const where = info.pos ? ` (last seen @${Math.round(info.pos.x)},${Math.round(info.pos.y)},${Math.round(info.pos.z)}${info.dim ? ` in the ${info.dim.replace(/^the_/, '')}` : ''})` : ''
  const how = {
    portal: `they went into the ${String(info.portalName || 'portal').replace(/_/g, ' ')} there`,
    out_of_range: 'they moved out of range fast',
    died: 'they died and respawned somewhere else',
    vanished: 'they were moved away (a teleport or a command)',
    unknown: 'you have not seen them since you started following',
    arrived: 'you came through the portal after them, and they are not in view here',
  }[info.kind] ?? 'they left your view'
  const doing = {
    portal: 'you are walking into that portal after them',
    walk_last_seen: 'you are walking to where you last saw them',
    walk_spawn: 'you are walking to the world spawn, where they came back unless they slept in a bed',
    teleport: 'you are teleporting to them',
    wait: 'you are waiting a moment for them to come back into view',
    no_way: 'you have no way to follow them from here (this world does not let you teleport): ask where they are or to come back for you',
  }[info.doing] ?? 'you are waiting for them to come back into view'
  if (info.doing === 'no_way' && info.kind === 'died') {
    return `out of view for ${info.sinceSec}s${where}: ${how}. Follow mode is on, but you cannot tell where they came back (their bed, or a world spawn too far or in another dimension) and this world does not let you teleport: ask where they are or to come back for you.`
  }
  return `out of view for ${info.sinceSec}s${where}: ${how}. Follow mode is on: ${doing}.`
}
