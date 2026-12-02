// 261202 (field report f385bd4a, MC 26.2): the player said "kill the
// skeletons", she said there were none, and the player could see them. The
// name lookup only went 16 blocks out (and a hint 48), the snapshot's "+N
// more" past the entity cap gave no names, and a result that found nothing
// gave no range. Pins:
//  - a name lookup reaches a mob she can see out to NAMED_ENTITY_TRACK_RANGE
//  - one fully out of her sight (cave, behind a hill) is reported, not chased
//  - partial sight (only the legs or the head in view) counts as seen
//  - plurals and spaced names resolve to the entity id
//  - the not-found result says how far she looked
//  - a mob of that name that just died near her still blocks the far pick
//  - the snapshot's "+N more" names what it left out

import { describe, it, expect, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { Vec3 } from 'vec3'
import {
  resolveEntity, normalizeEntityName, nearestNamedEntityBeyondBound, setHandles,
  NAMED_ENTITY_TRACK_RANGE,
} from './targeting.js'
import { trackEntityDeaths, nearbyEntities } from './entities.js'
import { noTargetResult } from '../behaviors/attack.js'
import { moreEntitiesLine } from './snapshot.js'

const AIR = { name: 'air', shapes: [] }
const STONE = { name: 'stone', shapes: [[0, 0, 0, 1, 1, 1]] }

/**
 * A flat world: open air above y=64, with optional stone walls given as
 * `(x, y) => boolean`. Mobs stand on the x axis at y=64.
 */
function makeBot(mobs = [], { wall = () => false, registry = null } = {}) {
  const bot = new EventEmitter()
  bot.entity = { id: 1, name: 'player', position: new Vec3(0.5, 64, 0.5), height: 1.8 }
  bot.entities = { 1: bot.entity }
  for (const m of mobs) {
    bot.entities[m.id] = { type: 'hostile', height: 1.99, ...m, position: new Vec3(m.x + 0.5, 64, (m.z ?? 0) + 0.5) }
  }
  bot.blockAt = (p) => (p.y < 64 || wall(p.x, p.y) ? STONE : AIR)
  bot.nearestEntity = (match) => Object.values(bot.entities)
    .filter((e) => e !== bot.entity && match(e))
    .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0] ?? null
  if (registry) bot.registry = { entitiesByName: Object.fromEntries(registry.map((n) => [n, { name: n }])) }
  trackEntityDeaths(bot)
  return bot
}

const REGISTRY = ['zombie', 'skeleton', 'wither_skeleton', 'enderman', 'wolf', 'cow', 'bee', 'player']

afterEach(() => { setHandles([]) })

