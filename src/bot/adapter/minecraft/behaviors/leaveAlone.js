// src/bot/adapter/minecraft/behaviors/leaveAlone.js
//
// 261212 (deep sweep): blocks a gather BY NAME leaves where they are.
//
// gather("oak_log") takes the nearest log, and next to a log cabin that is
// the cabin: with a tree 20 blocks off she pulled 3 logs out of the corners
// of the player's house, and gather("planks") took 4 planks out of the roof.
// gather("wheat") broke the young plants along with the ripe ones and
// counted the seeds as the haul.
//
// A gather at coordinates, and dig, are not affected: the model named that
// exact block.

import { Vec3 } from 'vec3'
import { BUILT_BLOCK } from './pathfind.js'

/** Crop block -> the item a ripe one gives and its ripe age. */
export const CROPS = {
  wheat: { item: 'wheat', ripe: 7 },
  carrots: { item: 'carrot', ripe: 7 },
  potatoes: { item: 'potato', ripe: 7 },
  beetroots: { item: 'beetroot', ripe: 3 },
  nether_wart: { item: 'nether_wart', ripe: 3 },
}

const LOG = /(_log|_stem|_wood|_hyphae)$/
const LEAVES = /(_leaves|wart_block|shroomlight)$/
// Walls that are not on the never-break list but mark a build next to a log.
const WALL = /^(cobblestone|mossy_cobblestone|stone_bricks|bricks|deepslate_tiles|terracotta|.*_terracotta)$/

const at = (bot, x, y, z) => { try { return bot.blockAt(new Vec3(x, y, z)) } catch { return null } }

/** A block whose type only exists placed or in a structure (planks, glass, doors, ...). */
export function isBuiltType(name) {
  return typeof name === 'string' && !LOG.test(name) && BUILT_BLOCK.test(name)
}

/** A young crop: true when the block is a crop that is not ripe yet. */
export function isYoungCrop(block) {
  const crop = CROPS[block?.name]
  if (!crop) return false
  let age = null
  try { age = Number(block.getProperties?.()?.age) } catch { age = null }
  return Number.isFinite(age) && age < crop.ripe
}

/**
 * A log that is part of a build, not a tree: no leaves around the top of its
 * column, and a built block (planks, door, glass, a cobblestone wall, ...)
 * touching it. A leafless log with nothing built next to it (a fallen tree, a
 * stump) is still fair game.
 */
export function isBuiltLog(bot, pos, name) {
  if (!LOG.test(name ?? '')) return false
  let top = pos.y
  for (let i = 0; i < 12 && at(bot, pos.x, top + 1, pos.z)?.name === name; i++) top++
  for (let dy = -1; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        if (LEAVES.test(at(bot, pos.x + dx, top + dy, pos.z + dz)?.name ?? '')) return false
      }
    }
  }
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (!dx && !dy && !dz) continue
        const n = at(bot, pos.x + dx, pos.y + dy, pos.z + dz)?.name ?? ''
        if (BUILT_BLOCK.test(n) || WALL.test(n)) return true
      }
    }
  }
  return false
}

/** 'young' | 'built' | null for a block a gather by name came across. */
export function leaveAloneWhy(bot, block) {
  if (!block?.position) return null
  if (isYoungCrop(block)) return 'young'
  if (isBuiltLog(bot, block.position, block.name)) return 'built'
  return null
}
