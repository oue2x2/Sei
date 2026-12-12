// 261212 (deep sweep): the everyday words for blocks resolve to real IDs.
import { describe, it, expect } from 'vitest'
import { singular, resolveTerm } from './loose-terms.js'

describe('resolveTerm, everyday words', () => {
  it('an ore by the name of what it gives', () => {
    expect(resolveTerm('coal')).toEqual(['coal_ore', 'deepslate_coal_ore'])
    expect(resolveTerm('Diamonds')).toEqual(['diamond_ore', 'deepslate_diamond_ore'])
    expect(resolveTerm('raw_iron')).toEqual(['iron_ore', 'deepslate_iron_ore'])
    expect(resolveTerm('gold')).toContain('nether_gold_ore')
    expect(resolveTerm('flint')).toEqual(['gravel'])
  })
  it('an ore ID covers its deepslate form', () => {
    expect(resolveTerm('iron ore')).toEqual(['iron_ore', 'deepslate_iron_ore'])
  })
  it('trees and logs, plural or not, spaced or not', () => {
    for (const t of ['logs', 'tree', 'trees', 'wood']) expect(resolveTerm(t)).toContain('oak_log')
    expect(resolveTerm('oak')).toEqual(['oak_log'])
    expect(resolveTerm('oak log')).toEqual(['oak_log'])
    expect(resolveTerm('oak logs')).toContain('oak_log')
    expect(resolveTerm('pale oak tree')).toEqual(['pale_oak_log'])
  })
  it('household words', () => {
    expect(resolveTerm('crafting table')).toEqual(['crafting_table'])
    expect(resolveTerm('table')).toEqual(['crafting_table'])
    expect(resolveTerm('bed')).toContain('red_bed')
    expect(resolveTerm('flowers')).toContain('poppy')
  })
  it('exact IDs and words that end in s are untouched', () => {
    expect(resolveTerm('granite')).toEqual(['granite'])
    expect(resolveTerm('glass')).toEqual(['glass'])
    expect(resolveTerm('planks')).toContain('oak_planks')
    expect(resolveTerm('oak_log')).toEqual(['oak_log'])
    expect(resolveTerm('')).toEqual([])
  })
  it('an unknown plural keeps both spellings for the caller to match', () => {
    expect(resolveTerm('cows')).toEqual(['cows', 'cow'])
  })
  it('an exact ID that ends in s never gets a made-up singular beside it', () => {
    for (const id of ['oak_planks', 'stone_bricks', 'bricks', 'oak_stairs', 'iron_bars', 'oak_leaves', 'sweet_berries', 'cactus', 'deepslate_tiles']) expect(resolveTerm(id)).toEqual([id])
    const known = (n) => ['cut_copper_stairs', 'cobblestone', 'chest', 'torch'].includes(n)
    expect(resolveTerm('cut_copper_stairs', known)).toEqual(['cut_copper_stairs'])
    expect(resolveTerm('cobblestones', known)).toEqual(['cobblestone'])
    expect(resolveTerm('chests', known)).toEqual(['chest'])
    expect(resolveTerm('Oak Planks')).toEqual(['oak_planks'])
    expect(resolveTerm('minecraft:oak_log')).toEqual(['oak_log'])
  })
  it('singular() leaves real IDs alone', () => {
    expect(singular('cobblestones')).toBe('cobblestone')
    expect(singular('oak_planks')).toBe('oak_planks')
    expect(singular('glass')).toBe('glass')
    expect(singular('berries')).toBe('berries')
  })
})
