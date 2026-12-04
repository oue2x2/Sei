// weakWeaponNote (260708) — when a mob survives the batch and the bot is not
// holding a real weapon, the result string must say so and point at the right
// fix: equip the weapon already in the inventory if one exists, otherwise
// craft one (Lyra fought a zombie and a skeleton with a stick while the player
// died twice; nothing ever told the model the stick was the problem).

import { describe, it, expect, vi } from 'vitest'
import { Vec3 } from 'vec3'
import { weakWeaponNote, weaponOnGround, attackEntityAction, lowHpMustFight, lowHpFacts, goneResult, CRITICAL_HP, continueAttack, fightHealthNote, attackRunState, attackInFlightSuffix, withAttackRunState } from './attack.js'
import { DEFEND_ADDENDUM } from '../../../brain/promptLibrary.js'

function makeBot({ held = null, items = [] } = {}) {
  return {
    heldItem: held ? { name: held } : null,
    inventory: { items: () => items.map(name => ({ name })) },
  }
}

describe('weakWeaponNote', () => {
  it('is silent when a real weapon is held', () => {
    expect(weakWeaponNote(makeBot({ held: 'wooden_sword' }))).toBe('')
    expect(weakWeaponNote(makeBot({ held: 'iron_axe' }))).toBe('')
  })

  it('a pickaxe is NOT a weapon (the _axe match must not catch it)', () => {
    const n = weakWeaponNote(makeBot({ held: 'wooden_pickaxe' }))
    expect(n).toContain('wooden_pickaxe')
    expect(n).toContain('slow')
  })

  it('points at the inventory weapon when one exists but is not equipped', () => {
    const n = weakWeaponNote(makeBot({ held: 'stick', items: ['oak_planks', 'stone_sword'] }))
    expect(n).toContain("fighting with stick")
    expect(n).toContain('equip your stone_sword')
  })

  it('suggests crafting when no weapon exists anywhere', () => {
    const n = weakWeaponNote(makeBot({ held: 'stick', items: ['oak_planks'] }))
    expect(n).toContain('craft a weapon')
  })

  it('handles empty hands and a missing inventory', () => {
    const n = weakWeaponNote({ heldItem: null })
    expect(n).toContain('bare hands')
    expect(n).toContain('craft a weapon')
  })
})

// 261011 quality pass 2: critical health and the weapon staying in hand.
function fightBot({ health = 20, held = 'stone_sword', items = ['stone_sword', 'bread'] } = {}) {
  const zombie = { id: 7, name: 'zombie', type: 'hostile', position: new Vec3(1, 64, 0), height: 1.95 }
  const bot = {
    health,
    entity: { position: new Vec3(0, 64, 0) },
    entities: { 7: zombie },
    heldItem: held ? { name: held } : null,
    inventory: { items: () => items.map((name) => ({ name })) },
    lookAt: vi.fn(),
    swingArm: vi.fn(),
    attack: vi.fn(),
    equip: vi.fn(async (item) => { bot.heldItem = { name: item.name } }),
  }
  return bot
}

describe('attackEntity at critical health (261011, pass 74 rework 261204)', () => {
  // The paired combat_night eval: refused at 1-2 hp with the zombie on her,
  // she died with bread in her bag, over and over. Cornered, she fights.
  it('fights a mob that is on her at critical health instead of refusing', async () => {
    const bot = fightBot({ health: CRITICAL_HP - 2 })
    const r = await attackEntityAction({ entity_id: 7, times: 3 }, bot, {})
    expect(bot.attack).toHaveBeenCalledTimes(3)
    expect(r).not.toMatch(/^did not attack/)
    expect(r).toMatch(/You fought at low health because the zombie was right on you/)
    expect(r).not.toMatch(/\.\./)
  })

  it('keeps swinging when the fight brings her to critical health with the mob in reach', async () => {
    const bot = fightBot()
    bot.attack.mockImplementation(() => { bot.health = 5 })
    const r = await attackEntityAction({ entity_id: 7, times: 3 }, bot, {})
    expect(bot.attack).toHaveBeenCalledTimes(3)
    expect(r).not.toMatch(/then stopped/)
  })

  it('puts the weapon back before the next swing when the hand changed mid-fight', async () => {
    const bot = fightBot()
    bot.attack.mockImplementationOnce(() => { bot.heldItem = { name: 'bread' } })
    await attackEntityAction({ entity_id: 7, times: 2 }, bot, {})
    expect(bot.attack).toHaveBeenCalledTimes(2)
    expect(bot.equip).toHaveBeenCalledTimes(1)
    expect(bot.equip.mock.calls[0][0].name).toBe('stone_sword')
  })
})

