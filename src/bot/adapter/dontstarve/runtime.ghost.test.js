// 261212 ghost mode: the DST runtime against the fake mod. With the setting
// on and a 0.3.6 helper a death keeps the body as a ghost (no despawn, no
// respawn), the brain gets one ghost death turn, the runtime heads for a
// known way back, the ghost refuses living-body verbs, a `revived` event
// gives a revival turn, and the lives counters reach bot_session_ended.
// An older helper keeps the respawn path.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { createRuntime, adapterConfigFrom, sanitizeRevivedBy, sanitizeRez } from './runtime.js'
import { createFakeMod, sleep } from '../../../../scripts/fake-dst-mod.mjs'
import { GHOST_REFUSAL } from './ghost.js'

const quiet = { info: () => {}, warn: () => {}, error: () => {} }

function dstConfig(overrides = {}) {
  return {
    adapter: {
      kind: 'dontstarve',
      dontstarve: {
        username: 'Sui', session: 'S1', label: 'Fake World', day: 3, season: 'autumn', phase: 'day', caves: false,
        nearUserid: 'KU_fake', nearName: 'Steve', prefab: 'wilson', survivorBrief: 'You are playing as Wilson.',
        announce: true, spawn_timeout_ms: 5000, heartbeat_loss_ms: 3000, cmd_hold_ms: 400,
        respawn_delay_ms: 30, death_grace_ms: 200, death_mode: 'ghost', ...overrides,
      },
    },
    player_username: 'Steve',
    persona: { name: 'Sui', expanded: 'x' },
    _seiCompanions: [],
  }
}

function hooks() {
  const brain = { stop: vi.fn(async () => {}), setCompanions: vi.fn() }
  const h = {
    logger: quiet,
    summonDeadlineAt: Date.now() + 30_000,
    createBrain: vi.fn(async (adapter) => { h.adapter = adapter; adapter.attach(h.handlers); return brain }),
    handlers: { onChat: vi.fn(), onAttacked: vi.fn(), onDying: vi.fn(), onDeath: vi.fn(), onSpawn: vi.fn(), onPlayerJoined: vi.fn(), onPlayerLeft: vi.fn() },
    onBrainReady: vi.fn(), onBrainLost: vi.fn(), onConnected: vi.fn(), onDisconnected: vi.fn(), onError: vi.fn(),
    onDashboard: vi.fn(), emitVisionCapability: vi.fn(), postPortMessage: vi.fn(),
    brain,
  }
  return h
}

let cleanup = []
afterEach(async () => {
  for (const fn of cleanup.splice(0)) { try { await fn() } catch {} }
})

async function waitFor(pred, timeoutMs = 4_000, stepMs = 20) {
  const t0 = Date.now()
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) throw new Error('waitFor: timed out')
    await sleep(stepMs)
  }
}

/** A live body on a helper of `modVersion`; revive commands are held open. */
async function bringLive(h, modVersion = '0.3.6') {
  const { port, token } = h.postPortMessage.mock.calls[0][0]
  const mod = createFakeMod({ botPort: port, token, modVersion, onCommand: (c) => (c.kind === 'revive' ? false : null) })
  cleanup.push(() => mod.stop())
  await mod.start()
  await waitFor(() => h.onConnected.mock.calls.length === 1)
  await waitFor(() => h.adapter != null)
  return mod
}

const lives = (h) => h.postPortMessage.mock.calls.map((c) => c[0]).filter((m) => m.type === 'dst-lives')
const listens = (h) => h.postPortMessage.mock.calls.map((c) => c[0]).filter((m) => m.type === 'dst-listen')

describe('ghost mode helpers', () => {
  it('reads the setting from the join target and sanitizes the wire values', () => {
    expect(adapterConfigFrom({ joinTarget: { deathMode: 'ghost' }, botUsername: 'Sui' }).death_mode).toBe('ghost')
    expect(adapterConfigFrom({ joinTarget: { deathMode: 'nope' }, botUsername: 'Sui' }).death_mode).toBe('respawn')
    expect(adapterConfigFrom({ joinTarget: null, botUsername: 'Sui' }).death_mode).toBe('respawn')
    expect(sanitizeRevivedBy('heart')).toBe('heart')
    expect(sanitizeRevivedBy('KU_secret')).toBe('other')
    expect(sanitizeRez([{ k: 'touchstone', d: 40.26 }, { k: 'bogus' }, null, { k: 'effigy' }])).toEqual([{ k: 'touchstone', d: 40 }, { k: 'effigy' }])
    expect(sanitizeRez('x')).toEqual([])
  })
})

