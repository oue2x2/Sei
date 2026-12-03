// src/bot/adapter/minecraft/fabricRegistrySync.js
//
// Fabric API registry sync (261203, T615): join Fabric worlds whose mods add
// synced registry entries, instead of being kicked with "This server requires
// Fabric Loader and Fabric API installed on your client!".
//
// ── Protocol (read against FabricMC/fabric branches 1.21.11 and 26.3,
//    fabric-registry-sync-v0 + fabric-networking-api-v1) ─────────────────────
//
// Configuration phase, server side:
//   1. ServerConfigurationNetworkAddon.startConfiguration sends
//      `minecraft:register` (its channels) and a ping (0xFAB71C). A client
//      that answers with its own `minecraft:register` before the pong has its
//      channels recorded; a vanilla client just pongs.
//   2. BEFORE_CONFIGURE -> RegistrySyncManager.configureClient. Skipped for
//      the world's own host. When any SYNCED registry holds modded entries it
//      checks ServerConfigurationNetworking.canSend(client, 'fabric:registry/sync'),
//      i.e. whether the client registered that channel in step 1. If not, and
//      not every synced registry is OPTIONAL, it disconnects with the kick text
//      above. If yes, it queues SyncConfigurationTask.
//   3. The task sends custom_payload 'fabric:registry/sync' (RegistrySyncPayload)
//      and waits. Fabric's client applies the remap and answers with
//      custom_payload 'fabric:registry/sync/complete' (empty body); the server
//      then completes the task and configuration carries on.
//   Payloads over 1 MiB are cut into 'fabric:split' custom payloads
//   (FabricPacketSplitter): the first starts with a VarInt total size, and the
//   joined bytes are the whole encoded packet (packet id, channel, body).
//
// RegistrySyncPayload body (RegistrySyncPayload.write), "" = "minecraft":
//   VarInt registryNamespaceCount
//     String namespace; VarInt registryCount
//       String path; u8 attributes (bit 0 = OPTIONAL)
//       VarInt idNamespaceCount
//         String idNamespace; VarInt bulkCount
//           VarInt startDiff; VarInt size; size x String idPath
//   Raw ids run on from the previous bulk: first id = lastId + startDiff, and
//   `lastId` carries across the id-namespace groups of one registry, so
//   startDiff is a signed int (negative when a later group starts lower).
//
// Older Fabric API (the 1.21.1 branch) uses 'fabric:registry/sync/direct'
// and only sends it when the client can receive it, without ever kicking. We
// do not register that channel, so those worlds behave exactly as before.
//
// ── What the bot does with the map ──────────────────────────────────────────
// mineflayer reads every id through minecraft-data and has no remap seam. So
// we do not remap: we JOIN ONLY WHEN THE VANILLA IDS ARE UNCHANGED, which the
// payload lets us check, because it lists every entry (vanilla included) of
// each registry that has modded content. Fabric registers mod content after
// vanilla's bootstrap, so modded entries are appended. Measured on a 26.3
// server with 9 mods: block, item and entity_type ids matched minecraft-data
// exactly and every modded id sat above the vanilla range.
//   - block / item / entity_type: every name minecraft-data knows must have
//     minecraft-data's id, every other name an id above minecraft-data's range.
//   - every other `minecraft:` registry: no non-vanilla entry may sit below a
//     vanilla one (minecraft-data's lists for sounds, particles and effects
//     are off on 26.x even for vanilla, so they cannot be the reference).
// Modded block states then come after the vanilla ones (Fabric's state-id
// tracker appends them), so modded blocks read as one synthetic solid,
// undiggable 'modded_block' (installModdedBlockFallback). Modded items and
// entities already read as mineflayer's 'unknown'. A packet nmp cannot parse
// (an item with a modded data component, a modded particle) is dropped with a
// logged parse error; it never ends the connection.
//
// Anything else (an unreadable payload, a shifted vanilla id) is refused: the
// bot disconnects with a Fabric/mods reason so the player gets the same clear
// "world runs mods" message as before. Forge and NeoForge never send this
// payload and are untouched.

import { readVarInt, readString } from './forgeHandshake.js'

export const SYNC_CHANNEL = 'fabric:registry/sync'
export const SYNC_COMPLETE_CHANNEL = 'fabric:registry/sync/complete'
export const SPLIT_CHANNEL = 'fabric:split'
export const REGISTER_CHANNEL = 'minecraft:register'

/** Name of the synthetic block every modded block state reads as. */
export const MODDED_BLOCK_NAME = 'modded_block'

// Fabric allows 128 MiB (fabric.registry.sync.max_packet_size). A real map is
// ~120 KB with 9 mods; anything near this cap is not a world we can read.
const MAX_SYNC_BYTES = 32 * 1024 * 1024

