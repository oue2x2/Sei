// 261211 (quality pass 80): a mob she could not reach out in deep water is
// remembered for a minute.
//
// 12-11 scorecard combat_night-02: a drowned at the water's edge hit her and
// swam back out; she called attackEntity on it three times in 20 s (each a
// walk to the bank, a 4 s wait and "still alive"), then once on a zombie 14
// blocks out in deep water. These run the real attackEntityAction, the
// snapshot entity line, find, and combat.js's hit wake against a small pond.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { Vec3 } from 'vec3'
import { attackEntityAction, knownUnreachableMobResult, ownerGapNote } from './attack.js'
import { noteUnreachableMob, unreachableMob, clearUnreachableMob, clearUnreachable, UNREACHABLE_MOB_TTL_MS } from './unreachable.js'
import { inWaterAt } from './swimOut.js'
import { startCombat } from './combat.js'
import { composeSnapshot } from '../observers/snapshot.js'

vi.mock('./follow.js', async (orig) => ({
  ...(await orig()),
  startFollow: vi.fn(),
  stopFollow: vi.fn(),
  pauseFollow: vi.fn(),
}))

const STEP_MS = 50

/**
 * A pond: water fills x 5..9 (all z) from y 58 to 63, stone below and beside
 * it up to y 63, so dry ground is y 64. Her body walks toward a follow goal.
 */
function pondWorld({ mobs = [{ id: 7, name: 'drowned', at: new Vec3(7.5, 61, 0.5) }], meAt = new Vec3(0.5, 64, 0.5), alexAt = new Vec3(-2.5, 64, 0.5) } = {}) {
  const entities = {}
  for (const m of mobs) entities[m.id] = { id: m.id, name: m.name, type: 'hostile', position: m.at, height: 1.95 }
  const bot = Object.assign(new EventEmitter(), {
    health: 20,
    food: 20,
    username: 'Sui',
    entity: { id: 1, position: meAt, velocity: new Vec3(0, 0, 0), isInWater: false, onGround: true, yaw: 0, pitch: 0, eyeHeight: 1.6, height: 1.8 },
    entities,
    heldItem: { name: 'stone_sword' },
    inventory: { items: () => [{ name: 'stone_sword' }], slots: [] },
    lookAt: vi.fn(), look: vi.fn(), swingArm: vi.fn(), attack: vi.fn(),
    equip: vi.fn(),
    setControlState: vi.fn(),
    clearControlStates: vi.fn(),
    findBlocks: () => [],
    findBlock: () => null,
    game: { dimension: 'overworld' },
    time: { timeOfDay: 14000 },
  })
  bot.entities[1] = bot.entity
  if (alexAt) {
    const alex = { id: 2, username: 'Alex', type: 'player', position: alexAt, height: 1.8 }
    bot.entities[2] = alex
    bot.players = { Alex: { username: 'Alex', entity: alex } }
    bot._seiOwnerNames = ['alex']
  }
  const inPond = (x) => x >= 5 && x < 10
  bot.blockAt = (p) => {
    const x = Math.floor(p.x), y = Math.floor(p.y)
    let n = 'air'
    if (inPond(x) && y >= 58 && y <= 63) n = 'water'
    else if (y <= 63) n = 'stone'
    return { name: n, position: new Vec3(p.x, p.y, p.z), boundingBox: n === 'stone' ? 'block' : 'empty', shapes: n === 'stone' ? [[0, 0, 0, 1, 1, 1]] : [] }
  }
  bot.nearestEntity = (match) => Object.values(bot.entities)
    .filter((e) => e !== bot.entity && match(e))
    .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0] ?? null
  bot.pathfinder = {
    goal: null,
    setGoal: vi.fn((g) => { bot.pathfinder.goal = g }),
    setMovements: vi.fn(),
    stop: vi.fn(),
    isMoving: () => false,
  }
  // Her body follows a follow goal on dry ground only (stops at the bank).
  const step = setInterval(() => {
    const g = bot.pathfinder.goal
    const me = bot.entity.position
    if (!g?.entity?.position) return
    const t = g.entity.position
    const d = Math.hypot(t.x - me.x, t.z - me.z)
    const range = Math.sqrt(g.rangeSq ?? 4)
    if (d <= range) return
    const k = Math.min(0.25, d - range) / d
    const next = me.offset((t.x - me.x) * k, 0, (t.z - me.z) * k)
    if (!inPond(Math.floor(next.x))) bot.entity.position = next
  }, STEP_MS)
  bot.stopSim = () => clearInterval(step)
  return bot
}

