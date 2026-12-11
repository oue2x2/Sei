// Fabric API registry sync (261203, T615).
//
// The fixture is the real 'fabric:registry/sync' body a Fabric 26.3 server
// sent to the bot, captured live. Mods: Biomes O' Plenty, CreativeCore,
// GeckoLib, Xaero's Minimap, a GeckoLib mob (santa_dweller), plus Falling
// Leaves, which syncs nothing. The encoder below mirrors RegistrySyncPayload.write so the edge
// cases can be built by hand.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { writeVarInt, writeString } from './forgeHandshake.js'
import {
  parseRegistrySyncPayload,
  createSplitMerger,
  assessRegistrySync,
  installModdedBlockFallback,
  installFabricRegistrySync,
  refusalReason,
  fabricSyncEnabled,
  MODDED_BLOCK_NAME,
  SYNC_CHANNEL,
  SYNC_COMPLETE_CHANNEL,
  SPLIT_CHANNEL,
} from './fabricRegistrySync.js'
import { humanizeReason, isModdedHostRejection, fabricKickNamespaces, fabricSyncOutcome } from './connect.js'

const require = createRequire(import.meta.url)
const registryFor = (v) => require('prismarine-registry')(v)
const fixture = () => gunzipSync(readFileSync(new URL('./__fixtures__/fabric-registry-sync-26.3.bin.gz', import.meta.url)))

/**
 * RegistrySyncPayload.write: registries grouped by namespace ("" for
 * minecraft), ids grouped by namespace in first-seen order, each group sorted
 * by raw id and cut into runs of consecutive ids.
 * @param {Record<string, Record<string, number>>} map  registry -> name -> id
 */
function encode(map, { optional = [] } = {}) {
  const parts = []
  const opt = (ns) => (ns === 'minecraft' ? '' : ns)
  const split = (id) => id.split(':')
  const byNs = new Map()
  for (const reg of Object.keys(map)) {
    const [ns] = split(reg)
    if (!byNs.has(ns)) byNs.set(ns, [])
    byNs.get(ns).push(reg)
  }
  parts.push(writeVarInt(byNs.size))
  for (const [ns, regs] of byNs) {
    parts.push(writeString(opt(ns)), writeVarInt(regs.length))
    for (const reg of regs) {
      parts.push(writeString(split(reg)[1]), Buffer.from([optional.includes(reg) ? 1 : 0]))
      const groups = new Map()
      for (const [name, id] of Object.entries(map[reg])) {
        const [ins, path] = split(name)
        if (!groups.has(ins)) groups.set(ins, [])
        groups.get(ins).push([path, id])
      }
      parts.push(writeVarInt(groups.size))
      let last = 0
      for (const [ins, pairs] of groups) {
        pairs.sort((a, b) => a[1] - b[1])
        const bulks = []
        for (const pair of pairs) {
          const cur = bulks[bulks.length - 1]
          if (cur && cur[cur.length - 1][1] + 1 === pair[1]) cur.push(pair)
          else bulks.push([pair])
        }
        parts.push(writeString(opt(ins)), writeVarInt(bulks.length))
        for (const bulk of bulks) {
          parts.push(writeVarInt(bulk[0][1] - last), writeVarInt(bulk.length))
          for (const [path, id] of bulk) { parts.push(writeString(path)); last = id }
        }
      }
    }
  }
  return Buffer.concat(parts)
}

/** The vanilla entries of a minecraft-data list as payload names. */
const vanilla = (list) => Object.fromEntries(list.map((e) => [`minecraft:${e.name}`, e.id]))

