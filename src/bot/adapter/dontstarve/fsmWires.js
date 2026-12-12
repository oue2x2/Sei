// src/bot/adapter/dontstarve/fsmWires.js — mod events -> AdapterHandlers
// (game-adapters M2, 260908). Thin translation, no business logic: the
// runtime's link emits the /event kinds the mod POSTs and this maps them onto
// the five brain handlers (src/bot/brain/types.js).
//
//   chat        -> onChat        (P1; the player spoke in game chat)
//   attacked    -> onAttacked    (P0 mob/player hit; the body already swings back).
//                                A hit by the darkness (darkness.js) carries
//                                darkness: true + torchNeed (261104)
//   survival    -> onAttacked    attackerKind 'reflex' (P1): the safety layer
//                                retreated / walked to light / ate on its own
//   enterdark   -> onAttacked    attackerKind 'reflex', survivalKind 'dark' (P1)
//
// Helper mod 0.3.0+ (opts.hasCaps) runs survival HABITS (light, fuel, gear,
// heal, smart eating, defending the player) that report every act as a
// survival event. Those are routine and do not wake the brain; they land in
// the snapshot's your_habits line (observers/habits.js). What still wakes it:
//   survival retreat -> reflex critical_retreat (health low near hostiles)
//   survival defend  -> attackerKind 'defend' (P1): a monster went for the
//                       player and the body took it on
//   survival dark    -> reflex dark, ONLY when opts.darkNeedsBrain() says the
//                       habits have nothing to make light with
//   enterdark        -> nothing (the light watcher lags nightfall by seconds
//                       and the habit is already on it)
//   death       -> onDying       the moment she dies: in-flight turns of the
//                                dead body are dropped (orchestrator noteDeath)
//   bodydied    -> onDeath       (P1) emitted by the RUNTIME, not the mod
//   caughtup    -> onAttacked    attackerKind 'reflex', survivalKind 'caughtup'
//                  (mod 0.3.4: the body was left far behind, a wormhole, a
//                  boat, a ride, and reappeared near the player; at most one
//                  turn per CAUGHT_UP_TURN_GAP_MS)
//   leaderghost -> onAttacked    attackerKind 'reflex', survivalKind 'hostghost'
//                  / 'hostrevived' (mod 0.3.4: the player she follows died
//                  and is a ghost, or came back)
//   bodymoved   -> onAttacked    attackerKind 'reflex', survivalKind 'moved'
//                                (P1) emitted by the RUNTIME (261212): she
//                                followed the host to the other shard
//                                (261104): after the respawn (or, for her last
//                                death, right away), with the cause, where her
//                                items dropped and what happens next (detail)
//   bodyrevived -> onAttacked    attackerKind 'reflex', survivalKind 'revived'
//                                (P1) emitted by the RUNTIME (ghost mode,
//                                261212): she was a ghost and is alive again
//   ghoststuck  -> onAttacked    attackerKind 'reflex', survivalKind
//                                'ghoststuck': ten minutes a ghost, once
//   spawned     -> onSpawn
//   phase       -> a P3 idle tick with reason 'phase_change' via onIdleNudge
//                  (the brain has no phase concept; the runtime enqueues it as
//                  an idle-flavored wake through the handler set's onIdle when
//                  present, else it is folded into the next snapshot)
//
// Chat lines from the companion itself are skipped by the mod (guid match);
// lines from OTHER Sei companions are recorded but do not wake the brain
// (suppressInterrupt), mirroring behaviors/chat.js.

import { isDarknessHit, torchShortfall } from './darkness.js'

/** Catch-ups closer together than this start no new brain turn (still counted). */
export const CAUGHT_UP_TURN_GAP_MS = 3 * 60_000

const ADDRESS_RE = (name) => new RegExp(`\\b${name.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\b`, 'i')

/**
 * @param {import('node:events').EventEmitter} link  the runtime's event bus
 * @param {import('../../brain/types.js').AdapterHandlers} handlers
 * @param {{ botName: string, companions: () => string[], playerName?: string|null,
 *   hasCaps?: () => boolean, darkNeedsBrain?: () => boolean, state?: () => object,
 *   now?: () => number }} opts
 * @returns {() => void} dispose
 */
