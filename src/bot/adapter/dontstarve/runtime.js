// src/bot/adapter/dontstarve/runtime.js — the Don't Starve Together game
// runtime (game-adapters M2, 260908).
//
// Unlike Minecraft, the BODY lives inside the player's game and the mod
// there can only make outbound HTTP requests to localhost (Klei's 2025
// sandbox), so this runtime is a SERVER: a `node:http` listener on an
// ephemeral 127.0.0.1 port with a per-summon token. It reports {port, token}
// up the port as {type:'dst-listen'}; main's watcher hands them to the mod
// in the next heartbeat response and the mod spawns the survivor, then
// POSTs observations + events here and long-polls GET /cmd for commands.
// Wire contract: native/dst-mod/PROTOCOL.md.
//
// Lifecycle:
//   listen -> dst-listen -> (mod) spawned  => adapter + brain, onConnected
//   heartbeat loss for heartbeat_loss_ms   => terminal GAME_WORLD_NOT_OPEN
//   no contact by the spawn deadline       => terminal GAME_NOT_ANSWERING
//   contact but no spawn by the deadline   => terminal DST_SPAWN_FAILED
//   death (261104)                         => respawn.js decides:
//     respawn: wait, despawn the corpse, re-summon beside the host under a
//              new token (dst-listen respawn:true), then the brain's death
//              turn (bodydied outcome 'respawned')
//     cap / bad spot: the brain's death turn, then terminal
//              DST_DIED_TOO_OFTEN / DST_DANGEROUS_SPOT
//     no host, or no new body in time: terminal DST_BODY_DIED
//   host takes stairs / a sinkhole (261212, helper 0.3.4+): the mod
//     despawns the body with its inventory packed (`despawned` + migrate,
//     carry); a new body goes beside the host on the shard they arrive on
//     (dst-listen migrate:true, a strict offer), the inventory unpacked
//     there, then the brain's `bodymoved` turn. Not a death: no respawn
//     counted. Host never arrives: terminal GAME_WORLD_NOT_OPEN.
//   death in ghost mode (261212, dontstarve.death_mode 'ghost' + helper
//     0.3.6): the body stays in the world as a player ghost. No despawn, no
//     respawn counted. The `ghost` event starts the brain's death turn
//     (bodydied outcome 'ghost'); the body heads for a known way back (touch
//     stone, Meat Effigy, Life Giving Amulet, portal) on its own, else follows
//     the host. `revived` = the brain's revival turn (bodyrevived). Ten
//     minutes a ghost = one more turn (ghoststuck). An older helper, or the
//     setting off, keeps the respawn path above.
//   stop()                                 => despawn command, brain stop, close
//
// The four exports every game runtime provides (see adapter/minecraft/runtime.js):
//   botUsernameFor, adapterConfigFrom, checkJoinTarget, createRuntime.

import http from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createDontStarveAdapter } from './index.js'
import { classifyConnectError } from './errors.js'
import { createObservationState, createHandleRegistry, CMD_HOLD_MS, CMD_RESULT_TIMEOUT_MS, HEARTBEAT_LOSS_MS } from './protocol.js'
import { modHasCaps, modVersionAtLeast, GHOST_MODE_MIN_MOD } from './modVersion.js'
import { isDarknessHit } from './darkness.js'
import { createRespawnPolicy, describeDeathCause, sanitizeDeathCause, MAX_RESPAWNS, QUICK_DEATH_MS } from './respawn.js'

const MAX_BODY_BYTES = 65_536
const REPORT_MARGIN_MS = 3_000
const MIN_SPAWN_WAIT_MS = 5_000
const DEATH_GRACE_MS = 8_000
const DESPAWN_WAIT_MS = 2_500
// 261104: from the death to the corpse being removed (the death animation
// plays and her items scatter first), then how long the fresh body may take
// to appear (the offer rides the next 2 s heartbeat). Worst case, with the
// despawn wait, is ~21.5 s, past the brain's 10 s death hold
// (orchestrator DEATH_PENDING_MAX_MS), so the adapter reports `respawning`
// and the brain keeps holding while it is true (261120).
const RESPAWN_DELAY_MS = 4_000
const RESPAWN_SPAWN_WAIT_MS = 15_000
/**
 * 261212: from the body leaving with its host to the new body on the other
 * shard. The host's client loads that shard first (20-60 s on a real
 * machine); MIRROR of MIGRATE_OFFER_TTL_MS in main/games/dontstarve/index.ts.
 */
const MIGRATE_SPAWN_WAIT_MS = 120_000
/** Ghost mode: how often the runtime looks for a way back and counts ghost time. */
const GHOST_CHECK_MS = 5_000
/** Ghost mode: a ghost this long gets one brain turn about it. */
export const GHOST_STUCK_MS = 10 * 60_000
// Revive results that say nothing about the source (the command was
// replaced, stopped, paused, cut off by a death or shard move, or the link
// went): that source is tried again on the next tick.
const REVIVE_NOT_TRIED = /^(replaced by|stopped|paused|cancelled|interrupted|fleeing|the game link is closed|timeout: no result)/i
/** Ghost mode: if the helper never reports the ghost, the death turn runs anyway. */
const GHOST_EVENT_WAIT_MS = 10_000
/** How she came back to life (the mod's `revived.by`), for the prompt and analytics. */
export const REVIVED_BY = Object.freeze(['heart', 'touchstone', 'effigy', 'amulet', 'watch', 'portal', 'other'])
/** Ways back the mod reports in `ghost` / perception `rez`. */
const REZ_KINDS = new Set(['touchstone', 'effigy', 'amulet', 'portal'])

export function sanitizeRevivedBy(by) {
  return REVIVED_BY.includes(by) ? by : 'other'
}

/** The mod's rez list, cleaned: [{k, d}] best first. */
export function sanitizeRez(rez) {
  if (!Array.isArray(rez)) return []
  return rez
    .filter((o) => o && REZ_KINDS.has(o.k))
    .slice(0, 6)
    .map((o) => ({ k: o.k, ...(Number.isFinite(o.d) ? { d: Math.round(o.d) } : {}) }))
}
/** MIRROR of DST_CARRY_MAX_ITEMS (src/shared/dstIpc.ts) and Carry.MAX_ITEMS (sei/carry.lua). */
const DST_CARRY_MAX_ITEMS = 64
/** How recent a darkness hit must be for a cause-less death to be the dark. */
const DARK_DEATH_WINDOW_MS = 15_000

