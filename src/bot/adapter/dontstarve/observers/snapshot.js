// src/bot/adapter/dontstarve/observers/snapshot.js — the per-turn text the
// brain reads (game-adapters M2, 260908). Renders the observation state
// (protocol.js) into ~1.0k tokens: world clock, the vitals triple, inventory
// + equips, nearby entities BUCKETED by what can be done to them with `#N`
// handles, threats, light, follow state and the last action result. The
// brain treats the string as opaque; nothing here reaches the user.
//
// Buckets are capped so a berry field or a spider den cannot eat the whole
// budget; the nearest entries of each bucket win.

import { PERCEPTION_RADIUS } from '../protocol.js'
import { survivorName } from '../survivors.js'
import { computeAlerts } from './alerts.js'
import { rezBlocked, rezList } from '../ghost.js'

const BUCKET_CAP = 6
const INV_CAP = 20

const BUCKETS = [
  { key: 'players', label: 'players', test: (e) => e.flags.includes('player') && !e.flags.includes('companion') },
  { key: 'companions', label: 'companions', test: (e) => e.flags.includes('companion') },
  { key: 'threats', label: 'threats', test: (e) => (e.flags.includes('hostile') || e.flags.includes('monster')) && e.flags.includes('combat') },
  { key: 'fires', label: 'fires', test: (e) => e.flags.includes('fire') || e.flags.includes('burning') },
  { key: 'chop', label: 'choppable', test: (e) => e.flags.includes('chop') },
  { key: 'mine', label: 'mineable', test: (e) => e.flags.includes('mine') },
  { key: 'pick', label: 'pickable', test: (e) => e.flags.includes('pick') || (e.flags.includes('harvest') && !e.flags.includes('stewer')) },
  { key: 'pickup', label: 'on the ground', test: (e) => e.flags.includes('pickup') },
  { key: 'food', label: 'food (eatable)', test: (e) => e.flags.includes('eat') && !e.flags.includes('pickup') },
  // A crock pot is a container too, but it reads as a station (it cooks).
  { key: 'containers', label: 'chests', test: (e) => (e.flags.includes('container') || e.flags.includes('chest')) && !e.flags.includes('stewer') },
  { key: 'stations', label: 'stations', test: (e) => e.flags.includes('prototyper') || e.flags.includes('stewer') || e.flags.includes('cooker') || e.flags.includes('sleep') },
  { key: 'creatures', label: 'creatures', test: (e) => e.flags.includes('combat') && !e.flags.includes('player') },
  { key: 'structures', label: 'structures', test: (e) => e.flags.includes('structure') || e.flags.includes('wall') },
]

function fmt1(n) {
  return Number.isFinite(n) ? (Math.round(n * 10) / 10).toString() : '?'
}

function pct(cur, max) {
  return max > 0 ? `${Math.round(cur)}/${Math.round(max)}` : `${Math.round(cur)}`
}

// Mod 0.3.0 reports what a player or creature is doing as the game's action
// id (lowercased) or its animation state. The common ones read as verbs.
const ACTIVITY_VERBS = {
  chop: 'chopping', mine: 'mining', dig: 'digging', hammer: 'hammering', pick: 'picking',
  pickup: 'picking up', attack: 'attacking', eat: 'eating', build: 'crafting', cook: 'cooking',
  addfuel: 'feeding', harvest: 'harvesting', plant: 'planting', fish: 'fishing', sleepin: 'sleeping in',
  store: 'storing into', rummage: 'opening', give: 'giving to', drop: 'dropping', deploy: 'placing',
  walkto: 'walking to', lightfire: 'lighting', heal: 'healing', equip: 'equipping', unequip: 'unequipping',
}

function activityText(e) {
  if (!e.activity) return null
  const verb = ACTIVITY_VERBS[e.activity] ?? e.activity
  return e.activityTarget ? `${verb} ${e.activityTarget}` : verb
}

function itemLine(it) {
  const q = it.qty > 1 ? ` x${it.qty}` : ''
  const spoil = it.spoil != null && it.spoil < 0.3 ? ' (spoiling)' : ''
  return `${it.prefab}${q}${spoil}`
}

/**
 * @param {object} args
 * @param {ReturnType<import('../protocol.js').createObservationState>} args.state
 * @param {ReturnType<import('../protocol.js').createHandleRegistry>} args.handles
 * @param {object} args.dst  config.adapter.dontstarve
 * @param {() => {fight: boolean, followLabel: string|null}} [args.getBodyState]
 */
