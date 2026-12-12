// src/adapter/minecraft/connect.js
//
// Mineflayer bot lifecycle: createBot + plugin loading + reconnect loop +
// reason humanizer. Extracted from the old src/bot.js. This module is the
// only place that imports from `mineflayer` directly. Brain code never sees
// a mineflayer Bot instance — it talks to the Adapter built around it.

import { createBot } from 'mineflayer'
import minecraftProtocol from 'minecraft-protocol'
import minecraftData from 'minecraft-data'
import { pathfinder } from 'mineflayer-pathfinder'

// minecraft-protocol / minecraft-data are CJS (and arrive transitively via
// mineflayer, exactly as the test suite already consumes minecraft-data). Pull
// the version-resolution surface off the default export to stay ESM-safe.
const { ping, supportedVersions } = minecraftProtocol
import { startFollow, stopFollow } from './behaviors/follow.js'
import { startPosHealer, stopPosHealer } from './observers/posHealer.js'
import { startChat } from './behaviors/chat.js'
import { startAutoEat } from './behaviors/autoEat.js'
import { installDoorManners } from './behaviors/doors.js'
import { installRiders } from './behaviors/riders.js'
import { installLadderDescent } from './behaviors/ladderDescent.js'
import { startAutoArmor } from './behaviors/armor.js'
import { fixToolMaterials } from './registryFixes.js'
import { startCombat } from './behaviors/combat.js'
import { startReflex } from './behaviors/reflex.js'
import { startGaze } from './behaviors/gaze.js'
import { startSurvival } from './behaviors/survival.js'
import { applyWorldPause } from './behaviors/pause.js'
import { trackDeaths } from './behaviors/deathTracker.js'
import { installFaceOnDig } from './behaviors/face.js'
import { forgeHandshakeEnabled, installForgeHandshake, sampleWorldNames } from './forgeHandshake.js'
import { fabricSyncEnabled, installFabricRegistrySync } from './fabricRegistrySync.js'
import { markBoot } from '../../bootTiming.js'
import { sessionActionStats } from '../../brain/actionStats.js'
import { trackCommandAccess } from './behaviors/ownerTrail.js'

/**
 * Extract human-readable text from mineflayer kick/disconnect reasons,
 * which are often chat-component objects ({text, translate, extra:[...]})
 * rather than plain strings. String(obj) yields '[object Object]' which
 * is useless to the user.
 */
function extractReasonText(reason) {
  if (reason == null) return ''
  if (typeof reason === 'string') return reason
  if (typeof reason === 'object') {
    if (typeof reason.text === 'string' && reason.text.length) return reason.text
    if (typeof reason.translate === 'string' && reason.translate.length) return reason.translate
    if (Array.isArray(reason.extra)) {
      const joined = reason.extra.map(e => (e && typeof e.text === 'string') ? e.text : '').join('')
      if (joined.length) return joined
    }
    try { return JSON.stringify(reason) } catch (_) { return String(reason) }
  }
  return String(reason)
}

/**
 * Did the world reject us for being a vanilla client on a modded server?
 *
 * mineflayer speaks vanilla protocol and answers "not understood" to every
 * login plugin request (node-minecraft-protocol src/client/pluginChannels.js
 * onLoginPluginRequest), exactly like a Notchian client. A Forge/NeoForge server
 * whose mods require a matching client sees that and kicks us. This is a
 * PERMANENT property of the world: retrying cannot fix it, so the caller must
 * fail fast rather than burn the reconnect budget (260806 — a NeoForge 1.20.1
 * world cost one user five summon attempts, each retried 3x, all reported as
 * "we can't see an open LAN world" while the world was open the whole time).
 *
 * Wordings this has to cover, all seen in the wild:
 *   Forge     "Incompatible FML modded server" / "Please install Forge to connect"
 *   NeoForge  "This server has mods that require NeoForge to be installed on the client."
 *   Fabric    "This server requires the following mods..." (registry sync)
 *
 * The `mods` + `require|install` pair is what catches the NeoForge wording, which
 * names none of the loaders as a bare word. It is deliberately a PAIR: "mods"
 * alone appears in plenty of benign kick text ("Server is running with 3 mods
 * loaded"), and a bare /mod/ would match "model".
 *
 * This is a strict SUPERSET of the 260709 check it replaced — that one was
 * `fml || (fabric && (mod || require))`, and the fabric clause is kept below
 * verbatim so a "requires Fabric" kick that never says "mods" still lands.
 *
 * @param {unknown} reason  raw or already-extracted disconnect reason
 * @returns {boolean}
 */
export function isModdedHostRejection(reason) {
  if (!reason) return false
  const r = extractReasonText(reason).toLowerCase()
  // Loader named outright. `quilt` joins forge/neoforge because shared/ipc.ts
  // already classifies it alongside them as a modded host.
  if (/\bfml\b|neoforge|\bforge\b|\bquilt\b/.test(r)) return true
  // 260709's fabric clause, unchanged.
  if (r.includes('fabric') && (r.includes('mod') || r.includes('require'))) return true
  // Loader unnamed: "...has mods that require ... to be installed on the client".
  if (/\bmods?\b/.test(r) && /\brequires?\b|\binstall(ed)?\b/.test(r)) return true
  return false
}

/**
 * Undo the 1.20.3+ NBT tagging ({type:'compound', value:{text:{type:'string',
 * value:'...'}}}) so a kick component reads like JSON chat again. Lists of
 * compounds carry their elements as bare maps of tagged values.
 */