// 261011 quality pass 2: a mob leaving the entity table is not a kill.
describe('attackEntity reports death only on the death event (261011)', () => {
  function withEvents(bot) {
    const handlers = {}
    bot.on = vi.fn((ev, fn) => { (handlers[ev] ??= []).push(fn) })
    bot.removeListener = vi.fn((ev, fn) => { handlers[ev] = (handlers[ev] ?? []).filter((h) => h !== fn) })
    bot.emit = (ev, arg) => (handlers[ev] ?? []).forEach((h) => h(arg))
    bot.handlers = handlers
    return bot
  }

  it('says killed when the server reported the death', async () => {
    const bot = withEvents(fightBot())
    bot.attack.mockImplementation(() => { bot.emit('entityDead', { id: 7 }); delete bot.entities[7] })
    const r = await attackEntityAction({ entity_id: 7, times: 3 }, bot, {})
    expect(r).toBe('killed zombie (1 hits). Nothing hurt you in this fight: you are at 20/20 health.')
    expect(bot.handlers.entityDead).toHaveLength(0) // listener removed
  })

  it('says lost sight, not killed, when the mob just left the entity table', async () => {
    const bot = withEvents(fightBot())
    bot.attack.mockImplementation(() => { delete bot.entities[7] })
    const r = await attackEntityAction({ entity_id: 7, times: 3 }, bot, {})
    expect(r).toMatch(/^1 hits on zombie, then lost sight of zombie: .*NOT confirmed dead/)
    expect(r).not.toMatch(/killed/)
  })

  it('stops swinging once the death event arrives, while the corpse is still listed', async () => {
    const bot = withEvents(fightBot())
    bot.attack.mockImplementation(() => { bot.emit('entityDead', { id: 7 }) }) // entity stays in the table
    const r = await attackEntityAction({ entity_id: 7, times: 3 }, bot, {})
    expect(bot.attack).toHaveBeenCalledTimes(1)
    expect(r).toBe('killed zombie (1 hits). Nothing hurt you in this fight: you are at 20/20 health.')
  })

  it('counts a kill on the last swing', async () => {
    const bot = withEvents(fightBot())
    bot.attack.mockImplementation(() => { setTimeout(() => { bot.emit('entityDead', { id: 7 }) }, 50) })
    const r = await attackEntityAction({ entity_id: 7, times: 1 }, bot, {})
    expect(r).toBe('killed zombie (1 hits). Nothing hurt you in this fight: you are at 20/20 health.')
  })

  it('names the mob when none is in range', async () => {
    const bot = withEvents(fightBot())
    bot.entities = {}
    bot.nearestEntity = () => null
    expect(await attackEntityAction({ entity: 'zombie' }, bot, {})).toBe('no zombie within 64 blocks to attack. That is as far out as you can sense mobs from here, so any zombie the player can see is farther away than that. Tell them how far you looked, and offer to go look for one or to follow them to it')
  })

  it('goneResult wording', () => {
    expect(goneResult('skeleton', 0, true)).toBe('skeleton died before you hit it')
    expect(goneResult('skeleton', 0, false)).toMatch(/^lost sight of skeleton/)
  })
})

// 261012: the chase re-installs its goal when another behavior replaced or
// cleared it (combat.js's defend exit called pathfinder.stop(), and the chase,
// which set its goal only once, stood still until its timeout).
describe('attackEntity pursuit keeps its goal (261012)', () => {
  it('re-installs the follow goal after something else cleared it', async () => {
    const bot = fightBot()
    bot.entities[7].position = new Vec3(10, 64, 0)
    const set = []
    bot.pathfinder = {
      goal: null,
      setGoal: vi.fn((g) => { bot.pathfinder.goal = g; if (g) set.push(g) }),
      setMovements: vi.fn(),
      stop: vi.fn(),
    }
    bot.setControlState = vi.fn()
    // First goal: wiped a moment later, as pathfinder.stop() would. Second
    // goal: the mob is then "reached".
    const p = attackEntityAction({ entity_id: 7, times: 1, timeout_ms: 3000 }, bot, {})
    await new Promise((r) => setTimeout(r, 150))
    expect(set).toHaveLength(1)
    bot.pathfinder.goal = null
    await new Promise((r) => setTimeout(r, 250))
    expect(set.length).toBeGreaterThanOrEqual(2)
    bot.entities[7].position = new Vec3(1, 64, 0)
    expect(await p).toMatch(/attacked zombie 1×|killed|zombie/)
  })
})