describe('parseRegistrySyncPayload', () => {
  it('reads the live 26.3 capture end to end', () => {
    const map = parseRegistrySyncPayload(fixture())
    expect([...map.keys()].sort()).toEqual([
      'minecraft:block', 'minecraft:block_entity_type', 'minecraft:data_component_type',
      'minecraft:entity_type', 'minecraft:fluid', 'minecraft:item', 'minecraft:menu',
      'minecraft:mob_effect', 'minecraft:particle_type', 'minecraft:sound_event',
    ])
    const blocks = map.get('minecraft:block').entries
    expect(blocks.get('minecraft:air')).toBe(0)
    expect(blocks.get('biomesoplenty:white_sand')).toBeGreaterThanOrEqual(1286)
    expect(map.get('minecraft:data_component_type').entries.get('geckolib:stack_animatable_id')).toBe(122)
  })

  it('round-trips ids across bulks and namespace groups', () => {
    const map = {
      'minecraft:item': { 'minecraft:air': 0, 'minecraft:stone': 1, 'minecraft:dirt': 3, 'mod_a:x': 4, 'mod_a:y': 9, 'mod_b:z': 5 },
      'somemod:things': { 'somemod:a': 0 },
    }
    const parsed = parseRegistrySyncPayload(encode(map, { optional: ['somemod:things'] }))
    expect(Object.fromEntries(parsed.get('minecraft:item').entries)).toEqual(map['minecraft:item'])
    expect(parsed.get('somemod:things').optional).toBe(true)
    expect(parsed.get('minecraft:item').optional).toBe(false)
  })

  it('reads the negative start offset Fabric writes when a namespace group starts below the last one', () => {
    const map = { 'minecraft:block': { 'mod_a:x': 10, 'mod_a:y': 11, 'mod_b:z': 3 } }
    const buf = encode(map)
    const parsed = parseRegistrySyncPayload(buf)
    expect(Object.fromEntries(parsed.get('minecraft:block').entries)).toEqual(map['minecraft:block'])
  })

  it('throws on a truncated or padded body', () => {
    const buf = encode({ 'minecraft:item': { 'minecraft:air': 0, 'mod:x': 1 } })
    expect(() => parseRegistrySyncPayload(buf.subarray(0, buf.length - 2))).toThrow()
    expect(() => parseRegistrySyncPayload(Buffer.concat([buf, Buffer.from([0])]))).toThrow(/trailing/)
  })
})

describe('createSplitMerger', () => {
  it('joins fabric:split parts back into the custom_payload body', () => {
    const body = Buffer.alloc(3000, 7)
    const packet = Buffer.concat([writeVarInt(0x01), writeString(SYNC_CHANNEL), body])
    const first = Buffer.concat([writeVarInt(packet.length), packet.subarray(0, 1000)])
    const m = createSplitMerger()
    expect(m.add(first)).toBeNull()
    expect(m.add(packet.subarray(1000, 2500))).toBeNull()
    const whole = m.add(packet.subarray(2500))
    expect(whole.channel).toBe(SYNC_CHANNEL)
    expect(whole.data.equals(body)).toBe(true)
  })

  it('refuses an absurd declared size', () => {
    expect(() => createSplitMerger({ maxBytes: 100 }).add(writeVarInt(5000))).toThrow(/out of range/)
  })
})

describe('assessRegistrySync', () => {
  const reg = registryFor('26.3')

  it('accepts the live 26.3 capture: vanilla ids unchanged, mods appended', () => {
    const a = assessRegistrySync(parseRegistrySyncPayload(fixture()), reg)
    expect(a.safe).toBe(true)
    expect(a.reason).toBeNull()
    expect(a.namespaces).toEqual(['biomesoplenty', 'creativecore', 'geckolib', 'santa_dweller', 'xaerominimap'])
    expect(a.moddedBlocks).toBe(492)
  })

  it('refuses when a vanilla block id moved', () => {
    const blocks = vanilla(reg.blocksArray)
    const stone = blocks['minecraft:stone']
    blocks['minecraft:stone'] = blocks['minecraft:granite']
    blocks['minecraft:granite'] = stone
    blocks['somemod:ore'] = reg.blocksArray.length
    const a = assessRegistrySync(parseRegistrySyncPayload(encode({ 'minecraft:block': blocks })), reg)
    expect(a).toMatchObject({ safe: false, reason: 'registry_mismatch', namespaces: ['somemod'] })
  })

  it('refuses a modded item inserted inside the vanilla range', () => {
    const items = vanilla(reg.itemsArray)
    items['somemod:gem'] = 5
    const a = assessRegistrySync(parseRegistrySyncPayload(encode({ 'minecraft:item': items })), reg)
    expect(a.reason).toBe('registry_mismatch')
  })

  it('refuses a registry without minecraft-data ids when a modded entry sits below vanilla', () => {
    const a = assessRegistrySync(parseRegistrySyncPayload(encode({
      'minecraft:data_component_type': { 'minecraft:custom_data': 0, 'somemod:charge': 1, 'minecraft:max_stack_size': 2 },
    })), reg)
    expect(a.reason).toBe('vanilla_ids_shifted')
  })

  it("ignores a mod's own registry", () => {
    const a = assessRegistrySync(parseRegistrySyncPayload(encode({
      'somemod:spells': { 'somemod:fire': 0, 'minecraft:odd': 7, 'other:ice': 1 },
    })), reg)
    expect(a.safe).toBe(true)
    expect(a.namespaces).toEqual(['other', 'somemod'])
  })

  it('accepts appended entries in particle and sound registries even though minecraft-data lists them differently', () => {
    const a = assessRegistrySync(parseRegistrySyncPayload(encode({
      'minecraft:particle_type': { 'minecraft:angry_villager': 0, 'minecraft:poplar_leaves_new': 1, 'fallingleaves:leaf': 2 },
    })), reg)
    expect(a.safe).toBe(true)
  })
})