beforeEach(() => { vi.useRealTimers() })

describe('a mob she could not reach out in deep water (261211)', () => {
  it('the first fight notes it, and the next call on it comes back at once with the real distances', async () => {
    const bot = pondWorld()
    try {
      const first = await attackEntityAction({ entity: 'drowned', times: 3, timeout_ms: 1500 }, bot, {})
      expect(first).toMatch(/^the drowned is out in deep water/)
      expect(first).toMatch(/keep Alex out of the water too\. You are \d+ blocks from Alex\. Nothing hurt/)
      expect(unreachableMob(bot, 7)?.tries).toBe(1)

      bot.pathfinder.setGoal.mockClear()
      const t0 = Date.now()
      const again = await attackEntityAction({ entity: 'drowned', times: 8 }, bot, {})
      expect(Date.now() - t0).toBeLessThan(300)
      expect(bot.attack).not.toHaveBeenCalled()
      expect(bot.pathfinder.setGoal).not.toHaveBeenCalledWith(expect.objectContaining({ entity: bot.entities[7] }), expect.anything())
      expect(again).toMatch(/^did not go after the drowned: it is the one you could not reach out in deep water \d+s ago \(this is try 2\), and it is still in the water \d+ blocks from you and \d+ from Alex\. Fight it when it comes onto land or into your reach\. You are \d+ blocks from Alex\.$/)
      expect(again).not.toMatch(/[—–]/)
      expect(unreachableMob(bot, 7)?.tries).toBe(2)
    } finally { bot.stopSim() }
  }, 10000)

  it('a call by type goes for another one of that type on land instead', async () => {
    const bot = pondWorld({ mobs: [
      { id: 7, name: 'zombie', at: new Vec3(7.5, 61, 0.5) },
      { id: 8, name: 'zombie', at: new Vec3(0.5, 64, -9.5) },
    ] })
    try {
      noteUnreachableMob(bot, bot.entities[7], 'deep water')
      const r = await attackEntityAction({ entity: 'zombie', times: 1, timeout_ms: 4000 }, bot, {})
      expect(bot.attack).toHaveBeenCalledTimes(1)
      expect(bot.attack.mock.calls[0][0].id).toBe(8)
      expect(r).toMatch(/^attacked zombie 1×/)
    } finally { bot.stopSim() }
  }, 10000)

  it('fights it once it comes out onto land, and the landed hit clears the note', async () => {
    const bot = pondWorld()
    try {
      noteUnreachableMob(bot, bot.entities[7], 'deep water')
      bot.entities[7].position = new Vec3(3.5, 64, 0.5)
      const r = await attackEntityAction({ entity: 'drowned', times: 1, timeout_ms: 4000 }, bot, {})
      expect(bot.attack).toHaveBeenCalledTimes(1)
      expect(r).toMatch(/^attacked drowned 1×/)
      expect(unreachableMob(bot, 7)).toBeNull()
    } finally { bot.stopSim() }
  }, 10000)

  it('a noted mob in swing reach is not refused', () => {
    const bot = pondWorld({ mobs: [{ id: 7, name: 'drowned', at: new Vec3(5.5, 63, 0.5) }], meAt: new Vec3(3.5, 64, 0.5) })
    try {
      noteUnreachableMob(bot, bot.entities[7], 'deep water')
      expect(knownUnreachableMobResult(bot, bot.entities[7])).toBeNull()
    } finally { bot.stopSim() }
  })
})

describe('the mob memory (261211)', () => {
  it('expires, forgets a mob that left her view, and clears on respawn', () => {
    const bot = pondWorld()
    try {
      const now = Date.now()
      noteUnreachableMob(bot, bot.entities[7], 'deep water', now)
      expect(unreachableMob(bot, 7, now + UNREACHABLE_MOB_TTL_MS - 1)).not.toBeNull()
      expect(unreachableMob(bot, 7, now + UNREACHABLE_MOB_TTL_MS + 1)).toBeNull()

      noteUnreachableMob(bot, bot.entities[7], 'deep water')
      delete bot.entities[7]
      expect(unreachableMob(bot, 7)).toBeNull()

      bot.entities[7] = { id: 7, name: 'drowned', position: new Vec3(7.5, 61, 0.5) }
      noteUnreachableMob(bot, bot.entities[7], 'deep water')
      bot.emit('respawn')
      expect(unreachableMob(bot, 7)).toBeNull()

      noteUnreachableMob(bot, bot.entities[7], 'deep water')
      clearUnreachableMob(bot, 7)
      expect(unreachableMob(bot, 7)).toBeNull()
      clearUnreachable(bot)
    } finally { bot.stopSim() }
  })

  it('inWaterAt: in the water at any depth, or floating right over it', () => {
    const bot = pondWorld()
    try {
      expect(inWaterAt(bot, new Vec3(7.5, 61, 0.5))).toBe(true)
      expect(inWaterAt(bot, new Vec3(7.5, 64, 0.5))).toBe(true)
      expect(inWaterAt(bot, new Vec3(2.5, 64, 0.5))).toBe(false)
    } finally { bot.stopSim() }
  })
})