export function createSnapshotComposer({
  state, handles, dst,
  getBodyState = () => ({ fight: true, followLabel: null }),
  getSelfGuid = () => null,
  getHabits = () => [],
}) {
  let prevHp = null
  let prevInv = null

  function entityLine(e, withHp = false) {
    const d = state.distTo(e)
    const parts = [`${e.name ?? e.prefab} ${handles.handleFor(e.guid)} (${fmt1(d)}m`]
    if (e.qty && e.qty > 1) parts.push(`x${e.qty}`)
    if (withHp && e.hp != null) parts.push(`${Math.round(e.hp * 100)}% hp`)
    if (e.flags.includes('burning')) parts.push('burning')
    // helper 0.3.5: a crock pot's state, and anything ready to collect.
    if (e.flags.includes('harvest') && !e.flags.includes('pick')) parts.push(e.product ? `ready: ${e.product}, pick it to collect` : 'ready, pick it to collect')
    else if (e.flags.includes('cooking')) parts.push('cooking')
    else if (e.flags.includes('stewer') && e.holds != null) parts.push(`holds ${e.holds} of 4`)
    // mod 0.3.0: who a creature is after, and what a player is up to.
    if (e.target != null && !e.flags.includes('player')) {
      const selfGuid = getSelfGuid()
      const victim = e.target === selfGuid ? 'you' : (state.ents.get(e.target)?.name ?? state.ents.get(e.target)?.prefab ?? null)
      if (victim) parts.push(`attacking ${victim}`)
    }
    if (e.flags.includes('player')) {
      // mod 0.3.4: a dead player haunting as a ghost (a telltale heart revives them).
      if (e.flags.includes('ghost')) parts.push('a GHOST, needs reviving')
      const act = activityText(e)
      if (act) parts.push(act)
      if (e.hold) parts.push(`holding ${e.hold}`)
      if (e.hungerPct != null) parts.push(`hunger ${Math.round(e.hungerPct * 100)}%`)
      if (e.sanityPct != null) parts.push(`sanity ${Math.round(e.sanityPct * 100)}%`)
    }
    return `${parts.join(', ')})`
  }

  function invDelta(curr) {
    if (!prevInv) return []
    // Summed per kind: two stacks of logs are one number, and the bag and
    // the backpack count together (an item that only moved between them is
    // not a change).
    const total = (list) => {
      const m = new Map()
      for (const i of list) m.set(i.prefab, (m.get(i.prefab) ?? 0) + i.qty)
      return m
    }
    const before = total(prevInv)
    const after = total(curr)
    const out = []
    for (const [p, q] of after) {
      const b = before.get(p) ?? 0
      if (q > b) out.push(`+${q - b} ${p}`)
    }
    for (const [p, q] of before) {
      const a = after.get(p) ?? 0
      if (a < q) out.push(`-${q - a} ${p}`)
    }
    return out
  }

  return {
    next(opts = {}) {
      const self = state.self
      const world = state.world
      if (!self || !world) return '(snapshot unavailable: no observation from the world yet)'
      const lines = []
      const name = survivorName(dst?.prefab)
      const weather = world.raining ? ', raining' : world.snowing ? ', snowing' : ''
      const left = typeof world.seasonDays === 'number' ? ` (${Math.max(0, Math.round(world.seasonDays))} days left)` : ''
      lines.push(`world: ${opts.worldTag ?? (dst?.label || 'the Constant')} | day ${world.day} ${world.season}${left}, ${world.phase}${weather} | air ${fmt1(world.temp)}`)
      const pack = self.pack ?? []
      const carried = [...self.inv, ...pack]
      // 261212 ghost mode: no vitals, no inventory, nothing to warn about.
      if (self.ghost) {
        const ways = rezList(self.rez)
        const blocked = rezBlocked(self.rezSpent, self.rezCharging)
        lines.push(`you: ${name} at (${fmt1(self.x)}, ${fmt1(self.z)}) | you are a GHOST: you died and float as a ghost until something revives you${self.reviving ? ' | COMING BACK TO LIFE right now' : ''}`)
        lines.push(`ghost: you can move, follow, talk and haunt your way back (revive), nothing else (no gathering, crafting, fighting or carrying). Ways back you know: ${ways || 'none yet'}${blocked ? `; not usable: ${blocked}` : ''}. A player can also give you a telltale heart.`)
      } else {
        const warn = []
        if (self.freezing) warn.push('FREEZING')
        if (self.overheating) warn.push('OVERHEATING')
        // helper 0.3.5: asleep in a tent or bedroll. The dark does not reach
        // her there, and any action gets her up, so say both.
        if (self.asleep) warn.push('ASLEEP in bed (safe from the dark; any action wakes you, so rest until day unless something matters)')
        else if (!self.inLight && (world.phase === 'night' || world.phase === 'dusk')) warn.push('IN THE DARK')
        if (self.moist > 35) warn.push(`wet ${Math.round(self.moist)}%`)
        lines.push(`you: ${name} at (${fmt1(self.x)}, ${fmt1(self.z)}) | health ${pct(self.hp, self.hpMax)} hunger ${pct(self.hunger, self.hungerMax)} sanity ${pct(self.sanity, self.sanityMax)} | body temp ${fmt1(self.temp)} | light: ${self.inLight ? 'yes' : 'no'}${warn.length ? ` | ${warn.join(', ')}` : ''}`)
        const inv = self.inv.slice(0, INV_CAP).map(itemLine)
        // helper 0.3.5: no empty slot left in the bag or the backpack. Picking
        // up more then fails, so the line says it where the model reads it.
        const full = self.freeSlots === 0 ? ', FULL: no empty slot, so new kinds of items will not fit until you drop, store, eat or use something' : ''
        lines.push(`inventory (${self.inv.length}${full}): ${inv.length ? inv.join(', ') : 'empty'}`)
        if (self.hasPack) lines.push(`backpack (${pack.length}): ${pack.length ? pack.slice(0, INV_CAP).map(itemLine).join(', ') : 'empty'}`)
        const changes = invDelta(carried)
        if (changes.length) lines.push(`*** INVENTORY JUST CHANGED ***: ${changes.join(', ')}`)
        const eq = Object.entries(self.equip).map(([slot, it]) => `${slot}=${it.prefab}`)
        lines.push(`equipped: ${eq.length ? eq.join(' ') : 'nothing'}`)
      }
      const body = getBodyState() || {}
      const followEnt = self.follow != null ? state.ents.get(self.follow) : null
      const followLabel = body.followLabel ?? (followEnt ? (followEnt.name ?? followEnt.prefab) : null)
      // A command outranks following in the body (seibrain.lua), so a player
      // who walks on while she works can be far away while this still names
      // them (261104 eval: 82m, with nothing in the prompt saying so).
      const followFar = self.follow != null && (self.followDist != null ? self.followDist > PERCEPTION_RADIUS : !followEnt)
        ? ` (${self.followDist != null ? `${Math.round(self.followDist)}m away` : `over ${PERCEPTION_RADIUS}m away`}, out of sight: while another command runs you stay behind)`
        : ''
      lines.push(`follow: ${followLabel ?? 'nobody'}${followFar} | fight back when hit: ${body.fight === false ? 'off' : 'on'}${self.target != null ? ` | fighting: ${state.ents.get(self.target)?.prefab ?? 'something'}` : ''}`)
      if (!self.ghost) {
        if (prevHp != null && self.hp < prevHp - 0.5) lines.push(`recent_events: health -${Math.round(prevHp - self.hp)}`)
        const habits = getHabits() ?? []
        if (habits.length) lines.push(`your_habits (done on your own lately): ${habits.join('; ')}`)
        const alerts = computeAlerts(state)
        if (alerts.length) lines.push(`heads_up: ${alerts.map((a) => a.text).join('; ')}`)
        // Ghost mode: a Meat Effigy she is linked to brings her back if she dies.
        if (self.effigy === true) lines.push('effigy: you are linked to a Meat Effigy; if you die, you come back to life at it')
        else if (self.effigy === false && state.nearby((e) => e.prefab === 'resurrectionstatue').length) {
          lines.push('effigy: there is a Meat Effigy nearby you are not linked to; linkEffigy() links you (costs some health), and then if you die you come back to life at it')
        }
      }

      const all = state.nearby()
      const used = new Set()
      lines.push(`nearby (within ${PERCEPTION_RADIUS}m, ${all.length} things${state.truncated ? ', list was cut' : ''}):`)
      const pin = String(opts.pinUsername ?? '').toLowerCase()
      for (const b of BUCKETS) {
        const members = all.filter((e) => !used.has(e.guid) && b.test(e))
        if (!members.length) continue
        let chosen = members.slice(0, BUCKET_CAP)
        if (b.key === 'players' && pin) {
          const pinned = members.find((e) => (e.name ?? '').toLowerCase() === pin)
          if (pinned && !chosen.includes(pinned)) chosen = [pinned, ...chosen.slice(0, BUCKET_CAP - 1)]
        }
        for (const e of chosen) used.add(e.guid)
        const more = members.length > chosen.length ? ` +${members.length - chosen.length} more` : ''
        lines.push(`  ${b.label}: ${chosen.map((e) => entityLine(e, b.key === 'threats' || b.key === 'creatures')).join(', ')}${more}`)
      }
      const rest = all.filter((e) => !used.has(e.guid))
      if (rest.length) {
        const counts = new Map()
        for (const e of rest) counts.set(e.prefab, (counts.get(e.prefab) ?? 0) + 1)
        const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
        lines.push(`  other: ${top.map(([p, n]) => (n > 1 ? `${p} x${n}` : p)).join(', ')}`)
      }

      if (opts.inFlight) {
        const f = opts.inFlight
        lines.push(`in_flight: ${f.name}${f.progress ? ` (${JSON.stringify(f.progress)})` : ''}`)
      }
      lines.push(`last_action_result: ${opts.lastActionResult ?? 'none'}`)
      if (Array.isArray(opts.companions) && opts.companions.length) lines.push(`companions here: ${opts.companions.join(', ')}`)

      // A ghost's health is the game's placeholder; the revival sets it anew.
      prevHp = self.ghost ? null : self.hp
      prevInv = self.ghost ? null : carried.map((i) => ({ prefab: i.prefab, qty: i.qty }))
      return lines.join('\n')
    },
    reset() {
      prevHp = null
      prevInv = null
    },
  }
}
