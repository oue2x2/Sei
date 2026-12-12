// 261212 (deep sweep): tamed animals are told apart from wild ones.
import { describe, it, expect } from 'vitest'
import { petInfo, petTag } from './pets.js'

const keys = ['shared_flags', 'health', 'flags', 'owneruuid']
const bot = {
  registry: { entitiesByName: { wolf: { metadataKeys: keys }, horse: { metadataKeys: ['shared_flags', 'health', 'flags'] }, cow: { metadataKeys: ['shared_flags', 'health'] } } },
  players: { Alex: { username: 'Alex', uuid: '11111111-2222-3333-4444-555555555555' } },
}

describe('petInfo', () => {
  it('a wild wolf is not a pet', () => {
    expect(petInfo(bot, { name: 'wolf', metadata: [0, 8, 0, null] })).toBe(null)
    expect(petTag(bot, { name: 'wolf', metadata: [0, 8, 0, null] })).toBe('')
  })
  it("names the owner of a tamed wolf", () => {
    const e = { name: 'wolf', metadata: [0, 20, 4, '11111111222233334444555555555555'] }
    expect(petInfo(bot, e)).toEqual({ tamed: true, owner: 'Alex' })
    expect(petTag(bot, e)).toBe("tamed, Alex's pet")
  })
  it('a pet of someone who is not online is still a pet', () => {
    expect(petTag(bot, { name: 'wolf', metadata: [0, 20, 4, 'aaaaaaaa-0000-0000-0000-000000000000'] })).toBe("tamed, someone's pet")
  })
  it('a tamed horse has only the flag', () => {
    expect(petInfo(bot, { name: 'horse', metadata: [0, 20, 2] })).toEqual({ tamed: true, owner: null })
    expect(petInfo(bot, { name: 'horse', metadata: [0, 20, 0] })).toBe(null)
  })
  it('players, cows and entities without metadata are never pets', () => {
    expect(petInfo(bot, { name: 'cow', metadata: [0, 10] })).toBe(null)
    expect(petInfo(bot, { username: 'Alex', name: 'player', metadata: [] })).toBe(null)
    expect(petInfo(bot, { name: 'wolf' })).toBe(null)
  })
})