// 261019 (pass 18): a repeat attackEntity on the mob the running attack is
// fighting extends that attack instead of restarting it.
describe('continueAttack (261019)', () => {
  const running = { name: 'attackEntity', input: { entity: 'zombie', times: 2 } }
  const again = (input) => ({ name: 'attackEntity', input })
  // A name lookup like the live bot's: nearest matching entity.
  const withLookup = (bot) => {
    bot.nearestEntity = (match) => Object.values(bot.entities)
      .filter((e) => match(e))
      .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0] ?? null
    return bot
  }

  it('is null when no attack is running', () => {
    const bot = withLookup(fightBot())
    expect(continueAttack(bot, running, again({ entity: 'zombie' }))).toBeNull()
  })

  it('extends the swing budget of the running fight and says so', async () => {
    const bot = withLookup(fightBot())
    let reply
    // The repeat call lands between swings, as a model turn would.
    bot.attack.mockImplementationOnce(() => setTimeout(() => {
      reply = continueAttack(bot, running, again({ entity: 'zombie', times: 3 }))
    }, 50))
    const r = await attackEntityAction({ entity_id: 7, times: 2 }, bot, {})
    expect(reply).toMatch(/^your attackEntity is already on that zombie \(1 swing so far\), so it keeps going with up to 3 more/)
    // 1 swing before the repeat call + 3 more, not the original 2.
    expect(bot.attack).toHaveBeenCalledTimes(4)
    expect(r).toMatch(/attacked zombie 4×/)
    // Closed once the action returns.
    expect(continueAttack(bot, running, again({ entity: 'zombie' }))).toBeNull()
  })

  it('never shrinks the budget', async () => {
    const bot = withLookup(fightBot())
    bot.attack.mockImplementationOnce(() => setTimeout(() => {
      continueAttack(bot, running, again({ entity: 'zombie', times: 1 }))
    }, 50))
    await attackEntityAction({ entity_id: 7, times: 3 }, bot, {})
    expect(bot.attack).toHaveBeenCalledTimes(3)
  })

  it('does not take over a call on another mob, another id, or another action', async () => {
    const bot = withLookup(fightBot())
    const seen = []
    bot.attack.mockImplementationOnce(() => setTimeout(() => {
      seen.push(continueAttack(bot, running, again({ entity: 'skeleton' })))
      seen.push(continueAttack(bot, running, again({ entity_id: 99 })))
      seen.push(continueAttack(bot, running, again({})))
      seen.push(continueAttack(bot, { name: 'gather' }, again({ entity: 'zombie' })))
      seen.push(continueAttack(bot, running, { name: 'goTo', input: {} }))
      seen.push(continueAttack(bot, running, again({ entity_id: 7 })))
    }, 50))
    await attackEntityAction({ entity_id: 7, times: 2 }, bot, {})
    expect(seen.slice(0, 5)).toEqual([null, null, null, null, null])
    expect(seen[5]).toMatch(/already on that zombie/)
  })

  it('does not take over once the mob is dead', async () => {
    const bot = withLookup(fightBot())
    const handlers = {}
    bot.on = (ev, fn) => { (handlers[ev] ??= []).push(fn) }
    bot.removeListener = (ev, fn) => { handlers[ev] = (handlers[ev] ?? []).filter((h) => h !== fn) }
    let after
    bot.attack.mockImplementationOnce(() => {
      for (const h of handlers.entityDead ?? []) h({ id: 7 })
      after = continueAttack(bot, running, again({ entity: 'zombie' }))
    })
    await attackEntityAction({ entity_id: 7, times: 3 }, bot, {})
    expect(after).toBeNull()
  })

  it('repeat calls never carry one attack past three timeout windows', async () => {
    const bot = withLookup(fightBot())
    const replies = []
    // Every swing is followed by a repeat call asking for 10 more.
    bot.attack.mockImplementation(() => {
      replies.push(continueAttack(bot, running, again({ entity: 'zombie', times: 10 })))
    })
    const t0 = Date.now()
    const r = await attackEntityAction({ entity_id: 7, times: 2, timeout_ms: 700 }, bot, {})
    const ms = Date.now() - t0
    // Hard cap 3 x 700 ms; the last swing check lands one swing delay after it at most.
    expect(ms).toBeLessThan(3 * 700 + 700)
    expect(r).toMatch(/^timeout after \d+\/\d+ hits on zombie/)
    expect(bot.attack.mock.calls.length).toBeLessThanOrEqual(4)
    // Near the cap the repeat call is not folded in (it starts a fresh attack).
    expect(replies.at(-1)).toBeNull()
  }, 10_000)

  it('does not take over an attack that is being aborted', async () => {
    const bot = withLookup(fightBot())
    const ac = new AbortController()
    let after
    bot.attack.mockImplementationOnce(() => {
      ac.abort()
      after = continueAttack(bot, running, again({ entity: 'zombie' }))
    })
    const r = await attackEntityAction({ entity_id: 7, times: 3 }, bot, { signal: ac.signal })
    expect(after).toBeNull()
    expect(r).toMatch(/^aborted after 1\/\d+ hits on zombie/)
  })

  it('a name that now points at another mob (the one on the player) still switches', async () => {
    const bot = withLookup(fightBot())
    bot.entities[9] = { id: 9, name: 'zombie', type: 'hostile', position: new Vec3(10, 64, 0), height: 1.95 }
    bot._seiOwnerNames = ['alex']
    bot.players = { Alex: { entity: { username: 'Alex', position: new Vec3(11, 64, 0) } } }
    const seen = []
    bot.attack.mockImplementationOnce(() => setTimeout(() => {
      seen.push(continueAttack(bot, running, again({ entity: 'zombie' })))
      seen.push(continueAttack(bot, running, again({ entity_id: 7 })))
    }, 50))
    await attackEntityAction({ entity_id: 7, times: 2 }, bot, {})
    expect(seen[0]).toBeNull()
    expect(seen[1]).toMatch(/already on that zombie/)
  })
})