const BODY_DIED_MESSAGE = 'DST_BODY_DIED: Your companion died in the Constant. Summon them again to bring them back.'

/**
 * DST shows inst.name over the survivor; spaces and most characters are fine.
 * Trim to 32 (the talker/announce prefix stays readable). MIRROR:
 * src/main/games/dontstarve/index.ts effectiveUsername.
 */
export function botUsernameFor(character) {
  const raw = String(character?.name ?? '').replace(/[\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim()
  return (raw || 'Sei').slice(0, 32)
}

/**
 * The `adapter.dontstarve` block from main's DstJoinTarget. The join target
 * carries every character's stored survivor pick (main has no character id
 * when it builds it); this body's row is picked by character.id, else the
 * default (Wilson) with its brief.
 */
export function adapterConfigFrom({ joinTarget, botUsername, character }) {
  const jt = joinTarget && typeof joinTarget === 'object' ? joinTarget : {}
  const own = character?.id && jt.survivors && typeof jt.survivors === 'object' ? jt.survivors[character.id] : null
  const prefab = typeof own?.prefab === 'string' && own.prefab ? own.prefab : (typeof jt.defaultPrefab === 'string' && jt.defaultPrefab ? jt.defaultPrefab : 'wilson')
  const survivorBrief = typeof own?.brief === 'string' ? own.brief : (typeof jt.defaultBrief === 'string' ? jt.defaultBrief : '')
  return {
    username: botUsername,
    session: typeof jt.session === 'string' ? jt.session : '',
    label: typeof jt.label === 'string' ? jt.label : '',
    day: Number.isFinite(jt.day) ? jt.day : 1,
    season: typeof jt.season === 'string' ? jt.season : '',
    phase: typeof jt.phase === 'string' ? jt.phase : '',
    caves: jt.caves === true,
    nearUserid: typeof jt.nearUserid === 'string' ? jt.nearUserid : '',
    nearName: typeof jt.nearName === 'string' ? jt.nearName : '',
    prefab,
    survivorBrief,
    announce: jt.announce !== false,
    // 261212: 'ghost' = stay a ghost until revived (helper 0.3.6+).
    death_mode: jt.deathMode === 'ghost' ? 'ghost' : 'respawn',
  }
}

/** Main hands over the watcher's latest heartbeat; nothing to join = not open. */
export function checkJoinTarget(joinTarget) {
  if (!joinTarget || typeof joinTarget !== 'object' || typeof joinTarget.session !== 'string') {
    return {
      error: 'GAME_WORLD_NOT_OPEN',
      message: "No Don't Starve Together world is open. Host a world in the game and press Play again.",
    }
  }
  return null
}

function readJson(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (!text.trim()) return resolve({})
      try { resolve(JSON.parse(text)) } catch (err) { reject(err) }
    })
    req.on('error', reject)
  })
}