function unwrapNbt(node) {
  if (node == null || typeof node !== 'object') return node
  if (typeof node.type === 'string' && 'value' in node) {
    const { type, value } = node
    if (type === 'compound' && value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unwrapNbt(v)]))
    }
    if (type === 'list' && value && typeof value === 'object') {
      const items = Array.isArray(value.value) ? value.value : []
      if (value.type === 'compound') {
        return items.map((el) => Object.fromEntries(Object.entries(el ?? {}).map(([k, v]) => [k, unwrapNbt(v)])))
      }
      return items.map(unwrapNbt)
    }
    return value
  }
  return node
}

/**
 * A kick reason as the plain text a player would read, in reading order
 * (a component's own text, then its `extra` children). Accepts a JSON chat
 * component, the NBT-tagged shape newer servers send, or a JSON string of
 * either. extractReasonText stops at the first non-empty field, which is
 * right for the one-line humanized copy but drops everything the Fabric
 * registry-sync kick says after "This server requires " (261007).
 *
 * @param {unknown} reason
 * @returns {string}
 */
export function kickPlainText(reason) {
  let c = reason
  if (typeof c === 'string') {
    if (!/^\s*[[{]/.test(c)) return c
    try { c = JSON.parse(c) } catch { return c }
  }
  c = unwrapNbt(c)
  const walk = (n, depth) => {
    if (depth > 12 || n == null) return ''
    if (typeof n === 'string') return n
    if (typeof n !== 'object') return String(n)
    if (Array.isArray(n)) return n.map((x) => walk(x, depth + 1)).join('')
    const own = typeof n.text === 'string' ? n.text
      : typeof n[''] === 'string' ? n['']
        : typeof n.translate === 'string' ? n.translate : ''
    const extra = Array.isArray(n.extra) ? n.extra.map((x) => walk(x, depth + 1)).join('') : ''
    return own + extra
  }
  return walk(c, 0)
}

/**
 * The mod namespaces a Fabric registry-sync kick names (261007). Fabric API
 * turns away a client without Fabric when the world registered content from
 * mods, and lists the namespaces it thinks are responsible:
 *   "This server requires Fabric Loader and Fabric API installed on your
 *    client! The following registry entry namespaces may be related:
 *    xaerominimap xaeroworldmap ..."
 * Seen live 260927-261006 with xaerominimap/xaeroworldmap (twice, two
 * people), effortlessbuilding, swordthrow/throwablespears. Naming them is the
 * actionable part: the player can remove exactly those from the profile.
 * Older wording "requires the following mods: a, b" is read too.
 *
 * @param {unknown} reason  raw kick reason
 * @returns {string[]}  up to 6 namespaces, [] when none are named
 */
export function fabricKickNamespaces(reason) {
  const text = kickPlainText(reason)
  const m = text.match(/namespaces may be related:([\s\S]*?)(?:contact the server|$)/i) ??
    text.match(/requires the following mods?:([\s\S]*?)(?:contact the server|$)/i)
  if (!m) return []
  const names = m[1].split(/[\s,]+/).map((s) => s.trim()).filter((s) => /^[a-z0-9_.-]{2,64}$/.test(s))
  return [...new Set(names)].slice(0, 6)
}

/**
 * Was this a Fabric (or Quilt) content-mod rejection rather than Forge's?
 * Decides which copy the player gets: "runs Forge or NeoForge" is wrong for
 * the Fabric registry-sync kick, which was 4 of the 8 modded rejections in
 * the 30 days to 261006, including both on 0.6.7.
 */
function isFabricFamilyRejection(text) {
  const r = text.toLowerCase()
  if (/\bfml\b|neoforge|\bforge\b/.test(r)) return false
  return r.includes('fabric') || /\bquilt\b/.test(r)
}

/**
 * Did the world refuse Sei because it checks Minecraft accounts (online mode)?
 *
 * Sei joins in offline mode. A world opened with vanilla Open to LAN lets that
 * through: the integrated server runs the session check, and when it fails it
 * logs "Failed to verify username but will let them in anyway!" because
 * isSingleplayer() is true (verified in the 26.1 client bytecode,
 * ServerLoginPacketListenerImpl$1). Only a host that is NOT a plain
 * integrated server sends multiplayer.disconnect.unverified_username: a
 * dedicated server with online-mode=true, or a LAN/hosting mod that enforces
 * online mode. Like a modded host this is a permanent property of the world,
 * so retrying cannot help (261007: two people, three summons, each retried
 * 3x and reported as "Re-open the world to LAN" while it was open).
 *
 * @param {unknown} reason  raw kick reason
 * @returns {boolean}
 */
export function isOnlineModeRejection(reason) {
  if (!reason) return false
  if (kickReasonCode(reason) === 'unverified_username') return true
  return /failed to verify username/i.test(kickPlainText(reason))
}

/**
 * Short, PII-free code for a server kick reason (260929), for the
 * bot_session_ended analytics event. The raw text can be anything the host
 * typed into /kick, so it never leaves the machine: only a vanilla-style
 * translation key (stripped of its `multiplayer.disconnect.` prefix) or one of
 * a fixed set of codes matched from well-known wordings. Everything else is
 * 'other'.
 *
 * A key is trusted only from a chat component's `translate` field, which the
 * game's code writes (a typed /kick reason arrives as literal text). A key
 * found in TEXT (a plain string, a `text` field, or a substring) must be one
 * of VANILLA_KICK_KEYS, or a host could type "disconnect.<anything>" and have
 * it copied into analytics.
 *
 * @param {unknown} reason  raw kick reason (string or chat component)
 * @returns {string}  e.g. 'kicked', 'name_taken', 'modded', 'other'
 */
export function kickReasonCode(reason) {
  if (reason == null) return 'other'
  const keyOf = (k, trusted) => {
    if (typeof k !== 'string') return null
    const key = k.trim()
    // Vanilla namespaces only: a free-form "word.word" could be anything.
    if (!/^(multiplayer\.)?disconnect\.[a-z0-9_.]+$/i.test(key)) return null
    const code = key.toLowerCase().replace(/^(multiplayer\.)?disconnect\./, '').slice(0, 40)
    if (!code) return null
    return trusted || VANILLA_KICK_KEYS.has(code) ? code : null
  }
  // Pre-1.20.3 servers send the reason as a JSON string; newer ones as an NBT
  // compound ({type, value: {translate: {value}}}). Read either shape.
  let component = reason
  if (typeof reason === 'string' && /^\s*\{/.test(reason)) {
    try { component = JSON.parse(reason) } catch { component = reason }
  }
  const translate = typeof component === 'object' && component !== null
    ? (typeof component.translate === 'string' ? component.translate : component.value?.translate?.value)
    : undefined
  const fromKey = keyOf(translate, true)
  if (fromKey) return fromKey
  const text = extractReasonText(component)
  const keyText = keyOf(text, false)
  if (keyText) return keyText
  if (isModdedHostRejection(text)) return 'modded'
  const r = text.toLowerCase()
  if (r.includes('chat_validation') || r.includes('out_of_order_chat')) return 'chat_validation_failed'
  if (r.includes('name_taken') || r.includes('another location') || r.includes('already playing') || r.includes('already connected')) return 'name_taken'
  if (r.includes('whitelist') || r.includes('white-list') || r.includes('white list')) return 'not_whitelisted'
  if (r.includes('banned')) return 'banned'
  if (r.includes('server closed') || r.includes('shutting down') || r.includes('shutdown')) return 'server_shutdown'
  if (r.includes('timed out') || r.includes('timeout')) return 'timeout'
  if (r.includes('outdated') || r.includes('incompatible')) return 'version_mismatch'
  if (r.includes('flying')) return 'flying'
  if (/\bidl(e|ing)\b/.test(r)) return 'idling'
  if (r.includes('spam')) return 'spam'
  if (r.includes('kicked by an operator')) return 'kicked'
  if (r.includes('multiplayer.disconnect.')) return keyOf(r.slice(r.indexOf('multiplayer.disconnect.')).split(/[^a-z0-9_.]/)[0], false) ?? 'other'
  return 'other'
}

/**
 * Vanilla kick translation keys (en_us.json, 1.8 to 1.21), with the
 * `multiplayer.disconnect.` / `disconnect.` prefix removed and lowercased.
 * Only these may be read out of free text by kickReasonCode.
 */
const VANILLA_KICK_KEYS = new Set([
  'authservers_down', 'bad_chat_index', 'banned', 'banned.expiration', 'banned.reason',
  'banned_ip.expiration', 'banned_ip.reason', 'chat_validation_failed', 'duplicate_login',
  'expired_public_key', 'flying', 'generic', 'idling', 'illegal_characters', 'incompatible',
  'invalid_entity_attacked', 'invalid_packet', 'invalid_player_data', 'invalid_player_movement',
  'invalid_public_key_signature', 'invalid_vehicle_movement', 'ip_banned', 'kicked',
  'missing_public_key', 'missing_tags', 'name_taken', 'not_whitelisted', 'out_of_order_chat',
  'outdated_client', 'outdated_server', 'server_full', 'server_shutdown', 'slow_login',
  'too_many_pending_chats', 'transfers_disabled', 'unexpected_query_response', 'unsigned_chat',
  'unverified_username',
  // disconnect.*
  'closed', 'disconnected', 'endofstream', 'exceeded_packet_rate', 'genericreason',
  'ignoring_status_request', 'loginfailed', 'loginfailedinfo', 'lost', 'overflow',
  'packeterror', 'quitting', 'spam', 'timeout', 'unknownhost',
])

/**
 * Plain-English translation of mineflayer disconnect reasons. Exposed for
 * the boot composer's status surface.
 */
export function humanizeReason(reason) {
  if (!reason) return 'Unknown reason'
  const text = extractReasonText(reason)
  const r = text.toLowerCase()
  // Modded-server rejections FIRST (260709): the wordings can contain 'connect'
  // ("Please install Forge to connect"), so this must precede that check.
  if (isModdedHostRejection(text)) {
    const plain = kickPlainText(reason)
    if (isFabricFamilyRejection(plain)) {
      const mods = fabricKickNamespaces(reason)
      return 'This world runs Fabric with mods that add content, and it only lets in players who have those mods. ' +
        'Sei joins as a vanilla client, so the world turns it away' +
        (mods.length ? `. The mods it names: ${mods.join(', ')}` : '')
    }
    return 'This world runs Forge or NeoForge and only lets in players who have its mods. Sei joins as a vanilla client, so the world turns it away'
  }
  // 261007: online-mode host. Before the connectivity branch, and named,
  // because the raw text ("multiplayer.disconnect.unverified_username") was
  // being shown to the player verbatim inside a "Re-open the world to LAN" hint.
  if (isOnlineModeRejection(reason)) {
    return 'This world checks Minecraft accounts (online mode), and Sei joins without one, so the world turns it away'
  }
  // Chat-signing rejection (260710): the server refused one of OUR chat
  // packets (seen live as multiplayer.disconnect.chat_validation_failed on
  // 1.21.11 — an nmp chat-checksum bug, fixed by the 1.66.2 bump). Name it
  // rather than letting the generic branches mangle it.
  if (r.includes('chat_validation_failed') || r.includes('out_of_order_chat')) {
    return 'Kicked over a chat protocol hiccup. Rejoining usually works'
  }
  // NOTE: every vanilla kick key starts with "multiplayer.disconnect.", which
  // CONTAINS "connect" — the bare substring check used to mislabel all kicks
  // as "Could not reach server" (260710 chat_validation_failed report). Strip
  // that prefix before the connectivity match so only real reachability text
  // ("connect ETIMEDOUT", "Connection refused") lands here.
  const rNoKickPrefix = r.replace(/multiplayer\.disconnect\.?/g, '')
  if (r.includes('econnrefused') || rNoKickPrefix.includes('connect')) return 'Could not reach server. Make sure a LAN world is open'
  if (r.includes('timeout')) return 'Connection timed out. The server may be unreachable'
  if (r.includes('kicked')) return `Kicked: ${text}`
  if (r.includes('invalid session') || r.includes('auth')) return 'Authentication failed. Check auth mode'
  return text || 'Unknown reason'
}

/**
 * 260508-nkk: wall-clock budget for the bot's mineflayer spawn handshake.
 * Mandated by CLAUDE.md "every external call has a timeout". mineflayer has
 * no internal connect deadline — without this, a wrong-host / unreachable
 * LAN / stalled auth hangs silently inside its TCP retry loop.
 *
 * 260801: this is now the CEILING, not the budget. The original comment here
 * claimed 20s "is below the supervisor's 30s outer SUMMON_TIMEOUT_MS so the
 * bot's structured BOT_START_TIMEOUT reaches main with ~10s margin", which was
 * wrong: this timer starts at createBot and the supervisor's starts at fork,
 * so the true margin is 10s minus boot minus the status ping (up to 5s). The
 * actual budget comes from connectTimeoutFor() below.
 */
const CONNECT_TIMEOUT_MS = 20_000

/**
 * 260801: slack left between this guard firing and the supervisor's watchdog,
 * for the lifecycle message to cross the MessagePort and be captured.
 */
const REPORT_MARGIN_MS = 3_000

/**
 * Floor for the connect guard. If boot was so slow that almost none of the
 * summon budget is left, a deadline-derived timeout would be ~0 and would kill
 * a perfectly healthy handshake on arrival. Better to run the floor and lose
 * the race to the supervisor than to invent a failure.
 */
const MIN_CONNECT_TIMEOUT_MS = 5_000

/**
 * How long to give mineflayer's spawn handshake THIS attempt.
 *
 * The flat CONNECT_TIMEOUT_MS is armed at createBot, while the supervisor's
 * 30s watchdog is armed at fork, so the child only reports first if boot plus
 * the status ping fit in the 10s difference. On a cold packaged Windows start
 * they do not, and the specific error is lost: on 260801 a user whose world
 * was open and answering pings got the generic "make sure your LAN world is
 * still open" instead of "reached the server, never finished joining".
 *
 * Given the supervisor's deadline we can size the guard to land just inside
 * it regardless of how long boot took, which is what makes a stall
 * diagnosable. With no deadline (older main) this is the old constant.
 */
function connectTimeoutFor(summonDeadlineAt, now = Date.now()) {
  if (!Number.isFinite(summonDeadlineAt)) return CONNECT_TIMEOUT_MS
  const remaining = summonDeadlineAt - now - REPORT_MARGIN_MS
  return Math.max(MIN_CONNECT_TIMEOUT_MS, Math.min(CONNECT_TIMEOUT_MS, remaining))
}

export const __testables = { connectTimeoutFor, CONNECT_TIMEOUT_MS, REPORT_MARGIN_MS, MIN_CONNECT_TIMEOUT_MS, resolveSupportedVersion, supportedVersionForProtocol }

// Wall-clock budget for the pre-connect status ping (resolveServerVersion).
// Short — a LAN status query on localhost answers in well under a second; if it
// stalls we fall back to mineflayer's own auto-detect rather than block summon.
const PING_TIMEOUT_MS = 5_000

/**
 * Map a wire protocol number to a version string our networking layer actually
 * implements (minecraft-protocol.supportedVersions). Returns null when none of
 * the supported versions speak that protocol.
 */
function supportedVersionForProtocol(protocol) {
  if (typeof protocol !== 'number') return null
  for (const v of supportedVersions) {
    let data
    try { data = minecraftData(v) } catch { continue }
    if (data && data.version && data.version.version === protocol) return v
  }
  return null
}

/**
 * Pick the supported version string for a pinged server. Prefer the server's
 * self-reported name when we support it verbatim (disambiguates versions that
 * share a protocol number, e.g. 1.20 vs 1.20.1); else fall back to the protocol
 * match. Returns null when the server's version is outside our supported set.
 */
function resolveSupportedVersion(name, protocol) {
  if (typeof name === 'string' && supportedVersions.includes(name)) return name
  return supportedVersionForProtocol(protocol)
}

function pingWithTimeout(options, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      const e = new Error(
        `LAN_PING_TIMEOUT: no status response from ${options.host}:${options.port} within ${timeoutMs}ms`,
      )
      e.code = 'LAN_PING_TIMEOUT'
      reject(e)
    }, timeoutMs)
    try {
      ping(options, (err, result) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) {
          if (!err.code) err.code = 'LAN_PING_FAILED'
          reject(err)
        } else {
          resolve(result)
        }
      })
    } catch (e) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(e)
    }
  })
}