describe('attackEntity by name past 16 blocks (261202)', () => {
  it('goes for a skeleton she can see 40 blocks out', () => {
    const bot = makeBot([{ id: 2, name: 'skeleton', x: 40 }])
    expect(resolveEntity({ entity: 'skeleton' }, bot)?.id).toBe(2)
    expect(resolveEntity({ target: 'skeleton' }, bot)?.id).toBe(2)
  })

  it('still prefers one within 16 blocks', () => {
    const bot = makeBot([{ id: 2, name: 'skeleton', x: 40 }, { id: 3, name: 'skeleton', x: 10 }])
    expect(resolveEntity({ entity: 'skeleton' }, bot)?.id).toBe(3)
  })

  it('does not go past the tracking range', () => {
    const bot = makeBot([{ id: 2, name: 'skeleton', x: NAMED_ENTITY_TRACK_RANGE + 10 }])
    expect(resolveEntity({ entity: 'skeleton' }, bot)).toBeNull()
  })

  it('does not chase one fully behind a wall, and the result says where it is', () => {
    const bot = makeBot([{ id: 2, name: 'skeleton', x: 30 }], { wall: (x) => x === 20 })
    expect(resolveEntity({ entity: 'skeleton' }, bot)).toBeNull()
    const far = nearestNamedEntityBeyondBound('skeleton', bot)
    expect(far.inSight).toBe(false)
    expect(noTargetResult('skeleton', bot)).toBe('no skeleton in sight within 64 blocks to attack. The nearest skeleton is 30 blocks away at 31,64,1, out of your sight (behind terrain or underground). To go after it, goTo near it first, then attackEntity.')
  })

  it('counts a mob whose head is hidden but whose legs are in view', () => {
    // A one-block wall at head height of the ray to the skeleton's head.
    const bot = makeBot([{ id: 2, name: 'skeleton', x: 30 }], { wall: (x, y) => x === 20 && y === 65 })
    expect(resolveEntity({ entity: 'skeleton' }, bot)?.id).toBe(2)
  })

  it('picks the nearest one in sight over a closer hidden one', () => {
    const bot = makeBot([
      { id: 2, name: 'zombie', x: 25 },
      { id: 3, name: 'zombie', x: -40 },
    ], { wall: (x) => x === 20 })
    expect(resolveEntity({ entity: 'zombie' }, bot)?.id).toBe(3)
  })

  it('reads a plural or spaced name as the entity id', () => {
    const bot = makeBot([{ id: 2, name: 'skeleton', x: 30 }, { id: 3, name: 'wither_skeleton', x: 5 }], { registry: REGISTRY })
    expect(resolveEntity({ entity: 'Skeletons' }, bot)?.id).toBe(2)
    expect(resolveEntity({ entity: 'wither skeleton' }, bot)?.id).toBe(3)
    expect(normalizeEntityName('endermen', bot)).toBe('enderman')
    expect(normalizeEntityName('wolves', bot)).toBe('wolf')
    expect(normalizeEntityName('bees', bot)).toBe('bee')
    expect(normalizeEntityName('minecraft:cow', bot)).toBe('cow')
    // A name that is already an id is left alone.
    expect(normalizeEntityName('skeleton', bot)).toBe('skeleton')
  })

  it('a zombie that just died next to her keeps the far pick off', () => {
    const bot = makeBot([{ id: 2, name: 'zombie', x: 2 }, { id: 3, name: 'zombie', x: 40 }])
    bot.emit('entityDead', bot.entities[2])
    bot.emit('entityGone', bot.entities[2])
    delete bot.entities[2]
    expect(resolveEntity({ entity: 'zombie' }, bot)).toBeNull()
    const r = noTargetResult('zombie', bot)
    expect(r).toMatch(/^no zombie within 16 blocks to attack: the zombie that was near you died \d+s ago/)
    expect(r).toContain('The nearest zombie is 40 blocks away at 41,64,1. To go after it, goTo near it first')
  })

  it('still finds a player by username at any distance', () => {
    const bot = makeBot([{ id: 4, name: 'player', username: 'Alex', type: 'player', x: 90 }])
    expect(resolveEntity({ entity: 'alex' }, bot)?.id).toBe(4)
  })
})

describe('attackEntity not-found result says how far she looked (261202)', () => {
  it('names the range and what to tell the player when none is tracked', () => {
    const bot = makeBot([{ id: 2, name: 'cow', x: 5 }])
    const r = noTargetResult('skeletons', makeBot([], { registry: REGISTRY }))
    expect(r).toBe('no skeleton within 64 blocks to attack. That is as far out as you can sense mobs from here, so any skeleton the player can see is farther away than that. Tell them how far you looked, and offer to go look for one or to follow them to it')
    expect(noTargetResult('skeleton', bot)).toContain('within 64 blocks to attack')
    expect(r).not.toContain('—')
  })

  it('says when the name is not a mob at all', () => {
    const bot = makeBot([], { registry: REGISTRY })
    expect(noTargetResult('скелет', bot)).toBe('no such mob as "скелет" in Minecraft, so nothing was attacked. Name it by its English id, like zombie, skeleton or wither_skeleton')
  })
})

describe('snapshot "+N more" names what the cap left out (261202)', () => {
  it('lists the kinds past the cap, nearest first', () => {
    const mobs = [1, 2, 3, 4, 5, 6].map((x) => ({ id: 10 + x, name: 'cow', type: 'animal', x }))
    mobs.push({ id: 30, name: 'skeleton', x: 30 }, { id: 31, name: 'skeleton', x: 32 }, { id: 32, name: 'cow', x: 34, type: 'animal' })
    const bot = makeBot(mobs)
    const ents = nearbyEntities(bot, { radius: 64, count: 6, requireLineOfSight: true })
    expect(ents.entries.map((x) => x.entity.name)).toEqual(['cow', 'cow', 'cow', 'cow', 'cow', 'cow'])
    expect(ents.more).toBe(3)
    expect(moreEntitiesLine(ents.dropped, ents.more)).toBe('+3 more: 2 skeleton, 1 cow')
  })

  it('caps the kinds it names', () => {
    const dropped = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({ entity: { name } }))
    expect(moreEntitiesLine(dropped, 6)).toBe('+6 more: 1 a, 1 b, 1 c, 1 d, 1 e, others')
    expect(moreEntitiesLine(undefined, 2)).toBe('+2 more')
  })
})
