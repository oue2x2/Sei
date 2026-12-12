// 261212 (quality pass 81): what the last shelter() call left standing, as a
// snapshot fact. In the 12-11 paired compare (combat_night-01-B) a shelter
// came back "no shelter built yet: Alex is standing where a wall goes", and
// a minute later she told the scared player "box is holding, nobody's
// getting through" with no box anywhere. That result never reached the
// conversation record (a "no ..." result was dropped as a failure that
// changed nothing) and the snapshot had no line about it, so the only
// shelter she could see was the one she had promised. This line says what
// is there, from the result and her position, until she moves well away.
//
// No imports: snapshot.js reads it and must not pull the shelter's action
// graph in with it.

/** How long the line stays after the call, and how far from the spot it shows. */
export const SHELTER_STATE_TTL_MS = 15 * 60_000
export const SHELTER_STATE_RANGE = 24

/**
 * The shelter result as a state: 'built' (walls and roof, or a roofed pit),
 * 'unfinished' (something stands but it has gaps), 'none' (nothing that
 * covers anyone). Null for a result that is not a shelter outcome.
 */
export function shelterOutcome(result) {
  const t = typeof result === 'string' ? result : ''
  if (!t) return null
  if (/^built shelter\b|^dug in:/.test(t)) return 'built'
  if (/UNFINISHED|stopped partway|stopped while roofing/.test(t)) return 'unfinished'
  return 'none'
}

/** The reason part of a result, short: its first sentence, without the advice that follows. */
function reasonOf(result) {
  let t = String(result ?? '').replace(/\s+/g, ' ').trim()
  const stop = t.search(/\.\s/)
  if (stop > 0) t = t.slice(0, stop)
  return t.length > 160 ? `${t.slice(0, 159).trimEnd()}…` : t
}

/**
 * Record the outcome of a shelter call. `plan` is the footprint the call
 * settled on ({ cx, cz, baseY, size, pit }) or null when it never got that far.
 */
export function noteShelterResult(bot, plan, result, now = Date.now()) {
  if (!bot) return
  const status = shelterOutcome(result)
  if (!status || result === 'aborted') { bot._seiShelter = null; return }
  bot._seiShelter = {
    status,
    reason: reasonOf(result),
    at: now,
    plan: plan && [plan.cx, plan.cz, plan.baseY, plan.size].every(Number.isFinite) ? { ...plan } : null,
  }
}

/** Forget the last outcome (a new shelter call is starting). */
export function clearShelterState(bot) {
  if (bot) bot._seiShelter = null
}

/** Is `pos` inside the room of the recorded footprint? */
function insidePlan(plan, pos) {
  if (!plan || !pos || ![pos.x, pos.y, pos.z].every(Number.isFinite)) return false
  const half = Math.floor((plan.size - 1) / 2)
  const minX = plan.cx - half, maxX = minX + plan.size - 1
  const minZ = plan.cz - half, maxZ = minZ + plan.size - 1
  const bx = Math.floor(pos.x), bz = Math.floor(pos.z)
  if (!(bx > minX && bx < maxX && bz > minZ && bz < maxZ)) return false
  const lowY = plan.pit ? plan.baseY - 4 : plan.baseY - 1
  return pos.y >= lowY && pos.y < plan.baseY + 2
}

/**
 * The snapshot line, or null: no recent call, or she is far from it.
 * `inFlightShelter` true while a shelter call is running (its own progress
 * line covers that).
 */
export function shelterStateLine(bot, now = Date.now(), inFlightShelter = false) {
  const s = bot?._seiShelter
  if (!s || inFlightShelter) return null
  if (now - s.at > SHELTER_STATE_TTL_MS) return null
  const me = bot?.entity?.position
  const plan = s.plan
  let where = ''
  let inside = false
  if (plan && me) {
    const d = Math.hypot(me.x - (plan.cx + 0.5), me.z - (plan.cz + 0.5))
    if (Number.isFinite(d) && d > SHELTER_STATE_RANGE) return null
    where = ` at ${plan.cx},${plan.baseY},${plan.cz}`
    inside = insidePlan(plan, me)
  }
  const mins = Math.max(0, Math.round((now - s.at) / 60_000))
  const ago = mins < 1 ? 'under a minute ago' : `${mins} min ago`
  if (s.status === 'built') {
    return inside
      ? `shelter: you are inside the shelter you built${where}.`
      : `shelter: you built one${where} (${ago}), and you are outside it now.`
  }
  if (s.status === 'unfinished') {
    return `shelter: the one${where} is unfinished, with gaps, so it does not keep mobs out yet. ${inside ? 'You are in it.' : 'You are outside it.'} Last result (${ago}): ${s.reason}.`
  }
  return `shelter: none is built. Your last shelter() call (${ago}) left nothing standing${where}: ${s.reason}.`
}
