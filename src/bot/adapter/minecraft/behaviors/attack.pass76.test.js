// 261206 (quality pass 76): creepers and water in attackEntity.
//
// pass74b combat_night: she walked up to a creeper and meleed it from 2-3
// blocks like a zombie, and it blew up on her and the player. In another run
// she chased a drowned out into the sea; the player came after her and
// drowned. These sims run the real attackEntityAction against a small world:
// every 50 ms she moves the way her pathfinder goal points, as the
// pathfinder would, and the mob moves by its own rule.

import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { Vec3 } from 'vec3'
import { attackEntityAction, GoalClearOf, creeperFusing, inWaterResult, CHASE_LIQUID_COST } from './attack.js'

const STEP_MS = 50
const HER_STEP = 0.25     // ~5 blocks/s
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
    let kx = from.x - keep.x
    let kz = from.z - keep.z
    const m = Math.hypot(kx, kz) || 1
    vx += kx / m; vz += kz / m
  }
  const l = Math.hypot(vx, vz) || 1
  return from.offset((vx / l) * step, 0, (vz / l) * step)
}

/** Her body: follows GoalFollow toward its entity, GoalClearOf away from its `from`. */
function moveHer(bot) {
  const g = bot.pathfinder.goal
  const me = bot.entity.position
  if (g instanceof GoalClearOf) {
    bot.entity.position = away(me, g.from.position, g.keep?.position, g.keepRange, HER_STEP)
  } else if (g?.entity?.position) {
    bot.entity.position = towards(me, g.entity.position, Math.sqrt(g.rangeSq ?? 4), HER_STEP)
  }
}

function baseBot({ meAt, entities, alexAt = null }) {
  const bot = Object.assign(new EventEmitter(), {
    health: 20,
    entity: { position: meAt },
    entities: { ...entities },
    heldItem: { name: 'stone_sword' },
    inventory: { items: () => [{ name: 'stone_sword' }] },
    lookAt: vi.fn(), look: vi.fn(), swingArm: vi.fn(), attack: vi.fn(),
    equip: vi.fn(),
    setControlState: vi.fn(),
  })
  if (alexAt) {
    const alex = { id: 2, username: 'Alex', type: 'player', position: alexAt }
    bot.entities[2] = alex
    bot.players = { Alex: { username: 'Alex', entity: alex } }
    bot._seiOwnerNames = ['alex']
  }
  bot.nearestEntity = (match) => Object.values(bot.entities)
    .filter((e) => match(e))
    .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0] ?? null
  bot.pathfinder = {
    goal: null,
    setGoal: vi.fn((g) => { bot.pathfinder.goal = g }),
    setMovements: vi.fn(),
    stop: vi.fn(),
  }
  return bot
}

// ── creepers ────────────────────────────────────────────────────────────────

/**
 * A creeper on flat ground. It walks at her (`walks`), lights its fuse when
 * she is within 3 blocks, keeps it lit while she is within 7, and explodes
 * 30 ticks after it lit. A hit knocks it a block back.
 */
function creeperWorld({ meAt = new Vec3(0, 64, 0), creeperAt = new Vec3(8, 64, 0), alexAt = null, lit = false, walks = true } = {}) {
  const creeper = { id: 11, name: 'creeper', type: 'hostile', position: creeperAt, height: 1.7, metadata: lit ? { 16: 1 } : { 16: -1 } }
  const bot = baseBot({ meAt, entities: { 11: creeper }, alexAt })
  const log = { hitDists: [], closest: Infinity, exploded: false, swell: lit ? 1 : 0, fuseLitAtHit: [] }
  bot.attack = vi.fn((e) => {
    const me = bot.entity.position
    log.hitDists.push(flat(me, e.position))
    log.fuseLitAtHit.push(creeperFusing(e))
    const d = flat(me, e.position) || 1
    e.position = e.position.offset(((e.position.x - me.x) / d) * 1, 0, ((e.position.z - me.z) / d) * 1)
  })
  const step = setInterval(() => {
    if (log.exploded) return
    moveHer(bot)
    const me = bot.entity.position
    if (walks) creeper.position = towards(creeper.position, me, 1.5, 0.12)
    const d = flat(me, creeper.position)
    log.closest = Math.min(log.closest, d)
    if (d < 3) creeper.metadata = { 16: 1 }
    else if (d > 7) { creeper.metadata = { 16: -1 }; log.swell = 0 }
    if (creeper.metadata[16] === 1) log.swell++
    if (log.swell >= 30) {
      log.exploded = true
      delete bot.entities[11]
    }
  }, STEP_MS)
  bot.stopSim = () => clearInterval(step)
  return { bot, creeper, log }
}

