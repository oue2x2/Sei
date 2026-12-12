// ownerTrail (261212, MC mechanics sweep): keeping up with a followed player
// who left her view. The live behaviour is covered by scripts/mc-sweep
// (nether-portal, end-portal, tp-far, tp-far-cheats, ride-away,
// player-death-far); these pin the decisions.

import { describe, it, expect } from 'vitest'
import { Vec3 } from 'vec3'
import {
  portalAt, classifyLoss, nextStep, treeHasTeleport, lostOwnerText,
  OUT_OF_RANGE_DIST, TP_GRACE_MS, TP_RETRY_MS, SPAWN_WALK_MAX,
} from './ownerTrail.js'

const botWith = (blocks) => ({
  blockAt: (p) => ({ name: blocks[`${p.x},${p.y},${p.z}`] ?? 'air', position: p }),
})

describe('portalAt', () => {
  it('finds the portal at their feet', () => {
    const bot = botWith({ '10,64,5': 'nether_portal' })
    expect(portalAt(bot, new Vec3(10.5, 64, 5.5))).toEqual({ name: 'nether_portal', pos: { x: 10, y: 64, z: 5 } })
  })
  it('finds an end portal under them (they fell in)', () => {
    const bot = botWith({ '3,59,3': 'end_portal' })
    expect(portalAt(bot, new Vec3(3.5, 60, 3.5))?.name).toBe('end_portal')
  })
  it('a side cell counts only when the body overlaps it', () => {
    const bot = botWith({ '11,64,5': 'nether_portal' })
    expect(portalAt(bot, new Vec3(10.8, 64, 5.5))?.name).toBe('nether_portal')
    expect(portalAt(bot, new Vec3(10.5, 64, 5.5))).toBeNull()
  })
  it('no portal, bad input', () => {
    expect(portalAt(botWith({}), new Vec3(0, 64, 0))).toBeNull()
    expect(portalAt(botWith({}), null)).toBeNull()
    expect(portalAt(null, new Vec3(0, 64, 0))).toBeNull()
  })
})

describe('classifyLoss', () => {
  const me = { x: 0, y: 64, z: 0 }
  it('portal wins', () => {
    expect(classifyLoss({ goneAt: { x: 2, y: 64, z: 0 }, selfAt: me, portal: { name: 'nether_portal' }, diedRecently: true })).toBe('portal')
  })
  it('a recent death', () => {
    expect(classifyLoss({ goneAt: { x: 2, y: 64, z: 0 }, selfAt: me, portal: null, diedRecently: true })).toBe('died')
  })
  it('far = out of range, near = vanished (a teleport)', () => {
    expect(classifyLoss({ goneAt: { x: OUT_OF_RANGE_DIST + 1, y: 64, z: 0 }, selfAt: me, portal: null, diedRecently: false })).toBe('out_of_range')
    expect(classifyLoss({ goneAt: { x: 3, y: 64, z: 0 }, selfAt: me, portal: null, diedRecently: false })).toBe('vanished')
  })
})