/**
 * The versions Sei can join, as players should read them (260926): every
 * release from mineflayer's 1.8 floor that resolveSupportedVersion accepts
 * (named in the protocol table, or speaking a supported entry's protocol),
 * with consecutive releases collapsed to "a to b" so the gaps stay visible:
 * "1.8 to 1.8.9, 1.9.3, 1.9.4, ..., 1.19 to 1.21.11, 26.1 to 26.1.2".
 * Mirrors joinableMcVersions() + formatMcVersionList() in
 * src/shared/mcSetup.ts, which the renderer uses for the same sentence;
 * connect.version.test.js pins the two to the same output.
 *
 * @param {readonly string[]} [versions]  minecraft-protocol's supportedVersions
 * @param {ReadonlyArray<{minecraftVersion:string, version:number, usesNetty?:boolean}>} [rows]
 *   minecraft-data's pc protocol table
 */
export function supportedRangeText(versions = supportedVersions, rows = pcProtocolRows()) {
  const parts = (v) => v.split('.').map((n) => parseInt(n, 10) || 0)
  const cmp = (a, b) => {
    const pa = parts(a)
    const pb = parts(b)
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] ?? 0) - (pb[i] ?? 0)
      if (d !== 0) return d
    }
    return 0
  }
  const isRelease = (v) => /^\d+\.\d+(?:\.\d+)?$/.test(v) && cmp(v, '1.8') >= 0
  const protocolOf = new Map()
  for (const r of rows) {
    if (r.usesNetty === false) continue
    if (!protocolOf.has(r.minecraftVersion)) protocolOf.set(r.minecraftVersion, r.version)
  }
  const supportedProtocols = new Set(versions.map((v) => protocolOf.get(v)).filter((p) => p !== undefined))
  const releases = [...new Set([...protocolOf.keys()].filter(isRelease))]
  const ok = new Set(releases.filter((v) => versions.includes(v) || supportedProtocols.has(protocolOf.get(v))))
  for (const v of versions) if (isRelease(v)) ok.add(v)
  if (ok.size === 0) return 'no versions'
  const order = [...new Set([...releases, ...ok])].sort(cmp)
  const runs = []
  let run = []
  for (const v of order) {
    if (ok.has(v)) run.push(v)
    else if (run.length) { runs.push(run); run = [] }
  }
  if (run.length) runs.push(run)
  return runs.map((r) => (r.length >= 3 ? `${r[0]} to ${r[r.length - 1]}` : r.join(', '))).join(', ')
}