function sendJson(res, code, body) {
  const text = JSON.stringify(body ?? {})
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

/**
 * The loopback link the mod talks to. Exported for the fake-mod script and
 * the tests; createRuntime wraps it with the brain lifecycle.
 *
 * @typedef {ReturnType<typeof createDstLink>} Link
 */
export function createDstLink({ dst, logger = console, holdMs = null, resultTimeoutMs = CMD_RESULT_TIMEOUT_MS, token = null }) {
  const events = new EventEmitter()
  events.setMaxListeners(50)
  const state = createObservationState()
  const handles = createHandleRegistry()
  const hold = Number.isFinite(holdMs) ? holdMs : (Number.isFinite(dst?.cmd_hold_ms) ? dst.cmd_hold_ms : CMD_HOLD_MS)
  // Mutable since 261104: a respawn summons a new body under a NEW token.
  // The mod's Despawn drops the link a second later only when its token is
  // still the one it despawned with, so a reused token would cut the new
  // body's link (companion.lua Despawn).
  let tok = token ?? randomBytes(18).toString('base64url')

  const queue = []            // pending commands {seq, id, ...}
  const pending = new Map()   // id -> { resolve, timer }
  let seq = 0
  let waiter = null           // { res, timer, since }
  let lastSeenAt = 0
  let contacted = false
  let paused = false
  let closed = false
  // The helper's version, from its `spawned` event (mod 0.3.0+; older mods
  // send none and read as legacy). Registered before any other listener so
  // everything reacting to `spawned` already sees it.
  let modVersion = null
  let bodyGuid = null
  events.on('spawned', (ev) => {
    modVersion = typeof ev?.mod === 'string' && ev.mod ? ev.mod : null
    bodyGuid = typeof ev?.guid === 'number' ? ev.guid : null
  })

  const link = {
    events, state, handles,
    get token() { return tok },
    get port() { return server.address()?.port ?? null },
    get botName() { return dst?.username ?? 'Sei' },
    get prefab() { return dst?.prefab ?? 'wilson' },
    get lastSeenAt() { return lastSeenAt },
    get contacted() { return contacted },
    get paused() { return paused },
    /** The connected helper's version string, or null (pre-0.3.0 / not yet spawned). */
    get modVersion() { return modVersion },
    /** Does the connected helper run the 0.3.0 capability set (give, reflexes, richer perception)? */
    get hasCaps() { return modHasCaps(modVersion) },
    /** The body's entity guid in the world (from `spawned`), or null. */
    get guid() { return bodyGuid },
    session: dst?.session ?? '',
    body: { fight: true, followLabel: dst?.nearName || null },
    playerName: () => dst?.nearName || null,
    playerUserid: () => dst?.nearUserid || '',
    send, say, setPaused, listen, close, flushWaiter, rotateToken, queueLength: () => queue.length,
  }

  /**
   * 261104: the body died and a fresh one will be summoned. Commands meant
   * for the dead body are dropped (their callers hear `reason`), an open
   * poll is released, and a new token is minted for the next summon.
   * @returns {string} the new token
   */
  function rotateToken(reason = 'interrupted: your body died') {
    queue.splice(0, queue.length)
    for (const [, p] of [...pending]) p.resolve(reason)
    flushWaiter()
    tok = randomBytes(18).toString('base64url')
    return tok
  }

  function drainTo(since) {
    return queue.filter((c) => c.seq > since)
  }

  function flushWaiter() {
    if (!waiter) return
    const w = waiter
    waiter = null
    clearTimeout(w.timer)
    const cmds = drainTo(w.since)
    // Delivered commands leave the queue; the mod acks by advancing `since`.
    for (const c of cmds) {
      const i = queue.indexOf(c)
      if (i >= 0) queue.splice(i, 1)
    }
    sendJson(w.res, 200, { cmds })
  }

  function send(cmd, { signal = null, timeoutMs = null } = {}) {
    if (closed) return Promise.resolve('the game link is closed')
    const id = randomUUID()
    const entry = { ...cmd, id, seq: ++seq }
    return new Promise((resolve) => {
      const done = (text) => {
        const p = pending.get(id)
        if (!p) return
        pending.delete(id)
        clearTimeout(p.timer)
        try { signal?.removeEventListener?.('abort', onAbort) } catch {}
        resolve(String(text ?? ''))
      }
      const onAbort = () => {
        // Take the body off the job; the mod answers the stop, the result of
        // the cancelled command (if any) is dropped by done() above.
        const i = queue.indexOf(entry)
        if (i >= 0) queue.splice(i, 1)
        else queue.push({ kind: 'stop', id: randomUUID(), seq: ++seq })
        flushWaiter()
        done('cancelled')
      }
      const wait = Number.isFinite(timeoutMs) ? timeoutMs : resultTimeoutMs
      const timer = setTimeout(() => done('timeout: no result from the game'), wait)
      if (typeof timer.unref === 'function') timer.unref()
      pending.set(id, { resolve: done, timer })
      if (signal?.aborted) { onAbort(); return }
      try { signal?.addEventListener?.('abort', onAbort, { once: true }) } catch {}
      queue.push(entry)
      flushWaiter()
    })
  }

  function say(text) {
    const t = String(text ?? '').trim()
    if (!t) return
    void send({ kind: 'say', text: t, announce: dst?.announce !== false }, { timeoutMs: 5_000 })
  }

  function setPaused(p) {
    paused = p === true
    void send({ kind: 'pause', paused }, { timeoutMs: 5_000 })
  }

  function authed(url) {
    return url.searchParams.get('t') === tok
  }

  const server = http.createServer(async (req, res) => {
    let url
    try { url = new URL(req.url ?? '/', 'http://127.0.0.1') } catch { return sendJson(res, 400, { error: 'bad url' }) }
    if (!authed(url)) return sendJson(res, 401, { error: 'bad token' })
    lastSeenAt = Date.now()
    if (!contacted) { contacted = true; events.emit('contact') }
    try {
      if (req.method === 'GET' && url.pathname === '/cmd') {
        const since = Number(url.searchParams.get('since') ?? 0) || 0
        // Acknowledge everything delivered up to `since`.
        for (let i = queue.length - 1; i >= 0; i--) if (queue[i].seq <= since) queue.splice(i, 1)
        if (queue.length > 0 || hold <= 0) {
          const cmds = queue.splice(0, queue.length)
          return sendJson(res, 200, { cmds })
        }
        // Bounded long-poll: one waiter; a newer poll releases the older one.
        if (waiter) flushWaiter()
        const timer = setTimeout(() => flushWaiter(), hold)
        if (typeof timer.unref === 'function') timer.unref()
        waiter = { res, timer, since }
        res.on('close', () => { if (waiter && waiter.res === res) { clearTimeout(waiter.timer); waiter = null } })
        return
      }
      if (req.method === 'POST' && url.pathname === '/obs') {
        const frame = await readJson(req)
        const ok = state.apply(frame)
        if (ok) events.emit('obs', frame)
        return sendJson(res, 200, { full: !state.hasFull })
      }
      if (req.method === 'POST' && url.pathname === '/event') {
        const ev = await readJson(req)
        const kind = typeof ev?.kind === 'string' ? ev.kind : ''
        if (kind === 'result') {
          const p = pending.get(ev.id)
          if (p) p.resolve(ev.text ?? (ev.ok ? 'ok' : 'failed'))
        } else if (kind) {
          events.emit(kind, ev)
        }
        return sendJson(res, 200, {})
      }
      if (req.method === 'POST' && url.pathname === '/error') {
        const ev = await readJson(req)
        logger.warn?.(`[sei/dst] mod error: ${String(ev?.message ?? '').slice(0, 500)}`)
        events.emit('moderror', ev)
        return sendJson(res, 200, {})
      }
      return sendJson(res, 404, { error: 'not found' })
    } catch (err) {
      return sendJson(res, 400, { error: String(err?.message ?? err) })
    }
  })
  server.keepAliveTimeout = 30_000

  function listen() {
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve(server.address().port)
      })
    })
  }

  function close() {
    closed = true
    flushWaiter()
    for (const [, p] of pending) { clearTimeout(p.timer); p.resolve('the game link is closed') }
    pending.clear()
    return new Promise((resolve) => {
      try { server.closeAllConnections?.() } catch {}
      server.close(() => resolve())
    })
  }

  return link
}

/**
 * @param {object} config  Parsed bot config (config.adapter.kind === 'dontstarve').
 * @param {import('../../brain/types.js').RuntimeHooks & { postPortMessage?: Function }} hooks
 * @returns {Promise<import('../../brain/types.js').RuntimeHandle>}
 */
