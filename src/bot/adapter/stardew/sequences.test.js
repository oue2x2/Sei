// Gameplay sequences a real player hits over a year, driven through the
// adapter with the fake mod (scripts/fake-stardew-mod.mjs) answering in the
// real mod's own words (native/stardew-mod/SeiCompanion: the strings quoted
// here are the ones its C# returns). No game, no model: each test pins what
// the BRAIN is told at that moment, since a wrong line there is a wrong act.
import { describe, it, expect, afterEach } from 'vitest'
import { createFakeMod, defaultObservation } from '../../../../scripts/fake-stardew-mod.mjs'
import { createStardewClient } from './client.js'
import { createStardewAdapter } from './index.js'
import { composeSnapshot, calendarNote, ownerElsewhereLine, mineLevelOf, farmChores, FESTIVALS } from './observers/snapshot.js'
import { withRouteHint } from './registry.js'
import { morningText } from './fsmWires.js'
import { describeAction, capabilityParagraph } from './prompts.js'
import { modReachesAnywhere } from './modVersion.js'

const quiet = { info: () => {}, warn: () => {}, error: () => {} }
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

let mod = null
let client = null
afterEach(async () => {
  try { client?.close() } catch {}
  client = null
  if (mod) { await mod.close(); mod = null }
})

async function session(opts = {}) {
  mod = createFakeMod({ obsHz: 0, commandDelayMs: 5, ...opts })
  const port = await mod.ready
  client = createStardewClient({ port, token: 'test-token', logger: quiet })
  await client.connect()
  const spawn = await client.request({ t: 'spawn', name: 'Sui' })
  expect(spawn.ok).toBe(true)
  const adapter = createStardewAdapter({ client, config: { persona: {} }, botUsername: 'Sui', logger: quiet })
  await adapter.refreshObservation()
  return adapter
}

const base = () => ({ ...defaultObservation(), player: { name: 'Ouen', farmerId: '1', location: 'Farm', x: 63, y: 18, sameLocation: true, dist: 1 } })
const snap = (adapter) => adapter.createSnapshotComposer().next({ pinUsername: 'Ouen' })

describe('sequence: the day ends while she is mid-job', () => {
  it('a till patch stops at the interrupt instead of sending the next tile into the save', async () => {
    const adapter = await session()
    let n = 0
    mod.state.commandOverride = (name) => {
      if (name !== 'till') return null
      n += 1
      // SeiBody.Detach("day ending") aborts the running verb with this text;
      // RunCommand then refuses everything until the body is re-added.
      if (n === 3) return '!interrupted: day ending'
      if (n > 3) return '!the day is ending; try again in a moment'
      return null
    }
    const out = await adapter.executeAction('till', { x: 10, y: 10, width: 5, height: 2 })
    expect(n).toBe(3)
    expect(out).toMatch(/tilled 2 tiles/)
    expect(out).toMatch(/stopped: interrupted: day ending/)
  })

  it('a verb sent during the save says to try again, and the result reaches the model as a failure', async () => {
    const adapter = await session()
    mod.state.commandOverride = () => '!the day is ending; try again in a moment'
    expect(await adapter.executeAction('water', {})).toBe('failed: the day is ending; try again in a moment')
  })
})