describe('attackEntity on a creeper: hit-and-back (261206)', () => {
  it('lands every hit from outside its fuse range and steps back after each, so it never blows', async () => {
    const { bot, log } = creeperWorld()
    try {
      const r = await attackEntityAction({ entity_id: 11, times: 3, timeout_ms: 12000 }, bot, {})
      expect(log.exploded).toBe(false)
      expect(bot.attack).toHaveBeenCalledTimes(3)
      for (const d of log.hitDists) expect(d).toBeGreaterThan(3)
      expect(log.fuseLitAtHit.every((x) => x === false)).toBe(true)
      expect(log.closest).toBeGreaterThan(3)
      expect(r).toMatch(/^hit the creeper 3× and stepped back out of its reach after each hit \(it is still alive\)\. A creeper lights its fuse/)
      expect(r).not.toMatch(/[—–]/)
      // The last hit is followed by a step back too.
      expect(flat(bot.entity.position, bot.entities[11].position)).toBeGreaterThan(4.5)
    } finally { bot.stopSim() }
  }, 20000)

  it('runs from a lit fuse until it goes out, then comes back for the hit', async () => {
    const { bot, log } = creeperWorld({ creeperAt: new Vec3(4, 64, 0), lit: true, walks: false })
    try {
      const r = await attackEntityAction({ entity_id: 11, times: 1, timeout_ms: 12000 }, bot, {})
      expect(log.exploded).toBe(false)
      expect(bot.attack).toHaveBeenCalledTimes(1)
      expect(log.fuseLitAtHit).toEqual([false])
      expect(r).toMatch(/it started to hiss once and you ran out of its blast range/)
    } finally { bot.stopSim() }
  }, 20000)

  it('names the player in the warning when one is there', async () => {
    const { bot } = creeperWorld({ alexAt: new Vec3(-3, 64, 0) })
    try {
      const r = await attackEntityAction({ entity_id: 11, times: 1, timeout_ms: 12000 }, bot, {})
      expect(r).toMatch(/so keep it off you and Alex/)
    } finally { bot.stopSim() }
  }, 20000)
})

describe('GoalClearOf (261206)', () => {
  const creeper = { position: new Vec3(5, 64, 0) }
  const alex = { position: new Vec3(-2, 64, 0) }
  it('ends only clear of the creeper and of the player', () => {
    const g = new GoalClearOf(creeper, 5.5, alex, 6)
    // Straight back from the creeper lands on the player.
    expect(g.isEnd({ x: -1, y: 64, z: 0 })).toBe(false)
    expect(g.heuristic({ x: -1, y: 64, z: 0 })).toBeGreaterThan(0)
    // Off to the side is clear of both.
    expect(g.isEnd({ x: 0, y: 64, z: 8 })).toBe(true)
    expect(g.heuristic({ x: 0, y: 64, z: 8 })).toBe(0)
  })
  it('with no player only the creeper counts', () => {
    const g = new GoalClearOf(creeper, 5.5)
    expect(g.isEnd({ x: -1, y: 64, z: 0 })).toBe(true)
    expect(g.isEnd({ x: 2, y: 64, z: 0 })).toBe(false)
  })
  it('replans once the creeper has moved a block', () => {
    const c = { position: new Vec3(5, 64, 0) }
    const g = new GoalClearOf(c, 5.5)
    c.position = new Vec3(5.4, 64, 0)
    expect(g.hasChanged()).toBe(false)
    c.position = new Vec3(6.2, 64, 0)
    expect(g.hasChanged()).toBe(true)
    expect(g.hasChanged()).toBe(false)
    expect(g.isValid()).toBe(true)
  })
})

// ── water ───────────────────────────────────────────────────────────────────

/**
 * A pond: water fills x 5..9 (all z) from y 58 to 63; stone below and beside
 * it up to y 63, so dry ground is y 64. Her body follows her goal as on land;
 * walking over the pond puts her in it (y 63, swimming), and a forward key
 * there (swimToShore steering) lands her back on the near bank.
 */