export function wireLinkEvents(link, handlers, opts) {
  if (!link) throw new Error('wireLinkEvents: link required')
  const now = typeof opts?.now === 'function' ? opts.now : Date.now
  if (!handlers) throw new Error('wireLinkEvents: handlers required')
  const botName = String(opts?.botName ?? 'Sei')
  const addressed = ADDRESS_RE(botName)
  const safe = (label, fn) => (payload) => {
    try { fn(payload ?? {}) } catch (err) {
      console.error?.(`[sei/dst-wires] ${label} handler threw: ${err && err.message}`)
    }
  }

  const onChat = safe('onChat', (p) => {
    const text = String(p.text ?? '')
    if (!text.trim()) return
    const username = String(p.name || p.userid || 'player')
    const companions = (opts?.companions?.() ?? []).map((c) => String(c).toLowerCase())
    const fromCompanion = companions.includes(username.toLowerCase())
    const isAddressed = addressed.test(text)
    // A sibling companion's line is context, not a wake, unless it names us.
    const suppressInterrupt = fromCompanion && !isAddressed
    handlers.onChat?.({
      username,
      text,
      playerSpoke: !fromCompanion,
      fromCompanion,
      addressed: isAddressed,
      nearby: true,
      suppressInterrupt,
    })
  })

  const onAttacked = safe('onAttacked', (p) => {
    // Charlie's hit (darkness.js): still a real hit (P0, it preempts), but
    // framed as the dark, with what a torch still needs, not as a monster.
    const state = opts?.state?.()
    const dark = isDarknessHit(p, state)
    handlers.onAttacked?.({
      attacker: p.attacker != null ? { username: p.isplayer ? String(p.label ?? 'a player') : null, uuid: String(p.attacker) } : null,
      attackerLabel: dark ? 'the darkness' : String(p.label ?? 'something'),
      attackerKind: p.isplayer ? 'player' : 'mob',
      pvp: false,
      healthPct: typeof p.healthpct === 'number' ? p.healthpct : null,
      damage: typeof p.damage === 'number' ? p.damage : null,
      ...(dark ? { darkness: true, torchNeed: torchShortfall(state) } : {}),
    })
  })

  const hasCaps = () => opts?.hasCaps?.() === true

  const onSurvival = safe('onSurvival', (p) => {
    const what = String(p.what ?? 'retreat')
    if (hasCaps()) {
      if (what === 'defend') {
        handlers.onAttacked?.({
          attacker: null,
          attackerLabel: String(p.threat ?? 'a monster'),
          attackerKind: 'defend',
          survivalKind: 'defend',
          player: p.player ? String(p.player) : null,
          count: 1,
        })
        return
      }
      if (what === 'dark') {
        if (opts?.darkNeedsBrain && !opts.darkNeedsBrain()) return
      } else if (what !== 'retreat') {
        return // a habit (light, fuel, equip, heal, ate): shown in your_habits
      }
    }
    handlers.onAttacked?.({
      attacker: null,
      attackerLabel: String(p.threat ?? 'danger'),
      attackerKind: 'reflex',
      survivalKind: what === 'dark' ? 'dark' : what === 'ate' ? 'ate' : 'critical_retreat',
      phase: p.phase ?? null,
      item: p.item ?? null,
      count: 1,
    })
  })

  const onEnterDark = safe('onEnterDark', (p) => {
    if (hasCaps()) return
    handlers.onAttacked?.({
      attacker: null,
      attackerLabel: 'the darkness',
      attackerKind: 'reflex',
      survivalKind: 'dark',
      phase: p.phase ?? 'night',
      count: 1,
    })
  })

  // stillDying: the runtime's respawn can outlast the brain's 10 s hold.
  const respawning = typeof opts?.respawning === 'function' ? opts.respawning : null
  const onDying = safe('onDying', () => {
    handlers.onDying?.(respawning ? { stillDying: respawning } : undefined)
  })

  const onBodyDied = safe('onDeath', (p) => {
    const pos = p.pos && typeof p.pos.x === 'number' && typeof p.pos.z === 'number' ? { x: p.pos.x, y: 0, z: p.pos.z } : null
    handlers.onDeath?.({
      pos,
      ...(Number.isFinite(p.diedAt) ? { diedAt: p.diedAt } : {}),
      ...(typeof p.deathText === 'string' && p.deathText ? { deathText: p.deathText } : {}),
      ...(p.detail && typeof p.detail === 'object' ? { detail: p.detail } : {}),
    })
  })

  const onBodyMoved = safe('onBodyMoved', (p) => {
    handlers.onAttacked?.({
      attacker: null,
      attackerLabel: 'the trip',
      attackerKind: 'reflex',
      survivalKind: 'moved',
      player: p.player ? String(p.player) : null,
      caves: p.caves === true,
      carried: Number.isFinite(p.carried) ? p.carried : 0,
      expected: Number.isFinite(p.expected) ? p.expected : 0,
      // 261212 ghost mode: she went as a ghost and is still one.
      ...(p.ghost === true ? { ghost: true } : {}),
      count: 1,
    })
  })

  // One turn per stretch of catch-ups: on a beefalo ride or a run of
  // wormholes they come every ~12 s, and each would start a turn.
  let lastCaughtUpTurn = -Infinity
  const onCaughtUp = safe('onCaughtUp', (p) => {
    const t = now()
    if (t - lastCaughtUpTurn < CAUGHT_UP_TURN_GAP_MS) return
    lastCaughtUpTurn = t
    handlers.onAttacked?.({
      attacker: null,
      attackerLabel: 'falling behind',
      attackerKind: 'reflex',
      survivalKind: 'caughtup',
      player: p.player ? String(p.player) : null,
      count: 1,
    })
  })

  const onLeaderGhost = safe('onLeaderGhost', (p) => {
    handlers.onAttacked?.({
      attacker: null,
      attackerLabel: p.ghost ? 'a death' : 'a revival',
      attackerKind: 'reflex',
      survivalKind: p.ghost ? 'hostghost' : 'hostrevived',
      player: p.player ? String(p.player) : null,
      count: 1,
    })
  })

  const onBodyRevived = safe('onBodyRevived', (p) => {
    handlers.onAttacked?.({
      attacker: null,
      attackerLabel: 'a revival',
      attackerKind: 'reflex',
      survivalKind: 'revived',
      revivedBy: typeof p.by === 'string' ? p.by : 'other',
      player: p.player ? String(p.player) : null,
      count: 1,
    })
  })

  const onGhostStuck = safe('onGhostStuck', (p) => {
    handlers.onAttacked?.({
      attacker: null,
      attackerLabel: 'a long time as a ghost',
      attackerKind: 'reflex',
      survivalKind: 'ghoststuck',
      minutes: Number.isFinite(p.minutes) ? p.minutes : 10,
      rez: Array.isArray(p.rez) ? p.rez : [],
      player: p.player ? String(p.player) : null,
      count: 1,
    })
  })

  const onSpawned = safe('onSpawn', () => { handlers.onSpawn?.() })

  const onPhase = safe('onPhase', (p) => {
    handlers.onIdleNudge?.({ reason: 'phase_change', phase: p.phase ?? null, day: p.day ?? null })
  })

  const onPlayerJoined = safe('onPlayerJoined', (p) => {
    handlers.onPlayerJoined?.({ username: String(p.name ?? p.userid ?? 'player'), uuid: String(p.userid ?? '') })
  })
  const onPlayerLeft = safe('onPlayerLeft', (p) => {
    handlers.onPlayerLeft?.({ username: String(p.name ?? p.userid ?? 'player'), uuid: String(p.userid ?? '') })
  })

  link.on('chat', onChat)
  link.on('attacked', onAttacked)
  link.on('survival', onSurvival)
  link.on('enterdark', onEnterDark)
  link.on('death', onDying)
  link.on('bodydied', onBodyDied)
  link.on('bodymoved', onBodyMoved)
  link.on('caughtup', onCaughtUp)
  link.on('leaderghost', onLeaderGhost)
  link.on('bodyrevived', onBodyRevived)
  link.on('ghoststuck', onGhostStuck)
  link.on('spawned', onSpawned)
  link.on('phase', onPhase)
  link.on('playerjoined', onPlayerJoined)
  link.on('playerleft', onPlayerLeft)

  return function dispose() {
    link.off('chat', onChat)
    link.off('attacked', onAttacked)
    link.off('survival', onSurvival)
    link.off('enterdark', onEnterDark)
    link.off('death', onDying)
    link.off('bodydied', onBodyDied)
    link.off('bodymoved', onBodyMoved)
    link.off('caughtup', onCaughtUp)
    link.off('leaderghost', onLeaderGhost)
    link.off('bodyrevived', onBodyRevived)
    link.off('ghoststuck', onGhostStuck)
    link.off('spawned', onSpawned)
    link.off('phase', onPhase)
    link.off('playerjoined', onPlayerJoined)
    link.off('playerleft', onPlayerLeft)
  }
}
