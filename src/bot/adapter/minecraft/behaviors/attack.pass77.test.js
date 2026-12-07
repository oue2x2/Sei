// 261207 (quality pass 77): a creeper going for the player.
//
// 12-07 scorecard combat_night-02: attackEntity on a creeper 3 blocks from the
// player landed 3 hits in 5 s and it blew up next to them. Hit-and-back (pass
// 76) keeps HER out of its fuse range, but a creeper's fuse follows its
// target, and stepping away from one that is after the player only leaves it
// to them. These sims run the real attackEntityAction against a small world
// (same rules as attack.pass76.test.js), with the creeper walking at Alex.

import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { Vec3 } from 'vec3'
import { attackEntityAction, GoalClearOf } from './attack.js'

const STEP_MS = 50
const HER_STEP = 0.25
const flat = (a, b) => Math.hypot(a.x - b.x, a.z - b.z)

function towards(from, to, range, step) {
  const d = flat(from, to)
  if (d <= range) return from
  const k = Math.min(step, d - range) / d
  return from.offset((to.x - from.x) * k, 0, (to.z - from.z) * k)
}

function away(from, threat, keep, keepRange, step) {
  let vx = from.x - threat.x
  let vz = from.z - threat.z
  const n = Math.hypot(vx, vz) || 1
  vx /= n; vz /= n
  if (keep && flat(from, keep) < keepRange) {
    const kx = from.x - keep.x
    const kz = from.z - keep.z
    const m = Math.hypot(kx, kz) || 1
    vx += kx / m; vz += kz / m
  }
  const l = Math.hypot(vx, vz) || 1
  return from.offset((vx / l) * step, 0, (vz / l) * step)
}

function moveHer(bot) {
  const g = bot.pathfinder.goal
  const me = bot.entity.position
  if (g instanceof GoalClearOf) {
    bot.entity.position = away(me, g.from.position, g.keep?.position, g.keepRange, HER_STEP)
  } else if (g?.entity?.position) {
    bot.entity.position = towards(me, g.entity.position, Math.sqrt(g.rangeSq ?? 4), HER_STEP)
  }
}

/**
 * Alex at the origin, a creeper walking at Alex (facing Alex), lit when Alex
 * is within 3, out past 7, exploding 30 ticks after it lit. A hit knocks it a
 * block back from her; `hp` hits kill it.
 */
function creeperOnAlex({ meAt = new Vec3(1, 64, 0), creeperAt = new Vec3(9, 64, 0), hp = 4 } = {}) {
  const alex = { id: 2, username: 'Alex', type: 'player', position: new Vec3(0, 64, 0) }
  const creeper = { id: 11, name: 'creeper', type: 'hostile', position: creeperAt, height: 1.7, metadata: { 16: -1 }, yaw: 0 }
  const bot = Object.assign(new EventEmitter(), {
    health: 20,
    entity: { position: meAt },
    entities: { 2: alex, 11: creeper },
    players: { Alex: { username: 'Alex', entity: alex } },
    _seiOwnerNames: ['alex'],
    heldItem: { name: 'stone_sword' },
    inventory: { items: () => [{ name: 'stone_sword' }] },
    lookAt: vi.fn(), look: vi.fn(), swingArm: vi.fn(), equip: vi.fn(), setControlState: vi.fn(),
  })
  bot.nearestEntity = (match) => Object.values(bot.entities)
    .filter((e) => match(e))
    .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0] ?? null
  bot.pathfinder = { goal: null, setGoal: vi.fn((g) => { bot.pathfinder.goal = g }), setMovements: vi.fn(), stop: vi.fn() }
  const log = { exploded: false, swell: 0, hits: 0, killed: false, alexAtBoom: null }
  bot.attack = vi.fn((e) => {
    const me = bot.entity.position
    const d = flat(me, e.position) || 1
    e.position = e.position.offset(((e.position.x - me.x) / d) * 1, 0, ((e.position.z - me.z) / d) * 1)
    if (++log.hits >= hp) {
      log.killed = true
      bot.emit('entityDead', creeper)
      delete bot.entities[11]
    }
  })
  const face = (c, p) => { c.yaw = Math.atan2(-(p.x - c.position.x), -(p.z - c.position.z)) }
  const step = setInterval(() => {
    if (log.exploded || log.killed) return
    moveHer(bot)
    creeper.position = towards(creeper.position, alex.position, 1.5, 0.12)
    face(creeper, alex.position)
    const d = flat(alex.position, creeper.position)
    if (d < 3) creeper.metadata = { 16: 1 }
    else if (d > 7) { creeper.metadata = { 16: -1 }; log.swell = 0 }
    if (creeper.metadata[16] === 1) log.swell++
    if (log.swell >= 30) {
      log.exploded = true
      log.alexAtBoom = d
      delete bot.entities[11]
    }
  }, STEP_MS)
  face(creeper, alex.position)
  bot.stopSim = () => clearInterval(step)
  return { bot, creeper, log }
}

describe('attackEntity on a creeper going for the player (261207)', () => {
  it('stays on it and kills it before it reaches them, instead of stepping back between hits', async () => {
    const { bot, log } = creeperOnAlex()
    try {
      const r = await attackEntityAction({ entity_id: 11, times: 6, timeout_ms: 12000 }, bot, {})
      expect(log.exploded).toBe(false)
      expect(log.killed).toBe(true)
      expect(r).toMatch(/killed creeper/)
    } finally { bot.stopSim() }
  }, 20000)

  it('a creeper still far from them is fought hit-and-back as before', async () => {
    // 12 blocks out and coming in: the first hit lands with it past 7 from Alex.
    const { bot } = creeperOnAlex({ hp: 99, creeperAt: new Vec3(14, 64, 0) })
    const goals = []
    const set = bot.pathfinder.setGoal
    bot.pathfinder.setGoal = vi.fn((g) => { goals.push(g); set(g) })
    try {
      await attackEntityAction({ entity_id: 11, times: 1, timeout_ms: 12000 }, bot, {})
      expect(goals.some((g) => g instanceof GoalClearOf && g.range === 5.5)).toBe(true)
    } finally { bot.stopSim() }
  }, 20000)

  it('does not walk away from it between swings while it is on them', async () => {
    const { bot } = creeperOnAlex({ hp: 99, creeperAt: new Vec3(6.5, 64, 0) })
    const goals = []
    const set = bot.pathfinder.setGoal
    bot.pathfinder.setGoal = vi.fn((g) => { goals.push(g); set(g) })
    try {
      await attackEntityAction({ entity_id: 11, times: 2, timeout_ms: 12000 }, bot, {})
      expect(bot.attack).toHaveBeenCalledTimes(2)
      // Before the fuse (if ever) she never set a step-back goal.
      expect(goals.some((g) => g instanceof GoalClearOf && g.range === 5.5)).toBe(false)
    } finally { bot.stopSim() }
  }, 20000)

  it('says she stayed on it for the player when it lives', async () => {
    const { bot } = creeperOnAlex({ hp: 99, creeperAt: new Vec3(6.5, 64, 0) })
    try {
      const r = await attackEntityAction({ entity_id: 11, times: 2, timeout_ms: 12000 }, bot, {})
      expect(r).toMatch(/^hit the creeper 2× and stayed on it, since it was going for Alex/)
      expect(r).not.toMatch(/stepped back/)
      expect(r).not.toMatch(/[—–]/)
    } finally { bot.stopSim() }
  }, 20000)
})