// 261022 (pass 24): a finished mob fight says what it cost her, so "got hit a
// little" at 20/20 health has the result itself against it.
describe('attackEntity says what the fight cost her (261022)', () => {
  function withEvents(bot) {
    const handlers = {}
    bot.on = vi.fn((ev, fn) => { (handlers[ev] ??= []).push(fn) })
    bot.removeListener = vi.fn((ev, fn) => { handlers[ev] = (handlers[ev] ?? []).filter((h) => h !== fn) })
    bot.emit = (ev, arg) => (handlers[ev] ?? []).forEach((h) => h(arg))
    bot.handlers = handlers
    return bot
  }

  it('fightHealthNote wording', () => {
    expect(fightHealthNote(0, 20)).toBe('Nothing hurt you in this fight: you are at 20/20 health.')
    expect(fightHealthNote(3, 17)).toBe('You took 3 damage in this fight and are at 17/20 health.')
    expect(fightHealthNote(1.5, 18.5)).toBe('You took 1.5 damage in this fight and are at 18.5/20 health.')
    expect(fightHealthNote(0, undefined)).toBe('')
    expect(fightHealthNote(0, 20, 20)).toBe('Nothing hurt you in this fight: you are at 20/20 health.')
    expect(fightHealthNote(0, 16, 16)).toBe('Nothing hurt you in this fight. You were already at 16/20 health when it started, and you are at 16/20 now.')
    expect(fightHealthNote(2, 14, 16)).toBe('You took 2 damage in this fight and are at 14/20 health.')
  })

  it('says she was already hurt when the fight began, instead of only "nothing hurt you" at 16/20', async () => {
    // The usual order: a zombie hits her (sei:attacked), then she calls attackEntity.
    const bot = withEvents(fightBot({ health: 16 }))
    bot.attack.mockImplementation(() => { bot.emit('entityDead', { id: 7 }); delete bot.entities[7] })
    const r = await attackEntityAction({ entity_id: 7, times: 3 }, bot, {})
    expect(r).toBe('killed zombie (1 hits). Nothing hurt you in this fight. You were already at 16/20 health when it started, and you are at 16/20 now.')
  })

  it('leaves the note off when she died during the action (the respawn is back at 20)', async () => {
    const bot = withEvents(fightBot({ health: 10 }))
    let n = 0
    bot.attack.mockImplementation(() => {
      n++
      if (n === 1) { bot.health = 0; bot.emit('health'); bot.health = 20; bot.emit('health'); bot.emit('entityDead', { id: 7 }); delete bot.entities[7] }
    })
    const r = await attackEntityAction({ entity_id: 7, times: 3 }, bot, {})
    expect(r).toBe('killed zombie (1 hits)')
    expect(r).not.toMatch(/in this fight/)
  })

  it('counts a hit even when she regenerated back to full before the end', async () => {
    const bot = withEvents(fightBot())
    let n = 0
    bot.attack.mockImplementation(() => {
      n++
      if (n === 1) { bot.health = 16; bot.emit('health') }
      if (n === 2) { bot.health = 20; bot.emit('health'); bot.emit('entityDead', { id: 7 }) }
    })
    const r = await attackEntityAction({ entity_id: 7, times: 3 }, bot, {})
    expect(r).toBe('killed zombie (2 hits). You took 4 damage in this fight and are at 20/20 health.')
    expect(bot.handlers.health).toHaveLength(0) // listener removed
  })

  it('says what a fight that went on at critical health cost her', async () => {
    const bot = withEvents(fightBot())
    bot.attack.mockImplementation(() => { bot.health = 5; bot.emit('health') })
    const r = await attackEntityAction({ entity_id: 7, times: 3 }, bot, {})
    expect(r).toMatch(/You took 15 damage in this fight and are at 5\/20 health/)
  })

  it('leaves the note off a spar with a player', async () => {
    const bot = withEvents(fightBot())
    bot._seiPvp = true
    bot.entities[7] = { id: 7, type: 'player', username: 'Alex', position: new Vec3(1, 64, 0), height: 1.8 }
    const r = await attackEntityAction({ entity_id: 7, times: 1 }, bot, {})
    expect(r).not.toMatch(/in this fight/)
  })
})