describe('createRuntime ghost mode + fake mod', () => {
  it('keeps a dead body as a ghost, heads for a touch stone, refuses living verbs, then a revival turn', async () => {
    const h = hooks()
    const rt = await createRuntime(dstConfig(), h)
    cleanup.push(() => rt.stop())
    const mod = await bringLive(h)
    // The body hears the death mode, and the mode reaches the analytics at spawn.
    await waitFor(() => mod.received.some((c) => c.kind === 'deathmode'))
    expect(mod.received.find((c) => c.kind === 'deathmode')).toMatchObject({ mode: 'ghost' })
    expect(lives(h).at(-1)).toMatchObject({ ghostMode: 'ghost', ghostSeconds: 0, revivals: 0 })

    await mod.event('death', { x: 1, z: 2, cause: 'spider', afflicter: 'Spider' })
    await waitFor(() => h.handlers.onDying.mock.calls.length === 1)
    // Held until the ghost shows up (the death animation runs first).
    expect(h.handlers.onDying.mock.calls[0][0].stillDying()).toBe(true)
    expect(h.handlers.onDeath).not.toHaveBeenCalled()
    await mod.event('ghost', { x: 1, z: 2, rez: [{ k: 'touchstone', d: 40.2 }, { k: 'effigy', d: 300 }], spent: 1, charging: 0, loading: false, caves: false })
    await waitFor(() => h.handlers.onDeath.mock.calls.length === 1)
    expect(h.handlers.onDying.mock.calls[0][0].stillDying()).toBe(false)
    const evt = h.handlers.onDeath.mock.calls[0][0]
    expect(evt.detail).toMatchObject({ outcome: 'ghost', rez: [{ k: 'touchstone', d: 40 }, { k: 'effigy', d: 300 }], spent: 1, player: 'Steve' })
    const text = h.adapter.eventAddendum('sei:death', evt)
    expect(text).toMatch(/You are a ghost now/)
    expect(text).toMatch(/already floating to a touch stone \(40m away\)/)
    expect(text).not.toMatch(/—/)

    // No despawn, no new body: the ghost stays.
    expect(mod.received.some((c) => c.kind === 'despawn')).toBe(false)
    expect(listens(h)).toHaveLength(1)
    // The runtime sends her to the best way back, once.
    await waitFor(() => mod.received.some((c) => c.kind === 'revive'))
    expect(mod.received.find((c) => c.kind === 'revive')).toMatchObject({ source: 'touchstone', timeoutS: 240 })
    await sleep(150)
    expect(mod.received.filter((c) => c.kind === 'revive')).toHaveLength(1)

    // A ghost cannot gather; moving is fine.
    expect(await h.adapter.executeAction('gather', { item: 'twigs', count: 1 }, { signal: new AbortController().signal })).toBe(GHOST_REFUSAL)
    expect(mod.received.some((c) => c.kind === 'gather')).toBe(false)
    expect(rt.link.body.ghost).toBe(true)
    // Idle ticks while a ghost do not push work.
    expect(h.adapter.eventAddendum('sei:idle', {})).toMatch(/still a ghost/)

    await mod.event('revived', { by: 'touchstone', hp: 75, hpmax: 112 })
    await waitFor(() => h.handlers.onAttacked.mock.calls.some((c) => c[0]?.survivalKind === 'revived'))
    const rev = h.handlers.onAttacked.mock.calls.find((c) => c[0]?.survivalKind === 'revived')[0]
    expect(rev).toMatchObject({ attackerKind: 'reflex', revivedBy: 'touchstone', player: 'Steve' })
    expect(h.adapter.eventAddendum('sei:attacked', rev)).toMatch(/ALIVE again: a touch stone brought you back/)
    expect(rt.link.body.ghost).toBe(false)
    expect(lives(h).at(-1)).toMatchObject({ ghostMode: 'ghost', deaths: 1, respawns: 0, revivals: 1, revivedBy: 'touchstone' })
    expect(rt.lives).toMatchObject({ ghost: false, revivals: 1, revivedBy: 'touchstone' })

    // Alive again: verbs reach the body.
    await waitFor(() => rt.link.state.hasFull)
    expect(await h.adapter.executeAction('gather', { item: 'twigs', count: 1 }, { signal: new AbortController().signal })).toBe('gathered 1 twigs')
    expect(h.onError).not.toHaveBeenCalled()
    expect(h.createBrain).toHaveBeenCalledTimes(1)
  })

  it('announces the ghost on its own when the mod never reports one, and tells the player once after a long time', async () => {
    const h = hooks()
    const rt = await createRuntime(dstConfig({ ghost_event_wait_ms: 100, ghost_check_ms: 50, ghost_stuck_ms: 300 }), h)
    cleanup.push(() => rt.stop())
    const mod = await bringLive(h)
    // The body is a ghost (perception), the `ghost` event just never comes.
    mod.self.ghost = true
    await waitFor(() => rt.link.state.self?.ghost === true)
    await mod.event('death', { x: 1, z: 2, cause: 'cold' })
    await waitFor(() => h.handlers.onDeath.mock.calls.length === 1)
    expect(h.handlers.onDeath.mock.calls[0][0].detail).toMatchObject({ outcome: 'ghost', rez: [] })
    expect(h.adapter.eventAddendum('sei:death', h.handlers.onDeath.mock.calls[0][0])).toMatch(/stay with Steve until someone can help/)
    // Nothing known: no revive command.
    await waitFor(() => h.handlers.onAttacked.mock.calls.some((c) => c[0]?.survivalKind === 'ghoststuck'), 3_000)
    expect(mod.received.some((c) => c.kind === 'revive')).toBe(false)
    const stuck = h.handlers.onAttacked.mock.calls.find((c) => c[0]?.survivalKind === 'ghoststuck')[0]
    expect(h.adapter.eventAddendum('sei:attacked', stuck)).toMatch(/You have been a ghost for about/)
    await sleep(400)
    expect(h.handlers.onAttacked.mock.calls.filter((c) => c[0]?.survivalKind === 'ghoststuck')).toHaveLength(1)
    // A second death while a ghost is impossible; a stray one is ignored.
    await mod.event('death', { x: 1, z: 2, cause: 'cold' })
    await sleep(100)
    expect(rt.lives.deaths).toBe(1)
    expect(h.onError).not.toHaveBeenCalled()
  })

  it('a ghost that follows the host to the other shard asks for a ghost body there', async () => {
    const h = hooks()
    const rt = await createRuntime(dstConfig(), h)
    cleanup.push(() => rt.stop())
    const mod = await bringLive(h)
    await mod.event('death', { x: 1, z: 2, cause: 'spider' })
    await mod.event('ghost', { x: 1, z: 2, rez: [], spent: 0, charging: 0 })
    await waitFor(() => h.handlers.onDeath.mock.calls.length === 1)
    await mod.event('despawned', { reason: 'followed host', migrate: { userid: 'KU_fake', name: 'Steve', worldid: '1337', from: '1', ghost: true } })
    await waitFor(() => listens(h).length === 2)
    const offer = listens(h)[1]
    expect(offer).toMatchObject({ migrate: true, ghost: true })
    await mod.stop()
    rt.handlePortMessage({ type: 'dst-respawn-offer', ok: true, nearUserid: 'KU_fake', nearName: 'Steve' })
    const mod2 = createFakeMod({ botPort: offer.port, token: offer.token, modVersion: '0.3.6', spawnExtra: { caves: true, ghost: true } })
    cleanup.push(() => mod2.stop())
    await mod2.start()
    await mod2.event('ghost', { x: 0, z: 0, rez: [], loading: true, caves: true })
    await waitFor(() => h.handlers.onAttacked.mock.calls.some((c) => c[0]?.survivalKind === 'moved'))
    const moved = h.handlers.onAttacked.mock.calls.find((c) => c[0]?.survivalKind === 'moved')[0]
    expect(h.adapter.eventAddendum('sei:attacked', moved)).toMatch(/You are still a ghost\./)
    expect(h.adapter.eventAddendum('sei:attacked', moved)).not.toMatch(/stay close to a light/)
    // Still one death turn, still a ghost, no death counted for the move.
    expect(h.handlers.onDeath).toHaveBeenCalledTimes(1)
    expect(rt.link.body.ghost).toBe(true)
    expect(rt.lives).toMatchObject({ deaths: 1, ghost: true })
    expect(h.onError).not.toHaveBeenCalled()
  })

  it('a world with ghosts off, or a death that never makes a ghost, takes the respawn path', async () => {
    for (const how of ['flag', 'noghost']) {
      const h = hooks()
      const rt = await createRuntime(dstConfig({ ghost_event_wait_ms: 150 }), h)
      cleanup.push(() => rt.stop())
      const { port, token } = h.postPortMessage.mock.calls[0][0]
      const mod = createFakeMod({ botPort: port, token, modVersion: '0.3.6', spawnExtra: how === 'flag' ? { ghosts: false } : { ghosts: true } })
      cleanup.push(() => mod.stop())
      await mod.start()
      await waitFor(() => h.onConnected.mock.calls.length === 1)
      await mod.event('death', { x: 1, z: 2, cause: 'spider' })
      await waitFor(() => listens(h).length === 2, 5_000)
      expect(listens(h)[1], how).toMatchObject({ respawn: true })
      expect(mod.received.some((c) => c.kind === 'despawn'), how).toBe(true)
      expect(h.handlers.onDeath, how).not.toHaveBeenCalled()
      if (how === 'flag') {
        expect(mod.received.some((c) => c.kind === 'deathmode')).toBe(false)
        expect(lives(h).at(-1)).toMatchObject({ ghostMode: 'ghosts_disabled' })
      }
      await rt.stop()
    }
  })

  it('an older helper keeps the respawn path and reports ghost_unsupported', async () => {
    const h = hooks()
    const rt = await createRuntime(dstConfig(), h)
    cleanup.push(() => rt.stop())
    const mod = await bringLive(h, '0.3.4')
    await sleep(100)
    expect(mod.received.some((c) => c.kind === 'deathmode')).toBe(false)
    expect(h.adapter.listActions()).not.toContain('revive')
    await mod.event('death', { x: 1, z: 2, cause: 'spider' })
    await waitFor(() => listens(h).length === 2)
    expect(listens(h)[1]).toMatchObject({ respawn: true })
    expect(mod.received.some((c) => c.kind === 'despawn')).toBe(true)
    expect(lives(h).at(-1)).toMatchObject({ ghostMode: 'ghost_unsupported', deaths: 1 })
  })

  it('a ghost event that arrives after the fallback took the respawn path leaves the next body alive', async () => {
    const h = hooks()
    const rt = await createRuntime(dstConfig({ ghost_event_wait_ms: 100, respawn_delay_ms: 300 }), h)
    cleanup.push(() => rt.stop())
    const mod = await bringLive(h)
    await mod.event('death', { x: 1, z: 2, cause: 'spider' })
    await sleep(200) // the fallback fired: respawn path
    await mod.event('ghost', { x: 1, z: 2, rez: [], spent: 0, charging: 0 })
    await waitFor(() => listens(h).length === 2, 5_000)
    const offer = listens(h)[1]
    expect(offer).toMatchObject({ respawn: true })
    expect(rt.link.body.ghost).not.toBe(true)
    await mod.stop()
    rt.handlePortMessage({ type: 'dst-respawn-offer', ok: true, nearUserid: 'KU_fake', nearName: 'Steve' })
    const mod2 = createFakeMod({ botPort: offer.port, token: offer.token, modVersion: '0.3.6' })
    cleanup.push(() => mod2.stop())
    await mod2.start()
    await waitFor(() => h.handlers.onDeath.mock.calls.length === 1)
    expect(h.handlers.onDeath.mock.calls.map((c) => c[0].detail.outcome)).toEqual(['respawned'])
    expect(rt.link.body.ghost).toBe(false)
    expect(rt.lives).toMatchObject({ deaths: 1, respawns: 1, ghost: false })
    // The living body works, and a second death counts (a ghost this time).
    await waitFor(() => rt.link.state.hasFull)
    expect(await h.adapter.executeAction('gather', { item: 'twigs', count: 1 }, { signal: new AbortController().signal })).toBe('gathered 1 twigs')
    await mod2.event('death', { x: 1, z: 2, cause: 'spider' })
    await mod2.event('ghost', { x: 1, z: 2, rez: [], spent: 0, charging: 0 })
    await waitFor(() => h.handlers.onDeath.mock.calls.length === 2)
    expect(h.handlers.onDeath.mock.calls[1][0].detail.outcome).toBe('ghost')
    expect(rt.lives.deaths).toBe(2)
    expect(h.onError).not.toHaveBeenCalled()
  })

  it('a shard move goes by whether the new body is a ghost', async () => {
    for (const arrives of ['ghost', 'alive']) {
      const h = hooks()
      const rt = await createRuntime(dstConfig({ ghost_check_ms: 50 }), h)
      cleanup.push(() => rt.stop())
      const mod = await bringLive(h)
      await mod.event('death', { x: 1, z: 2, cause: 'spider' })
      await mod.event('ghost', { x: 1, z: 2, rez: [{ k: 'touchstone', d: 20 }], spent: 0, charging: 0 })
      await waitFor(() => mod.received.some((c) => c.kind === 'revive'))
      await mod.event('despawned', { reason: 'followed host', migrate: { userid: 'KU_fake', name: 'Steve', worldid: '1337', from: '1', ghost: true } })
      await waitFor(() => listens(h).length === 2)
      const offer = listens(h)[1]
      await mod.stop()
      rt.handlePortMessage({ type: 'dst-respawn-offer', ok: true, nearUserid: 'KU_fake', nearName: 'Steve' })
      // The new shard's body knows no rez sources yet.
      const mod2 = createFakeMod({ botPort: offer.port, token: offer.token, modVersion: '0.3.6', spawnExtra: { ghost: arrives === 'ghost' } })
      cleanup.push(() => mod2.stop())
      await mod2.start()
      await waitFor(() => h.handlers.onAttacked.mock.calls.some((c) => c[0]?.survivalKind === 'moved'))
      await sleep(200)
      expect(rt.link.body.ghost, arrives).toBe(arrives === 'ghost')
      expect(rt.lives.ghost, arrives).toBe(arrives === 'ghost')
      // The old shard's touch stone is not sent for on the new one.
      expect(mod2.received.some((c) => c.kind === 'revive'), arrives).toBe(false)
      if (arrives === 'alive') {
        await waitFor(() => rt.link.state.hasFull)
        expect(await h.adapter.executeAction('gather', { item: 'twigs', count: 1 }, { signal: new AbortController().signal })).toBe('gathered 1 twigs')
      }
      expect(h.onError, arrives).not.toHaveBeenCalled()
      await rt.stop()
    }
  })

  it('a revive cut short by something else is tried again; a real miss is not', async () => {
    const h = hooks()
    const rt = await createRuntime(dstConfig({ ghost_check_ms: 50 }), h)
    cleanup.push(() => rt.stop())
    const { port, token } = h.postPortMessage.mock.calls[0][0]
    let n = 0
    const mod = createFakeMod({
      botPort: port, token, modVersion: '0.3.6',
      onCommand: (c) => {
        if (c.kind !== 'revive') return null
        n += 1
        return n === 1 ? { ok: false, text: 'replaced by goto' } : { ok: false, text: 'haunting the touch stone did not bring you back' }
      },
    })
    cleanup.push(() => mod.stop())
    await mod.start()
    await waitFor(() => h.onConnected.mock.calls.length === 1)
    mod.self.rez = [{ k: 'touchstone', d: 20 }]
    await mod.event('death', { x: 1, z: 2, cause: 'spider' })
    await mod.event('ghost', { x: 1, z: 2, rez: [{ k: 'touchstone', d: 20 }], spent: 0, charging: 0 })
    await waitFor(() => mod.received.filter((c) => c.kind === 'revive').length === 2, 3_000)
    await sleep(400)
    expect(mod.received.filter((c) => c.kind === 'revive')).toHaveLength(2)
  })
})
