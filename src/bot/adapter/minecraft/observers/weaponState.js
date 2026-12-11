// 261030 (quality pass 31): mark a mob-fight event as unarmed when the turn is
// written.
//
// In the combat_night eval, a first death dropped her sword at the river, and
// every hit, defend and threat turn after it still told her to attackEntity
// the mob or that her reflexes would swing back. Bare hands do 1 damage a
// swing, so she ran at drowned and zombies and died again (13 of 18 deaths in
// the two worst runs came unarmed, one run had 10). Whether she is in that
// state (lost a weapon on death, has none again) is read here, at the moment
// the event text is chosen (she may have picked her sword back up since the
// event fired), and the prompt library picks the get-away wording then
// (promptLibrary ATTACKED_ADDENDUM, DEFEND_ADDENDUM). Every other turn,
// including a bot that never had a weapon, gets the event data back unchanged.

import { lostWeaponUnarmed } from '../behaviors/weaponSelect.js'
import { CRITICAL_HP, lowHpFacts } from '../behaviors/attack.js'

/**
 * @param {any} bot
 * @param {string} event
 * @param {any} data  the onAttacked payload (fsmWires)
 * @returns {any} data, or a copy with `unarmed: true`
 */
export function withWeaponState(bot, event, data) {
  if (event !== 'sei:attacked' || !data || typeof data !== 'object') return data
  const kind = data.attackerKind
  // A player hit (spar or not), a reflex dodge and a survival takeover keep
  // their own wording.
  if (kind === 'player' || kind === 'players' || kind === 'reflex' || data.survivalKind) return data
  // Only after a death dropped her weapon (weaponSelect lostWeaponUnarmed):
  // a bot that never had one keeps the dev text.
  let unarmed = false
  try { unarmed = lostWeaponUnarmed(bot) } catch { unarmed = false }
  // 261204 (quality pass 74): her health at or under attackEntity's critical
  // line. Read here, when the turn is written, with the state the low-health
  // texts state as fact (pass 74 rework, attack.js lowHpFacts): her weapon,
  // what the player holds, her food bar and food (promptLibrary
  // ATTACKED_LOW_HP_THEN, DEFEND_LOW_HP_STATE).
  const hp = bot?.health
  const lowHp = typeof hp === 'number' && Number.isFinite(hp) && hp > 0 && hp <= CRITICAL_HP ? Math.round(hp) : null
  if (!unarmed && lowHp == null) return data
  let facts = null
  if (lowHp != null) { try { facts = lowHpFacts(bot) } catch { facts = null } }
  return { ...data, ...(unarmed ? { unarmed: true } : {}), ...(lowHp != null ? { lowHp } : {}), ...(facts ? { lowHpFacts: facts } : {}) }
}