// 261106 (quality pass 44): what a turn sees while attackEntity runs. In the
// combat_night eval the mob the attack was on stood in the river (hidden by
// the sight filter), and she told the player "zombies are down" and called
// goTo, which ended the fight.
describe('the running attack, as the turn sees it (261106)', () => {
  const running = { name: 'attackEntity', input: { entity: 'zombie', times: 8 } }
  const again = (input) => ({ name: 'attackEntity', input })
  // Two zombies: 7 in reach of her, 9 by the player. She and Alex stand close.
  const twoZombies = () => {
    const bot = fightBot()
    bot.entities[9] = { id: 9, name: 'zombie', type: 'hostile', position: new Vec3(3.5, 64, 1), height: 1.95 }
    bot._seiOwnerNames = ['alex']
    bot.players = { Alex: { entity: { username: 'Alex', position: new Vec3(3, 64, 0) } } }
    bot.nearestEntity = (match) => Object.values(bot.entities)
      .filter((e) => match(e))
      .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0] ?? null
    return bot
  }
  // Run the attack and call `probe` between the first two swings.
  async function midFight(bot, probe, times = 2) {
    let out
    bot.attack.mockImplementationOnce(() => setTimeout(() => { out = probe() }, 50))
    await attackEntityAction({ entity_id: 7, times }, bot, {})
    return out
  }

  it('is null with no attack running', () => {
    expect(attackRunState(fightBot())).toBeNull()
    expect(attackInFlightSuffix(null, fightBot(), 'Alex')).toBe('')
  })

  it('says where the fight goes on to next', async () => {
    const bot = twoZombies()
    const out = await midFight(bot, () => {
      const st = attackRunState(bot)
      return { st, text: attackInFlightSuffix(st, bot, 'Alex') }
    })
    expect(out.st.targetId).toBe(7)
    expect(out.st.next?.id).toBe(9)
    expect(out.text).toBe(', after this kill it goes on by itself to the zombie 1 block from Alex.')
    // Over once the action returns.
    expect(attackRunState(bot)).toBeNull()
  })

  it('counts the kills so far and drops the next-target sentence when there is none', async () => {
    const bot = fightBot()
    const out = await midFight(bot, () => {
      bot._seiAttackRun.ctx.tagged.add(5)
      bot._seiAttackRun.ctx.deadIds.add(5)
      return attackInFlightSuffix(attackRunState(bot), bot, 'Alex')
    })
    expect(out).toBe(', 1 killed so far.')
  })

  it('a repeat call by name for another mob of the same kind keeps the fight in reach going', async () => {
    const bot = twoZombies()
    const reply = await midFight(bot, () => continueAttack(bot, running, again({ entity: 'zombie', times: 1 })))
    expect(reply).toMatch(/^your attackEntity is already swinging at a zombie next to you \(1 swing so far\), so it keeps going with up to 1 more instead of switching, and after this kill it goes on by itself to the next one near Alex\./)
    expect(reply).toMatch(/call attackEntity with its # handle/)
  })

  it('a # handle, an id or another kind still switches', async () => {
    const bot = twoZombies()
    const seen = await midFight(bot, () => [
      continueAttack(bot, running, again({ entity_id: 9 })),
      continueAttack(bot, running, again({ entity: 'skeleton' })),
    ])
    expect(seen).toEqual([null, null])
  })

  it('the defend turn on the mob the attack is on reads as handled, and says it goes on to the next', async () => {
    const bot = twoZombies()
    const data = { attackerKind: 'defend', attacker: bot.entities[7], attackerLabel: 'zombie', ownerLabel: 'Alex', distance: 1, engaged: true, othersOnOwner: 1, ownerHp: 17 }
    const out = await midFight(bot, () => withAttackRunState(bot, 'sei:attacked', data))
    expect(out.actionOnIt).toBe(true)
    expect(out.runGoesOn).toBe(true)
    const text = DEFEND_ADDENDUM('zombie', out)
    expect(text).toMatch(/the mob your attackEntity is already going after/)
    expect(text).toMatch(/After this kill it goes on by itself to the next one near them\.$/)
    expect(text).not.toMatch(/nothing is swinging at/)
    // Another mob, a threat, or no attack: unchanged.
    const other = { ...data, attacker: bot.entities[9] }
    expect(withAttackRunState(bot, 'sei:attacked', other)).toBe(other)
    expect(withAttackRunState(bot, 'sei:attacked', data)).toBe(data)
  })
})