function pondWorld({ mobAt = new Vec3(7.5, 61, 0.5), meAt = new Vec3(0.5, 64, 0.5), alexAt = null, name = 'drowned' } = {}) {
  const mob = { id: 7, name, type: 'hostile', position: mobAt, height: 1.95 }
  const bot = baseBot({ meAt, entities: { 7: mob }, alexAt })
  const inPond = (x) => x >= 5 && x < 10
  bot.blockAt = (p) => {
    const x = Math.floor(p.x), y = Math.floor(p.y)
    let n = 'air'
    if (inPond(x) && y >= 58 && y <= 63) n = 'water'
    else if (y <= 63) n = 'stone'
    return { name: n, position: new Vec3(p.x, p.y, p.z), boundingBox: n === 'stone' ? 'block' : 'empty' }
  }
  bot.entity.isInWater = false
  bot.entity.onGround = true
  const log = { maxX: meAt.x, enteredWater: false }
  bot.setControlState = vi.fn((c, v) => {
    if (c === 'forward' && v && bot.entity.isInWater) {
      bot.entity.position = new Vec3(4.5, 64, bot.entity.position.z)
      bot.entity.isInWater = false
      bot.entity.onGround = true
    }
  })
  const step = setInterval(() => {
    moveHer(bot)
    const p = bot.entity.position
    if (inPond(Math.floor(p.x)) && !bot.entity.isInWater) {
      bot.entity.position = new Vec3(p.x, 63, p.z)
      bot.entity.isInWater = true
      bot.entity.onGround = false
      log.enteredWater = true
    }
    log.maxX = Math.max(log.maxX, bot.entity.position.x)
  }, STEP_MS)
  bot.stopSim = () => clearInterval(step)
  return { bot, mob, log }
}

describe('attackEntity does not chase into deep water (261206)', () => {
  it('waits on dry ground for a drowned out in the water and says so', async () => {
    const { bot, log } = pondWorld({ alexAt: new Vec3(-2.5, 64, 0.5) })
    try {
      const r = await attackEntityAction({ entity_id: 7, times: 3, timeout_ms: 2000 }, bot, {})
      expect(bot.attack).not.toHaveBeenCalled()
      expect(log.enteredWater).toBe(false)
      expect(log.maxX).toBeLessThan(5)
      expect(r).toMatch(/^the drowned is out in deep water 8 blocks from you, so you stayed on dry ground instead of swimming after it\. It is still alive\./)
      expect(r).toMatch(/keep Alex out of the water too\./)
      expect(r).not.toMatch(/[—–]/)
    } finally { bot.stopSim() }
  }, 10000)

  it('fights it once it comes out onto land', async () => {
    const { bot, mob, log } = pondWorld()
    const out = setTimeout(() => { mob.position = new Vec3(3.5, 64, 0.5) }, 600)
    try {
      const r = await attackEntityAction({ entity_id: 7, times: 1, timeout_ms: 4000 }, bot, {})
      expect(bot.attack).toHaveBeenCalledTimes(1)
      expect(log.enteredWater).toBe(false)
      expect(r).toMatch(/^attacked drowned 1×/)
    } finally { clearTimeout(out); bot.stopSim() }
  }, 10000)

  it('a chase that walks her into deep water stops and swims her back to dry ground', async () => {
    // A zombie on the far bank: the straight line crosses the pond.
    const { bot, log } = pondWorld({ name: 'zombie', mobAt: new Vec3(12.5, 64, 0.5) })
    try {
      const r = await attackEntityAction({ entity_id: 7, times: 2, timeout_ms: 4000 }, bot, {})
      expect(log.enteredWater).toBe(true)
      expect(bot.attack).not.toHaveBeenCalled()
      expect(bot.entity.isInWater).toBe(false)
      expect(r).toMatch(/^the chase took you into deep water, so you stopped going after the zombie and swam back to dry ground\. It is still alive/)
    } finally { bot.stopSim() }
  }, 10000)

  it('the result line for a mob that stayed in the water', () => {
    const { bot } = pondWorld()
    try {
      expect(inWaterResult(bot, 7, 'drowned', 2, 5)).toMatch(/^2\/5 hits on drowned, then it went out into deep water 8 blocks from you, so you stayed on dry ground instead of swimming after it\./)
    } finally { bot.stopSim() }
  })

  it('a chase prices water well above land', () => {
    expect(CHASE_LIQUID_COST).toBeGreaterThanOrEqual(10)
  })
})
