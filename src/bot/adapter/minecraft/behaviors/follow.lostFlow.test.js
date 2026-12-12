// 261212 (MC sweep review): the follow trail's catch-up when the followed
// player leaves her view, driven through startFollow's own tick on a fake
// bot: the loss, a step running, a step cut short (tried again, not skipped
// for good), follow called again for the same player (the loss is kept), the
// spawn walk only in the overworld, /tp only onto a player on the ground,
// and the step out of the arrival portal after a dimension change.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Vec3 } from 'vec3'

const goTo = vi.fn()
vi.mock('./pathfind.js', () => ({ goTo: (...a) => goTo(...a), protectBuiltBlocks: (b, m) => m, avoidPortals: () => {} }))
vi.mock('./climbOut.js', () => ({ climbOut: vi.fn(), escapeUp: vi.fn(), pitInfo: () => null, MIN_PIT_DEPTH: 2 }))
vi.mock('mineflayer-pathfinder', () => {
  class GoalFollow { constructor(entity, range) { this.entity = entity; this.range = range } }
  class Movements {}
  return { default: { pathfinder: {}, Movements, goals: { GoalFollow } } }
})

const {
  startFollow, stopFollow, pauseFollow, setFollowTarget, getFollowLostInfo,
  safeTeleportCommand, ARRIVAL_STEP_OUT_MS,
} = await import('./follow.js')
const { TP_GRACE_MS } = await import('./ownerTrail.js')

const PORTAL = new Vec3(5, 64, 5)

function makeBot({ dim = 'overworld', portals = [`${PORTAL.x},${PORTAL.y},${PORTAL.z}`, `${PORTAL.x},${PORTAL.y + 1},${PORTAL.z}`] } = {}) {
  const handlers = {}
  const portalSet = new Set(portals)
  const bot = {
    username: 'Sui',
    entity: { position: new Vec3(0.5, 64, 0.5), onGround: true },
    players: { Alex: { username: 'Alex', gamemode: 0, entity: { username: 'Alex', position: new Vec3(3, 64, 0) } } },
    game: { dimension: dim },
    spawnPoint: new Vec3(0, 64, 0),
    hasPlugin: () => true,
    loadPlugin: () => {},
    pathfinder: { setMovements: vi.fn(), setGoal: vi.fn(), isMoving: () => false, goal: null, movements: null },
    on(ev, fn) { (handlers[ev] ??= []).push(fn) },
    once() {},
    removeListener() {},
    emit(ev, ...a) { for (const f of handlers[ev] ?? []) f(...a) },
    blockAt(p) {
      const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
      if (portalSet.has(k)) return { name: 'nether_portal', boundingBox: 'empty' }
      return Math.floor(p.y) < 64 ? { name: 'stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' }
    },
    chat: vi.fn(),
    setControlState: vi.fn(),
    clearControlStates: vi.fn(),
    lookAt: vi.fn(async () => {}),
    _seiCanTeleport: false,
  }
  return bot
}

/** The player leaves view at `pos` (entityGone, then no entity). */
function loseAlex(bot, pos) {
  const ent = bot.players.Alex.entity
  ent.position = pos
  bot.players.Alex.entity = null
  bot.emit('entityGone', ent)
}

/** goTo that runs until aborted (or resolved by hand). */
function pendingGoTo() {
  const runs = []
  goTo.mockImplementation((bot, x, y, z, range, ms, signal, opts) => new Promise((resolve) => {
    const run = { x, y, z, opts, signal, resolve }
    runs.push(run)
    signal?.addEventListener?.('abort', () => resolve('aborted'), { once: true })
  }))
  return runs
}

const tick = (ms = 1000) => vi.advanceTimersByTimeAsync(ms)