describe('installModdedBlockFallback', () => {
  it('makes states above vanilla read as a solid, undiggable modded_block without touching the shared minecraft-data', () => {
    const reg = registryFor('26.3')
    const shared = require('minecraft-data')('26.3')
    const vanillaMax = Math.max(...reg.blocksArray.map((b) => b.maxStateId))
    const r = installModdedBlockFallback(reg, { moddedBlocks: 492 })
    expect(r).toMatchObject({ installed: true, minStateId: vanillaMax + 1, maxStateId: 0xffff })
    expect(shared.blocksByName[MODDED_BLOCK_NAME]).toBeUndefined()
    expect(shared.blocksByStateId[vanillaMax + 1]).toBeUndefined()

    const Block = require('prismarine-block')(reg)
    const b = Block.fromStateId(vanillaMax + 40, 0)
    expect(b.name).toBe(MODDED_BLOCK_NAME)
    expect(b.boundingBox).toBe('block')
    expect(b.diggable).toBe(false)
    expect(b.shapes).toEqual([[0, 0, 0, 1, 1, 1]])
    // vanilla untouched
    expect(Block.fromStateId(reg.blocksByName.stone.defaultState, 0).name).toBe('stone')
    // idempotent
    expect(installModdedBlockFallback(reg).installed).toBe(false)
  })

  it('widens the range for a large modpack', () => {
    const reg = registryFor('1.21.11')
    const r = installModdedBlockFallback(reg, { moddedBlocks: 3000 })
    expect(r.maxStateId).toBe(0x1ffff)
  })

  it('keeps the pathfinder able to build its Movements', () => {
    const reg = registryFor('26.3')
    installModdedBlockFallback(reg, { moddedBlocks: 10 })
    const { Movements } = require('mineflayer-pathfinder')
    const m = new Movements({ registry: reg, version: '26.3', supportFeature: () => false })
    expect(m.blocksCantBreak.has(reg.blocksByName[MODDED_BLOCK_NAME].id)).toBe(true)
  })
})

describe('chunk palette width with modded states (patches/prismarine-chunk)', () => {
  it('reads a 15-bit direct palette after the fallback widened the registry to 16 bits', () => {
    const { Vec3 } = require('vec3')
    const opts = { minY: -64, worldHeight: 384 }
    // The server side: vanilla 1.21.11, 29671 states, so 15-bit direct palettes.
    const ServerChunk = require('prismarine-chunk')(registryFor('1.21.11'))
    const sent = new ServerChunk(opts)
    for (let i = 0; i < 4096; i++) sent.setBlockStateId(new Vec3(i & 15, (i >> 8) & 15, (i >> 4) & 15), 1 + i * 7)
    // The bot: same version, fallback installed, so the registry tops out at 0xffff.
    const reg = registryFor('1.21.11')
    installModdedBlockFallback(reg, { moddedBlocks: 5 })
    const BotChunk = require('prismarine-chunk')(reg)
    const got = new BotChunk(opts)
    got.load(sent.dump())
    for (const i of [0, 1, 300, 4095]) {
      const pos = new Vec3(i & 15, (i >> 8) & 15, (i >> 4) & 15)
      expect(got.getBlockStateId(pos)).toBe(1 + i * 7)
    }
  })
})