/** minecraft-data's pc protocol table as flat rows; [] if it will not load. */
function pcProtocolRows() {
  try {
    const byProtocol = minecraftData.postNettyVersionsByProtocolVersion?.pc ?? {}
    return Object.values(byProtocol).flat()
  } catch {
    return []
  }
}

/**
 * Status-ping the LAN server and resolve the Minecraft version Sei should
 * connect with, bounded to what our networking deps actually implement. The
 * Electron path passes `version: 'auto'`; this resolves it to an EXPLICIT
 * supported version which is then handed to createBotInstance — deliberately
 * sidestepping mineflayer's in-handshake auto-detect, which historically
 * produced protocol kicks against modern LAN worlds.
 *
 * @returns {Promise<string>} a supported version string (e.g. '1.20.6').
 * @throws  Error with `.code`:
 *   - 'UNSUPPORTED_MC_VERSION' — the server runs a version outside
 *     minecraft-protocol.supportedVersions. The caller surfaces a clean error
 *     and must NOT attempt to connect (it would only earn a protocol kick).
 *   - 'LAN_PING_TIMEOUT' / 'LAN_PING_FAILED' — the ping itself failed. The
 *     caller may fall back to mineflayer's auto-detect; a genuinely unreachable
 *     world is then handled by the normal connect / reconnect path.
 */