export async function createRuntime(config, hooks) {
  const { logger, summonDeadlineAt, createBrain, onBrainReady, onBrainLost, onConnected, onDisconnected, onError, onDashboard, postPortMessage } = hooks
  const dst = config.adapter.dontstarve
  const link = createDstLink({ dst, logger })

  let _brain = null
  let _adapter = null
  let _dash = null
  let _dashWatching = false
  let _stopped = false
  let _readyFired = false
  let _spawned = false
  let _spawnedAt = 0
  let _spawnTimer = null
  let _hbTimer = null
  let _deathTimer = null
  // 261104 respawn. _deathState: null (alive), 'respawning' (corpse going,
  // fresh body on its way), 'migrating' (261212: the body followed the host
  // to the other shard, the new one is on its way) or 'final' (the last
  // death turn, then the end).
  let _deathState = null
  let _respawnTimer = null
  /** From a death that will respawn until the new body is up or the respawn
   * is abandoned (the brain holds its turns while this is true). */
  let _respawnPending = false
  let _respawnDeadline = null
  /** The death being recovered from (or the move, {migrate}), until the
   * fresh body spawns. */
  let _awaitingSpawn = null
  let _migrations = 0
  // 261212: times sei/leader.lua put the body back beside a lost host.
  let _catchups = 0
  // 261212 ghost mode. _ghost: null (alive or respawn mode) or the current
  // ghost stretch {since, death, announced, tried, reviving, stuckTold, timer}.
  const _ghostWanted = dst.death_mode === 'ghost'
  let _ghost = null
  let _ghostMsDone = 0
  let _revivals = 0
  let _revivedBy = null
  /** Is ghost mode on for this body (the setting AND a helper that can)? */
  // The world's own ghost setting (`spawned.ghosts`, helper 0.3.6): a world
  // with ghosts off (or a revivable-corpse game mode) never makes one.
  let _worldGhosts = true
  const ghostMode = () => _ghostWanted && _worldGhosts && modVersionAtLeast(link.modVersion, GHOST_MODE_MIN_MOD)
  // Test knobs (runtime.ghost.test.js), like respawn_delay_ms.
  const ghostCheckMs = Number.isFinite(dst.ghost_check_ms) ? dst.ghost_check_ms : GHOST_CHECK_MS
  const ghostStuckMs = Number.isFinite(dst.ghost_stuck_ms) ? dst.ghost_stuck_ms : GHOST_STUCK_MS
  const ghostSeconds = () => Math.round((_ghostMsDone + (_ghost ? Date.now() - _ghost.since : 0)) / 1000)
  const policy = createRespawnPolicy({
    maxRespawns: Number.isFinite(dst.max_respawns) ? dst.max_respawns : MAX_RESPAWNS,
    quickDeathMs: Number.isFinite(dst.quick_death_ms) ? dst.quick_death_ms : QUICK_DEATH_MS,
  })

  /** Shape-only lives counters for bot_session_ended (main merges them). */
  function postLives() {
    try {
      // ghostMode: 'respawn' (setting off), 'ghost', 'ghost_unsupported'
      // (setting on, the world runs a helper older than 0.3.6) or
      // 'ghosts_disabled' (setting on, the world makes no ghosts).
      const mode = !_ghostWanted ? 'respawn'
        : (!_spawned || ghostMode()) ? 'ghost'
          : !_worldGhosts ? 'ghosts_disabled' : 'ghost_unsupported'
      postPortMessage?.({
        type: 'dst-lives', respawns: policy.respawns, deaths: policy.deaths, lastDeathCause: policy.lastCause,
        ...(_migrations ? { migrations: _migrations } : {}), ...(_catchups ? { catchups: _catchups } : {}),
        ghostMode: mode,
        ...(_ghostWanted ? { ghostSeconds: ghostSeconds(), revivals: _revivals } : {}),
        ...(_revivedBy ? { revivedBy: _revivedBy } : {}),
      })
    } catch {}
  }

  // `end` (261107): {endReason} for a live session that ended, as in the
  // Minecraft runtime: a world that stopped answering is the player closing
  // it (`world_closed`, which runs main's "next time" check).
  const fail = (message, end = null) => {
    if (_stopped) return
    // The ghost time so far reaches bot_session_ended (stop() does the same).
    if (_ghost) postLives()
    _stopped = true
    clearTimers()
    const extra = end?.endReason ? { endReason: end.endReason } : {}
    try { onError({ error: classifyConnectError(message), message, ...extra }) } catch (err) {
      logger.warn(`onError hook threw: ${err && err.message}`)
    }
  }

  function clearTimers() {
    clearTimeout(_spawnTimer); _spawnTimer = null
    clearInterval(_hbTimer); _hbTimer = null
    clearTimeout(_deathTimer); _deathTimer = null
    clearTimeout(_respawnTimer); _respawnTimer = null
    clearTimeout(_respawnDeadline); _respawnDeadline = null
    if (_ghost) { clearInterval(_ghost.timer); clearTimeout(_ghost.eventWait); _ghost.timer = null }
  }

  async function dropBrain() {
    const b = _brain
    _brain = null
    if (b) {
      try { onBrainLost() } catch {}
      try { await b.stop() } catch (err) { logger.warn(`brain stop threw: ${err && err.message}`) }
    }
    try { _adapter?.detach?.() } catch {}
    _adapter = null
    try { _dash?.stop() } catch {}
    _dash = null
  }

  async function bringUp(info) {
    _adapter = createDontStarveAdapter({
      link,
      config,
      respawning: () => !_stopped && _respawnPending,
    })
    if (typeof onDashboard === 'function') {
      _dash = _adapter.createTelemetry({ emit: (s) => onDashboard({ ...s, game: 'dontstarve' }), logger })
      if (_dashWatching) _dash.setWatching(true)
    }
    const brain = await createBrain(_adapter)
    if (_stopped || !_spawned) {
      try { await brain.stop() } catch {}
      return
    }
    _brain = brain
    try { onBrainReady(brain) } catch (err) { logger.warn(`onBrainReady hook threw: ${err && err.message}`) }
    // The wires attached inside createBrain missed the real spawned event;
    // re-emit so the brain runs its spawn path (world identity, greeting).
    link.events.emit('spawned', info)
    if (!_readyFired) {
      _readyFired = true
      try { onConnected() } catch (err) { logger.warn(`onConnected hook threw: ${err && err.message}`) }
    }
  }

  // ── mod events that drive the lifecycle ──────────────────────────────────
  link.events.on('spawned', (info) => {
    if (_stopped) return
    if (info?.ghosts === false) _worldGhosts = false
    // Every body (first, respawned, moved) hears the death mode; a helper
    // that never does despawns nothing itself, the runtime respawns her.
    if (ghostMode()) void link.send({ kind: 'deathmode', mode: 'ghost' }, { timeoutMs: 5_000 })
    if (_deathState === 'respawning' && _awaitingSpawn) {
      onRespawned(info)
      return
    }
    if (_deathState === 'migrating' && _awaitingSpawn) {
      onMigrated(info)
      return
    }
    if (_spawned) return
    _spawned = true
    _spawnedAt = Date.now()
    clearTimeout(_spawnTimer); _spawnTimer = null
    if (typeof info?.session === 'string' && info.session) link.session = info.session
    logger.info(`[sei] DST survivor spawned (${info?.prefab ?? dst.prefab}) as "${info?.name ?? dst.username}", helper mod ${link.modVersion ?? '< 0.3.0'}`)
    if (_ghostWanted && !ghostMode()) {
      logger.info(_worldGhosts
        ? `[sei] DST ghost mode needs helper ${GHOST_MODE_MIN_MOD}+ (the world runs ${link.modVersion ?? 'an older one'}): she respawns instead`
        : '[sei] DST ghost mode: this world has ghosts turned off, she respawns instead')
    }
    // The death mode this session runs with reaches bot_session_ended even
    // when she never dies.
    postLives()
    bringUp(info).catch((err) => {
      logger.error(`[sei] DST bring-up failed: ${err && err.stack || err}`)
      fail(`DST_SPAWN_FAILED: ${err && err.message}`)
    })
    _hbTimer = setInterval(() => {
      // Between the corpse going and the fresh body arriving the mod has no
      // link at all; the respawn has its own deadline.
      if (_stopped || _deathState === 'respawning' || _deathState === 'migrating') return
      const gap = Date.now() - link.lastSeenAt
      const limit = Number.isFinite(dst.heartbeat_loss_ms) ? dst.heartbeat_loss_ms : HEARTBEAT_LOSS_MS
      if (gap > limit) {
        logger.info(`[sei] DST world stopped answering (${Math.round(gap / 1000)}s) — stopping.`)
        void dropBrain().then(() => {
          try { onDisconnected({ reason: 'heartbeat lost', willRetry: false }) } catch {}
          fail(
            "GAME_WORLD_NOT_OPEN: The Don't Starve Together world closed or stopped answering. Host the world again and press Play.",
            { endReason: 'world_closed' },
          )
        })
      }
    }, 1_000)
    if (typeof _hbTimer.unref === 'function') _hbTimer.unref()
  })
  link.events.on('spawnfailed', (ev) => {
    if (_spawned || _stopped) return
    fail(`DST_SPAWN_FAILED: ${String(ev?.reason ?? 'the mod could not spawn the survivor')}`)
  })
  link.events.on('despawned', (ev) => {
    // Our own despawn of a corpse (respawn, or the end after a final death).
    if (_stopped || _deathState) return
    if (ev && typeof ev.migrate === 'object' && ev.migrate) {
      followHost(ev)
      return
    }
    logger.info('[sei] DST body despawned by the world.')
    void dropBrain().then(() => {
      try { onDisconnected({ reason: 'despawned', willRetry: false }) } catch {}
      fail("GAME_WORLD_NOT_OPEN: The Don't Starve Together world removed your companion. Press Play to summon them again.")
    })
  })
  // Charlie kills through health with no attacker, so a helper before 0.3.2
  // reports the cause as "NIL". The killing blow's `attacked` is posted
  // after the death, but the hit before it (5-11 s earlier) names it.
  let _lastDarkHitAt = 0
  link.events.on('caughtup', () => { _catchups += 1; postLives() })
  link.events.on('attacked', (p) => { if (isDarknessHit(p, link.state)) _lastDarkHitAt = Date.now() })
  link.events.on('death', (raw) => {
    if (_stopped || _deathState || _ghost) return
    const ev = sanitizeDeathCause(raw?.cause) === 'unknown' && Date.now() - _lastDarkHitAt < DARK_DEATH_WINDOW_MS
      ? { ...raw, cause: 'darkness' }
      : raw
    // What killed her, where, and on which shard: a body that died in the
    // dark caves seconds after spawn (261104) left no trace of why.
    try {
      const w = link.state.world
      const since = _spawnedAt ? `${Math.round((Date.now() - _spawnedAt) / 1000)}s after spawn` : 'before spawn'
      logger.info(`[sei] DST body died ${since}: cause=${String(ev?.cause ?? '?').slice(0, 40)} afflicter=${String(ev?.afflicter ?? '-').slice(0, 40)} at (${Math.round(Number(ev?.x) || 0)}, ${Math.round(Number(ev?.z) || 0)}) caves=${w?.caves ? 'yes' : 'no'} phase=${w?.phase ?? '?'}`)
    } catch {}
    const death = {
      pos: typeof ev?.x === 'number' && typeof ev?.z === 'number' ? { x: ev.x, y: 0, z: ev.z } : null,
      diedAt: Date.now(),
      cause: sanitizeDeathCause(ev?.cause),
      causeText: describeDeathCause(ev),
    }
    const verdict = policy.onDeath({ cause: ev?.cause })
    if (ghostMode()) {
      becomeGhost(death, verdict)
      postLives()
      return
    }
    postLives()
    afterDeath(death, verdict)
  })

  /** Respawn mode: bring her back beside the host, or end after the last death. */
  function afterDeath(death, verdict) {
    if (verdict.action === 'respawn') {
      _deathState = 'respawning'
      _respawnPending = true
      logger.info(`[sei] DST respawn ${policy.respawns + 1} of ${policy.maxRespawns} in ${Math.round(respawnDelay() / 1000)}s`)
      _respawnTimer = setTimeout(() => { _respawnTimer = null; void respawn(death) }, respawnDelay())
      return
    }
    // The last death this session: one brain turn (the death prompt says she
    // is not coming back and why), then end the session honestly.
    _deathState = 'final'
    logger.info(`[sei] DST no respawn (${verdict.reason}) after ${policy.respawns} respawns`)
    emitBodyDied(death, { outcome: 'final', reason: verdict.reason })
    const grace = Number.isFinite(dst.death_grace_ms) ? dst.death_grace_ms : DEATH_GRACE_MS
    _deathTimer = setTimeout(() => {
      _deathTimer = null
      void (async () => {
        await link.send({ kind: 'despawn' }, { timeoutMs: 1_500 })
        await dropBrain()
        try { onDisconnected({ reason: 'died', willRetry: false }) } catch {}
        fail(finalMessage(verdict.reason))
      })()
    }, grace)
  }

  // ── ghost mode (261212) ──────────────────────────────────────────────────
  /** The body died in ghost mode: hold the brain until the mod reports the
   * ghost (the death animation runs first), then the death turn. */
  function becomeGhost(death, verdict) {
    _ghost = { since: Date.now(), death, verdict, announced: false, tried: new Set(), reviving: false, stuckTold: false, timer: null, eventWait: null, lastLives: Date.now() }
    _respawnPending = true
    logger.info('[sei] DST body is a ghost now (ghost mode): staying until revived')
    _ghost.eventWait = setTimeout(() => announceGhost(null), Number.isFinite(dst.ghost_event_wait_ms) ? dst.ghost_event_wait_ms : GHOST_EVENT_WAIT_MS)
    _ghost.timer = setInterval(ghostTick, ghostCheckMs)
    if (typeof _ghost.timer.unref === 'function') _ghost.timer.unref()
  }

  function announceGhost(ev) {
    if (_stopped || !_ghost || _ghost.announced) return
    // No `ghost` event in time and the body is not one: the death went the
    // world's other way (ghosts off). Treat it as a respawn-mode death.
    if (!ev && link.state.self?.ghost !== true && _ghost.death) {
      const { death, verdict } = _ghost
      clearInterval(_ghost.timer)
      _ghost = null
      _respawnPending = false
      logger.info('[sei] DST ghost mode: no ghost after the death, she respawns instead')
      afterDeath(death, verdict ?? { action: 'respawn' })
      return
    }
    _ghost.announced = true
    clearTimeout(_ghost.eventWait); _ghost.eventWait = null
    _respawnPending = false
    link.body.ghost = true
    const rez = sanitizeRez(ev?.rez ?? link.state.self?.rez)
    const death = _ghost.death ?? { pos: null, diedAt: Date.now(), causeText: null }
    emitBodyDied(death, {
      outcome: 'ghost',
      rez,
      spent: Number(ev?.spent) || 0,
      charging: Number(ev?.charging) || 0,
      caves: link.state.world?.caves === true,
    })
    // After the death turn has been queued, so her line comes first.
    setImmediate(() => autoRevive(rez))
  }

  link.events.on('ghost', (ev) => {
    // A late event from a body already on its way out (the 10 s fallback
    // took the respawn path, or the last death ends the session) changes
    // nothing: the next body is a living one. 'migrating' is not here: a
    // ghost that followed the host reports itself from the new shard.
    if (_stopped || !ghostMode() || _deathState === 'respawning' || _deathState === 'final') return
    link.body.ghost = true
    // A ghost body that arrived on another shard (a follow), or a ghost the
    // runtime did not see die: keep counting, no new death turn.
    if (!_ghost) adoptGhost(ev?.loading === true)
    if (!_ghost.announced) announceGhost(ev)
  })

  /** The ghost stretch is over (revived, or a body that is not a ghost):
   * count its time and stop its timers. */
  function endGhost() {
    if (!_ghost) return
    _ghostMsDone += Date.now() - _ghost.since
    clearInterval(_ghost.timer)
    clearTimeout(_ghost.eventWait)
    _ghost = null
    link.body.ghost = false
  }

  /** The ghost state for a body that is a ghost without a death we saw (it
   * followed the host to the other shard, or loaded as one): no death turn. */
  function adoptGhost(announced) {
    _ghost = { since: Date.now(), death: null, announced, tried: new Set(), reviving: false, stuckTold: false, timer: null, eventWait: null, lastLives: Date.now() }
    _ghost.timer = setInterval(ghostTick, ghostCheckMs)
    if (typeof _ghost.timer.unref === 'function') _ghost.timer.unref()
    link.body.ghost = true
  }

  /** Head for the best way back the body knows, once per kind of source. */
  function autoRevive(rez) {
    if (_stopped || !_ghost || !_ghost.announced || _ghost.reviving || link.paused || _deathState) return
    const next = sanitizeRez(rez).find((o) => !_ghost.tried.has(o.k))
    if (!next) return
    const g = _ghost
    g.tried.add(next.k)
    g.reviving = true
    logger.info(`[sei] DST ghost heads for a ${next.k}${Number.isFinite(next.d) ? ` (${next.d}m)` : ''}`)
    void link.send({ kind: 'revive', source: next.k, timeoutS: 240 }, { timeoutMs: 250_000 }).then((text) => {
      if (g !== _ghost) return
      g.reviving = false
      // Only a real miss at that source rules it out; a revive that was
      // replaced, stopped, paused or cut off by a shard move is tried again.
      if (REVIVE_NOT_TRIED.test(String(text))) g.tried.delete(next.k)
      logger.info(`[sei] DST ghost revive: ${String(text).slice(0, 120)}`)
    })
  }

  function ghostTick() {
    const g = _ghost
    if (_stopped || !g || !g.announced) return
    // Mid-follow to the other shard there is no body to send anything to.
    if (!_deathState) autoRevive(link.state.self?.rez)
    const now = Date.now()
    if (now - g.lastLives >= 60_000) { g.lastLives = now; postLives() }
    if (!g.stuckTold && now - g.since >= ghostStuckMs) {
      g.stuckTold = true
      const rez = sanitizeRez(link.state.self?.rez)
      link.events.emit('ghoststuck', {
        minutes: Math.round((now - g.since) / 60_000),
        rez,
        player: link.playerName(),
      })
    }
  }

  link.events.on('revived', (ev) => {
    if (_stopped || !_ghost) return
    const by = sanitizeRevivedBy(ev?.by)
    endGhost()
    _respawnPending = false
    _revivals += 1
    _revivedBy = by
    postLives()
    logger.info(`[sei] DST body revived (${by}) after ${ghostSeconds()}s as a ghost this session`)
    link.events.emit('bodyrevived', {
      by,
      hp: Number.isFinite(ev?.hp) ? ev.hp : null,
      hpMax: Number.isFinite(ev?.hpmax) ? ev.hpmax : null,
      player: link.playerName(),
    })
  })

  function respawnDelay() {
    return Number.isFinite(dst.respawn_delay_ms) ? dst.respawn_delay_ms : RESPAWN_DELAY_MS
  }

  function finalMessage(reason) {
    if (reason === 'bad_spot') {
      return 'DST_DANGEROUS_SPOT: Your companion died right after coming back, twice in a row, so Sei stopped bringing them back. Move somewhere safer, then summon them again.'
    }
    return `DST_DIED_TOO_OFTEN: Your companion died ${policy.deaths} times this session and came back ${policy.respawns} times, so Sei stopped bringing them back. Summon them again when you are ready.`
  }

  /**
   * The brain's death turn (fsmWires 'bodydied' -> handlers.onDeath). Next
   * tick: the mod's `death` event has to reach the wires' onDying first.
   */
  function emitBodyDied(death, detail) {
    setImmediate(() => {
      if (_stopped) return
      try {
        link.events.emit('bodydied', {
          pos: death.pos,
          diedAt: death.diedAt,
          deathText: death.causeText ? `killed by ${death.causeText}` : null,
          detail: {
            ...detail,
            cause: death.causeText,
            respawns: policy.respawns,
            respawnsLeft: policy.respawnsLeft,
            player: link.playerName(),
          },
        })
      } catch (err) { logger.warn(`[sei] DST bodydied emit threw: ${err && err.message}`) }
    })
  }

  /** Resolves on the mod's `despawned` event or after DESPAWN_WAIT_MS,
   * whichever comes first; the listener goes either way (a leftover one
   * would fire on a later despawn). */
  function waitDespawned() {
    return new Promise((r) => {
      const onGone = () => { clearTimeout(t); r() }
      const t = setTimeout(() => { link.events.off('despawned', onGone); r() }, DESPAWN_WAIT_MS)
      link.events.once('despawned', onGone)
    })
  }

  /** Remove the corpse, then ask main for a fresh body beside the host. */
  async function respawn(death) {
    if (_stopped) return
    const gone = waitDespawned()
    void link.send({ kind: 'despawn' }, { timeoutMs: DESPAWN_WAIT_MS })
    await gone
    if (_stopped) return
    const token = link.rotateToken()
    _awaitingSpawn = death
    const wait = Number.isFinite(dst.respawn_timeout_ms) ? dst.respawn_timeout_ms : RESPAWN_SPAWN_WAIT_MS
    _respawnDeadline = setTimeout(() => {
      _respawnDeadline = null
      giveUpRespawn('no new body appeared in time')
    }, wait)
    try {
      postPortMessage?.({ type: 'dst-listen', port: link.port, token, respawn: true, nearUserid: dst.nearUserid || '' })
    } catch (err) {
      logger.warn(`postPortMessage threw: ${err && err.message}`)
    }
  }

  function onRespawned(info) {
    clearTimeout(_respawnDeadline); _respawnDeadline = null
    _respawnPending = false
    const death = _awaitingSpawn
    _awaitingSpawn = null
    _deathState = null
    _spawnedAt = Date.now()
    // A fresh body is a living one, whatever the old one reported last.
    endGhost()
    link.body.ghost = false
    policy.onRespawned()
    postLives()
    logger.info(`[sei] DST survivor respawned (${info?.prefab ?? dst.prefab}) next to ${link.playerName() ?? 'the host'}, respawn ${policy.respawns} of ${policy.maxRespawns}`)
    // The wires' onSpawn runs on this same event (greeting-guarded, so no
    // second hello); the death turn follows with the new body's state.
    emitBodyDied(death, { outcome: 'respawned' })
  }

  /**
   * 261212: the body followed its host off this shard (the mod despawned it
   * with the inventory packed). Ask main for a body beside the host on the
   * shard they arrive on; the brain holds its turns until it is up.
   */
  function followHost(ev) {
    const move = ev.migrate
    const carry = Array.isArray(ev.carry) ? ev.carry.slice(0, DST_CARRY_MAX_ITEMS) : undefined
    const who = typeof move.name === 'string' && move.name ? move.name : link.playerName() ?? 'the host'
    _deathState = 'migrating'
    _respawnPending = true
    // In-flight commands end with this reason (the tool result the brain sees).
    const token = link.rotateToken(`interrupted: you followed ${who} to the other part of the world`)
    _awaitingSpawn = { migrate: { userid: String(move.userid ?? ''), name: who, worldid: String(move.worldid ?? ''), from: String(move.from ?? '') }, carried: carry ? carry.filter((r) => r && r.r).length : 0 }
    logger.info(`[sei] DST body follows ${who} to shard ${String(move.worldid ?? '?').slice(0, 16)}${carry ? ` carrying ${_awaitingSpawn.carried} items` : ''}`)
    const wait = Number.isFinite(dst.migrate_timeout_ms) ? dst.migrate_timeout_ms : MIGRATE_SPAWN_WAIT_MS
    _respawnDeadline = setTimeout(() => {
      _respawnDeadline = null
      giveUpRespawn('the host did not arrive on the other shard in time')
    }, wait)
    try {
      postPortMessage?.({
        type: 'dst-listen', port: link.port, token, migrate: true,
        nearUserid: _awaitingSpawn.migrate.userid || dst.nearUserid || '',
        ...(_awaitingSpawn.migrate.from ? { fromShard: _awaitingSpawn.migrate.from.slice(0, 64) } : {}),
        ...(carry ? { carry } : {}),
        // Ghost mode: a ghost arrives as a ghost (helper 0.3.6).
        ...(move.ghost === true && _ghost ? { ghost: true } : {}),
      })
    } catch (err) {
      logger.warn(`postPortMessage threw: ${err && err.message}`)
    }
  }

  function onMigrated(info) {
    clearTimeout(_respawnDeadline); _respawnDeadline = null
    const move = _awaitingSpawn
    _awaitingSpawn = null
    _respawnPending = false
    _deathState = null
    _migrations += 1
    // The new body says whether it is a ghost (the helper makes a followed
    // ghost one before it reports `spawned`); the runtime goes by that.
    if (ghostMode() && info?.ghost === true && !_ghost) adoptGhost(true)
    else if (_ghost && info?.ghost !== true) endGhost()
    // A ghost on a new shard: the ways back there are new ones to try, and
    // the ones it knew on the old shard are gone until it sees new ones.
    if (_ghost) {
      _ghost.tried = new Set()
      _ghost.reviving = false
      link.body.ghost = true
      if (link.state.self) link.state.self.rez = []
    }
    postLives()
    logger.info(`[sei] DST survivor followed ${move.migrate.name} (${info?.prefab ?? dst.prefab}), ${Number(info?.carried) || 0} of ${move.carried} items with her`)
    // Next tick, after the wires' onSpawn (greeting-guarded) has run.
    setImmediate(() => {
      if (_stopped) return
      try {
        link.events.emit('bodymoved', {
          player: move.migrate.name,
          caves: info?.caves === true,
          carried: Number(info?.carried) || 0,
          expected: move.carried,
          ...(_ghost ? { ghost: true } : {}),
        })
      } catch (err) { logger.warn(`[sei] DST bodymoved emit threw: ${err && err.message}`) }
    })
  }

  function giveUpRespawn(why) {
    if (_stopped || (_deathState !== 'respawning' && _deathState !== 'migrating')) return
    const moving = _deathState === 'migrating'
    logger.info(`[sei] DST ${moving ? 'follow to the other shard' : 'respawn'} abandoned: ${why}`)
    if (moving && _awaitingSpawn?.carried) logger.info(`[sei] DST ${_awaitingSpawn.carried} carried items stay on the shard she left (the helper drops them where she stood)`)
    // The offer may still be queued in main's watcher (strict, 120 s): a
    // host arriving later would get a body no brain drives.
    try { postPortMessage?.({ type: 'dst-offer-cancel' }) } catch {}
    _awaitingSpawn = null
    _respawnPending = false
    void dropBrain().then(() => {
      try { onDisconnected({ reason: moving ? 'heartbeat lost' : 'died', willRetry: false }) } catch {}
      if (moving) {
        // The host left the world (or their shard) mid-move: the same end as
        // a world that stopped answering.
        fail(
          "GAME_WORLD_NOT_OPEN: Your companion went to follow you to the other part of the world, but you did not arrive there. Host the world again and press Play.",
          { endReason: 'world_closed' },
        )
        return
      }
      fail(BODY_DIED_MESSAGE)
    })
  }

  /**
   * Main -> runtime port messages (bot/index.js forwards them). 261104:
   * main's answer to a respawn offer: {type:'dst-respawn-offer', ok, reason,
   * nearUserid, nearName}. Not ok = no host to spawn beside.
   */
  function handlePortMessage(data) {
    if (!data || typeof data !== 'object') return
    if (data.type !== 'dst-respawn-offer' || (_deathState !== 'respawning' && _deathState !== 'migrating') || !_awaitingSpawn) return
    if (data.ok !== true) {
      clearTimeout(_respawnDeadline); _respawnDeadline = null
      giveUpRespawn(`main refused the offer (${String(data.reason ?? 'unknown').slice(0, 40)})`)
      return
    }
    // 261212: the host is between shards; the new body waits for them on
    // the shard they arrive on, which takes as long as a follow.
    if (data.waiting === true) {
      clearTimeout(_respawnDeadline)
      const wait = Number.isFinite(dst.migrate_timeout_ms) ? dst.migrate_timeout_ms : MIGRATE_SPAWN_WAIT_MS
      _respawnDeadline = setTimeout(() => {
        _respawnDeadline = null
        giveUpRespawn('the host did not arrive in time')
      }, wait)
      logger.info(`[sei] DST the host is between shards; the new body waits for them (up to ${Math.round(wait / 1000)}s)`)
    }
    // The host it will stand beside (the original one, or whoever is there).
    if (typeof data.nearUserid === 'string' && data.nearUserid) dst.nearUserid = data.nearUserid
    if (typeof data.nearName === 'string' && data.nearName) {
      dst.nearName = data.nearName
      link.body.followLabel = data.nearName
    }
  }

  // ── listen + report + spawn deadline ─────────────────────────────────────
  try {
    await link.listen()
  } catch (err) {
    fail(`DST_PORT_IN_USE: could not open a local port for the game link (${err && err.message}).`)
    return makeHandle()
  }
  logger.info(`[sei] DST link listening on 127.0.0.1:${link.port}`)
  try { postPortMessage?.({ type: 'dst-listen', port: link.port, token: link.token }) } catch (err) {
    logger.warn(`postPortMessage threw: ${err && err.message}`)
  }
  const now = Date.now()
  const budget = Number.isFinite(dst.spawn_timeout_ms) ? dst.spawn_timeout_ms : 25_000
  const byDeadline = Number.isFinite(summonDeadlineAt) ? summonDeadlineAt - REPORT_MARGIN_MS - now : Infinity
  const waitMs = Math.max(MIN_SPAWN_WAIT_MS, Math.min(budget, byDeadline))
  _spawnTimer = setTimeout(() => {
    if (_spawned || _stopped) return
    if (!link.contacted) {
      fail("GAME_NOT_ANSWERING: The world is open but Sei's helper mod never contacted Sei. Make sure the helper is installed and enabled (Settings), then host the world again.")
    } else {
      fail('DST_SPAWN_FAILED: the helper mod answered but no survivor appeared in time.')
    }
  }, waitMs)

  function makeHandle() {
    return {
      get adapter() { return _adapter },
      get telemetry() { return _dash },
      async stop() {
        const wasLive = _spawned && !_stopped && _deathState !== 'respawning' && _deathState !== 'migrating'
        // The ghost time so far reaches bot_session_ended.
        if (_ghost && !_stopped) postLives()
        // A respawn offer may still be waiting in main's watcher.
        if (_awaitingSpawn) { try { postPortMessage?.({ type: 'dst-offer-cancel' }) } catch {} }
        _awaitingSpawn = null
        _stopped = true
        clearTimers()
        if (wasLive) {
          const gone = waitDespawned()
          void link.send({ kind: 'despawn' }, { timeoutMs: DESPAWN_WAIT_MS })
          await gone
        }
        await dropBrain()
        await link.close()
        logger.info('Bot stopped.')
      },
      setCompanions(names) {
        const list = Array.isArray(names)
          ? names.filter((n) => typeof n === 'string' && n.trim() && n !== dst.username)
          : []
        try { config._seiCompanions = list } catch {}
        return list
      },
      setDashboardWatch(active) {
        _dashWatching = active === true
        try { _dash?.setWatching(_dashWatching) } catch {}
      },
      handlePortMessage,
      /** Respawn counters (tests, diagnostics). */
      get lives() {
        return {
          respawns: policy.respawns, deaths: policy.deaths, lastDeathCause: policy.lastCause,
          ...(_ghostWanted ? { ghost: _ghost != null, ghostSeconds: ghostSeconds(), revivals: _revivals, revivedBy: _revivedBy } : {}),
        }
      },
      /** Test seam: the loopback link (port, token, events). */
      get link() { return link },
    }
  }

  return makeHandle()
}
