// src/bot/brain/qualityPass78.test.js
//
// 261208 (quality pass 78): the 12-07 scorecard's repetitive and
// made-up-state offs.
//   - Fight call-outs repeated across the fights of one night: lines said on a
//     fight turn are tagged and quoted on the next fight turn.
//   - A mid-action reply turn named the action with its target count and no
//     progress ("gather 8 oak_log"), and she answered "eight logs in" at 0
//     picked up: the head now says where the action stands.
//   - "how are you" answered with a health number from her own earlier line:
//     the re-pitch note reads status off the snapshot now.
//   - Her own toss picked back up stayed "given" in the hand-over record and
//     hit the inventory banner: it is its own pickup kind now, and a toss
//     still on the ground says so.
import { EventEmitter } from 'node:events'
import { Vec3 } from 'vec3'
import { describe, it, expect } from 'vitest'
import { fightTurns, fightLinesNote, groupTurns, ownRepeatsNote, FIGHT_LINES_SKIP_MS } from './ownRepeats.js'
import { isFightLineTurn } from './orchestrator.js'
import { createConvoMemory } from './convoMemory.js'
import { progressClause, getInFlightLineForSnapshot } from './inflight.js'
import { NUDGES } from './promptLibrary.js'
import { describeInventoryGain, createHandOverLedger } from './sessionEvents.js'
import { trackItemSources, pickupSourcesSince } from '../adapter/minecraft/observers/itemSources.js'
import { attributePickups, createSnapshotComposer } from '../adapter/minecraft/observers/snapshot.js'

const MIN = 60_000

describe('fight lines from earlier fights', () => {
  const now = 1_000_000_000
  const lines = [
    { at: now - 9 * MIN, who: 'Sui', text: 'zombie on me, stay back', fight: true },
    { at: now - 8 * MIN, who: 'Sui', text: 'pretty night out', started: true },
    { at: now - 6 * MIN, who: 'Sui', text: 'skeleton, behind me', fight: true },
    { at: now - 4 * MIN, who: 'Sui', text: 'down. you good?', fight: true },
    { at: now - 2 * MIN, who: 'Sui', text: 'spider on the wall', fight: true },
    { at: now - 10_000, who: 'Sui', text: 'creeper, move', fight: true },
  ]

  it('keeps only tagged turns, skips the fight going on now, keeps the last three', () => {
    const turns = fightTurns(lines, { now })
    expect(turns.map((t) => t.text)).toEqual(['skeleton, behind me', 'down. you good?', 'spider on the wall'])
  })

  it('leaves out lines older than the window', () => {
    expect(fightTurns(lines, { now, withinMs: 5 * MIN }).map((t) => t.text)).toEqual(['down. you good?', 'spider on the wall'])
  })

  it('a line inside the skip window is not quoted', () => {
    expect(fightTurns([{ at: now - FIGHT_LINES_SKIP_MS + 1000, who: 'Sui', text: 'x', fight: true }], { now })).toEqual([])
  })

  it('groups lines of one turn and carries the tag', () => {
    const t = groupTurns([
      { at: now - 5000, who: 'Sui', text: 'zombie!' },
      { at: now - 4900, who: 'Sui', text: 'behind me', fight: true },
    ])
    expect(t).toEqual([{ at: now - 5000, text: 'zombie! behind me', fight: true }])
  })

  it('the note quotes them, plain, and is null with nothing on record', () => {
    const note = fightLinesNote(lines, { now })
    expect(note).toContain('"skeleton, behind me", then "down. you good?", then "spider on the wall"')
    expect(note).toContain('They heard those.')
    expect(note).not.toMatch(/[—–]/)
    expect(fightLinesNote(lines.slice(1, 2), { now })).toBe(null)
    expect(fightLinesNote([], { now })).toBe(null)
  })

  it('convoMemory keeps the fight tag on her lines', () => {
    const m = createConvoMemory()
    m.recentChat.pushSelf('Sui', 'zombie on me', { fight: true })
    m.recentChat.pushSelf('Sui', 'nice view')
    const self = m.recentChat._internal.selfLines
    expect(self.map((l) => l.fight === true)).toEqual([true, false])
  })

  it('a hit, or the result of a fight action, is a fight turn', () => {
    const fight = new Set(['attackEntity'])
    expect(isFightLineTurn('sei:attacked', null, fight)).toBe(true)
    expect(isFightLineTurn('sei:action_complete', 'attackEntity', fight)).toBe(true)
    expect(isFightLineTurn('sei:action_complete', 'gather', fight)).toBe(false)
    expect(isFightLineTurn('sei:chat_received', null, fight)).toBe(false)
    expect(isFightLineTurn('sei:idle', null, fight)).toBe(false)
    expect(isFightLineTurn('sei:action_complete', 'attackEntity', undefined)).toBe(false)
  })
})