describe('sequence: a new season starts', () => {
  it('the last day of a season warns that the crops die overnight', () => {
    expect(calendarNote({ season: 'spring', day: 28 })).toMatch(/last day of spring: tomorrow is summer and every crop that does not grow in summer dies overnight/)
    expect(calendarNote({ season: 'winter', day: 28 })).toMatch(/spring starts tomorrow/)
    expect(calendarNote({ season: 'spring', day: 27 })).toBe('')
    const text = composeSnapshot({ ...base(), season: 'fall', day: 28 }, {})
    expect(text).toMatch(/^calendar: last day of fall/m)
    // An ordinary day adds no line at all.
    expect(composeSnapshot({ ...base(), season: 'spring', day: 3 }, {})).not.toMatch(/^calendar:/m)
  })

  it('the first morning names the crops that died, and the chores line says who can clear them', () => {
    const o = { ...base(), season: 'summer', day: 1, weather: 'sunny', farm: { crops: 12, dryCrops: 0, readyCrops: 0, deadCrops: 12 } }
    expect(morningText(o)).toBe(' On the farm this morning: 12 crops died with the change of season and need clearing before anything is planted there.')
    // Mod 0.1.3 has no verb for it (harvest answered "not ready yet").
    expect(farmChores(o, { modVersion: '0.1.3' })).toContain('12 dead crops on the farm (they will not grow back and you cannot clear them; the player cuts them with a scythe)')
    expect(farmChores(o, { modVersion: '0.1.4' })).toContain('12 dead crops on the farm (harvest scope "farm" clears them)')
    expect(composeSnapshot(o, { modVersion: '0.1.3' })).toMatch(/^chores: 12 dead crops/m)
    expect(describeAction('harvest', '0.1.4')).toMatch(/dead crop is cut and cleared/)
    expect(describeAction('harvest', '0.1.3')).not.toMatch(/dead/)
  })
})

describe('sequence: a festival day', () => {
  it('every map-replacing festival is on the calendar with where, when and what it costs the day', () => {
    expect(Object.keys(FESTIVALS)).toHaveLength(8)
    const note = calendarNote({ season: 'spring', day: 13 })
    expect(note).toMatch(/the Egg Festival is today in Town, 9 AM to 2 PM/)
    expect(note).toMatch(/You cannot go in/)
    expect(note).toMatch(/back on the farm at 10 PM/)
    expect(calendarNote({ season: 'summer', day: 28 })).toMatch(/Moonlight Jellies.*10 PM to midnight/)
    expect(calendarNote({ season: 'winter', day: 16 })).toMatch(/Night Market/)
  })

  it('the player inside the festival is not someone to come to', async () => {
    const adapter = await session({ modVersion: '0.1.3' })
    // The festival grounds are a temporary map named "Temp" (SeiBody.IsTemporaryMap).
    mod.state.obsPatch = { ...base(), location: 'BusStop', season: 'spring', day: 13, follow: 'Ouen', player: { name: 'Ouen', farmerId: '1', location: 'Temp', x: 20, y: 60, sameLocation: false, dist: -1 } }
    await adapter.refreshObservation()
    const text = snap(adapter)
    expect(text).toMatch(/^owner Ouen: at a festival or in a cutscene, a place you cannot enter\. Wait where you are/m)
    expect(text).not.toMatch(/call follow or come/)
    expect(text).toMatch(/^calendar: the Egg Festival is today/m)
  })
})

