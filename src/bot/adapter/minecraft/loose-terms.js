// src/bot/adapter/minecraft/loose-terms.js
//
// Hand-curated natural-language → MC block ID resolver for the closed Zod
// action registry. Pure data + pure function — zero mineflayer / minecraft-data
// / vec3 dependencies — so callers like pillar-up can import resolveTerm()
// directly without dragging in the world-observer stack.
//
// Why server-side resolution:
//   - Haiku's training-data knowledge of MC IDs is fuzzy across versions
//     (mangrove/cherry/deepslate variants drift). A hand-curated table is
//     ground-truth for the running server.
//   - One call returning N variant IDs beats N find() calls under the
//     20-iteration loop cap.
//
// Reuse contract:
//   pillar-up wants NL→ID lookup ("place dirt") without a locator call.
//   Import { resolveTerm } directly; no observer/registry plumbing.
//
// Pitfall — loose-term collision:
//   Loose-term keys ALWAYS expand. `resolveTerm('stone')` returns 7 stone
//   variants — `find('stone')` may return granite when the caller wanted
//   literal `stone`. To get a strict literal match, pass the exact MC ID
//   (e.g. `find('stone')` returns variants; `find('granite')` returns only
//   granite via the unknown-key fallthrough).

const WOODS = ['oak', 'birch', 'spruce', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'pale_oak']
const ORE_BASES = ['coal', 'iron', 'gold', 'diamond', 'copper', 'redstone', 'lapis', 'emerald']

const LOGS = [...WOODS.map(w => `${w}_log`), 'crimson_stem', 'warped_stem']
const oreOf = (o) => [`${o}_ore`, `deepslate_${o}_ore`, ...(o === 'gold' ? ['nether_gold_ore'] : [])]

const FLOWERS = ['dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet', 'red_tulip', 'orange_tulip', 'white_tulip',
  'pink_tulip', 'oxeye_daisy', 'cornflower', 'lily_of_the_valley', 'sunflower', 'lilac', 'rose_bush', 'peony']
const COLORS = ['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray', 'light_gray', 'cyan',
  'purple', 'blue', 'brown', 'green', 'red', 'black']

const TABLE = {
  wood:   LOGS,
  log:    LOGS,
  // 261212 (deep sweep): the words a player (and so the model) uses. find
  // and gather answered "no known IDs for coal" / "no coal in loaded chunks"
  // standing next to coal ore, for 24 of 27 everyday words tried.
  tree:   LOGS,
  planks: WOODS.map(w => `${w}_planks`),
  leaves: WOODS.map(w => `${w}_leaves`),
  ore: ORE_BASES.flatMap(oreOf),
  stone: ['stone', 'cobblestone', 'andesite', 'diorite', 'granite', 'deepslate', 'tuff'],
  dirt:  ['dirt', 'coarse_dirt', 'grass_block', 'podzol', 'rooted_dirt', 'mycelium'],
  sand:  ['sand', 'red_sand'],
  // What a thing is mined from: the item name finds its source block.
  ...Object.fromEntries(ORE_BASES.map(o => [o, oreOf(o)])),
  ...Object.fromEntries(ORE_BASES.map(o => [`${o}_ore`, oreOf(o)])),
  raw_iron: oreOf('iron'),
  raw_gold: oreOf('gold'),
  raw_copper: oreOf('copper'),
  lapis_lazuli: oreOf('lapis'),
  quartz: ['nether_quartz_ore'],
  flint: ['gravel'],
  cobble: ['cobblestone', 'stone'],
  grass: ['grass_block'],
  table: ['crafting_table'],
  workbench: ['crafting_table'],
  bed: COLORS.map(c => `${c}_bed`),
  flower: FLOWERS,
  // One wood by its bare name or "<wood> wood" / "<wood> tree".
  ...Object.fromEntries(WOODS.flatMap(w => [[w, [`${w}_log`]], [`${w}_wood`, [`${w}_log`]], [`${w}_tree`, [`${w}_log`]]])),
}

/**
 * Resolve a natural-language term to a list of vanilla MC block IDs.
 *
 * Known loose keys (see {@link LOOSE_TERMS}) expand to their variant list.
 * Unknown inputs are lowercased / trimmed and returned as a single-element
 * array — the caller treats this as a strict exact-ID lookup.
 *
 * @param {string} name  Loose term ("wood", "ore", ...) or exact MC ID
 *                       ("oak_log"). Coerced via String(...). Empty / nullish
 *                       inputs return `[]`.
 * @returns {string[]}   Array of MC block IDs. Always a fresh copy — safe
 *                       to mutate by the caller.
 */
/** "Oak Logs" / "oak-log" / " minecraft:coal ore " -> oak_logs / oak_log / coal_ore. */
export function normalizeTerm(name) {
  return String(name ?? '').toLowerCase().trim().replace(/^minecraft:/, '').replace(/[\s-]+/g, '_')
}

// Block and item IDs that end in "s" as they are. A plural guess for one of
// these invents a name ("oak_plank") that no list of real blocks knows, and
// the checks that go over every resolved name then read it wrong.
const ENDS_IN_S = /(planks|bricks|stairs|leaves|roots|bars|tiles|vines|sprouts|seeds|boots|leggings|shears|bookshelves|wart|berries|beans|scutes?|nylium|glass|grass|moss|cactus|fungus|lapis|quartz|froglight|candles?_cake|hanging_signs?)$/

/**
 * @param {string} name
 * @param {(id: string) => boolean} [isKnown] is this a real block, item or
 *   mob name in the running version? When given, a real name is returned as
 *   it is and never gets a plural guess beside it.
 */
export function resolveTerm(name, isKnown) {
  const lower = normalizeTerm(name)
  if (!lower) return []
  if (TABLE[lower]) return [...TABLE[lower]]
  let known = false
  try { known = typeof isKnown === 'function' && !!isKnown(lower) } catch { known = false }
  if (known || ENDS_IN_S.test(lower)) return [lower]
  // A plural of a known word or of an exact ID ("diamonds", "oak_logs",
  // "trees", "cobblestones").
  if (lower.length > 3 && lower.endsWith('s') && !lower.endsWith('ss')) {
    const one = lower.replace(/ies$/, 'y').replace(/s$/, '')
    if (TABLE[one]) return [...TABLE[one]]
    try { if (typeof isKnown === 'function' && isKnown(one)) return [one] } catch {}
    return [lower, one]
  }
  return [lower]
}

/** The word without a plural "s", when that is a different word. */
export function singular(name) {
  const lower = normalizeTerm(name)
  if (lower.length > 3 && lower.endsWith('s') && !lower.endsWith('ss') && !ENDS_IN_S.test(lower)) return lower.replace(/ies$/, 'y').replace(/s$/, '')
  return lower
}

/**
 * All known loose-term keys (for diagnostics + capability primer wording).
 * @type {string[]}
 */
export const LOOSE_TERMS = Object.keys(TABLE)