describe('progress on a mid-action reply turn', () => {
  it('a gather counts from what she holds now', () => {
    const entry = { name: 'gather', startedAt: Date.now(), progress: { dug: 0, total: 8, items: ['oak_log'], before: 0 } }
    expect(progressClause(entry, { inventory: { oak_log: 0 } })).toBe('picked up 0 of the 8 oak_log asked for so far, 8 to go; you hold 0 oak_log right now')
    // no inventory: the broken-blocks count
    expect(progressClause(entry)).toBe('broke 0 of the 8 blocks asked for so far (what you hold is on your inventory line)')
  })

  it('a shelter says where it is in its own words, a build counts placed blocks', () => {
    expect(progressClause({ name: 'buildShelter', progress: { text: 'still digging up blocks. Nothing is built yet' } })).toBe('still digging up blocks. Nothing is built yet')
    expect(progressClause({ name: 'build', progress: { placed: 3, total: 20, currentY: 65 } })).toBe('placed 3 of 20 so far')
    expect(progressClause({ name: 'build', progress: { placed: 3, total: 20, currentY: 65 } }, { withY: true })).toBe('placed 3 of 20 so far, y=65')
    expect(progressClause({ name: 'goTo', progress: null })).toBe('')
    expect(progressClause(null)).toBe('')
  })

  it('the snapshot line reads as before', () => {
    const entry = { name: 'build', args: {}, startedAt: 1000, progress: { placed: 3, total: 20, currentY: 65 } }
    expect(getInFlightLineForSnapshot(entry, 3000)).toBe('in_flight: build() started=2.0s ago — placed 3 of 20 so far, y=65')
  })

  it('the reply head carries it on a player line, not on a check-in', () => {
    const base = { action: 'gather 8 oak_log', stopTool: 'stop', who: 'player (Alex)' }
    const progress = 'picked up 0 of the 8 oak_log asked for so far, 8 to go; you hold 0 oak_log right now'
    const reply = NUDGES.actionTurn({ ...base, playerLine: 'how many logs so far?', progress })
    expect(reply.startsWith(`You're currently: gather 8 oak_log. Where it stands right now: ${progress}.`)).toBe(true)
    const checkIn = NUDGES.actionTurn({ ...base, elapsedSec: 12, progress })
    expect(checkIn).not.toContain('Where it stands')
    const none = NUDGES.actionTurn({ ...base, playerLine: 'hey' })
    expect(none.startsWith("You're currently: gather 8 oak_log. ")).toBe(true)
    expect(none).not.toContain('Where it stands')
  })
})

describe('status asked for again is read off the snapshot', () => {
  it('the re-pitch note says so', () => {
    const now = Date.now()
    const note = ownRepeatsNote([{ at: now - 20_000, who: 'Sui', text: 'im at 15 hp, all good' }], [], { mode: 'reply', now })
    expect(note).toContain('tell them where things stand now as the snapshot shows it (your health, what you hold, how far your action has got)')
    expect(note).not.toMatch(/[—–]/)
  })
})

// ─── her own toss, picked back up ───────────────────────────────────────

function itemBot(inv = []) {
  const bot = new EventEmitter()
  const alex = { id: 2, username: 'Alex', type: 'player', position: new Vec3(10, 64, 0) }
  Object.assign(bot, {
    version: '1.21.1', username: 'Sui', health: 20, food: 20, experience: { level: 0 },
    entity: { id: 1, position: new Vec3(0, 64, 0), yaw: 0, pitch: 0 },
    entities: { 2: alex }, players: { Alex: { username: 'Alex', entity: alex }, Sui: { username: 'Sui', entity: null } },
    time: { timeOfDay: 6000, day: 1 },
    inventory: { items: () => inv, slots: [] },
    blockAt: () => ({ name: 'air' }), findBlocks: () => [],
    game: { dimension: 'overworld' },
  })
  bot.players.Sui.entity = bot.entity
  return bot
}
const item = (id, pos, name, count) => ({ id, name: 'item', position: pos, getDroppedItem: () => ({ name, count }) })
const tossOf = (ids, itemName, count, to) => ({ item: itemName, count, to, ids: new Set(ids), ts: Date.now() })