describe('follow: catching up with a player out of view', () => {
  beforeEach(() => { vi.useFakeTimers(); goTo.mockReset() })
  afterEach(() => { stopFollow(); vi.useRealTimers() })

  it('a portal loss walks into the same portal', async () => {
    const runs = pendingGoTo()
    const bot = makeBot()
    startFollow(bot, {})
    setFollowTarget({ kind: 'player', username: 'Alex' })
    loseAlex(bot, new Vec3(5.5, 64, 5.5))
    expect(getFollowLostInfo().kind).toBe('portal')
    await tick()
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ x: 5, y: 64, z: 5, opts: { portals: true } })
    expect(getFollowLostInfo().doing).toBe('portal')
  })

  it('a step cut short (a fight pauses follow) is tried again, not skipped for good', async () => {
    const runs = pendingGoTo()
    const bot = makeBot()
    startFollow(bot, {})
    setFollowTarget({ kind: 'player', username: 'Alex' })
    loseAlex(bot, new Vec3(5.5, 64, 5.5))
    await tick()
    expect(runs).toHaveLength(1)
    pauseFollow() // combat.js does this on a hit
    expect(runs[0].signal.aborted).toBe(true)
    await tick(0)
    startFollow(bot, {}) // the fight is over
    await tick(ARRIVAL_STEP_OUT_MS + 1000)
    expect(runs).toHaveLength(2)
    expect(runs[1]).toMatchObject({ x: 5, y: 64, z: 5 })
    expect(getFollowLostInfo().doing).not.toBe('no_way')
  })

  it('a step that ran to its end is not repeated', async () => {
    const runs = pendingGoTo()
    const bot = makeBot()
    startFollow(bot, {})
    setFollowTarget({ kind: 'player', username: 'Alex' })
    loseAlex(bot, new Vec3(5.5, 64, 5.5))
    await tick()
    runs[0].resolve('stuck') // the walk ended without reaching it
    await tick(1000 * 12) // the portal wait, then more ticks
    expect(runs).toHaveLength(1)
    await tick(TP_GRACE_MS)
    expect(getFollowLostInfo().doing).toBe('no_way')
  })

  it('follow called again for the same player keeps the loss and the catch-up', async () => {
    const runs = pendingGoTo()
    const bot = makeBot()
    startFollow(bot, {})
    setFollowTarget({ kind: 'player', username: 'Alex' })
    loseAlex(bot, new Vec3(5.5, 64, 5.5))
    await tick()
    setFollowTarget({ kind: 'player', username: 'Alex' }) // "follow me!" -> follow(Alex)
    expect(runs[0].signal.aborted).toBe(false)
    expect(getFollowLostInfo().kind).toBe('portal')
    await tick(2000)
    expect(runs).toHaveLength(1)
    // Another player is a fresh start.
    bot.players.Bob = { username: 'Bob', entity: null }
    setFollowTarget({ kind: 'player', username: 'Bob' })
    expect(runs[0].signal.aborted).toBe(true)
  })

  it('the player dies in the nether: she never walks to the overworld spawn coordinates', async () => {
    const runs = pendingGoTo()
    const bot = makeBot({ dim: 'the_nether', portals: [] })
    startFollow(bot, {})
    setFollowTarget({ kind: 'player', username: 'Alex' })
    bot._seiOwnerDeath = { at: Date.now() }
    loseAlex(bot, new Vec3(3, 64, 0))
    expect(getFollowLostInfo().kind).toBe('died')
    await tick(TP_GRACE_MS + 2000)
    expect(runs).toHaveLength(0)
    expect(getFollowLostInfo().doing).toBe('no_way')
  })

  it('the same death in the overworld walks to spawn', async () => {
    const runs = pendingGoTo()
    const bot = makeBot({ portals: [] })
    bot.entity.position = new Vec3(60, 64, 0)
    bot.players.Alex.entity.position = new Vec3(62, 64, 0)
    startFollow(bot, {})
    setFollowTarget({ kind: 'player', username: 'Alex' })
    bot._seiOwnerDeath = { at: Date.now() }
    loseAlex(bot, new Vec3(62, 64, 0))
    await tick()
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ x: 0, z: 0 })
  })

  it('a death with /tp allowed teleports with the on-the-ground check', async () => {
    pendingGoTo()
    const bot = makeBot({ dim: 'the_nether', portals: [] })
    bot._seiCanTeleport = true
    startFollow(bot, {})
    setFollowTarget({ kind: 'player', username: 'Alex' })
    bot._seiOwnerDeath = { at: Date.now() }
    loseAlex(bot, new Vec3(3, 64, 0))
    await tick(TP_GRACE_MS + 1000)
    expect(bot.chat).toHaveBeenCalledWith(safeTeleportCommand('Sui', 'Alex'))
  })

  it('never teleports onto a spectator', async () => {
    pendingGoTo()
    const bot = makeBot({ portals: [] })
    bot._seiCanTeleport = true
    bot.players.Alex.gamemode = 3
    startFollow(bot, {})
    setFollowTarget({ kind: 'player', username: 'Alex' })
    loseAlex(bot, new Vec3(3, 64, 0))
    await tick(TP_GRACE_MS + 2000)
    expect(bot.chat).not.toHaveBeenCalled()
  })

  it('after the dimension change she steps out of the arrival portal', async () => {
    const runs = pendingGoTo()
    const bot = makeBot()
    startFollow(bot, {})
    setFollowTarget({ kind: 'player', username: 'Alex' })
    loseAlex(bot, new Vec3(5.5, 64, 5.5))
    await tick()
    expect(runs).toHaveLength(1)
    // Through: the server moves her into the nether, standing in a portal
    // there, and the respawn re-runs startFollow (connect.js).
    bot.game.dimension = 'the_nether'
    bot.entity.position = new Vec3(5.5, 64, 5.5)
    startFollow(bot, {})
    expect(runs[0].signal.aborted).toBe(true)
    expect(getFollowLostInfo().kind).toBe('arrived')
    await tick(ARRIVAL_STEP_OUT_MS + 10)
    const out = runs[runs.length - 1]
    expect(runs.length).toBe(2)
    expect(`${out.x},${out.y},${out.z}`).not.toBe('5,64,5')
    expect(Math.abs(out.x - 5) + Math.abs(out.z - 5)).toBeGreaterThan(0)
    // Never back into it while they are out of view.
    runs[1].resolve('reached')
    bot.entity.position = new Vec3(out.x + 0.5, out.y, out.z + 0.5)
    await tick(TP_GRACE_MS + 2000)
    expect(runs.length).toBe(2)
  })

  it('the step out is not cut short when the player is in view next to her, and is tried again', async () => {
    const runs = pendingGoTo()
    const bot = makeBot()
    startFollow(bot, {})
    setFollowTarget({ kind: 'player', username: 'Alex' })
    loseAlex(bot, new Vec3(5.5, 64, 5.5))
    await tick()
    // Through, and the player is right there (the sweep: "back in view after 1s").
    bot.game.dimension = 'the_nether'
    bot.entity.position = new Vec3(5.5, 64, 5.5)
    bot.players.Alex.entity = { username: 'Alex', position: new Vec3(7, 64, 5) }
    startFollow(bot, {})
    await tick(ARRIVAL_STEP_OUT_MS + 10)
    expect(runs).toHaveLength(2)
    await tick(3000) // follow ticks with the player in view
    expect(runs[1].signal.aborted).toBe(false)
    // That walk ended still in the portal (chunks not in yet): another try.
    runs[1].resolve('no_path')
    await tick(ARRIVAL_STEP_OUT_MS * 2 + 10)
    expect(runs).toHaveLength(3)
  })
})

describe('safeTeleportCommand', () => {
  it('only moves her to a player on the ground, never a spectator', () => {
    expect(safeTeleportCommand('Sui', 'Alex')).toBe('/execute as Alex if entity @s[nbt={OnGround:1b},gamemode=!spectator] run tp Sui @s')
  })
})
