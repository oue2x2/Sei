// src/bot/adapter/minecraft/behaviors/deathTracker.test.js
//
// 261019 (quality pass 19): the death is reported in two steps. sei:dying at
// once (so the brain drops the turn the dying body was writing), sei:death
// after the respawn with what she lost.

import { describe, it, expect, vi, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { trackDeaths, inventoryTally, lostItems } from './deathTracker.js'

function makeBot(items) {
  const bot = new EventEmitter()
  bot.health = 20
  bot.entity = { position: { x: 10.4, y: 64, z: -3.6 } }
  bot._items = items
  bot.inventory = { items: () => bot._items }
  bot.respawn = vi.fn()
  return bot
}

afterEach(() => { vi.useRealTimers() })

describe('inventoryTally / lostItems', () => {
  it('sums stacks by name and diffs largest first', () => {
    const before = inventoryTally(makeBot([{ name: 'bread', count: 3 }, { name: 'bread', count: 2 }, { name: 'stone_sword', count: 1 }, { name: 'dirt', count: 20 }]))
    expect(before.get('bread')).toBe(5)
    const after = new Map([['dirt', 20]])
    expect(lostItems(before, after)).toEqual([{ item: 'bread', n: 5 }, { item: 'stone_sword', n: 1 }])
  })
})

describe('trackDeaths', () => {
  it('emits sei:dying at once and sei:death after the respawn settles, with the lost items', () => {
    vi.useFakeTimers()
    const bot = makeBot([{ name: 'bread', count: 5 }, { name: 'stone_sword', count: 1 }])
    const dying = vi.fn()
    const death = vi.fn()
    bot.on('sei:dying', dying)
    bot.on('sei:death', death)
    const onDeath = vi.fn()
    const dispose = trackDeaths(bot, { logger: {}, onDeath })
    bot.emit('health')
    // The server clears the inventory with the killing blow.
    bot.health = 0
    bot._items = []
    bot.emit('death')
    expect(onDeath).toHaveBeenCalledTimes(1)
    expect(dying).toHaveBeenCalledWith({ pos: { x: 10, y: 64, z: -4 } })
    expect(death).not.toHaveBeenCalled()
    vi.advanceTimersByTime(500)
    expect(bot.respawn).toHaveBeenCalledTimes(1)
    bot.health = 20
    bot.emit('spawn')
    vi.advanceTimersByTime(599)
    expect(death).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(death).toHaveBeenCalledTimes(1)
    const p = death.mock.calls[0][0]
    expect(p.pos).toEqual({ x: 10, y: 64, z: -4 })
    expect(p.lost).toEqual([{ item: 'bread', n: 5 }, { item: 'stone_sword', n: 1 }])
    expect(p.keptAll).toBe(false)
    // 261030 (pass 31): the dropped sword is remembered (weaponSelect lostWeaponUnarmed).
    expect(bot._seiLostWeapon).toMatchObject({ weapon: 'stone_sword' })
    expect(Number.isFinite(p.diedAt)).toBe(true)
    // The fallback timer does not report it a second time.
    vi.advanceTimersByTime(10_000)
    expect(death).toHaveBeenCalledTimes(1)
    dispose()
  })

  // 261031 (pass 33): the drop spot rides on the lost-weapon mark, a later
  // death while it still lies there names it, and recent deaths are counted.
  it('a later death names the earlier weapon drop and counts recent deaths', () => {
    vi.useFakeTimers()
    const bot = makeBot([{ name: 'stone_sword', count: 1 }])
    const death = vi.fn()
    bot.on('sei:death', death)
    trackDeaths(bot, { logger: {} })
    const die = (at, respawnAt) => {
      bot.emit('health')
      bot.entity.position = at
      bot.health = 0
      bot._items = []
      bot.emit('death')
      vi.advanceTimersByTime(500)
      bot.entity.position = respawnAt
      bot.health = 20
      bot.emit('spawn')
      vi.advanceTimersByTime(600)
    }
    die({ x: 20, y: 64, z: 0 }, { x: 0, y: 64, z: 0 })
    const first = death.mock.calls[0][0]
    expect(bot._seiLostWeapon).toMatchObject({ weapon: 'stone_sword', pos: { x: 20, y: 64, z: 0 } })
    expect(first.recentDeaths).toBeUndefined()
    expect(first.earlierWeapon).toBeUndefined()
    vi.advanceTimersByTime(30_000)
    die({ x: 5, y: 64, z: 0 }, { x: 0, y: 64, z: 8 })
    const second = death.mock.calls[1][0]
    expect(second.lost).toEqual([])
    expect(second.recentDeaths).toEqual({ count: 2, minutes: 1 })
    expect(second.earlierWeapon).toMatchObject({ weapon: 'stone_sword', pos: { x: 20, y: 64, z: 0 }, dist: 22, minutesLeft: 5 })
  })

  it('keepInventory reads as keptAll, with nothing lost', () => {
    vi.useFakeTimers()
    const bot = makeBot([{ name: 'bread', count: 5 }])
    const death = vi.fn()
    bot.on('sei:death', death)
    trackDeaths(bot, { logger: {} })
    bot.health = 0
    bot.emit('death')
    bot.health = 20
    bot.emit('spawn')
    vi.advanceTimersByTime(600)
    expect(death.mock.calls[0][0]).toMatchObject({ lost: [], keptAll: true })
    expect(bot._seiLostWeapon ?? null).toBe(null)
  })

  it('reports anyway when no respawn spawn arrives, and carries a fresh game death message', () => {
    vi.useFakeTimers()
    const bot = makeBot([])
    const death = vi.fn()
    bot.on('sei:death', death)
    trackDeaths(bot, { logger: {}, fallbackMs: 6000 })
    bot.health = 0
    bot._seiOwnDeathText = { text: 'Sui was slain by Zombie', at: Date.now() }
    bot.emit('death')
    vi.advanceTimersByTime(5999)
    expect(death).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(death.mock.calls[0][0]).toMatchObject({ lost: [], keptAll: false, deathText: 'Sui was slain by Zombie' })
  })

  it('a stale game death message is not reused', () => {
    vi.useFakeTimers()
    const bot = makeBot([])
    const death = vi.fn()
    bot.on('sei:death', death)
    trackDeaths(bot, { logger: {} })
    bot._seiOwnDeathText = { text: 'old', at: Date.now() - 60_000 }
    bot.health = 0
    bot.emit('death')
    bot.emit('spawn')
    vi.advanceTimersByTime(600)
    expect(death.mock.calls[0][0].deathText).toBeUndefined()
  })

  it('dispose stops the reporting', () => {
    vi.useFakeTimers()
    const bot = makeBot([])
    const death = vi.fn()
    bot.on('sei:death', death)
    const dispose = trackDeaths(bot, { logger: {} })
    dispose()
    bot.emit('death')
    vi.advanceTimersByTime(10_000)
    expect(death).not.toHaveBeenCalled()
  })
})

// 261212 (MC sweep): things that came into the bag without a hit, then a
// one-hit death (/kill, a fall, lava) whose clearing burst lands first.
describe('trackDeaths: bag changes without a hit', () => {
  it('reports what was picked up since the last hit', () => {
    vi.useFakeTimers()
    const bot = makeBot([])
    bot.inventory = Object.assign(new EventEmitter(), { items: () => bot._items })
    const death = vi.fn()
    bot.on('sei:death', death)
    trackDeaths(bot, { logger: {} })
    bot.emit('health') // full health, empty bag
    bot._items = [{ name: 'bread', count: 10 }, { name: 'stone_pickaxe', count: 1 }]
    bot.inventory.emit('updateSlot')
    vi.advanceTimersByTime(300)
    // The death: the server clears the bag, then the health packet says 0.
    bot._items = []
    bot.inventory.emit('updateSlot')
    bot.health = 0
    bot.emit('death')
    bot.health = 20
    bot.emit('spawn')
    vi.advanceTimersByTime(1000)
    expect(death).toHaveBeenCalledTimes(1)
    expect(death.mock.calls[0][0].lost).toEqual([{ item: 'bread', n: 10 }, { item: 'stone_pickaxe', n: 1 }])
  })

  it('follows a bag that mineflayer creates after the tracker starts (at login)', () => {
    vi.useFakeTimers()
    const bot = makeBot([])
    delete bot.inventory // mineflayer injects it once the version is known
    const death = vi.fn()
    bot.on('sei:death', death)
    trackDeaths(bot, { logger: {} })
    bot.inventory = Object.assign(new EventEmitter(), { items: () => bot._items })
    bot.emit('login')
    bot._items = [{ name: 'bread', count: 10 }]
    bot.inventory.emit('updateSlot')
    vi.advanceTimersByTime(300)
    bot._items = []
    bot.inventory.emit('updateSlot')
    bot.health = 0
    bot.emit('death')
    bot.health = 20
    bot.emit('spawn')
    vi.advanceTimersByTime(1000)
    expect(death.mock.calls[0][0].lost).toEqual([{ item: 'bread', n: 10 }])
  })
})