describe('her own toss picked back up', () => {
  it('is its own pickup kind, naming who it was for', () => {
    const bot = itemBot()
    trackItemSources(bot)
    const t0 = Date.now() - 1
    const bread = item(60, new Vec3(1, 64.2, 0), 'bread', 2)
    bot._seiGivenDrops = [tossOf([60], 'bread', 2, 'Alex')]
    bot.emit('entitySpawn', bread)
    bot.emit('playerCollect', bot.entity, bread)
    expect(pickupSourcesSince(bot, t0).get('bread')).toEqual({ kind: 'returned', name: 'Alex' })
  })

  it('attributePickups moves it to returned', () => {
    const { returned, other } = attributePickups([{ item: 'bread', n: 2 }, { item: 'dirt', n: 1 }], new Map([['bread', { kind: 'returned', name: 'Alex' }]]))
    expect(returned).toEqual([{ item: 'bread', n: 2, from: { kind: 'returned', name: 'Alex' } }])
    expect(other).toEqual([{ item: 'dirt', n: 1 }])
  })

  it('the snapshot says it is with her again, without the banner, and the record gets it', () => {
    const inv = []
    const bot = itemBot(inv)
    const c = createSnapshotComposer({ bot })
    const seen = []
    c.next({ onUnexplainedGains: (g) => seen.push(g) })
    const furnace = item(61, new Vec3(1, 64.2, 0), 'furnace', 1)
    bot._seiGivenDrops = [tossOf([61], 'furnace', 1, 'Alex')]
    bot.emit('entitySpawn', furnace)
    bot.emit('playerCollect', bot.entity, furnace)
    inv.push({ name: 'furnace', count: 1 })
    const snap = c.next({ onUnexplainedGains: (g) => seen.push(g) })
    expect(snap).toContain('since last tick you picked back up what you had tossed to Alex before they took it: +1 furnace. It is with you again, not with them')
    expect(snap).not.toContain('INVENTORY JUST CHANGED')
    // a furnace is not gear or food, and still reaches the record
    expect(seen).toEqual([[{ item: 'furnace', n: 1, from: { kind: 'returned', name: 'Alex' } }]])
  })

  it('a toss still lying there says they do not have it yet', () => {
    const bot = itemBot()
    const lying = item(62, new Vec3(2, 64.2, 0), 'furnace', 1)
    bot.entities[62] = lying
    bot._seiGivenDrops = [tossOf([62], 'furnace', 1, 'Alex')]
    const c = createSnapshotComposer({ bot })
    expect(c.next({})).toContain('item(furnace, you tossed this to Alex and it is still on the ground)')
  })

  it('the session record says she picked it back up', () => {
    expect(describeInventoryGain([{ item: 'bread', n: 2, from: { kind: 'returned', name: 'Alex' } }]))
      .toBe('you picked back up 2 bread you had tossed to Alex, before they took it')
  })

  it('the hand-over ledger takes it off what she gave', () => {
    const l = createHandOverLedger()
    l.gave({ item: 'bread', n: 3, to: 'Alex' })
    l.gave({ item: 'iron_sword', n: 1, to: 'Alex' })
    l.received([{ item: 'bread', n: 2, from: { kind: 'returned', name: 'Alex' } }])
    expect(l.describe()).toContain('you gave Alex 1 bread and 1 iron_sword.')
    l.received([{ item: 'bread', n: 1, from: { kind: 'returned', name: 'Alex' } }, { item: 'iron_sword', n: 1, from: { kind: 'returned', name: 'Alex' } }])
    const d = l.describe()
    expect(d).toContain('you have not given anything to anyone.')
    // and it is not counted as something that came in
    expect(d).not.toContain('came into your inventory without an action')
  })
})