/** Registries minecraft-data lists reliably, keyed by the payload's registry id. */
const MD_BACKED = {
  'minecraft:block': 'blocksArray',
  'minecraft:item': 'itemsArray',
  'minecraft:entity_type': 'entitiesArray',
}

const VANILLA_NS = 'minecraft'
const nsOf = (id) => {
  const i = id.indexOf(':')
  return i < 0 ? VANILLA_NS : id.slice(0, i)
}

/**
 * Parse a RegistrySyncPayload body.
 * @param {Buffer} buf
 * @returns {Map<string, {optional: boolean, entries: Map<string, number>}>}
 *   registry id -> entries (full id -> raw id)
 * @throws on a truncated or malformed body
 */
export function parseRegistrySyncPayload(buf) {
  if (!Buffer.isBuffer(buf)) throw new Error('registry sync payload is not a buffer')
  let off = 0
  const varint = () => { const r = readVarInt(buf, off); off += r.size; return r.value }
  const str = () => { const r = readString(buf, off); off += r.size; return r.value }
  const ns = (s) => (s === '' ? VANILLA_NS : s)
  const out = new Map()
  const regNsCount = varint()
  for (let i = 0; i < regNsCount; i++) {
    const regNs = ns(str())
    const regCount = varint()
    for (let j = 0; j < regCount; j++) {
      const regPath = str()
      if (off >= buf.length) throw new Error('registry sync payload truncated')
      const attributes = buf[off]
      off += 1
      const entries = new Map()
      const idNsCount = varint()
      let last = 0
      for (let k = 0; k < idNsCount; k++) {
        const idNs = ns(str())
        const bulkCount = varint()
        for (let l = 0; l < bulkCount; l++) {
          // Signed: Java writes firstRawId - lastBulkLastRawId as an int, so
          // a namespace group whose ids start below the previous group's
          // last id arrives as a negative VarInt.
          const startDiff = varint() | 0
          const size = varint()
          let cur = last + startDiff - 1
          if (cur < -1) throw new Error('registry sync payload has a negative raw id')
          for (let m = 0; m < size; m++) {
            cur++
            entries.set(`${idNs}:${str()}`, cur)
          }
          last = cur
        }
      }
      out.set(`${regNs}:${regPath}`, { optional: (attributes & 1) !== 0, entries })
    }
  }
  if (off !== buf.length) throw new Error(`registry sync payload has ${buf.length - off} trailing bytes`)
  return out
}

/**
 * Reassemble 'fabric:split' custom payloads. Feed each split body to add();
 * it returns null until the packet is complete, then {channel, data}.
 * @throws when the declared size is out of range
 */
export function createSplitMerger({ maxBytes = MAX_SYNC_BYTES } = {}) {
  let total = -1
  let parts = []
  let have = 0
  return {
    add(body) {
      if (total < 0) {
        const r = readVarInt(body, 0)
        if (r.value <= 0 || r.value > maxBytes) throw new Error(`split packet size ${r.value} out of range`)
        total = r.value
        body = body.subarray(r.size)
      }
      parts.push(body)
      have += body.length
      if (have < total) return null
      if (have > total) throw new Error(`split packet overran: ${have} > ${total}`)
      const whole = Buffer.concat(parts)
      total = -1; parts = []; have = 0
      // The joined bytes are the encoded custom_payload packet: VarInt packet
      // id, then the channel identifier, then the body.
      let off = readVarInt(whole, 0).size
      const ch = readString(whole, off)
      off += ch.size
      return { channel: ch.value, data: whole.subarray(off) }
    },
  }
}

/**
 * Decide whether the bot can play on a world with this registry map.
 * @param {ReturnType<typeof parseRegistrySyncPayload>} syncMap
 * @param {object} registry  the bot's prismarine-registry (minecraft-data)
 * @returns {{
 *   safe: boolean,
 *   reason: null | 'vanilla_ids_shifted' | 'registry_mismatch',
 *   detail: string,
 *   namespaces: string[],
 *   moddedCounts: Record<string, number>,
 *   moddedBlocks: number,
 * }}
 */
