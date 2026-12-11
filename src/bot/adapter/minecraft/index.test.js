// src/bot/adapter/minecraft/index.test.js
//
// 260525-s09 H4 regression tests: adapter.chat() must DROP any message whose
// first non-whitespace character is `/`. Rationale: the single-layer Haiku LLM
// can be prompt-injected by a player into emitting text like `/op MyName`.
// Forwarding that verbatim to bot.chat causes the Minecraft server to execute
// it as an operator command (since `/` is the server command prefix). We DROP
// (not strip-and-send, not escape) so the injection is fully neutralised — a
// stripped slash command would still leak the attacker's intended payload as
// visible chat noise.

import { describe, it, expect, vi } from 'vitest'

// 15-04: registry.js now statically imports ./behaviors/visualize.js, which in
// turn imports ../render/povRenderer.js -> native gl/canvas (built for the
// Electron 42 ABI, NOT loadable under system-Node vitest). createMinecraftAdapter
// -> createDefaultRegistry pulls that chain, so mock the visualize behavior here
// to keep the native modules off this suite's import graph (same strategy as
// registry.vision.test.js).
vi.mock('./behaviors/visualize.js', () => ({
  visualizeAction: vi.fn(async () => ({
    text: 'x',
    image: { mediaType: 'image/jpeg', dataBase64: 'AAAA' },
  })),
  __resetVisualizeDedupeCache: vi.fn(),
  CANT_SEE_COPY: "I can't see clearly right now",
  // explore.js imports these capture/face helpers from the same module.
  orientationToYawOffset: vi.fn(() => null),
  yawToUnit: vi.fn(() => [0, -1]),
  faceYaw: vi.fn(async () => {}),
  captureFrame: vi.fn(async () => ({ ok: true, mediaType: 'image/jpeg', dataBase64: 'AAAA' })),
}))

import { createMinecraftAdapter } from './index.js'

function makeAdapter() {
  const bot = { chat: vi.fn(), username: 'sei', players: {} }
  const config = { adapter: { minecraft: {} } }
  const adapter = createMinecraftAdapter({ bot, config })
  return { adapter, bot }
}

describe('adapter.chat — H4 leading-slash guard (260525-s09)', () => {
  it('forwards normal text to bot.chat unchanged', () => {
    const { adapter, bot } = makeAdapter()
    adapter.chat('hello world')
    expect(bot.chat).toHaveBeenCalledTimes(1)
    expect(bot.chat).toHaveBeenCalledWith('hello world')
  })

  it('drops a leading-slash message (no bot.chat invocation)', () => {
    const { adapter, bot } = makeAdapter()
    adapter.chat('/op MyName')
    expect(bot.chat).not.toHaveBeenCalled()
  })

  it('drops a message with leading whitespace then slash', () => {
    const { adapter, bot } = makeAdapter()
    adapter.chat('   /op MyName')
    expect(bot.chat).not.toHaveBeenCalled()
  })

  it('drops a message with leading tab then slash', () => {
    const { adapter, bot } = makeAdapter()
    adapter.chat('\t/help')
    expect(bot.chat).not.toHaveBeenCalled()
  })

  it('forwards text where the slash is NOT leading', () => {
    const { adapter, bot } = makeAdapter()
    adapter.chat('say /help in chat')
    expect(bot.chat).toHaveBeenCalledTimes(1)
    expect(bot.chat).toHaveBeenCalledWith('say /help in chat')
  })

  it('forwards an empty string (no special-casing in the guard)', () => {
    const { adapter, bot } = makeAdapter()
    adapter.chat('')
    expect(bot.chat).toHaveBeenCalledTimes(1)
    expect(bot.chat).toHaveBeenCalledWith('')
  })

  it('emits a console.warn when dropping a leading-slash message', () => {
    const { adapter, bot } = makeAdapter()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      adapter.chat('/op MyName')
      expect(bot.chat).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })
})

// VIS-02 regression (15-VERIFICATION gap): the production summon path
// (src/bot/index.js) constructs the adapter with visionEnabled: true — the
// orchestrator's tool-list filter is the authoritative D-10 gate, so the
// action must EXIST in the registry for the filter to ever offer it. The
// earlier integration tests used a mock adapter with a hand-rolled
// listActions, which hid the missing registration entirely.
describe('look registration through the production construction shape', () => {
  it('visionEnabled: true registers look in the real registry', () => {
    const bot = { chat: vi.fn(), username: 'sei', players: {} }
    const config = { adapter: { minecraft: {} } }
    const adapter = createMinecraftAdapter({ bot, config, visionEnabled: true })
    expect(adapter.listActions()).toContain('look')
  })

  it('the production summon site passes visionEnabled: true (source assertion)', async () => {
    // The construction site is the Minecraft runtime (game-adapters M0 moved
    // it out of src/bot/index.js). runtime.js transitively pulls mineflayer +
    // native deps, so assert at the source level (same pattern as 15-01's
    // povRenderer export check).
    const { readFile } = await import('node:fs/promises')
    const src = await readFile(new URL('./runtime.js', import.meta.url), 'utf8')
    expect(src).toMatch(/createMinecraftAdapter\(\{\s*bot:\s*_bot,\s*config,\s*visionEnabled:\s*true\s*\}\)/)
  })
})