// 261126 (pass 64c): a fight she starts by the player stays near them. A mob
// that backs off is followed out to its guard zone, then she goes back to
// the player and waits there for it.
describe('attackEntity keeps a fight near the player (261126)', () => {
  // Every 100ms she walks one block toward the entity her pathfinder goal
  // follows (the mob on a chase, Alex on a hold), as the pathfinder would.
  // mob: 'still' | 'flee' (backs off 1 block per tick while she is within 6)
  // | 'approach' (walks to Alex 1 block per tick).
  function guardBot({ meAt = new Vec3(0, 64, 0), alexAt = new Vec3(-1, 64, 0), mobAt = new Vec3(8, 64, 0), name = 'skeleton', mob: moves = 'still' } = {}) {
    const mob = { id: 7, name, type: 'hostile', position: mobAt, height: 1.95 }
    const alex = { id: 2, username: 'Alex', type: 'player', position: alexAt }
    const bot = {
      health: 20,
      entity: { position: meAt },
      entities: { 7: mob, 2: alex },
      players: { Alex: { username: 'Alex', entity: alex } },
      _seiOwnerNames: ['alex'],
      heldItem: { name: 'stone_sword' },
      inventory: { items: () => [{ name: 'stone_sword' }] },
      lookAt: vi.fn(), swingArm: vi.fn(), attack: vi.fn(),
      equip: vi.fn(),
      setControlState: vi.fn(),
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
    const towards = (from, to, range) => {
      const d = from.distanceTo(to)
      if (d <= range) return from
      const k = Math.min(1, d - range) / d
      return from.offset((to.x - from.x) * k, 0, (to.z - from.z) * k)
    }
    const step = setInterval(() => {
      const g = bot.pathfinder.goal
      if (g?.entity?.position) bot.entity.position = towards(bot.entity.position, g.entity.position, 2)
      if (moves === 'approach') mob.position = towards(mob.position, alex.position, 1)
      if (moves === 'flee' && mob.position.distanceTo(bot.entity.position) < 6) mob.position = mob.position.offset(1, 0, 0)
    }, 100)
    bot.stopSim = () => clearInterval(step)
    return bot
  }
  const toAlex = (bot) => bot.entity.position.distanceTo(bot.entities[2].position)

  it('follows a skeleton that backs off only to its zone, then goes back to the player and says so', async () => {
    const bot = guardBot({ mob: 'flee' })
    try {
      const r = await attackEntityAction({ entity: 'skeleton', times: 4, timeout_ms: 3000 }, bot, {})
      expect(r).toMatch(/^the skeleton stayed out at 1[78] blocks from Alex, so you waited by Alex instead of following it farther\. It is still alive/)
      expect(toAlex(bot)).toBeLessThan(4)
    } finally { bot.stopSim() }
  })

  it('a mob she was sent out to is still reached', async () => {
    const bot = guardBot({ name: 'zombie', mobAt: new Vec3(15, 64, 0) })
    try {
      await attackEntityAction({ entity: 'zombie', times: 1, timeout_ms: 3000 }, bot, {})
      expect(bot.attack).toHaveBeenCalledTimes(1)
    } finally { bot.stopSim() }
  })

  it('calling it again on the same mob keeps its zone', async () => {
    const bot = guardBot({ mob: 'flee' })
    try {
      await attackEntityAction({ entity: 'skeleton', times: 4, timeout_ms: 3000 }, bot, {})
      const r = await attackEntityAction({ target: 'skeleton', times: 4, timeout_ms: 1000 }, bot, {})
      expect(r).toMatch(/^the skeleton stayed out at/)
      expect(toAlex(bot)).toBeLessThan(4)
    } finally { bot.stopSim() }
  })

  it('fights it by the player when it comes back in', async () => {
    const bot = guardBot({ name: 'zombie', mobAt: new Vec3(16, 64, 0), mob: 'approach' })
    bot._seiGuardZones = new Map([[7, { zone: 12, at: Date.now() }]])
    try {
      const r = await attackEntityAction({ entity: 'zombie', times: 1, timeout_ms: 4000 }, bot, {})
      expect(bot.attack).toHaveBeenCalledTimes(1)
      expect(r).toMatch(/^attacked zombie 1×/)
      expect(toAlex(bot)).toBeLessThan(9)
    } finally { bot.stopSim() }
  })

  it('an entity_id call is not guarded', async () => {
    const bot = guardBot({ mob: 'flee' })
    try {
      await attackEntityAction({ entity_id: 7, times: 1, timeout_ms: 2500 }, bot, {})
      expect(toAlex(bot)).toBeGreaterThan(18)
    } finally { bot.stopSim() }
  })

  it('not guarded when she is already away from the player as the fight starts', async () => {
    const bot = guardBot({ alexAt: new Vec3(-14, 64, 0), mob: 'flee' })
    try {
      await attackEntityAction({ entity: 'skeleton', times: 1, timeout_ms: 2500 }, bot, {})
      expect(toAlex(bot)).toBeGreaterThan(30)
    } finally { bot.stopSim() }
  })

  it('the snapshot says she is back by the player while she waits', async () => {
    const bot = guardBot({ name: 'zombie', mobAt: new Vec3(16, 64, 0) })
    bot._seiGuardZones = new Map([[7, { zone: 12, at: Date.now() }]])
    try {
      let text = null
      setTimeout(() => { text = attackInFlightSuffix(attackRunState(bot), bot, 'Alex') }, 400)
      await attackEntityAction({ entity: 'zombie', times: 4, timeout_ms: 800 }, bot, {})
      expect(text).toBe(', back by Alex, waiting for the zombie to come within 12 blocks of them again, then it fights it there.')
    } finally { bot.stopSim() }
  })
  // 261204 (quality pass 74): combat_night 12-04, she chased a drowned she
  // never reached while a zombie killed the player beside her.
  it('leaves a mob she is chasing for one that reaches the player', async () => {
    const bot = guardBot({ name: 'drowned', mob: 'flee' })
    const zombie = { id: 9, name: 'zombie', type: 'hostile', position: new Vec3(-2, 64, 1), height: 1.95 }
    setTimeout(() => { bot.entities[9] = zombie }, 300)
    try {
      const r = await attackEntityAction({ entity: 'drowned', times: 2, timeout_ms: 3000 }, bot, {})
      expect(r).toMatch(/^left the drowned for the zombie on Alex: /)
      expect(bot.attack.mock.calls.some(([e]) => e === zombie)).toBe(true)
      expect(toAlex(bot)).toBeLessThan(5)
    } finally { bot.stopSim() }
  })

  it('a far zombie is met by the player, not 20 blocks out', async () => {
    const bot = guardBot({ name: 'zombie', mobAt: new Vec3(20, 64, 0) })
    try {
      await attackEntityAction({ entity: 'zombie', times: 1, timeout_ms: 1500 }, bot, {})
      expect(bot.attack).not.toHaveBeenCalled()
      expect(toAlex(bot)).toBeLessThan(4)
    } finally { bot.stopSim() }
  })
})

describe('weaponOnGround (261204, pass 74)', () => {
  const drop = (id, name, pos) => ({ id, name: 'item', position: pos, getDroppedItem: () => ({ name, count: 1 }) })
  const bot = (entities) => ({ entity: { position: new Vec3(0, 64, 0) }, entities })
  it('finds a sword lying close by and skips one a mob stands on or one too far', () => {
    expect(weaponOnGround(bot({ 1: drop(1, 'stone_sword', new Vec3(7, 64, 0)) }))?.name).toBe('stone_sword')
    expect(weaponOnGround(bot({ 1: drop(1, 'stone_sword', new Vec3(12, 64, 0)) }))).toBeNull()
    expect(weaponOnGround(bot({ 1: drop(1, 'bread', new Vec3(2, 64, 0)) }))).toBeNull()
    expect(weaponOnGround(bot({
      1: drop(1, 'iron_sword', new Vec3(5, 64, 0)),
      2: { id: 2, name: 'zombie', type: 'hostile', position: new Vec3(6, 64, 0) },
    }))).toBeNull()
  })
})

// 261204 (quality pass 74 rework): at critical health she fights what is on
// her or on the player, does not go after one farther off, and is sent to the
// player's side, never away from them.
describe('attackEntity at critical health with the player near (261204)', () => {
  function lowBot({ health = 4, meAt = new Vec3(0, 64, 0), alexAt = new Vec3(-1, 64, 0), mobAt = new Vec3(10, 64, 0), food = 20, items = ['stone_sword', 'bread'], moves = 'still', alexHeld = null } = {}) {
    const mob = { id: 7, name: 'zombie', type: 'hostile', position: mobAt, height: 1.95 }
    const alex = { id: 2, username: 'Alex', type: 'player', position: alexAt, heldItem: alexHeld ? { name: alexHeld } : null }
    const bot = {
      health, food,
      entity: { position: meAt },
      entities: { 7: mob, 2: alex },
      players: { Alex: { username: 'Alex', entity: alex } },
      _seiOwnerNames: ['alex'],
      heldItem: { name: 'stone_sword' },
      inventory: { items: () => items.map((name) => ({ name })) },
      lookAt: vi.fn(), swingArm: vi.fn(), attack: vi.fn(),
      equip: vi.fn(),
      setControlState: vi.fn(),
      pathfinder: { goal: null, setGoal: vi.fn((g) => { bot.pathfinder.goal = g }), setMovements: vi.fn(), stop: vi.fn() },
    }
    const step = setInterval(() => {
      const g = bot.pathfinder.goal
      if (g?.entity?.position) {
        const to = g.entity.position, from = bot.entity.position
        const d = from.distanceTo(to)
        if (d > 2) { const k = Math.min(1, d - 2) / d; bot.entity.position = from.offset((to.x - from.x) * k, 0, (to.z - from.z) * k) }
      }
      if (moves === 'flee' && mob.position.distanceTo(bot.entity.position) < 8) mob.position = mob.position.offset(1, 0, 0)
    }, 100)
    bot.stopSim = () => clearInterval(step)
    return bot
  }

  it('does not go after a mob away from them both, and sends her to the player', async () => {
    const bot = lowBot({ meAt: new Vec3(6, 64, 0), alexAt: new Vec3(0, 64, 0), mobAt: new Vec3(16, 64, 0) })
    try {
      const r = await attackEntityAction({ entity_id: 7, times: 3 }, bot, {})
      expect(bot.attack).not.toHaveBeenCalled()
      expect(r).toMatch(/^did not attack zombie: you are at 4 health/)
      expect(r).toContain('10 blocks from you and not on Alex')
      expect(r).toContain(`Go to Alex's side (goTo with player "Alex")`)
      expect(r).not.toMatch(/away from/)
      expect(r).not.toMatch(/\u2014/)
    } finally { bot.stopSim() }
  })

  it('beside the player, it says to stay there', async () => {
    const bot = lowBot({ mobAt: new Vec3(12, 64, 0) })
    try {
      const r = await attackEntityAction({ entity_id: 7, times: 3 }, bot, {})
      expect(r).toContain("Stay at Alex's side and fight what comes to you there")
    } finally { bot.stopSim() }
  })

  it('fights a mob on the player even when it is not on her', async () => {
    const bot = lowBot({ meAt: new Vec3(8, 64, 0), alexAt: new Vec3(0, 64, 0), mobAt: new Vec3(-1, 64, 0) })
    try {
      const r = await attackEntityAction({ entity_id: 7, times: 1, timeout_ms: 3000 }, bot, {})
      expect(bot.attack).toHaveBeenCalled()
      expect(r).toMatch(/because the zombie was on Alex/)
    } finally { bot.stopSim() }
  })

  it('stops chasing at critical health a mob that moved off and is not on the player', async () => {
    const bot = lowBot({ health: 12, mobAt: new Vec3(2, 64, 0), moves: 'flee' })
    bot.attack.mockImplementation(() => { bot.health = 5 })
    try {
      const r = await attackEntityAction({ entity_id: 7, times: 4, timeout_ms: 4000 }, bot, {})
      expect(r).toMatch(/^1\/4 hits on zombie, then stopped: you are down to 5 health and it moved off/)
      expect(r).toContain("Stay at Alex's side")
    } finally { bot.stopSim() }
  })

  it('after a death took her weapon, does not punch a mob away from them both, but hits one on the player', async () => {
    const far = lowBot({ health: 20, meAt: new Vec3(6, 64, 0), alexAt: new Vec3(0, 64, 0), mobAt: new Vec3(20, 64, 0), items: ['bread'] })
    far.heldItem = null
    far._seiLostWeapon = { at: Date.now(), weapon: 'stone_sword' }
    const near = lowBot({ health: 20, meAt: new Vec3(6, 64, 0), alexAt: new Vec3(0, 64, 0), mobAt: new Vec3(-1, 64, 0), items: ['bread'] })
    near.heldItem = null
    near._seiLostWeapon = { at: Date.now(), weapon: 'stone_sword' }
    try {
      const r = await attackEntityAction({ entity_id: 7, times: 1 }, far, {})
      expect(far.attack).not.toHaveBeenCalled()
      expect(r).toMatch(/^did not attack zombie: you have no weapon since you died/)
      expect(r).toContain("otherwise stay at Alex's side.")
      await attackEntityAction({ entity_id: 7, times: 1, timeout_ms: 3000 }, near, {})
      expect(near.attack).toHaveBeenCalled()
    } finally { far.stopSim(); near.stopSim() }
  })

  it('tells her what eating can do from her real food bar', async () => {
    const full = lowBot({ meAt: new Vec3(6, 64, 0), alexAt: new Vec3(0, 64, 0), mobAt: new Vec3(16, 64, 0), food: 20 })
    const hungry = lowBot({ meAt: new Vec3(6, 64, 0), alexAt: new Vec3(0, 64, 0), mobAt: new Vec3(16, 64, 0), food: 14 })
    const empty = lowBot({ meAt: new Vec3(6, 64, 0), alexAt: new Vec3(0, 64, 0), mobAt: new Vec3(16, 64, 0), food: 12, items: ['stone_sword'] })
    try {
      const a = await attackEntityAction({ entity_id: 7 }, full, {})
      expect(a).toContain('Your food bar is full, so eating does nothing right now')
      const b = await attackEntityAction({ entity_id: 7 }, hungry, {})
      expect(b).toContain('Your food bar is at 14/20 and you carry bread')
      const c = await attackEntityAction({ entity_id: 7 }, empty, {})
      expect(c).toContain('You have no food and your food bar is at 12/20')
    } finally { full.stopSim(); hungry.stopSim(); empty.stopSim() }
  })
})

describe('lowHpMustFight and lowHpFacts (261204)', () => {
  const owner = { id: 2, username: 'Alex', type: 'player', position: new Vec3(0, 64, 0), heldItem: null }
  const bot = (meAt) => ({ entity: { position: meAt }, players: { Alex: { entity: owner } }, _seiOwnerNames: ['alex'], inventory: { items: () => [{ name: 'iron_sword' }, { name: 'bread' }, { name: 'rotten_flesh' }] }, food: 17 })
  it('is cornered by a mob within reach of her or on the player, not by one away from both', () => {
    expect(lowHpMustFight(bot(new Vec3(10, 64, 0)), { position: new Vec3(13, 64, 0) })).toBe('on you')
    expect(lowHpMustFight(bot(new Vec3(10, 64, 0)), { position: new Vec3(1, 64, 0) })).toBe('on owner')
    expect(lowHpMustFight(bot(new Vec3(10, 64, 0)), { position: new Vec3(20, 64, 0) })).toBeNull()
  })
  it('reads who holds a weapon and what food she has', () => {
    expect(lowHpFacts(bot(new Vec3(3, 64, 0)))).toEqual({ weapon: 'iron_sword', ownerName: 'Alex', ownerHeld: 'nothing', ownerArmed: false, food: 17, foodItem: 'bread' })
  })
})