export async function resolveServerVersion({ host, port, timeoutMs = PING_TIMEOUT_MS, logger = console }) {
  const status = await pingWithTimeout({ host, port }, timeoutMs)
  const name = status && status.version && status.version.name
  const protocol = status && status.version && status.version.protocol
  const resolved = resolveSupportedVersion(name, protocol)
  if (!resolved) {
    const reported = name || (typeof protocol === 'number' ? `protocol ${protocol}` : 'an unknown version')
    const err = new Error(
      `UNSUPPORTED_MC_VERSION: This world is running Minecraft ${reported}, which Sei can't join yet. ` +
      `Sei supports Minecraft Java ${supportedRangeText()}. ` +
      `Open your world from a launcher installation on a supported version and press Launch again.`,
    )
    err.code = 'UNSUPPORTED_MC_VERSION'
    throw err
  }
  logger.info?.(
    `[sei] Server ping: version "${name ?? '?'}" (protocol ${protocol ?? '?'}) → connecting as ${resolved}`,
  )
  return resolved
}

/**
 * Shape-only summary of the Fabric registry sync for analytics (261203):
 * `{status, namespaces}` with status 'joined' (synced and spawned),
 * 'accepted' (synced, the join failed later), 'refused' (Sei turned the
 * world down) or 'n/a' (the server never asked: vanilla, Forge, older Fabric).
 * @returns {{status: 'joined'|'accepted'|'refused'|'n/a', namespaces: number|null}}
 */
export function fabricSyncOutcome(bot) {
  const s = bot?._seiFabricSync
  if (!s || typeof s.status !== 'string') return { status: 'n/a', namespaces: null }
  const namespaces = Number.isInteger(s.namespaces) ? s.namespaces : null
  if (s.status === 'accepted' && bot?._seiSpawned) return { status: 'joined', namespaces }
  return { status: s.status === 'refused' ? 'refused' : 'accepted', namespaces }
}