describe('nextStep', () => {
  const base = { at: 1000, pos: { x: 50, y: 64, z: 0 }, dim: 'overworld', tried: {} }
  const o = (over = {}) => ({ dim: 'overworld', now: 1000, canTeleport: false, spawnDist: 100, ...over })
  it('through the same portal, once', () => {
    expect(nextStep({ ...base, kind: 'portal' }, o())).toBe('portal')
    expect(nextStep({ ...base, kind: 'portal', tried: { portal: 1 } }, o({ now: 1000 + TP_GRACE_MS }))).toBe('no_way')
  })
  it('never back through the portal once she is on the other side', () => {
    expect(nextStep({ ...base, kind: 'portal' }, o({ dim: 'the_nether', now: 1000 + TP_GRACE_MS }))).toBe('no_way')
  })
  it('walks to where they were last seen, then to spawn after a death', () => {
    expect(nextStep({ ...base, kind: 'out_of_range' }, o())).toBe('walk_last_seen')
    expect(nextStep({ ...base, kind: 'died' }, o())).toBe('walk_spawn')
    expect(nextStep({ ...base, kind: 'died' }, o({ spawnDist: null }))).toBe('wait')
  })
  it('a death in the nether never walks to the overworld spawn coordinates', () => {
    const d = { ...base, kind: 'died', dim: 'the_nether' }
    expect(nextStep(d, o({ dim: 'the_nether' }))).toBe('wait')
    expect(nextStep(d, o({ dim: 'the_nether', now: 1000 + TP_GRACE_MS }))).toBe('no_way')
    expect(nextStep(d, o({ dim: 'the_nether', canTeleport: true, now: 1000 + TP_GRACE_MS }))).toBe('teleport')
    expect(nextStep({ ...d, dim: 'minecraft:overworld' }, o({ dim: 'minecraft:overworld' }))).toBe('walk_spawn')
  })
  it('a death far from spawn: no trek, ask instead', () => {
    expect(nextStep({ ...base, kind: 'died' }, o({ spawnDist: SPAWN_WALK_MAX + 1, now: 1000 + TP_GRACE_MS }))).toBe('no_way')
  })
  it('a death with /tp allowed teleports (they may be at a bed) instead of walking', () => {
    expect(nextStep({ ...base, kind: 'died' }, o({ canTeleport: true }))).toBe('wait')
    expect(nextStep({ ...base, kind: 'died' }, o({ canTeleport: true, now: 1000 + TP_GRACE_MS }))).toBe('teleport')
  })
  it('a vanish waits the grace, then teleports when allowed, else no way', () => {
    const v = { ...base, kind: 'vanished' }
    expect(nextStep(v, o({ canTeleport: true }))).toBe('wait')
    expect(nextStep(v, o({ canTeleport: true, now: 1000 + TP_GRACE_MS }))).toBe('teleport')
    expect(nextStep(v, o({ now: 1000 + TP_GRACE_MS }))).toBe('no_way')
  })
  it('teleport retries are spaced', () => {
    const v = { ...base, kind: 'vanished', tried: { teleport: 10_000 } }
    expect(nextStep(v, o({ canTeleport: true, now: 10_000 + 1000 }))).toBe('wait')
    expect(nextStep(v, o({ canTeleport: true, now: 10_000 + TP_RETRY_MS }))).toBe('teleport')
  })
})

describe('treeHasTeleport', () => {
  const tree = (names) => ({
    rootIndex: 0,
    nodes: [{ children: names.map((_, i) => i + 1) }, ...names.map((name) => ({ extraNodeData: { name }, children: [] }))],
  })
  it('op / cheats tree has tp', () => {
    expect(treeHasTeleport(tree(['msg', 'tp', 'me']))).toBe(true)
    expect(treeHasTeleport(tree(['teleport']))).toBe(true)
  })
  it('a plain player tree does not', () => {
    expect(treeHasTeleport(tree(['msg', 'me', 'trigger']))).toBe(false)
    expect(treeHasTeleport(null)).toBe(false)
  })
})

describe('lostOwnerText', () => {
  it('says how they left and what follow does', () => {
    const t = lostOwnerText({ kind: 'portal', sinceSec: 4, pos: { x: 9.6, y: -59, z: 8.5 }, dim: 'overworld', portalName: 'nether_portal', doing: 'portal' })
    expect(t).toContain('out of view for 4s (last seen @10,-59,9 in the overworld)')
    expect(t).toContain('nether portal')
    expect(t).toContain('walking into that portal after them')
  })
  it('no way: tells her to ask', () => {
    expect(lostOwnerText({ kind: 'vanished', sinceSec: 9, pos: null, doing: 'no_way' })).toMatch(/no way to follow.*ask where they are/)
  })
  it('a death with no way: says she cannot tell where they came back', () => {
    const t = lostOwnerText({ kind: 'died', sinceSec: 7, pos: null, doing: 'no_way' })
    expect(t).toMatch(/cannot tell where they came back \(their bed, or a world spawn too far or in another dimension\).*ask where they are/)
  })
  it('null when nothing is lost', () => {
    expect(lostOwnerText(null)).toBeNull()
  })
})