// 261030 (quality pass 31): the adapter's eventAddendum is where the unarmed
// flag is read (withWeaponState), live when the turn is written. Armed turns
// and a bot that never had a weapon must get the dev text unchanged.
describe('adapter.eventAddendum reads the weapon state when the turn is written', () => {
  it('after a death took her weapon it picks the get-away text, a picked-up sword flips it back', async () => {
    const { ATTACKED_ADDENDUM_MOB, attackedMobUnarmed } = await import('../../brain/promptLibrary.js')
    let items = []
    const bot = { chat: vi.fn(), username: 'sei', players: {}, inventory: { items: () => items } }
    const adapter = createMinecraftAdapter({ bot, config: { adapter: { minecraft: {} } } })
    const data = { attackerLabel: 'zombie', attackerKind: 'hostile_mob' }
    // Never had a weapon: the dev text.
    expect(adapter.eventAddendum('sei:attacked', data)).toBe(ATTACKED_ADDENDUM_MOB.replace('{label}', 'zombie'))
    // A death dropped her sword (deathTracker sets this mark).
    const { noteLostWeapon } = await import('./behaviors/weaponSelect.js')
    noteLostWeapon(bot, [{ item: 'stone_sword', n: 1 }])
    expect(adapter.eventAddendum('sei:attacked', data)).toBe(attackedMobUnarmed().replace('{label}', 'zombie'))
    items = [{ name: 'stone_sword', count: 1 }]
    expect(adapter.eventAddendum('sei:attacked', data)).toBe(ATTACKED_ADDENDUM_MOB.replace('{label}', 'zombie'))
    expect(data.unarmed).toBeUndefined()
  })
})

// 261204 (quality pass 74, reworked): at critical health the hit and defend
// texts state her real state (health, who holds the weapon, what food can do)
// and send her to fight what is on her or the player, at the player's side.
describe('adapter.eventAddendum reads her health when the turn is written', () => {
  it('a hit and a threat on the player at 5 hp state who holds the weapon and keep her with the player', async () => {
    const alex = { id: 2, username: 'Alex', type: 'player', position: { x: 1, y: 64, z: 0 }, heldItem: null }
    const bot = {
      chat: vi.fn(), username: 'sei', health: 5, food: 20,
      entity: { position: { x: 0, y: 64, z: 0 } },
      players: { Alex: { username: 'Alex', entity: alex } }, _seiOwnerNames: ['alex'],
      inventory: { items: () => [{ name: 'stone_sword', count: 1 }, { name: 'bread', count: 3 }] },
    }
    const adapter = createMinecraftAdapter({ bot, config: { adapter: { minecraft: {} } } })
    const hit = adapter.eventAddendum('sei:attacked', { attackerLabel: 'zombie', attackerKind: 'hostile_mob' })
    expect(hit).toContain('you are at 5 health, two hits from dying.')
    expect(hit).toContain('You hold the stone_sword and Alex is holding nothing, so the fighting is yours to do.')
    expect(hit).toContain('Fight it with attackEntity while it is on you or on Alex')
    expect(hit).toContain('Your food bar is full, so eating does nothing right now')
    expect(hit).not.toContain('will not swing')
    expect(hit).not.toContain('your reflexes swing back')
    expect(hit).not.toMatch(/\{\w+\}/)
    const threat = adapter.eventAddendum('sei:attacked', { attackerLabel: 'zombie', attackerKind: 'defend', threat: true, count: 2, ownerLabel: 'Alex', distance: 6, ownerDistance: 3, ownerHp: 14 })
    expect(threat).toContain('You are at 5 health yourself')
    expect(threat).toContain('They are at 14 hp.')
    expect(threat).toContain("Stay at Alex's side")
    expect(threat).toContain('so the fighting is yours to do')
    expect(threat).not.toMatch(/\{\w+\}/)
    const held = adapter.eventAddendum('sei:attacked', { attackerLabel: 'zombie', attackerKind: 'defend', ownerLabel: 'Alex', distance: 4, engaged: true })
    expect(held).toContain('attackEntity fights a mob on Alex or on you at any health')
    expect(held).not.toMatch(/\{\w+\}/)
    // A hungry bar with food in the bag: she eats by herself.
    bot.food = 15
    expect(adapter.eventAddendum('sei:attacked', { attackerLabel: 'zombie', attackerKind: 'hostile_mob' })).toContain('Your food bar is at 15/20 and you carry bread')
    // The player holding a sword: no "yours to do".
    alex.heldItem = { name: 'iron_sword' }
    const both = adapter.eventAddendum('sei:attacked', { attackerLabel: 'zombie', attackerKind: 'hostile_mob' })
    expect(both).toContain('You hold the stone_sword and Alex is holding iron_sword.')
    bot.health = 15
    expect(adapter.eventAddendum('sei:attacked', { attackerLabel: 'zombie', attackerKind: 'hostile_mob' })).toContain('your reflexes swing back')
  })
})

// 261128 (quality pass 68): shelter reports its stage on the in_flight line.
describe('progressActions', () => {
  it('build, gather, shelter and a cuboid dig report progress', () => {
    const { adapter } = makeAdapter()
    for (const name of ['build', 'gather', 'shelter']) expect(adapter.progressActions(name, {})).toBe(true)
    expect(adapter.progressActions('dig', { to: { x: 1, y: 2, z: 3 } })).toBe(true)
    expect(adapter.progressActions('dig', { block: 'stone' })).toBe(false)
    expect(adapter.progressActions('goTo', {})).toBe(false)
  })
})