/**
 * 261111: a coarse, allowlisted class for why the connection ended, for the
 * session telemetry (user feedback ae9a758e: "Sui leaves the game and pops
 * back in", and nothing recorded a drop or its cause). 'kick' = the server
 * sent a disconnect; 'keepalive' = no keep-alive from the server for 30s
 * (nmp ends the client with 'keepAliveError'); 'socket' = the socket closed
 * with no reason; 'reset' = ECONNRESET / EPIPE; 'other' = anything else.
 *
 * 261205: nmp reports a socket error (ECONNRESET when the host process dies
 * or aborts the connection) as an 'error' event followed by a plain
 * 'socketClosed' end, so 'reset' never fired and every drop without a kick
 * read as 'socket'. `errCode` is the code of the socket error seen just
 * before the end, which splits a reset from a clean close.
 * @param {string} raw  the end reason text
 * @param {string|null} kickCode
 * @param {string|null} [errCode]  socket error code seen before the end
 */
export function dropClassFor(raw, kickCode, errCode = null) {
  if (kickCode) return 'kick'
  const r = String(raw ?? '')
  if (/keepalive/i.test(r)) return 'keepalive'
  if (/^\s*socketclosed\s*$/i.test(r)) {
    return /^(ECONNRESET|ECONNABORTED|EPIPE)$/.test(String(errCode ?? '')) ? 'reset' : 'socket'
  }
  if (/ECONNRESET|EPIPE|reset/i.test(r)) return 'reset'
  return 'other'
}

/**
 * Construct a mineflayer Bot, wire up the always-on adapter behaviors
 * (pathfinder plugin, posHealer, autoEat, combat, follow, chat) on first
 * spawn, and hand it back. The reconnect loop is owned here too — on `end`,
 * the boot composer's onEnd hook fires and a fresh createBotInstance call
 * is scheduled.
 *
 * @param {Object} opts
 * @param {string} opts.host
 * @param {number} [opts.port]
 * @param {'offline'|'microsoft'} opts.auth
 * @param {string} opts.username
 * @param {string} [opts.version]                  — pass undefined to let mineflayer auto-detect
 * @param {object} opts.config                     — full validated config (passed through to behaviors)
 * @param {{info?:Function,warn?:Function,error?:Function}} [opts.logger]
 * @param {() => void} [opts.onSpawn]              Called once on first spawn (after plugins load).
 * @param {(reason:string) => void} [opts.onEnd]   Called when the connection drops; humanized reason.
 * @param {(err:Error) => void} [opts.onError]     Called on connection-level errors.
 * @param {(err:Error) => void} [opts.onConnectTimeout]
 *   260508-nkk: invoked when the connect budget (connectTimeoutFor) elapses without the bot
 *   firing its first 'spawn' event — i.e. mineflayer is silently stalled
 *   in handshake / TCP retry / Microsoft auth. The bot is also force-quit
 *   so it doesn't keep retrying in the background.
 * @returns {object} mineflayer Bot instance (always-on behaviors already started on spawn).
 */