describe('sequence: the player goes down the mines', () => {
  const inMine = (level) => ({ ...base(), location: 'Mine', locationKind: 'indoors', player: { name: 'Ouen', farmerId: '1', location: `UndergroundMine${level}`, x: 8, y: 9, sameLocation: false, dist: -1 } })

  it('reads a mine level out of the map name, the Skull Cavern included', () => {
    expect(mineLevelOf('UndergroundMine37')).toBe(37)
    expect(mineLevelOf('Mine')).toBeNull()
    expect(composeSnapshot({ ...base(), location: 'UndergroundMine5', locationKind: 'mine' }, {})).toContain('location: UndergroundMine5 (the mines, level 5)')
    expect(composeSnapshot({ ...base(), location: 'UndergroundMine125', locationKind: 'mine' }, {})).toContain('(the Skull Cavern, level 5)')
  })

  it('an older mod is told that only follow takes the ladder, and a failed come says so too', async () => {
    const adapter = await session({ modVersion: '0.1.3' })
    mod.state.obsPatch = inMine(3)
    await adapter.refreshObservation()
    expect(snap(adapter)).toMatch(/^owner Ouen: in the mines, level 3 \(a different map; call follow to reach them, it takes the ladder with them; come and goTo cannot path in or out of the mines\)/m)
    // Movement.Travel: no warp leads into a mine level.
    mod.state.commandOverride = (name) => (name === 'come' ? '!no known route from Mine to UndergroundMine3' : null)
    const out = await adapter.executeAction('come', {})
    expect(out).toMatch(/^failed: no known route from Mine to UndergroundMine3\. There is no walking route between these two maps; call follow instead/)
  })

  it('left behind on a level: the line says where the player went and how to rejoin', () => {
    const o = { ...base(), location: 'UndergroundMine3', locationKind: 'mine', player: { name: 'Ouen', farmerId: '1', location: 'Mountain', x: 54, y: 6, sameLocation: false, dist: -1 } }
    expect(ownerElsewhereLine('Ouen', o, '0.1.3')).toMatch(/in Mountain, outside the mines you are in \(a different map; call follow to reach them/)
    expect(ownerElsewhereLine('Ouen', o, '0.1.4')).toMatch(/call follow or come to reach them/)
    expect(withRouteHint('goTo', 'failed: no known route from UndergroundMine3 to Farm', '0.1.3')).toMatch(/follow reaches the player wherever they are/)
  })

  it('mod 0.1.4 reaches them either way, so nothing is added', () => {
    expect(modReachesAnywhere('0.1.4')).toBe(true)
    expect(modReachesAnywhere('0.1.3')).toBe(false)
    expect(modReachesAnywhere(null)).toBe(false)
    expect(ownerElsewhereLine('Ouen', inMine(3), '0.1.4')).toBe('owner Ouen: in the mines, level 3 (a different map; call follow or come to reach them)')
    expect(withRouteHint('come', 'failed: no known route from A to B', '0.1.4')).toBe('failed: no known route from A to B')
    expect(withRouteHint('come', 'next to Ouen', '0.1.3')).toBe('next to Ouen')
    expect(describeAction('come', '0.1.4')).toMatch(/down a mine ladder/)
  })

  it('an ordinary other map keeps the plain line', () => {
    const o = { ...base(), player: { name: 'Ouen', location: 'Town', sameLocation: false } }
    expect(ownerElsewhereLine('Ouen', o, '0.1.3')).toBe('owner Ouen: in Town (a different map; call follow or come to reach them)')
  })
})

describe('sequence: the bag fills up during a harvest', () => {
  it('a full bag is called out on the inventory line', () => {
    const inventory = Array.from({ length: 36 }, (_, i) => ({ slot: i, name: `Thing ${i}`, count: 1, kind: 'other' }))
    const text = composeSnapshot({ ...base(), inventory }, {})
    expect(text).toMatch(/^inventory \(36\/36 slots, FULL: nothing new fits until you ship, give or put something in a chest\):/m)
    expect(composeSnapshot({ ...base(), inventory: inventory.slice(0, 35) }, {})).toMatch(/^inventory \(35\/36 slots\):/m)
  })

  it('the harvest result that stopped on a full bag reaches the model whole', async () => {
    const adapter = await session({ modVersion: '0.1.3' })
    // Farming.Harvest, BagFull branch (mod 0.1.3).
    const full = 'harvested 9 crops: Parsnip; stopped: your bag is full, the rest is still in the ground (ship() the produce or put things in a chest, then harvest again)'
    mod.state.commandOverride = (name) => (name === 'harvest' ? full : null)
    expect(await adapter.executeAction('harvest', { scope: 'farm' })).toBe(full)
  })
})

describe('what she is told she cannot do', () => {
  it('names the jobs that are the player\'s, so she does not promise them', () => {
    for (const v of ['0.1.2', '0.1.3', '0.1.4']) {
      const text = capabilityParagraph(v)
      expect(text).toMatch(/look after animals \(pet, milk, shear, feed\)/)
      expect(text).toMatch(/donate to the community center or the museum/)
      expect(text).toMatch(/ride the bus, the minecart or the boat/)
      expect(text).toMatch(/only by following the player there/)
    }
  })
})
