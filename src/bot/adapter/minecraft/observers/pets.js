// src/bot/adapter/minecraft/observers/pets.js
//
// 261212 (deep sweep): tamed animals. The snapshot listed the player's dog as
// a plain "wolf", and attackEntity("wolf") killed it in two hits. A tamed
// wolf, cat or parrot carries its owner's uuid in its entity metadata, and a
// tamed horse, donkey, mule or llama a "tame" flag; both are synced to every
// client, so they can be read here without asking the server.

const TAMEABLE_FLAG = 0x04 // wolf, cat, parrot: "flags" bit 2
const HORSE_TAME_FLAG = 0x02 // horse family: "flags" bit 1

const norm = (u) => (typeof u === 'string' ? u.replace(/-/g, '').toLowerCase() : null)

/**
 * @returns {{ tamed: boolean, owner: string | null } | null} null when the
 *   entity is not a tamed animal (or its metadata has not arrived).
 */
export function petInfo(bot, entity) {
  if (!entity || entity.username || !entity.name) return null
  const keys = bot?.registry?.entitiesByName?.[entity.name]?.metadataKeys
  const md = entity.metadata
  if (!Array.isArray(keys) || !md) return null
  const flagsIdx = keys.indexOf('flags')
  const ownerIdx = keys.indexOf('owneruuid')
  const flags = flagsIdx >= 0 && Number.isFinite(md[flagsIdx]) ? md[flagsIdx] : 0
  if (ownerIdx < 0) {
    // Horse family: no owner on the wire, only the flag.
    if (!/horse|donkey|mule|llama|camel/.test(entity.name)) return null
    return (flags & HORSE_TAME_FLAG) ? { tamed: true, owner: null } : null
  }
  const raw = md[ownerIdx]
  const uuid = norm(typeof raw === 'string' ? raw : raw?.value ?? raw?.uuid ?? null)
  if (!uuid && !(flags & TAMEABLE_FLAG)) return null
  let owner = null
  if (uuid) {
    for (const p of Object.values(bot.players ?? {})) {
      if (norm(p?.uuid) === uuid) { owner = p.username ?? null; break }
    }
  }
  return { tamed: true, owner }
}

/** "tamed, Alex's pet" / "tamed, someone's pet", or '' when not a pet. */
export function petTag(bot, entity) {
  const info = petInfo(bot, entity)
  if (!info) return ''
  return info.owner ? `tamed, ${info.owner}'s pet` : "tamed, someone's pet"
}