export function createBotInstance({
  host, port, auth, username, version,
  config,
  logger = console,
  onSpawn,
  onEnd,
  onError,
  onConnectTimeout,
}) {
  const botOpts = { host, port, username, auth }
  // mineflayer auto-detects when version is omitted/undefined.
  if (version && version !== 'auto') botOpts.version = version

  // 260926 boot timing: createBot synchronously loads the version's
  // minecraft-data registry (large JSON), so it gets its own phase.
  markBoot('create_bot')
  const bot = createBot(botOpts)
  markBoot('bot_created')
  // 261212: whether this world lets her /tp (follow's last-resort catch-up).
  // The command tree arrives during login, before 'spawn'.
  try { trackCommandAccess(bot) } catch {}
  try { bot.once('login', () => markBoot('login')) } catch {}
  // 261124: split bot_created -> login (1.20.2+ only; older versions have no
  // configuration state, so both stay unstamped). `configuration` = the login
  // exchange is done and the configuration protocol is compiled; `configured`
  // = the server's finish_configuration arrived (its registries are in), which
  // leaves the play-protocol compile and the play `login` packet for the rest.
  try {
    bot._client?.on?.('state', (state) => { if (state === 'configuration') markBoot('configuration') })
    bot._client?.once?.('finish_configuration', () => markBoot('configured'))
  } catch {}

  // Forge/NeoForge handshake SPIKE (260806). Off unless SEI_FORGE_HANDSHAKE=1.
  // Must be installed here, immediately after createBot and before the socket
  // reaches the login state: it sets `client.tagHost`, which nmp reads inside
  // its own 'connect' handler. Never allowed to break a normal summon, hence
  // the catch — this is unproven code behind a flag, and a throw here would
  // take out a join that would otherwise have worked.
  if (forgeHandshakeEnabled()) {
    try {
      installForgeHandshake(bot, { logger })
    } catch (err) {
      logger.warn?.(`[sei/forge] handshake spike failed to install: ${err && err.message}`)
    }
  }

  // Fabric API registry sync (261203, T615): announce the sync channel and
  // answer the server's id map, so a Fabric world whose mods add blocks, items
  // or particles lets the bot in instead of kicking it. Refuses (and so gets
  // the usual modded-world message) when the mods moved vanilla ids. Same
  // install point and reasoning as the Forge spike above. SEI_FABRIC_SYNC=0
  // turns it off.
  if (fabricSyncEnabled()) {
    try {
      installFabricRegistrySync(bot, { logger })
    } catch (err) {
      logger.warn?.(`[sei/fabric] registry sync failed to install: ${err && err.message}`)
    }
  }

  let _spawned = false
  // 260508-nkk: wall-clock guard. Cleared on first 'spawn' or on 'end' /
  // 'error' / 'kicked' (those routes already surface a humanized reason
  // to the boot composer's onEnd/onError, so the timeout would be
  // redundant noise). If it fires, force-quit the bot and notify the
  // boot composer through onConnectTimeout so the lifecycle layer can
  // emit BOT_START_TIMEOUT.
  // 260801: sized against the supervisor's deadline (see connectTimeoutFor) so
  // this specific error beats the generic 30s watchdog even on a slow boot.
  const _connectBudgetMs = connectTimeoutFor(config?._seiSummonDeadlineAt)
  const _bootMs = Math.round(process.uptime() * 1000)
  logger.info?.(
    `[sei] connect guard: ${_connectBudgetMs}ms (boot took ~${_bootMs}ms before this attempt)`,
  )
  let _connectTimer = setTimeout(() => {
    if (_spawned) return
    _connectTimer = null
    // Only claim the world was reachable when we actually proved it. A
    // resolved version means resolveServerVersion's status ping ANSWERED;
    // 'auto' means it failed and we fell back to in-handshake detection, where
    // an unreachable host is still on the table.
    const _pinged = version && version !== 'auto'
    const err = new Error(
      `BOT_START_TIMEOUT: mineflayer.spawn did not fire within ${_connectBudgetMs / 1000}s of ` +
      `createBot (process boot took ~${_bootMs}ms first). ` +
      (_pinged
        ? `The server at ${host}:${port} answered a status ping and resolved to ${version}, so ` +
          `the world is open and reachable; the JOIN stalled (login/configuration handshake ` +
          `never reached 'spawn'). NOT a closed LAN world.`
        : `The status ping did not resolve a version, so the world may be unreachable at ` +
          `${host}:${port}, or the join stalled in handshake.`),
    )
    logger.error?.(`[sei] ${err.message}`)
    // Stop mineflayer from retrying so the utilityProcess can shut down
    // cleanly after the supervisor receives the lifecycle error.
    try { bot.quit?.('connect timeout') } catch {}
    try { bot.end?.() } catch {}
    try { onConnectTimeout?.(err) } catch (cbErr) {
      logger.warn?.(`[sei/connect] onConnectTimeout hook threw: ${cbErr && cbErr.message}`)
    }
  }, _connectBudgetMs)
  const _clearConnectTimer = () => {
    if (_connectTimer != null) {
      clearTimeout(_connectTimer)
      _connectTimer = null
    }
  }

  // Isolate each spawn-setup step so ONE throwing behavior can never strand the
  // summon. Reaching 'spawn' means the bot IS in the world, so onSpawn (which
  // fires summon-ready) must run regardless — otherwise the connect timer is
  // already cleared and the session hangs on "Connecting…" until the
  // supervisor's 30s timeout. A failed behavior degrades that one feature only.
  const safeStart = (label, fn) => {
    try { fn() } catch (err) { logger.warn?.(`[sei/connect] ${label} failed on spawn: ${err && err.message}`) }
  }

  bot.on('spawn', () => {
    logger.info?.(`[sei] Connected to ${host}:${port} as ${username}`)
    if (!_spawned) {
      _spawned = true
      bot._seiSpawned = true
      markBoot('spawn')
      // 261011: session telemetry (brain/actionStats.js) — protocol version only.
      try { sessionActionStats.setMeta({ mc_version: typeof bot.version === 'string' ? bot.version : null }) } catch {}
      _clearConnectTimer()
      safeStart('loadPlugin(pathfinder)', () => bot.loadPlugin(pathfinder))
      // Face-what-you-break (260708): wrap bot.dig AFTER the pathfinder loads
      // so its path-clearing digs (instant head-snap) get the visible turn too.
      safeStart('installFaceOnDig', () => installFaceOnDig(bot))
      safeStart('startPosHealer', () => startPosHealer(bot))
      // 261212: close the doors and gates a walk of hers opened (doors.js).
      safeStart('installDoorManners', () => installDoorManners(bot))
      // 261212: a player in a minecart, boat or saddle moves with it (riders.js).
      safeStart('installRiders', () => installRiders(bot))
      // 261212: let go of forward while a route goes down her ladder (ladderDescent.js).
      safeStart('installLadderDescent', () => installLadderDescent(bot))
      safeStart('startAutoEat', () => startAutoEat(bot))
      // 261111: the tool speed table is misnumbered on 26.3 and has copper
      // tools at hand speed (registryFixes.js).
      safeStart('fixToolMaterials', () => {
        const r = fixToolMaterials(bot.registry, minecraftData)
        if (r.remapped || r.copper) logger.info?.(`[sei] tool speed table fixed: ${r.remapped} ids renumbered, ${r.copper} copper speeds`)
      })
      safeStart('startAutoArmor', () => startAutoArmor(bot, { logger }))
      safeStart('startCombat', () => startCombat(bot, config))
      safeStart('startReflex', () => startReflex(bot, config))
      safeStart('startSurvival', () => startSurvival(bot, config, { logger }))
      safeStart('startGaze', () => startGaze(bot, config))
      safeStart('startFollow', () => startFollow(bot, config, { logger }))
      // 260725: a reconnect while the player has the game paused must come
      // back frozen, not quietly resume trailing/evading on the fresh bot.
      safeStart('applyWorldPause', () => applyWorldPause(bot))
      // Forge spike measurement (260806): once the world has streamed in, report
      // how much of it mineflayer could not name. See sampleWorldNames — this is
      // the whole point of the spike, and it is read-only.
      if (forgeHandshakeEnabled()) {
        setTimeout(() => {
          try { sampleWorldNames(bot, logger) } catch (err) {
            logger.warn?.(`[sei/forge] world sample failed: ${err && err.message}`)
          }
        }, 5000).unref?.()
      }
      try { onSpawn?.() } catch (err) { logger.warn?.(`[sei/connect] onSpawn hook threw: ${err && err.message}`) }
    } else {
      // respawn after death — restart follow + re-arm the reflex/survival/gaze
      // loops (their disposers tear down on death, so respawn must re-arm).
      safeStart('startReflex(respawn)', () => startReflex(bot, config))
      safeStart('startAutoArmor(respawn)', () => startAutoArmor(bot, { logger }))
      safeStart('startSurvival(respawn)', () => startSurvival(bot, config, { logger }))
      safeStart('startGaze(respawn)', () => startGaze(bot, config))
      safeStart('startFollow(respawn)', () => startFollow(bot, config, { logger }))
      safeStart('applyWorldPause(respawn)', () => applyWorldPause(bot))
    }
  })

  // 261019 (pass 19): death reporting lives in behaviors/deathTracker.js.
  // sei:dying fires at once (the brain drops the turn the dying body was
  // writing); sei:death fires after the respawn settles, with what she lost.
  trackDeaths(bot, {
    logger,
    onDeath: () => {
      logger.info?.('[sei] Sei died — respawning...')
      try { sessionActionStats.noteDeath() } catch {}
    },
  })

  // 261205: the code of the last socket-level error (ECONNRESET, EPIPE, ...),
  // for dropClassFor. nmp ends the client with a bare 'socketClosed' after it.
  let _lastSocketErrCode = null

  bot.on('error', (err) => {
    if (err && typeof err.code === 'string') _lastSocketErrCode = err.code
    const reason = humanizeReason(err && (err.message || err))
    logger.warn?.(`[sei] Connection error: ${reason}`)
    // 260508-nkk: surfaced 'error' before spawn means the connection died
    // for a reason mineflayer recognizes (ECONNREFUSED, kicked, etc.) —
    // clear the timer so onConnectTimeout doesn't ALSO fire later.
    if (!_spawned) _clearConnectTimer()
    try { onError?.(err) } catch {}
  })

  // 260806: mineflayer emits 'kicked' with the server's reason and then 'end'
  // with a bare 'socketClosed'. onEnd is where every terminal decision is made,
  // so without holding onto the kick text the ONLY thing that says why we were
  // ejected is gone by the time anyone can act on it — which is how a NeoForge
  // rejection came out the other side as "we can't see an open LAN world".
  let _lastKickReason = null

  bot.on('kicked', (reason) => {
    // Log RAW reason text BEFORE humanization. The 'connect' substring match
    // in humanizeReason has previously masked protocol-handshake kicks (e.g.
    // "Outdated client/server", "Failed to verify username") as the generic
    // "Could not reach server" — burning multiple debug iterations chasing
    // a TCP issue that wasn't there. Always emit the raw text so future-us
    // can tell a real ECONNREFUSED apart from a server-sent kick packet.
    _lastKickReason = reason
    logger.warn?.(`[sei] Kicked (raw): ${extractReasonText(reason)}`)
    logger.warn?.(`[sei] Kicked: ${humanizeReason(reason)}`)
    if (!_spawned) _clearConnectTimer()
  })

  bot.on('end', (reason) => {
    stopFollow()
    stopPosHealer()
    if (!_spawned) _clearConnectTimer()
    const raw = extractReasonText(reason)
    // A kick is always followed by 'end' carrying only the transport's view
    // ('socketClosed'), which says nothing about WHY. Prefer the kick reason we
    // just saw; keep the end reason when the socket died on its own (no kick).
    const effective = _lastKickReason != null && /^socketclosed$/i.test(raw.trim())
      ? _lastKickReason
      : reason
    const humanized = humanizeReason(effective)
    logger.info?.(`[sei] Disconnected (raw): ${raw}`)
    logger.info?.(`[sei] Disconnected: ${humanized}`)
    // The second argument is the structured half: onEnd's caller decides whether
    // to retry, and a modded-host rejection must NOT be retried (see
    // isModdedHostRejection).
    // 260929: `kickCode` is set only when the server actually kicked us (the
    // analytics end reason); a socket that died on its own carries null.
    const kickCode = _lastKickReason != null && effective === _lastKickReason
      ? kickReasonCode(_lastKickReason)
      : null
    // 261007: `onlineMode` is the same kind of permanent refusal as `modded`
    // (the host checks accounts), so the caller fails fast on it too.
    try {
      onEnd?.(humanized, {
        modded: isModdedHostRejection(effective),
        onlineMode: isOnlineModeRejection(effective),
        kickCode,
        dropClass: dropClassFor(raw, kickCode, _lastSocketErrCode),
        // 261203: how the Fabric registry sync went, for summon analytics.
        fabricSync: fabricSyncOutcome(bot),
      })
    } catch {}
  })

  // Expose the chat starter so the brain (which knows the orchestrator) can
  // pass it in after construction. startChat sets up the bot.on('chat')
  // listener and the stop-verb fast path; it requires the orchestrator
  // reference for the abort-on-player-chat behavior.
  bot._sei_startChat = (orchestrator) => startChat(bot, config, orchestrator)

  return bot
}