describe('installFabricRegistrySync (handshake)', () => {
  function fakeBot(version = '26.3') {
    const client = new EventEmitter()
    client.state = 'login'
    client.written = []
    client.write = (name, params) => client.written.push({ name, ...params })
    client.end = vi.fn()
    return { _client: client, registry: registryFor(version) }
  }
  const quiet = { info: () => {}, warn: () => {} }

  it('announces the sync channel when configuration starts', () => {
    const bot = fakeBot()
    installFabricRegistrySync(bot, { logger: quiet })
    bot._client.state = 'configuration'
    bot._client.emit('state', 'configuration')
    expect(bot._client.written).toEqual([{ name: 'custom_payload', channel: 'minecraft:register', data: Buffer.from(SYNC_CHANNEL) }])
  })

  it('answers a safe map with sync/complete and installs the block fallback', () => {
    const bot = fakeBot()
    installFabricRegistrySync(bot, { logger: quiet })
    bot._client.state = 'configuration'
    bot._client.emit('custom_payload', { channel: SYNC_CHANNEL, data: fixture() })
    expect(bot._client.written).toEqual([{ name: 'custom_payload', channel: SYNC_COMPLETE_CHANNEL, data: Buffer.alloc(0) }])
    expect(bot._client.end).not.toHaveBeenCalled()
    expect(bot._seiFabricSync).toMatchObject({ status: 'accepted' })
    expect(bot._seiFabricSync.namespaces).toBeGreaterThanOrEqual(5)
    expect(bot.registry.blocksByName[MODDED_BLOCK_NAME]).toBeTruthy()
  })

  it('also handles the map when it arrives as fabric:split parts', () => {
    const bot = fakeBot()
    installFabricRegistrySync(bot, { logger: quiet })
    bot._client.state = 'configuration'
    const packet = Buffer.concat([writeVarInt(0x01), writeString(SYNC_CHANNEL), fixture()])
    const first = Buffer.concat([writeVarInt(packet.length), packet.subarray(0, 60000)])
    bot._client.emit('custom_payload', { channel: SPLIT_CHANNEL, data: first })
    expect(bot._client.written).toEqual([])
    bot._client.emit('custom_payload', { channel: SPLIT_CHANNEL, data: packet.subarray(60000) })
    expect(bot._client.written.map((w) => w.channel)).toEqual([SYNC_COMPLETE_CHANNEL])
  })

  it('refuses an unsafe map by disconnecting with a modded-world reason naming the mods', () => {
    const bot = fakeBot()
    installFabricRegistrySync(bot, { logger: quiet })
    bot._client.state = 'configuration'
    const reg = bot.registry
    const items = vanilla(reg.itemsArray)
    items['somemod:gem'] = 5
    bot._client.emit('custom_payload', { channel: SYNC_CHANNEL, data: encode({ 'minecraft:item': items }) })
    expect(bot._client.written).toEqual([])
    expect(bot._client.end).toHaveBeenCalledTimes(1)
    const reason = bot._client.end.mock.calls[0][0]
    expect(isModdedHostRejection(reason)).toBe(true)
    expect(fabricKickNamespaces(reason)).toEqual(['somemod'])
    expect(humanizeReason(reason)).toMatch(/This world runs Fabric with mods.*somemod/)
    expect(bot._seiFabricSync).toEqual({ status: 'refused', namespaces: 1, reason: 'registry_mismatch' })
  })

  it('refuses an unreadable payload', () => {
    const bot = fakeBot()
    installFabricRegistrySync(bot, { logger: quiet })
    bot._client.state = 'configuration'
    bot._client.emit('custom_payload', { channel: SYNC_CHANNEL, data: Buffer.from([5, 1, 2]) })
    expect(bot._client.end).toHaveBeenCalledTimes(1)
    expect(bot._seiFabricSync.status).toBe('refused')
  })

  it('ignores the channel outside the configuration state and other channels', () => {
    const bot = fakeBot()
    installFabricRegistrySync(bot, { logger: quiet })
    bot._client.state = 'play'
    bot._client.emit('custom_payload', { channel: SYNC_CHANNEL, data: fixture() })
    bot._client.state = 'configuration'
    bot._client.emit('custom_payload', { channel: 'minecraft:brand', data: Buffer.from('fabric') })
    expect(bot._client.written).toEqual([])
    expect(bot._seiFabricSync).toBeUndefined()
  })
})

describe('outcome and switches', () => {
  it('fabricSyncOutcome maps the bot state to the analytics shape', () => {
    expect(fabricSyncOutcome({})).toEqual({ status: 'n/a', namespaces: null })
    expect(fabricSyncOutcome({ _seiFabricSync: { status: 'accepted', namespaces: 4 } })).toEqual({ status: 'accepted', namespaces: 4 })
    expect(fabricSyncOutcome({ _seiFabricSync: { status: 'accepted', namespaces: 4 }, _seiSpawned: true })).toEqual({ status: 'joined', namespaces: 4 })
    expect(fabricSyncOutcome({ _seiFabricSync: { status: 'refused', namespaces: 2, reason: 'x' } })).toEqual({ status: 'refused', namespaces: 2 })
  })

  it('SEI_FABRIC_SYNC=0 turns it off', () => {
    expect(fabricSyncEnabled({})).toBe(true)
    expect(fabricSyncEnabled({ SEI_FABRIC_SYNC: '0' })).toBe(false)
  })

  it('the refusal reason has no em dash', () => {
    expect(refusalReason({ reason: 'registry_mismatch', namespaces: ['a'] })).not.toMatch(/—/)
  })
})