export function assessRegistrySync(syncMap, registry) {
  const namespaces = new Set()
  const moddedCounts = {}
  let reason = null
  let detail = ''
  const refuse = (r, d) => { if (!reason) { reason = r; detail = d } }

  for (const [regId, { entries }] of syncMap) {
    let modded = 0
    for (const name of entries.keys()) {
      const n = nsOf(name)
      if (n !== VANILLA_NS) { namespaces.add(n); modded++ }
    }
    if (modded) moddedCounts[regId] = modded
    // A mod's own registry (not `minecraft:`) never reaches a vanilla packet.
    if (nsOf(regId) !== VANILLA_NS) continue

    const mdKey = MD_BACKED[regId]
    const mdList = mdKey ? registry?.[mdKey] : null
    if (Array.isArray(mdList) && mdList.length) {
      const mdIds = new Map(mdList.map((e) => [e.name.includes(':') ? e.name : `${VANILLA_NS}:${e.name}`, e.id]))
      const mdSize = mdList.reduce((hi, e) => Math.max(hi, e.id), -1) + 1
      for (const [name, id] of entries) {
        const want = mdIds.get(name)
        if (want === undefined ? id < mdSize : id !== want) {
          refuse('registry_mismatch', `${regId} ${name} is ${id}, minecraft-data has ${want ?? `ids below ${mdSize}`}`)
          break
        }
      }
      continue
    }
    // No trusted reference: vanilla must still come first.
    let lowestModded = Infinity
    let highestVanilla = -1
    let highestVanillaName = ''
    for (const [name, id] of entries) {
      if (nsOf(name) === VANILLA_NS) {
        if (id > highestVanilla) { highestVanilla = id; highestVanillaName = name }
      } else if (id < lowestModded) {
        lowestModded = id
      }
    }
    if (highestVanilla > lowestModded) {
      refuse('vanilla_ids_shifted', `${regId} ${highestVanillaName} is ${highestVanilla}, above a modded id ${lowestModded}`)
    }
  }

  return {
    safe: reason == null,
    reason,
    detail,
    namespaces: [...namespaces].sort(),
    moddedCounts,
    moddedBlocks: moddedCounts['minecraft:block'] ?? 0,
  }
}

/**
 * Make every block state above the vanilla range read as one solid,
 * undiggable 'modded_block', instead of prismarine-block's nameless
 * walk-through air. Solid is the safer guess: the pathfinder routes around it
 * or steps onto it, and never walks into a wall or falls through a floor it
 * cannot see. Undiggable because its hardness and drops are unknown.
 *
 * The bot's registry shares its objects with the process-wide minecraft-data
 * cache, so this swaps in copies rather than mutating them. Idempotent.
 *
 * The range also widens the chunk reader's in-memory palette (prismarine-chunk
 * sizes it from the highest state id); direct palettes off the wire are read
 * with the width the server sent (patches/prismarine-chunk).
 *
 * @param {object} registry  the bot's prismarine-registry
 * @param {{moddedBlocks?: number}} [opts]  how many modded blocks the server has
 * @returns {{installed: boolean, minStateId?: number, maxStateId?: number}}
 */
export function installModdedBlockFallback(registry, { moddedBlocks = 1 } = {}) {
  if (!registry?.blocksArray || !registry.blocksByStateId) return { installed: false }
  if (registry.blocksByName?.[MODDED_BLOCK_NAME]) return { installed: false }
  let vanillaMaxState = -1
  let maxId = -1
  for (const b of registry.blocksArray) {
    if (b.maxStateId > vanillaMaxState) vanillaMaxState = b.maxStateId
    if (b.id > maxId) maxId = b.id
  }
  const minStateId = vanillaMaxState + 1
  // Unknown state counts: assume up to 32 per modded block, at least 16 bits.
  const wanted = vanillaMaxState + Math.max(1, moddedBlocks) * 32
  let maxStateId = 0xffff
  while (maxStateId < wanted && maxStateId < 0x3fffff) maxStateId = maxStateId * 2 + 1
  const block = {
    id: maxId + 1,
    name: MODDED_BLOCK_NAME,
    displayName: 'Modded block',
    hardness: null,
    resistance: 0,
    stackSize: 64,
    diggable: false,
    material: 'default',
    transparent: false,
    emitLight: 0,
    filterLight: 15,
    defaultState: minStateId,
    minStateId,
    maxStateId,
    states: [],
    drops: [],
    boundingBox: 'block',
    shapes: [[0, 0, 0, 1, 1, 1]],
  }
  const byState = Object.assign({}, registry.blocksByStateId)
  for (let s = minStateId; s <= maxStateId; s++) byState[s] = block
  registry.blocksByStateId = byState
  registry.blocks = Object.assign({}, registry.blocks, { [block.id]: block })
  registry.blocksArray = [...registry.blocksArray, block]
  registry.blocksByName = Object.assign({}, registry.blocksByName, { [MODDED_BLOCK_NAME]: block })
  // prismarine-block re-derives every block's `shapes` from the collision
  // table each time it is loaded for this registry (the pathfinder loads it
  // again), so the synthetic block needs a row there too: stone's full cube.
  const cs = registry.blockCollisionShapes
  if (cs?.blocks && cs.blocks.stone !== undefined) {
    registry.blockCollisionShapes = { ...cs, blocks: { ...cs.blocks, [MODDED_BLOCK_NAME]: cs.blocks.stone } }
  }
  return { installed: true, minStateId, maxStateId }
}