describe('her distance to the player on a fight that did not happen (261211)', () => {
  it('says how far she is, or that she is right next to them', () => {
    const bot = pondWorld({ alexAt: new Vec3(20.5, 64, 0.5) })
    try {
      expect(ownerGapNote(bot)).toBe(' You are 20 blocks from Alex.')
      bot.entities[2].position = new Vec3(1.5, 64, 0.5)
      expect(ownerGapNote(bot)).toBe(' You are right next to Alex.')
      delete bot.entities[2]
      bot.players = {}
      expect(ownerGapNote(bot)).toBe('')
    } finally { bot.stopSim() }
  })
})

describe('the snapshot keeps the water tag on a noted mob at the edge (261211)', () => {
  it('tags it with when she tried, even where the deep water check flips', () => {
    // Floating over the pond's edge column: deep below, so the plain tag
    // would say "in deep water"; noted, it says she could not reach it.
    const bot = pondWorld({ mobs: [{ id: 7, name: 'drowned', at: new Vec3(5.5, 64, 0.5) }] })
    try {
      let snap = composeSnapshot(bot, { pinUsername: 'Alex' })
      expect(snap).toMatch(/ drowned @6,64,1 \([^)]*in deep water\)/)
      noteUnreachableMob(bot, bot.entities[7], 'deep water')
      snap = composeSnapshot(bot, { pinUsername: 'Alex' })
      expect(snap).toMatch(/ drowned @6,64,1 \([^)]*; in the water, you could not reach it \d+s ago\)/)
    } finally { bot.stopSim() }
  })
})

describe('a hit from a noted mob still in the water (261211)', () => {
  const cfg = { adapter: { kind: 'minecraft', minecraft: { attack_react_throttle_ms: 0 } } }

  it('does not wake the brain again while she has more than half her health', () => {
    vi.useFakeTimers()
    const bot = pondWorld({ mobs: [{ id: 7, name: 'drowned', at: new Vec3(5.5, 63, 0.5) }], meAt: new Vec3(3.5, 64, 0.5) })
    try {
      const woke = []
      bot.on('sei:attacked', (p) => woke.push(p))
      startCombat(bot, cfg)
      bot.emit('entityHurt', bot.entity, bot.entities[7])
      expect(woke).toHaveLength(1)

      noteUnreachableMob(bot, bot.entities[7], 'deep water')
      bot.emit('entityHurt', bot.entity, bot.entities[7])
      expect(woke).toHaveLength(1)

      bot.health = 9
      bot.emit('entityHurt', bot.entity, bot.entities[7])
      expect(woke).toHaveLength(2)
    } finally { bot.stopSim(); vi.useRealTimers() }
  })

  it('wakes her again once it is on land, or once it was hurt next to her', () => {
    vi.useFakeTimers()
    const bot = pondWorld({ mobs: [{ id: 7, name: 'drowned', at: new Vec3(5.5, 63, 0.5) }], meAt: new Vec3(3.5, 64, 0.5) })
    try {
      const woke = []
      bot.on('sei:attacked', (p) => woke.push(p))
      startCombat(bot, cfg)
      noteUnreachableMob(bot, bot.entities[7], 'deep water')
      bot.emit('entityHurt', bot.entities[7], bot.entity)
      expect(unreachableMob(bot, 7)).toBeNull()
      bot.emit('entityHurt', bot.entity, bot.entities[7])
      expect(woke).toHaveLength(1)

      noteUnreachableMob(bot, bot.entities[7], 'deep water')
      bot.entities[7].position = new Vec3(4.5, 64, 0.5)
      bot.emit('entityHurt', bot.entity, bot.entities[7])
      expect(woke).toHaveLength(2)
    } finally { bot.stopSim(); vi.useRealTimers() }
  })
})
