// 261212 (quality pass 81): fighting on at low health. 12-11 scorecard
// (combat_night-01): at 9 health she went after a skeleton 11 blocks off,
// landed one hit and was shot down to 2; the critical line (6) let it
// through. 12-11 compare (combat_night-02-B): "You took 12 damage in this
// fight and are at 6.8/20 health" did not say that was low, and she went
// straight back in and died.

import { describe, it, expect, vi } from 'vitest'
import { Vec3 } from 'vec3'
import { attackEntityAction, fightHealthNote, lowHpHoldsBack, LOW_HP, CRITICAL_HP, LOW_HP_NOTE } from './attack.js'

function fightBot({ health = 20, mob = 'skeleton', at = new Vec3(11, 64, 0), owner = null } = {}) {
  const target = { id: 7, name: mob, type: 'hostile', position: at, height: 1.95 }
  const entities = { 7: target }
  if (owner) entities[9] = { id: 9, type: 'player', username: 'Alex', position: owner, height: 1.8 }
  const bot = {
    username: 'Sui',
    health,
    food: 20,
    entity: { position: new Vec3(0, 64, 0) },
    entities,
    players: owner ? { Alex: { username: 'Alex', entity: entities[9] } } : {},
    _seiOwner: owner ? 'Alex' : undefined,
    heldItem: { name: 'stone_sword' },
    inventory: { items: () => [{ name: 'stone_sword', count: 1 }, { name: 'bread', count: 4 }] },
    lookAt: vi.fn(),
    swingArm: vi.fn(),
    attack: vi.fn(),
    equip: vi.fn(async () => {}),
  }
  return bot
}

describe('lowHpHoldsBack', () => {
  it('holds back from any mob at critical health, and from an archer at low health', () => {
    expect(lowHpHoldsBack(CRITICAL_HP, 'zombie')).toBe(true)
    expect(lowHpHoldsBack(LOW_HP, 'skeleton')).toBe(true)
    expect(lowHpHoldsBack(9, 'stray')).toBe(true)
    expect(lowHpHoldsBack(9, 'zombie')).toBe(false)
    expect(lowHpHoldsBack(LOW_HP + 1, 'skeleton')).toBe(false)
    expect(lowHpHoldsBack(0, 'skeleton')).toBe(false)
    expect(lowHpHoldsBack(undefined, 'skeleton')).toBe(false)
  })
})

describe('attackEntity at low health against an archer (pass 81)', () => {
  it('does not go after a skeleton 11 blocks off at 9 health', async () => {
    const bot = fightBot({ health: 9 })
    const r = await attackEntityAction({ entity_id: 7, times: 8 }, bot, {})
    expect(bot.attack).not.toHaveBeenCalled()
    expect(r).toMatch(/^did not attack skeleton: you are at 9 health, low, and a skeleton shoots you the whole way while you close in on it, and the skeleton is 11 blocks from you/)
    expect(r).not.toContain('—')
  })

  it('still fights a zombie at 9 health (the low line is for archers)', async () => {
    const bot = fightBot({ health: 9, mob: 'zombie', at: new Vec3(1, 64, 0) })
    const r = await attackEntityAction({ entity_id: 7, times: 1 }, bot, {})
    expect(bot.attack).toHaveBeenCalledTimes(1)
    expect(r).not.toMatch(/^did not attack/)
  })

  it('still fights a skeleton that is right on her at 9 health', async () => {
    const bot = fightBot({ health: 9, at: new Vec3(1, 64, 0) })
    const r = await attackEntityAction({ entity_id: 7, times: 2 }, bot, {})
    expect(bot.attack).toHaveBeenCalledTimes(2)
    expect(r).toMatch(/You fought at low health because the skeleton was right on you/)
  })

  it('stops chasing a skeleton that backs off once a hit takes her to low health', async () => {
    const bot = fightBot({ health: 14, at: new Vec3(1, 64, 0) })
    bot.attack.mockImplementation(() => {
      bot.health = 8
      bot.entities[7].position = new Vec3(12, 64, 0) // it backs off to shoot
    })
    const r = await attackEntityAction({ entity_id: 7, times: 8 }, bot, {})
    expect(bot.attack).toHaveBeenCalledTimes(1)
    expect(r).toMatch(/^1\/8 hits on skeleton, then stopped: you are down to 8 health and it moved off, so you did not chase it\./)
  })
})

describe('fightHealthNote at low health (pass 81)', () => {
  it('says the health is low at or under LOW_HP', () => {
    expect(fightHealthNote(12, 6.8, 18.8)).toBe(`You took 12 damage in this fight and are at 6.8/20 health. ${LOW_HP_NOTE}`)
    expect(fightHealthNote(0, 9, 9)).toBe(`Nothing hurt you in this fight. You were already at 9/20 health when it started, and you are at 9/20 now. ${LOW_HP_NOTE}`)
    expect(fightHealthNote(3, 11, 14)).toBe('You took 3 damage in this fight and are at 11/20 health.')
    expect(LOW_HP_NOTE).not.toContain('—')
  })
})