/** SEI_FABRIC_SYNC=0 turns the handshake off (the bot is then kicked as before). */
export function fabricSyncEnabled(env = process.env) {
  return env.SEI_FABRIC_SYNC !== '0'
}

/**
 * The text the bot disconnects with when it refuses a world. It reads as a
 * Fabric modded-host rejection to connect.js (isModdedHostRejection,
 * fabricKickNamespaces), so the player gets the existing "world runs mods"
 * message naming the mods.
 */
export function refusalReason(assessment) {
  const names = assessment.namespaces.slice(0, 6).join(' ')
  return `Fabric registry sync refused by Sei (${assessment.reason}): this world's Fabric mods change ` +
    'vanilla ids, so Sei cannot read it.' +
    (names ? ` The following registry entry namespaces may be related: ${names}` : '')
}

/**
 * Answer Fabric API's registry sync on a mineflayer bot. Install right after
 * createBot, before the login completes.
 *
 * Sets `bot._seiFabricSync` once the server sends its map:
 *   { status: 'accepted' | 'refused', namespaces: number, reason?: string }
 * (connect.js/runtime.js turn 'accepted' into 'joined' on spawn).
 */
export function installFabricRegistrySync(bot, { logger = console } = {}) {
  const client = bot?._client
  if (!client || typeof client.on !== 'function') return
  let merger = null

  client.on('state', (state) => {
    if (state !== 'configuration') return
    // Must reach the server before our pong to its 0xFAB71C ping. The 'state'
    // event fires right after login_acknowledged is written, so it does.
    try {
      client.write('custom_payload', { channel: REGISTER_CHANNEL, data: Buffer.from(SYNC_CHANNEL, 'utf8') })
    } catch (err) {
      logger.warn?.(`[sei/fabric] could not announce ${SYNC_CHANNEL}: ${err && err.message}`)
    }
  })

  const handleSync = (data) => {
    let assessment
    try {
      if (data.length > MAX_SYNC_BYTES) throw new Error(`payload is ${data.length} bytes`)
      assessment = assessRegistrySync(parseRegistrySyncPayload(data), bot.registry)
    } catch (err) {
      assessment = { safe: false, reason: 'unreadable', detail: String(err && err.message), namespaces: [], moddedCounts: {}, moddedBlocks: 0 }
    }
    const counts = Object.entries(assessment.moddedCounts).map(([k, v]) => `${k.replace(/^minecraft:/, '')}=${v}`).join(' ')
    if (!assessment.safe) {
      bot._seiFabricSync = { status: 'refused', namespaces: assessment.namespaces.length, reason: assessment.reason }
      logger.warn?.(`[sei/fabric] registry sync refused (${assessment.reason}: ${assessment.detail}); mods: ${assessment.namespaces.join(' ') || 'none'}`)
      try { client.end(refusalReason(assessment)) } catch {}
      return
    }
    if (assessment.moddedBlocks > 0) {
      try {
        const r = installModdedBlockFallback(bot.registry, { moddedBlocks: assessment.moddedBlocks })
        if (r.installed) logger.info?.(`[sei/fabric] modded block states ${r.minStateId}..${r.maxStateId} read as ${MODDED_BLOCK_NAME}`)
      } catch (err) {
        logger.warn?.(`[sei/fabric] modded block fallback failed: ${err && err.message}`)
      }
    }
    bot._seiFabricSync = { status: 'accepted', namespaces: assessment.namespaces.length }
    logger.info?.(`[sei/fabric] registry sync accepted; ${assessment.namespaces.length} mods (${assessment.namespaces.slice(0, 12).join(' ')}); modded entries: ${counts}`)
    try {
      client.write('custom_payload', { channel: SYNC_COMPLETE_CHANNEL, data: Buffer.alloc(0) })
    } catch (err) {
      logger.warn?.(`[sei/fabric] could not send ${SYNC_COMPLETE_CHANNEL}: ${err && err.message}`)
    }
  }

  client.on('custom_payload', (packet) => {
    if (client.state !== 'configuration' || !packet) return
    const data = Buffer.isBuffer(packet.data) ? packet.data : null
    if (!data) return
    if (packet.channel === SYNC_CHANNEL) {
      handleSync(data)
    } else if (packet.channel === SPLIT_CHANNEL) {
      try {
        merger ??= createSplitMerger()
        const whole = merger.add(data)
        if (whole) {
          merger = null
          if (whole.channel === SYNC_CHANNEL) handleSync(whole.data)
        }
      } catch (err) {
        merger = null
        logger.warn?.(`[sei/fabric] could not join a split packet: ${err && err.message}`)
      }
    }
  })
}
