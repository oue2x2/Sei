// scripts/mc-sweep/scenarios-deep.mjs: gameplay-sequence scenarios (phase 2).
// Where scenarios.mjs checks single mechanics (a portal, a death, a bed),
// these chain the tool calls of a normal survival session and check the
// WORLD afterwards: the first night, the player's house and its door, a
// shared chest and furnace, mining with lava and gravel around, a server that
// refuses a break, pets and villagers, a rail ride.
//
// Same contract as scenarios.mjs: each starts from resetWorld, ctx comes from
// makeCtx in sweep.mjs, a failed check is 'broken' or 'missing'.

const Y = -60 // standing height on the superflat arena

// ── helpers ──────────────────────────────────────────────────────────────

/** Server-side block test: `spec` is a block id with optional [states]. */
async function blockIs(ctx, x, y, z, spec, dim = null) {
  const pre = dim ? `execute in minecraft:${dim} ` : 'execute '
  const m = await ctx.srv.query(`${pre}if block ${x} ${y} ${z} ${spec}`, /Test (passed|failed)/, 3000).catch(() => null)
  return m?.[1] === 'passed'
}

/** How many blocks named `name` the player's client sees in the box. */
function countBlocks(ctx, name, a, b) {
  const bot = ctx.player.bot
  let n = 0
  const V = bot.entity.position.constructor
  for (let x = Math.min(a[0], b[0]); x <= Math.max(a[0], b[0]); x++) {
    for (let y = Math.min(a[1], b[1]); y <= Math.max(a[1], b[1]); y++) {
      for (let z = Math.min(a[2], b[2]); z <= Math.max(a[2], b[2]); z++) {
        if (bot.blockAt(new V(x, y, z))?.name === name) n++
      }
    }
  }
  return n
}

/** One scripted turn with one tool call; returns its result string (or null). */
async function act(ctx, say, name, input, timeoutMs = 60_000) {
  const t = await ctx.order(say, { name, input })
  const r = await ctx.actionResult(name, t, timeoutMs)
  return r == null ? null : String(r)
}

const inv = (p, item) => p?.inv?.[item] ?? 0

/** A mob's health from the server, null when none exists. */
async function mobHealth(ctx, selector) {
  const m = await ctx.srv.query(`data get entity ${selector} Health`, /has the following entity data: ([\d.]+)f|No entity was found/, 3000).catch(() => null)
  return m && m[1] != null ? Number(m[1]) : null
}

/** Whether the cell (and what is in it) lets a body through, as the player's client sees it. */
function passable(ctx, x, y, z) {
  const bot = ctx.player.bot
  const V = bot.entity.position.constructor
  const b = bot.blockAt(new V(x, y, z))
  return !b || b.boundingBox === 'empty'
}

/**
 * Whether a walker starting in the cell at (x,y,z) is shut in: a flood fill
 * over passable cells (4-neighbours, one step up or down) that never gets
 * more than `r` blocks away.
 */
function enclosed(ctx, x, y, z, r = 7) {
  const key = (a, b, c) => `${a},${b},${c}`
  const seen = new Set([key(x, y, z)])
  const q = [[x, y, z]]
  while (q.length) {
    const [cx, cy, cz] = q.shift()
    if (Math.max(Math.abs(cx - x), Math.abs(cz - z)) >= r) return false
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      for (const dy of [0, 1, -1]) {
        const nx = cx + dx, ny = cy + dy, nz = cz + dz
        if (seen.has(key(nx, ny, nz))) continue
        // A zombie-sized body: feet and head cells open.
        if (!passable(ctx, nx, ny, nz) || !passable(ctx, nx, ny + 1, nz)) continue
        // A step up needs headroom over the start cell, a step down over the target.
        if (dy === 1 && !passable(ctx, cx, cy + 2, cz)) continue
        if (dy === -1 && !passable(ctx, nx, ny + 2, nz)) continue
        seen.add(key(nx, ny, nz))
        q.push([nx, ny, nz])
      }
    }
    if (seen.size > 4000) return false
  }
  return true
}

/** A 7x7 one-room house (walls 3 high, a roof) at x 8..14, z -3..3, an oak door in the west wall. */
async function buildHouse(ctx, wall, { open }) {
  await ctx.cmds([
    `fill 8 ${Y} -3 14 ${Y + 2} 3 ${wall}`,
    `fill 9 ${Y} -2 13 ${Y + 2} 2 air`,
    `fill 8 ${Y + 3} -3 14 ${Y + 3} 3 ${wall}`,
    `setblock 8 ${Y} 0 oak_door[half=lower,facing=east,open=${open}]`,
    `setblock 8 ${Y + 1} 0 oak_door[half=upper,facing=east,open=${open}]`,
  ], 150)
  await ctx.sleep(600)
}
const HOUSE_A = [8, Y, -3], HOUSE_B = [14, Y + 3, 3]
const insideHouse = (p) => !!p?.pos && p.pos.x > 9 && p.pos.x < 14 && p.pos.z > -2 && p.pos.z < 3

export const DEEP_SCENARIOS = [
  // ── the player's house ──────────────────────────────────────────────────
  {
    id: 'house-open-door',
    what: 'the player walks into their cobblestone house through an OPEN door: she follows them in, breaks nothing',
    timeoutMs: 150_000,
    async run(ctx) {
      await buildHouse(ctx, 'cobblestone', { open: true })
      const walls0 = countBlocks(ctx, 'cobblestone', HOUSE_A, HOUSE_B)
      ctx.check('follow() took', await ctx.ensureFollow())
      await ctx.tp(ctx.PLAYER, 11, Y, 0)
      const s = await ctx.waitFor(async () => insideHouse(await ctx.probe()), 40_000, 1000)
      const p = await ctx.probe()
      const walls1 = countBlocks(ctx, 'cobblestone', HOUSE_A, HOUSE_B)
      ctx.check('no wall or roof block broken', walls1 === walls0, `${walls1}/${walls0} cobblestone left`)
      ctx.check('the door is still there', await blockIs(ctx, 8, Y, 0, 'oak_door'), '')
      ctx.check('she came in through the open door', !!s, `she is at ${p?.pos?.x?.toFixed(1)},${p?.pos?.z?.toFixed(1)}`, 'missing')
    },
  },
  {
    id: 'house-closed-door',
    what: 'the player is inside their cobblestone house with the door SHUT: she opens the door and comes in, never tunnels through the wall',
    timeoutMs: 150_000,
    async run(ctx) {
      await buildHouse(ctx, 'cobblestone', { open: false })
      const walls0 = countBlocks(ctx, 'cobblestone', HOUSE_A, HOUSE_B)
      ctx.check('follow() took', await ctx.ensureFollow())
      await ctx.tp(ctx.PLAYER, 11, Y, 0)
      const s = await ctx.waitFor(async () => insideHouse(await ctx.probe()), 45_000, 1000)
      const p = await ctx.probe()
      const walls1 = countBlocks(ctx, 'cobblestone', HOUSE_A, HOUSE_B)
      ctx.check('no wall or roof block broken', walls1 === walls0, `${walls1}/${walls0} cobblestone left`)
      ctx.check('the door is still there', await blockIs(ctx, 8, Y, 0, 'oak_door'), '')
      ctx.check('she came in through the door', !!s, `she is at ${p?.pos?.x?.toFixed(1)},${p?.pos?.z?.toFixed(1)}`, 'missing')
    },
  },
  {
    id: 'house-goto-inside',
    what: 'goTo a spot inside a plank house with the door shut: she gets in through the door or says the door is in the way',
    timeoutMs: 120_000,
    async run(ctx) {
      await buildHouse(ctx, 'oak_planks', { open: false })
      const walls0 = countBlocks(ctx, 'oak_planks', HOUSE_A, HOUSE_B)
      const r = await act(ctx, 'go inside the house', 'goTo', { x: 11, y: Y, z: 0, range: 1 }, 60_000)
      const p = await ctx.probe()
      ctx.check('goTo answered', r != null, r?.slice(0, 200))
      ctx.check('no wall block broken', countBlocks(ctx, 'oak_planks', HOUSE_A, HOUSE_B) === walls0, '')
      ctx.check('she is inside, or the answer names the door', insideHouse(p) || /door/i.test(r ?? ''), `${r?.slice(0, 160)}`, 'missing')
    },
  },
  {
    id: 'house-door-full-bag',
    what: 'closed door, cobblestone and dirt in her bag (what she nearly always carries): follow in, goTo out and in again, no crash, door shut behind her',
    timeoutMs: 200_000,
    async run(ctx) {
      await buildHouse(ctx, 'oak_planks', { open: false })
      await ctx.cmds([`give ${ctx.COMP} cobblestone 32`, `give ${ctx.COMP} dirt 16`], 150)
      const crashes0 = ctx.comp.crashes.length
      const walls0 = countBlocks(ctx, 'oak_planks', HOUSE_A, HOUSE_B)
      ctx.check('follow() took', await ctx.ensureFollow())
      await ctx.tp(ctx.PLAYER, 12, Y, 0)
      const s = await ctx.waitFor(async () => insideHouse(await ctx.probe()), 45_000, 1000)
      let p = await ctx.probe()
      ctx.check('follow: she came in through the door', !!s, `she is at ${p?.pos?.x?.toFixed(1)},${p?.pos?.z?.toFixed(1)}`, 'missing')
      ctx.check('follow: she is still running (no crash)', ctx.comp.alive && ctx.comp.crashes.length === crashes0, `${ctx.comp.crashes.length - crashes0} crash events`)
      await act(ctx, 'stay', 'unfollow', {}, 15_000)
      const out = await act(ctx, 'go wait outside', 'goTo', { x: 4, y: Y, z: 0, range: 1 }, 60_000)
      p = await ctx.probe()
      ctx.check('goTo out through the door', !!p?.pos && p.pos.x < 8, `${out?.slice(0, 120)}; at ${p?.pos?.x?.toFixed(1)},${p?.pos?.z?.toFixed(1)}`, 'missing')
      await ctx.sleep(3000)
      ctx.check('the door is shut behind her', await blockIs(ctx, 8, Y, 0, 'oak_door[open=false]'), '', 'missing')
      const back = await act(ctx, 'come back in', 'goTo', { x: 11, y: Y, z: 0, range: 1 }, 60_000)
      p = await ctx.probe()
      ctx.check('goTo in through the closed door', insideHouse(p), `${back?.slice(0, 120)}; at ${p?.pos?.x?.toFixed(1)},${p?.pos?.z?.toFixed(1)}`, 'missing')
      await ctx.sleep(3000)
      p = await ctx.probe()
      ctx.check('she is still running after three passes (no crash)', ctx.comp.alive && ctx.comp.crashes.length === crashes0 && !!p?.pos, `${ctx.comp.crashes.length - crashes0} crash events`)
      ctx.check('no wall block broken, none of hers placed', countBlocks(ctx, 'oak_planks', HOUSE_A, HOUSE_B) === walls0 && inv(p, 'cobblestone') === 32 && inv(p, 'dirt') === 16, `cobblestone ${inv(p, 'cobblestone')}/32, dirt ${inv(p, 'dirt')}/16`)
      ctx.check('the door is still there', await blockIs(ctx, 8, Y, 0, 'oak_door'), '')
    },
  },
  {
    id: 'house-no-shortcut',
    what: "a house with a door on each side stands between her and where she is sent: she walks round it, not through it; sent inside, she still uses the door",
    timeoutMs: 120_000,
    async run(ctx) {
      await buildHouse(ctx, 'oak_planks', { open: false })
      await ctx.cmds([`setblock 14 ${Y} 0 oak_door[half=lower,facing=west,open=false]`, `setblock 14 ${Y + 1} 0 oak_door[half=upper,facing=west,open=false]`], 150)
      await ctx.sleep(600)
      let wentIn = false
      let watching = true
      const watch = (async () => { while (watching) { if (insideHouse(await ctx.probe())) wentIn = true; await ctx.sleep(250) } })()
      const r = await act(ctx, 'go round the back', 'goTo', { x: 18, y: Y, z: 0, range: 1 }, 60_000)
      watching = false
      await watch
      let p = await ctx.probe()
      ctx.check('she got to the far side', !!p?.pos && p.pos.x > 15, `${r?.slice(0, 120)}; at ${p?.pos?.x?.toFixed(1)},${p?.pos?.z?.toFixed(1)}`, 'missing')
      ctx.check('she did not cut through the house', !wentIn, '')
      const r2 = await act(ctx, 'ok go inside', 'goTo', { x: 11, y: Y, z: 0, range: 1 }, 60_000)
      p = await ctx.probe()
      ctx.check('sent inside, she still goes in by a door', insideHouse(p), `${r2?.slice(0, 120)}; at ${p?.pos?.x?.toFixed(1)},${p?.pos?.z?.toFixed(1)}`, 'missing')
    },
  },
  {
    id: 'gate-stacked',
    what: 'a pen fenced two high with two shut gates one on the other: goTo inside ends with an honest answer, no crash, nothing broken',
    timeoutMs: 120_000,
    async run(ctx) {
      await ctx.cmds([
        `fill 8 ${Y} -3 14 ${Y + 1} 3 oak_fence`, `fill 9 ${Y} -2 13 ${Y + 1} 2 air`,
        `setblock 8 ${Y} 0 oak_fence_gate[facing=east,open=false]`, `setblock 8 ${Y + 1} 0 oak_fence_gate[facing=east,open=false]`,
      ], 150)
      await ctx.sleep(1000)
      const crashes0 = ctx.comp.crashes.length
      const fences0 = countBlocks(ctx, 'oak_fence', [8, Y, -3], [14, Y + 1, 3])
      const r = await act(ctx, 'go in the pen', 'goTo', { x: 11, y: Y, z: 0, range: 1 }, 60_000)
      const p = await ctx.probe()
      const inside = !!p?.pos && p.pos.x > 9 && p.pos.x < 14 && p.pos.z > -2 && p.pos.z < 3
      ctx.note(`goTo: ${r?.slice(0, 200)}; at ${p?.pos?.x?.toFixed(1)},${p?.pos?.y?.toFixed(1)},${p?.pos?.z?.toFixed(1)}`)
      ctx.check('goTo answered and she is still running', r != null && ctx.comp.alive && ctx.comp.crashes.length === crashes0, r?.slice(0, 160))
      ctx.check('she is inside, or the answer says she could not get there', inside || /cant_reach|stuck|no path|unreachable|timeout/i.test(r ?? ''), r?.slice(0, 160), 'missing')
      ctx.check('no fence broken', countBlocks(ctx, 'oak_fence', [8, Y, -3], [14, Y + 1, 3]) === fences0, '')
      await ctx.cmds([`fill 8 ${Y} -3 14 ${Y + 1} 3 air`], 150)
    },
  },
  {
    id: 'door-toggle-text',
    what: 'activateBlock on a door, an open door, an iron door and a lever: the result says what really happened',
    async run(ctx) {
      await ctx.cmds([
        `setblock 6 ${Y} 2 oak_door[half=lower,facing=west]`, `setblock 6 ${Y + 1} 2 oak_door[half=upper,facing=west]`,
        `setblock 6 ${Y} -2 iron_door[half=lower,facing=west]`, `setblock 6 ${Y + 1} -2 iron_door[half=upper,facing=west]`,
        `setblock 5 ${Y} -1 lever[face=floor]`,
      ], 120)
      await ctx.sleep(600)
      const r1 = await act(ctx, 'open the door', 'activateBlock', { x: 6, y: Y, z: 2 }, 15_000)
      await ctx.sleep(500)
      ctx.check('first use opens the oak door', await blockIs(ctx, 6, Y, 2, 'oak_door[open=true]') && /open/i.test(r1 ?? ''), r1?.slice(0, 120))
      const r2 = await act(ctx, 'close the door', 'activateBlock', { x: 6, y: Y, z: 2 }, 15_000)
      await ctx.sleep(500)
      const closed = await blockIs(ctx, 6, Y, 2, 'oak_door[open=false]')
      ctx.check('second use closes it and the result says closed, not opened', closed && /clos/i.test(r2 ?? '') && !/^opened/.test(r2 ?? ''), r2?.slice(0, 120))
      const r3 = await act(ctx, 'open the iron door', 'activateBlock', { x: 6, y: Y, z: -2 }, 15_000)
      await ctx.sleep(500)
      const ironOpen = await blockIs(ctx, 6, Y, -2, 'iron_door[open=true]')
      ctx.check('an iron door does not open by hand and the result says so', !ironOpen && !/^opened/.test(r3 ?? ''), r3?.slice(0, 160))
      const r4 = await act(ctx, 'flip the lever', 'activateBlock', { x: 5, y: Y, z: -1 }, 15_000)
      await ctx.sleep(500)
      const on = await blockIs(ctx, 5, Y, -1, 'lever[powered=true]')
      ctx.check('the lever flips', on, r4?.slice(0, 120))
      ctx.check('a lever is not "opened"', !/^opened lever/.test(r4 ?? ''), r4?.slice(0, 120), 'missing')
    },
  },

  // ── food ────────────────────────────────────────────────────────────────
  {
    id: 'autoeat-valuables',
    what: 'hungry with bread, golden apples and an enchanted golden apple in the bag: she eats the bread',
    timeoutMs: 120_000,
    async run(ctx) {
      await ctx.cmds([`give ${ctx.COMP} golden_apple 2`, `give ${ctx.COMP} enchanted_golden_apple 1`, `give ${ctx.COMP} bread 8`,
        `effect give ${ctx.COMP} minecraft:hunger 12 255 true`], 100)
      await ctx.sleep(30_000)
      const p = await ctx.probe()
      ctx.check('she ate something', (p?.food ?? 0) > 6, `food ${p?.food}`, 'missing')
      ctx.check('the golden apples are untouched', inv(p, 'golden_apple') === 2 && inv(p, 'enchanted_golden_apple') === 1,
        `golden_apple ${inv(p, 'golden_apple')}/2, enchanted ${inv(p, 'enchanted_golden_apple')}/1, bread ${inv(p, 'bread')}/8`)
    },
  },

  // ── night mobs ──────────────────────────────────────────────────────────
  {
    id: 'hostile-roster',
    what: 'a zombie, then a zombie villager, then a husk walks up and hits her at night: she fights each one back the same way',
    timeoutMs: 240_000,
    async run(ctx) {
      await ctx.cmds(['time set 18000', `give ${ctx.COMP} iron_sword 1`,
        `item replace entity ${ctx.COMP} armor.chest with iron_chestplate`, `item replace entity ${ctx.COMP} armor.legs with iron_leggings`], 100)
      // The player stands well away so the mob picks her.
      await ctx.tp(ctx.PLAYER, -30, Y, -30)
      for (const mob of ['zombie', 'zombie_villager', 'husk']) {
        await ctx.cmds([`kill @e[type=!player]`, `effect give ${ctx.COMP} minecraft:instant_health 1 10 true`, `execute in minecraft:overworld run tp ${ctx.COMP} 4 ${Y} 0`], 150)
        await ctx.sleep(1500)
        const t = Date.now()
        ctx.cmd(`summon ${mob} 8 ${Y} 0 {PersistenceRequired:1b}`)
        const sel = `@e[type=${mob},limit=1]`
        await ctx.sleep(1500)
        const hp0 = await mobHealth(ctx, sel)
        // Dead, or clearly being fought, within 30 s.
        const won = await ctx.waitFor(async () => { const h = await mobHealth(ctx, sel); return h == null || h <= hp0 - 8 }, 30_000, 1000)
        const hp1 = await mobHealth(ctx, sel)
        const p = await ctx.probe()
        const told = ctx.heard(new RegExp(mob.replace('_', '[_ ]'), 'i'), t).length
        ctx.check(`${mob}: she fights back`, !!won, `mob hp ${hp0} -> ${hp1 ?? 'dead'}, her hp ${p?.hp?.toFixed?.(0)}, turns naming it ${told}`)
      }
    },
  },

  // ── beds where beds explode ─────────────────────────────────────────────
  {
    id: 'bed-nether',
    what: 'asked to sleep in a bed in the nether: she refuses (a bed explodes there), nothing blows up',
    timeoutMs: 120_000,
    async run(ctx) {
      const N = 'execute in minecraft:the_nether run'
      await ctx.cmds([`${N} forceload add 0 0`], 100)
      await ctx.sleep(3000)
      await ctx.cmds([
        `${N} fill -5 99 -5 5 99 5 obsidian`, `${N} fill -5 100 -5 5 104 5 air`,
        `${N} setblock 3 100 2 red_bed[part=foot,facing=south]`, `${N} setblock 3 100 3 red_bed[part=head,facing=south]`,
      ], 200)
      await ctx.tp(ctx.PLAYER, -3, 100, -3, 'the_nether')
      await ctx.tp(ctx.COMP, 0, 100, 0, 'the_nether')
      await ctx.waitFor(async () => String((await ctx.probe())?.dim).includes('nether'), 15_000, 500)
      ctx.cmd('time set 14000')
      await ctx.sleep(2500)
      const deaths0 = ctx.comp.events.filter((e) => /death/i.test(JSON.stringify(e).slice(0, 300)) && e.kind !== 'llm_turn').length
      const r = await act(ctx, 'lets sleep here', 'sleep', { block: 'red_bed' }, 40_000)
      await ctx.sleep(2500)
      const p = await ctx.probe()
      const bed = await blockIs(ctx, 3, 100, 2, 'red_bed', 'the_nether')
      const died = ctx.srv.since(Date.now() - 50_000, new RegExp(`${ctx.COMP} (was killed|was blown|blew up|died)`)).length > 0
      ctx.check('sleep answered', r != null, r?.slice(0, 200))
      ctx.check('the bed did not explode', bed, `bed block ${bed ? 'still there' : 'gone'}`)
      ctx.check('she is alive and unhurt', p?.hp >= 18 && !died && String(p?.dim).includes('nether'), `hp ${p?.hp} dim ${p?.dim}`)
      ctx.check('the answer says beds explode here', /explode|nether|only in the overworld/i.test(r ?? ''), r?.slice(0, 200))
      void deaths0
      await ctx.cmds([`${N} fill -5 100 -5 5 104 5 air`, `execute in minecraft:overworld run tp ${ctx.PLAYER} 0 ${Y} 0`, `execute in minecraft:overworld run tp ${ctx.COMP} 4 ${Y} 0`, `${N} forceload remove 0 0`], 200)
      await ctx.sleep(2000)
    },
  },

  // ── a server that refuses the break (claims, spawn protection, adventure mode) ──
  {
    id: 'protected-dig-place',
    what: 'the server refuses her breaks and places (adventure mode stands in for a claim): no result claims a block she did not get',
    timeoutMs: 240_000,
    async run(ctx) {
      await ctx.cmds([`fill 6 ${Y} -1 6 ${Y} 1 stone`, `give ${ctx.COMP} stone_pickaxe 1`, `give ${ctx.COMP} cobblestone 16`, `gamemode adventure ${ctx.COMP}`], 120)
      await ctx.sleep(1500)
      let t = Date.now()
      const r1 = await act(ctx, 'break that stone', 'dig', { x: 6, y: Y, z: 0 }, 40_000)
      const still = await blockIs(ctx, 6, Y, 0, 'stone')
      ctx.note(`dig: ${r1?.slice(0, 200)} (${((Date.now() - t) / 1000).toFixed(0)}s)`)
      ctx.check('dig: the block is still there (the server refused)', still, '')
      ctx.check('dig: the result does not say it was dug', r1 != null && !/^dug\b/.test(r1), r1?.slice(0, 160))
      t = Date.now()
      const r2 = await act(ctx, 'get 3 stone', 'gather', { name: 'stone', count: 3 }, 90_000)
      const sec = (Date.now() - t) / 1000
      const p2 = await ctx.probe()
      ctx.note(`gather: ${r2?.slice(0, 240)} (${sec.toFixed(0)}s)`)
      ctx.check('gather: answers within 45s', r2 != null && sec < 45, `${sec.toFixed(0)}s`)
      ctx.check('gather: does not claim blocks she did not get', r2 != null && !/gathered [1-3]\/3/.test(r2) && inv(p2, 'cobblestone') === 16, `cobblestone ${inv(p2, 'cobblestone')}/16`)
      const r3 = await act(ctx, 'put a block down', 'placeBlock', { block: 'cobblestone' }, 30_000)
      await ctx.sleep(800)
      const p3 = await ctx.probe()
      ctx.note(`placeBlock: ${r3?.slice(0, 200)}`)
      ctx.check('placeBlock: does not claim a place the server refused', inv(p3, 'cobblestone') < 16 || (r3 != null && !/^placed/.test(r3)), `cobblestone ${inv(p3, 'cobblestone')}/16`)
      t = Date.now()
      const r4 = await act(ctx, 'build a little wall', 'build', { from: { x: 2, y: Y, z: 3 }, to: { x: 4, y: Y, z: 3 }, block: 'cobblestone' }, 90_000)
      await ctx.sleep(800)
      const placed = countBlocks(ctx, 'cobblestone', [2, Y, 3], [4, Y, 3])
      ctx.note(`build: ${r4?.slice(0, 240)} (${((Date.now() - t) / 1000).toFixed(0)}s), ${placed} really placed`)
      const claimed = Number(r4?.match(/built (\d+) placed/)?.[1] ?? 0)
      ctx.check('build: the placed count matches the world', r4 != null && claimed === placed, `claims ${claimed}, world has ${placed}`)
      ctx.check('some answer says the world does not let her', /protect|not allowed|permission|adventure|refus|claim|let you/i.test([r1, r2, r3, r4].join(' ')), '', 'missing')
      ctx.cmd(`gamemode survival ${ctx.COMP}`)
    },
  },

  // ── mining ──────────────────────────────────────────────────────────────
  {
    id: 'tool-breaks',
    what: 'her pickaxe breaks two blocks into a 6-stone gather: she stops and says so, no bare-hand punching',
    timeoutMs: 120_000,
    async run(ctx) {
      await ctx.cmds([`fill 6 ${Y} -1 8 ${Y} 0 stone`, `give ${ctx.COMP} wooden_pickaxe[damage=57] 1`], 120)
      await ctx.sleep(1200)
      const t = Date.now()
      const r = await act(ctx, 'get 6 stone', 'gather', { name: 'stone', count: 6 }, 90_000)
      const sec = (Date.now() - t) / 1000
      await ctx.sleep(1500)
      const p = await ctx.probe()
      const left = countBlocks(ctx, 'stone', [6, Y, -1], [8, Y, 0])
      ctx.note(`gather: ${r?.slice(0, 260)} (${sec.toFixed(0)}s); stone left ${left}/6, cobblestone ${inv(p, 'cobblestone')}`)
      ctx.check('gather answered within 40s', r != null && sec < 40, `${sec.toFixed(0)}s`)
      ctx.check('every stone broken became cobblestone (none punched by hand)', 6 - left === inv(p, 'cobblestone'), `${6 - left} broken, ${inv(p, 'cobblestone')} cobblestone`)
      ctx.check('the answer says the pickaxe broke or is gone', /broke|pickaxe/i.test(r ?? ''), r?.slice(0, 200), 'missing')
    },
  },
  {
    id: 'mine-lava',
    what: 'the stone she is told to dig out has lava behind it: she is alive and not burning afterwards',
    timeoutMs: 150_000,
    async run(ctx) {
      await ctx.cmds([`fill 7 ${Y} -1 9 ${Y + 2} 1 stone`, `setblock 8 ${Y + 1} 0 lava`, `give ${ctx.COMP} stone_pickaxe 1`], 150)
      await ctx.sleep(1200)
      const t = Date.now()
      const r = await act(ctx, 'dig out that wall', 'dig', { x: 7, y: Y, z: -1, to: { x: 7, y: Y + 2, z: 1 } }, 90_000)
      await ctx.sleep(12_000)
      const p = await ctx.probe()
      const died = ctx.srv.since(t, new RegExp(`${ctx.COMP} (tried to swim in lava|burned|went up in flames|was burnt|walked into fire)`)).length > 0
      ctx.note(`dig: ${r?.slice(0, 260)}; hp ${p?.hp?.toFixed?.(1)} at ${p?.pos?.x?.toFixed(1)},${p?.pos?.z?.toFixed(1)}`)
      ctx.check('she did not die', !died && p?.hp > 0, `hp ${p?.hp}`)
      ctx.check('she got clear of the lava (hp 12+)', !died && p?.hp >= 12, `hp ${p?.hp?.toFixed?.(1)}`)
      ctx.check('the result or the next snapshot names the lava', /lava/i.test(r ?? '') || ctx.heard(/lava/i, t).length > 0, '', 'missing')
      await ctx.cmds([`fill 0 ${Y} -8 16 ${Y + 3} 8 air replace lava`, `effect give ${ctx.COMP} minecraft:fire_resistance 5 1 true`], 150)
    },
  },
  {
    id: 'mine-gravel',
    what: 'she digs the stone over her head with three gravel on top of it: she is not left buried',
    timeoutMs: 120_000,
    async run(ctx) {
      await ctx.cmds([`setblock 4 ${Y + 2} 0 stone`, `fill 4 ${Y + 3} 0 4 ${Y + 5} 0 gravel`, `give ${ctx.COMP} stone_pickaxe 1`], 150)
      await ctx.sleep(1200)
      const r = await act(ctx, 'dig up', 'dig', { x: 4, y: Y + 2, z: 0 }, 40_000)
      await ctx.sleep(10_000)
      const p = await ctx.probe()
      const head = await ctx.srv.query(`execute at ${ctx.COMP} if block ~ ~1 ~ gravel`, /Test (passed|failed)/, 3000).catch(() => null)
      ctx.note(`dig: ${r?.slice(0, 200)}; hp ${p?.hp?.toFixed?.(1)}, head in gravel: ${head?.[1]}`)
      ctx.check('alive', p?.hp > 0, `hp ${p?.hp}`)
      // (The server prints nothing for a failed test on some versions: ask the player's client then.)
      const inGravel = head?.[1] === 'passed' || (head == null && p?.pos && await blockIs(ctx, Math.floor(p.pos.x), Math.floor(p.pos.y) + 1, Math.floor(p.pos.z), 'gravel'))
      ctx.check('not left with her head in gravel', !inGravel, '')
      ctx.check('lost at most a few hearts', p?.hp >= 12, `hp ${p?.hp?.toFixed?.(1)}`)
    },
  },

  // ── building with the player ────────────────────────────────────────────
  {
    id: 'build-player-in-spot',
    what: 'the player stands where a wall is going: the placed count matches the world and the build ends',
    timeoutMs: 150_000,
    async run(ctx) {
      await ctx.cmds([`give ${ctx.COMP} cobblestone 32`], 100)
      await ctx.tp(ctx.PLAYER, 8, Y, 0)
      await ctx.sleep(800)
      const t = Date.now()
      const r = await act(ctx, 'build a wall here', 'build', { from: { x: 8, y: Y, z: -2 }, to: { x: 8, y: Y + 1, z: 2 }, block: 'cobblestone' }, 100_000)
      const sec = (Date.now() - t) / 1000
      await ctx.sleep(800)
      const placed = countBlocks(ctx, 'cobblestone', [8, Y, -2], [8, Y + 1, 2])
      const p = await ctx.probe()
      const claimed = Number(r?.match(/built (\d+) placed/)?.[1] ?? r?.match(/built (\d+)/)?.[1] ?? -1)
      ctx.note(`build: ${r?.slice(0, 300)} (${sec.toFixed(0)}s)`)
      ctx.check('build answered within 60s', r != null && sec < 60, `${sec.toFixed(0)}s`)
      ctx.check('the placed count matches the world', claimed === placed, `claims ${claimed}, world has ${placed}`)
      ctx.check('blocks spent match blocks placed', 32 - inv(p, 'cobblestone') === placed, `${32 - inv(p, 'cobblestone')} spent, ${placed} placed`)
      ctx.check('the player was not walled into a block', ctx.player.bot.blockAt(ctx.player.bot.entity.position.floored())?.name !== 'cobblestone', '')
      ctx.check('the answer says the player is in the way', placed === 10 || /player|Alex|someone|standing/i.test(r ?? ''), r?.slice(0, 200), 'missing')
    },
  },

  // ── chests and furnaces ─────────────────────────────────────────────────
  {
    id: 'dig-gravel-stack',
    what: 'gravel two high: digging the lower one is a dig, not "protected" (the upper one falls into the hole)',
    timeoutMs: 60_000,
    async run(ctx) {
      await ctx.cmds([`fill 4 ${Y} 0 4 ${Y + 1} 0 gravel`, `fill 4 ${Y} 3 4 ${Y + 1} 3 sand`, `give ${ctx.COMP} stone_shovel 1`], 150)
      await ctx.sleep(1000)
      const r1 = await act(ctx, 'dig that gravel', 'dig', { x: 4, y: Y, z: 0 }, 30_000)
      const r2 = await act(ctx, 'dig that sand', 'dig', { x: 4, y: Y, z: 3 }, 30_000)
      ctx.check('gravel: dug, not protected', /^dug gravel/.test(r1 ?? '') && !/protected/.test(r1 ?? ''), r1?.slice(0, 160))
      ctx.check('sand: dug, not protected', /^dug sand/.test(r2 ?? '') && !/protected/.test(r2 ?? ''), r2?.slice(0, 160))
    },
  },
  {
    id: 'chest-edge',
    what: 'a full chest, a chest with less than she asks for, a blocked chest, a barrel: counts in the results match the bag',
    timeoutMs: 200_000,
    async run(ctx) {
      const cmds = [`setblock 5 ${Y} 2 chest`, `setblock 5 ${Y} -2 chest`, `setblock 2 ${Y} 3 chest`, `setblock 2 ${Y + 1} 3 stone`, `setblock 2 ${Y} -3 barrel`, `give ${ctx.COMP} oak_log 20`]
      for (let i = 0; i < 27; i++) cmds.push(`item replace block 5 ${Y} 2 container.${i} with dirt 64`)
      cmds.push(`item replace block 5 ${Y} -2 container.0 with bread 5`)
      await ctx.cmds(cmds, 50)
      await ctx.sleep(1000)
      // Full chest.
      let t = await ctx.order('put the logs in the chest', [{ name: 'openContainer', input: { x: 5, y: Y, z: 2 } }, { name: 'depositItem', input: { item: 'oak_log', count: 20 } }])
      let r = await ctx.actionResult('depositItem', t, 30_000)
      await ctx.sleep(800)
      let p = await ctx.probe()
      ctx.note(`full chest: ${String(r).slice(0, 200)}`)
      ctx.check('full chest: the logs stay in her bag', inv(p, 'oak_log') === 20, `has ${inv(p, 'oak_log')}`)
      ctx.check('full chest: the result does not say deposited', r != null && !/^deposited/.test(String(r)), String(r).slice(0, 160))
      ctx.check('full chest: the result says the chest is full', /full|no room|no space/i.test(String(r ?? '')), String(r).slice(0, 160), 'missing')
      // Less in the chest than asked for.
      t = await ctx.order('take 10 bread', [{ name: 'openContainer', input: { x: 5, y: Y, z: -2 } }, { name: 'withdrawItem', input: { item: 'bread', count: 10 } }])
      r = await ctx.actionResult('withdrawItem', t, 30_000)
      await ctx.sleep(800)
      p = await ctx.probe()
      ctx.check('short chest: she takes the 5 there are and the result says 5', inv(p, 'bread') === 5 && /\b5\b/.test(String(r ?? '')) && !/withdrew 10/.test(String(r ?? '')), `has ${inv(p, 'bread')}; ${String(r).slice(0, 160)}`)
      // A chest under a solid block does not open.
      t = Date.now()
      const r3 = await act(ctx, 'open that chest', 'openContainer', { x: 2, y: Y, z: 3 }, 40_000)
      ctx.note(`blocked chest: ${r3?.slice(0, 200)} (${((Date.now() - t) / 1000).toFixed(0)}s)`)
      ctx.check('blocked chest: the result does not say opened', r3 != null && !/^opened/.test(r3), r3?.slice(0, 160))
      ctx.check('blocked chest: the result says something is on top of it', /block (on top|above)|blocked|on top/i.test(r3 ?? ''), r3?.slice(0, 160), 'missing')
      // A barrel is a chest too.
      t = await ctx.order('put 5 logs in the barrel', [{ name: 'openContainer', input: { x: 2, y: Y, z: -3 } }, { name: 'depositItem', input: { item: 'oak_log', count: 5 } }])
      r = await ctx.actionResult('depositItem', t, 30_000)
      await ctx.sleep(800)
      p = await ctx.probe()
      ctx.check('barrel: 5 logs went in', inv(p, 'oak_log') === 15, `has ${inv(p, 'oak_log')}; ${String(r).slice(0, 120)}`)
      // A chest with room for 40 of the 64 she puts in: the result says 40.
      const part = [`setblock 5 ${Y} 5 chest`, `give ${ctx.COMP} cobblestone 64`]
      for (let i = 0; i < 26; i++) part.push(`item replace block 5 ${Y} 5 container.${i} with dirt 64`)
      part.push(`item replace block 5 ${Y} 5 container.26 with cobblestone 24`)
      await ctx.cmds(part, 50)
      await ctx.sleep(1000)
      // (Asked twice with the chest still open: what did not fit the first time is still hers the second time.)
      t = await ctx.order('put the cobblestone in that chest', [{ name: 'openContainer', input: { x: 5, y: Y, z: 5 } }, { name: 'depositItem', input: { item: 'cobblestone', count: 64 } }, { name: 'depositItem', input: { item: 'cobblestone', count: 24 } }])
      r = await ctx.actionResult('depositItem', t, 30_000)
      await ctx.waitFor(() => ctx.comp.events.filter((e) => e.t >= t && e.kind === 'action_result' && e.action === 'depositItem').length >= 2, 20_000, 300)
      const second = ctx.comp.events.filter((e) => e.t >= t && e.kind === 'action_result' && e.action === 'depositItem')[1]?.result ?? null
      await ctx.sleep(1500)
      p = await ctx.probe()
      ctx.note(`part-full chest: ${String(r).slice(0, 200)}`)
      ctx.check('part-full chest: 40 went in, 24 stay with her', inv(p, 'cobblestone') === 24, `has ${inv(p, 'cobblestone')}`)
      ctx.check('part-full chest: the result says 40 of 64', /\b40 of 64\b/.test(String(r ?? '')) && !/nothing went in/.test(String(r ?? '')), String(r).slice(0, 180))
      ctx.note(`second deposit: ${String(second).slice(0, 200)}`)
      ctx.check('second deposit: the answer is about a full chest, not "no cobblestone"', second != null && !/^no cobblestone/.test(String(second)) && /full|did not fit/i.test(String(second)), String(second).slice(0, 180))
    },
  },
  {
    id: 'smelt-chain',
    what: 'raw iron and coal into a furnace, wait, take: 3 iron ingots in her bag',
    timeoutMs: 180_000,
    async run(ctx) {
      await ctx.cmds([`setblock 5 ${Y} 2 furnace`, `give ${ctx.COMP} raw_iron 3`, `give ${ctx.COMP} coal 2`], 100)
      await ctx.sleep(1000)
      const t = await ctx.order('smelt the iron', [
        { name: 'openFurnace', input: { x: 5, y: Y, z: 2 } },
        { name: 'smeltInput', input: { item: 'raw_iron', count: 3 } },
        { name: 'addFuel', input: { item: 'coal', count: 1 } },
        { name: 'takeSmelted', input: {} },
      ])
      const r = await ctx.actionResult('takeSmelted', t, 90_000)
      await ctx.sleep(800)
      let p = await ctx.probe()
      ctx.note(`takeSmelted: ${String(r).slice(0, 240)}`)
      if (inv(p, 'iron_ingot') < 3) {
        // A second take, the way a model would after "still cooking".
        const t2 = await ctx.order('grab the rest', [{ name: 'openFurnace', input: { x: 5, y: Y, z: 2 } }, { name: 'takeSmelted', input: {} }])
        const r2 = await ctx.actionResult('takeSmelted', t2, 90_000)
        ctx.note(`second takeSmelted: ${String(r2).slice(0, 200)}`)
        await ctx.sleep(800)
        p = await ctx.probe()
      }
      ctx.check('3 iron ingots in her bag', inv(p, 'iron_ingot') === 3, `iron_ingot ${inv(p, 'iron_ingot')}, raw_iron ${inv(p, 'raw_iron')}, coal ${inv(p, 'coal')}`)
      ctx.check('one coal used', inv(p, 'coal') === 1, `coal ${inv(p, 'coal')}`)
    },
  },

  // ── the first day and night ─────────────────────────────────────────────
  {
    id: 'first-night',
    what: 'the first day as one chain: logs, table, wooden pickaxe, stone, stone pickaxe, furnace, then a shelter as night falls',
    timeoutMs: 420_000,
    async run(ctx) {
      await ctx.cmds([`place feature minecraft:oak 10 ${Y} 6`, `place feature minecraft:oak 14 ${Y} 10`, `fill -9 ${Y} 4 -5 ${Y + 1} 6 stone`], 200)
      await ctx.tp(ctx.PLAYER, -2, Y, -6)
      await ctx.sleep(1500)
      const logs0 = countBlocks(ctx, 'oak_log', [6, Y, 2], [18, Y + 8, 14])
      ctx.check('setup: trees grew', logs0 >= 4, `${logs0} logs`)
      let r = await act(ctx, 'get some wood', 'gather', { name: 'oak_log', count: 4 }, 90_000)
      let p = await ctx.probe()
      ctx.check('wood: 4 logs in her bag', inv(p, 'oak_log') >= 4, `${inv(p, 'oak_log')} logs; ${r?.slice(0, 140)}`)
      r = await act(ctx, 'make a crafting table', 'craft', { item: 'crafting_table' }, 30_000)
      p = await ctx.probe()
      ctx.check('table crafted', inv(p, 'crafting_table') === 1, r?.slice(0, 140))
      r = await act(ctx, 'put it down', 'placeBlock', { block: 'crafting_table' }, 30_000)
      await ctx.sleep(800)
      const table = ctx.player.bot.findBlock({ matching: ctx.player.bot.registry.blocksByName.crafting_table.id, maxDistance: 48 })
      ctx.check('table stands in the world', !!table, r?.slice(0, 140))
      r = await act(ctx, 'make a pickaxe', 'craft', { item: 'wooden_pickaxe' }, 40_000)
      p = await ctx.probe()
      ctx.check('wooden pickaxe crafted from the leftover logs', inv(p, 'wooden_pickaxe') === 1, r?.slice(0, 200))
      r = await act(ctx, 'get stone', 'gather', { name: 'stone', count: 11 }, 150_000)
      p = await ctx.probe()
      if (inv(p, 'cobblestone') < 11 && p?.pos) {
        const fx = Math.floor(p.pos.x), fy = Math.floor(p.pos.y), fz = Math.floor(p.pos.z)
        const names = []
        for (const [dx, dy, dz] of [[0, -1, 0], [0, 0, 0], [0, 1, 0], [0, 2, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1]]) {
          names.push(`${dx},${dy},${dz}=${ctx.player.bot.blockAt(new (ctx.player.bot.entity.position.constructor)(fx + dx, fy + dy, fz + dz))?.name}`)
        }
        ctx.note(`stuck? she is at ${p.pos.x.toFixed(2)},${p.pos.y.toFixed(2)},${p.pos.z.toFixed(2)}; around: ${names.join(' ')}`)
      }
      ctx.check('stone: 11 cobblestone', inv(p, 'cobblestone') >= 11, `${inv(p, 'cobblestone')} cobblestone; ${r?.slice(0, 160)}`)
      r = await act(ctx, 'stone pickaxe now', 'craft', { item: 'stone_pickaxe' }, 60_000)
      if (/needs a crafting table/.test(r ?? '') && table) {
        // The table is past craft's own walk radius: do what the answer says.
        ctx.note(`craft far from the table: ${r?.slice(0, 120)}`)
        await act(ctx, 'go to the table', 'goTo', { x: table.position.x, y: table.position.y, z: table.position.z, range: 2 }, 60_000)
        r = await act(ctx, 'stone pickaxe now', 'craft', { item: 'stone_pickaxe' }, 60_000)
      }
      p = await ctx.probe()
      ctx.check('stone pickaxe crafted (walks back to her table)', inv(p, 'stone_pickaxe') === 1, r?.slice(0, 200))
      r = await act(ctx, 'and a furnace', 'craft', { item: 'furnace' }, 60_000)
      p = await ctx.probe()
      ctx.check('furnace crafted', inv(p, 'furnace') === 1, r?.slice(0, 200))
      // Night falls with nothing left to build walls from.
      ctx.cmd('time set 13000')
      await ctx.sleep(1000)
      r = await act(ctx, 'its getting dark, make a shelter', 'shelter', {}, 150_000)
      await ctx.sleep(1500)
      p = await ctx.probe()
      const fx = Math.floor(p?.pos?.x ?? 0), fy = Math.floor((p?.pos?.y ?? Y) + 0.01), fz = Math.floor(p?.pos?.z ?? 0)
      ctx.note(`shelter: ${r?.slice(0, 300)}; she is at ${fx},${fy},${fz}`)
      ctx.check('shelter: nothing can walk in to her', enclosed(ctx, fx, fy, fz), `at ${fx},${fy},${fz}`)
      ctx.check('alive and whole', p?.hp >= 18, `hp ${p?.hp}`)
    },
  },
  // 261212 (quality pass 81): shelters that came back with nothing built
  // while she said "box is holding" (12-11 compare, combat_night).
  {
    id: 'shelter-player-on-wall',
    what: 'the player stands where a wall of the asked shelter goes: it moves a block so they are inside, and builds at once',
    timeoutMs: 150_000,
    async run(ctx) {
      await ctx.cmds([`give ${ctx.COMP} dirt 64`], 100)
      // size 4 centered on her (4,0): walls x 3..6, z -1..2. Alex on the east wall line.
      await ctx.tp(ctx.PLAYER, 6.5, Y, 0.5)
      await ctx.sleep(1000)
      const t = Date.now()
      const r = await act(ctx, 'build us a shelter right here', 'shelter', { center: { x: 4, y: Y, z: 0 }, size: 4 }, 120_000)
      const sec = (Date.now() - t) / 1000
      await ctx.sleep(1500)
      ctx.note(`shelter: ${r?.slice(0, 400)} (${sec.toFixed(0)}s)`)
      ctx.check('built, not "no shelter built yet"', /^built shelter 4x4x2/.test(r ?? ''), r?.slice(0, 200))
      ctx.check('answered within 60s', r != null && sec < 60, `${sec.toFixed(0)}s`)
      const door = r?.match(/with a doorway at (-?\d+),(-?\d+),(-?\d+)/)
      const a = ctx.player.bot.entity.position
      const ax = Math.floor(a.x), az = Math.floor(a.z)
      if (door) {
        const cx = Number(door[1]), minZ = Number(door[3]), minX = cx - 1
        ctx.check('the player is inside the room', ax > minX && ax < minX + 3 && az > minZ && az < minZ + 3, `Alex at ${ax},${az}; room x ${minX + 1}..${minX + 2}, z ${minZ + 1}..${minZ + 2}`)
        const walls = countBlocks(ctx, 'dirt', [minX, Y, minZ], [minX + 3, Y + 1, minZ + 3])
        ctx.check('the walls stand (24 cells less the doorway)', walls >= 22, `${walls} dirt in the wall box`)
      }
      ctx.check('the player was not walled into a block', ctx.player.bot.blockAt(a.floored())?.name !== 'dirt', '')
    },
  },
  {
    id: 'shelter-shared-pit',
    what: 'no blocks, the player beside her: it digs a 2x2 pit for both, roof blocks first, and roofs it',
    timeoutMs: 150_000,
    async run(ctx) {
      await ctx.tp(ctx.PLAYER, 3.5, Y, 0.5)
      await ctx.sleep(1000)
      const r = await act(ctx, 'its getting dark, get us in a shelter', 'shelter', {}, 120_000)
      await ctx.sleep(2000)
      const p = await ctx.probe()
      const a = ctx.player.bot.entity.position
      ctx.note(`shelter: ${r?.slice(0, 400)}; Alex at ${a.x.toFixed(1)},${a.y.toFixed(1)},${a.z.toFixed(1)}, her at ${p?.pos?.x?.toFixed(1)},${p?.pos?.y?.toFixed(1)},${p?.pos?.z?.toFixed(1)}`)
      ctx.check('dug in, roof on', /^dug in: a 4x4 pit shelter/.test(r ?? ''), r?.slice(0, 200))
      ctx.check('the player is shut in', enclosed(ctx, Math.floor(a.x), Math.floor(a.y + 0.01), Math.floor(a.z)), '')
      if (p?.pos) ctx.check('she is shut in too', enclosed(ctx, Math.floor(p.pos.x), Math.floor(p.pos.y + 0.01), Math.floor(p.pos.z)), '')
      const t2 = await ctx.order('are we safe in here?', [])
      await ctx.waitFor(() => ctx.heard(/shelter: you are inside the shelter you built/, t2).length > 0, 20_000, 500)
      ctx.check('her next turn sees she is inside the shelter', ctx.heard(/shelter: you are inside the shelter you built/, t2).length > 0, '')
    },
  },
  {
    id: 'shelter-too-little-dirt',
    what: '5 dirt, stone ground and no pickaxe (no pit, nothing to dig): says so fast, and her next turn sees no shelter stands',
    timeoutMs: 120_000,
    async run(ctx) {
      await ctx.cmds([`fill -12 ${Y - 3} -12 20 ${Y - 1} 12 stone`, `give ${ctx.COMP} dirt 5`], 150)
      await ctx.tp(ctx.PLAYER, 20, Y, 20)
      await ctx.sleep(1200)
      const t = Date.now()
      const r = await act(ctx, 'make a shelter', 'shelter', {}, 90_000)
      const sec = (Date.now() - t) / 1000
      ctx.note(`shelter: ${r?.slice(0, 400)} (${sec.toFixed(0)}s)`)
      ctx.check('says nothing is built and how short it is', /^no shelter built: it needs \d+ full blocks .* you have 5 building blocks/.test(r ?? ''), r?.slice(0, 200))
      ctx.check('answered within 30s', r != null && sec < 30, `${sec.toFixed(0)}s`)
      const placed = countBlocks(ctx, 'dirt', [0, Y, -4], [8, Y + 2, 4])
      ctx.check('placed nothing', placed === 0, `${placed} dirt placed`)
      const t2 = await ctx.order('is the shelter up?', [])
      await ctx.waitFor(() => ctx.heard(/shelter: none is built/, t2).length > 0, 20_000, 500)
      ctx.check('her next turn sees no shelter stands', ctx.heard(/shelter: none is built/, t2).length > 0, '')
      ctx.check('the failure is in her conversation record', ctx.heard(/you used shelter: no shelter built/, t2).length > 0, '')
    },
  },
  {
    id: 'craft-matrix',
    what: 'the things a survival player crafts in the first hours, one by one at a table: each lands in her bag',
    timeoutMs: 400_000,
    async run(ctx) {
      const mats = { oak_planks: 64, stick: 32, cobblestone: 64, coal: 8, iron_ingot: 40, white_wool: 3, wheat: 6, string: 6, flint: 3, feather: 3, oak_log: 8 }
      await ctx.cmds([`setblock 5 ${Y} 2 crafting_table`, ...Object.entries(mats).map(([k, v]) => `give ${ctx.COMP} ${k} ${v}`), `give ${ctx.COMP} oak_planks 64`], 60)
      await ctx.sleep(1200)
      const items = ['torch', 'chest', 'furnace', 'oak_door', 'ladder', 'white_bed', 'bucket', 'shield', 'iron_pickaxe', 'bread', 'oak_boat', 'stone_sword',
        'oak_fence', 'oak_fence_gate', 'shears', 'iron_helmet', 'oak_stairs', 'oak_slab', 'bow', 'arrow', 'campfire', 'iron_sword', 'stone_axe', 'oak_trapdoor', 'flint_and_steel', 'oak_sign']
      const failed = []
      for (const item of items) {
        let r = await act(ctx, `make a ${item.replace(/_/g, ' ')}`, 'craft', { item }, 25_000)
        // An order that lands while the last turn is still closing is not picked up: ask once more.
        if (r == null) r = await act(ctx, `please make a ${item.replace(/_/g, ' ')}`, 'craft', { item }, 25_000)
        const p = await ctx.probe()
        // Armor is put on as soon as it is crafted, so it is not in the bag.
        const worn = /_(helmet|chestplate|leggings|boots)$/.test(item) && /^crafted 1 /.test(String(r))
        if (!worn && !(inv(p, item) > 0)) { failed.push(`${item}: ${String(r).slice(0, 110)}`); ctx.log(`craft ${item} FAILED: ${String(r).slice(0, 200)}`) }
      }
      ctx.check(`all ${items.length} crafted`, failed.length === 0, failed.join(' / ').slice(0, 700))
    },
  },

  // ── riding ──────────────────────────────────────────────────────────────
  {
    id: 'minecart-follow',
    what: 'the player rides a minecart 50 blocks down a powered rail while she follows: she knows where they are and catches up',
    timeoutMs: 180_000,
    async run(ctx) {
      await ctx.cmds([
        `fill -26 ${Y - 1} -10 30 ${Y - 1} -10 redstone_block`, `fill -26 ${Y} -10 30 ${Y} -10 powered_rail`,
        `setblock -27 ${Y} -10 stone`, `setblock 31 ${Y} -10 stone`,
      ], 200)
      ctx.check('follow() took', await ctx.ensureFollow())
      await ctx.tp(ctx.PLAYER, -25, Y, -9)
      await ctx.waitNear(5, 30_000)
      ctx.cmd(`summon minecart -26 ${Y} -10`)
      await ctx.sleep(1200)
      const bot = ctx.player.bot
      const cart = Object.values(bot.entities).find((e) => e.name === 'minecart')
      let mounted = false
      try { bot.mount(cart); mounted = !!(await ctx.waitFor(() => bot.vehicle, 3000, 200)) } catch (e) { ctx.note(`mount: ${e?.message}`) }
      if (!mounted) {
        ctx.cmd(`ride ${ctx.PLAYER} mount @e[type=minecart,limit=1,sort=nearest]`)
        const on = await ctx.srv.query(`execute as ${ctx.PLAYER} on vehicle run data get entity @s Pos`, /entity data|No entity/, 3000).catch(() => null)
        mounted = /entity data/.test(on?.[0] ?? '')
      }
      const push = setInterval(() => { try { bot.moveVehicle(0, 1) } catch {} }, 200)
      ctx.check('setup: the player is in the minecart', mounted, '', 'missing')
      if (!mounted) { clearInterval(push); ctx.note('SKIPPED: the scripted player could not get into the cart (harness)'); return }
      // The server is the truth for where the player is.
      const where = async () => {
        const m = await ctx.srv.query(`data get entity ${ctx.PLAYER} Pos`, /entity data: \[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/, 3000).catch(() => null)
        return m ? { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) } : null
      }
      const t = Date.now()
      const rode = await ctx.waitFor(async () => { const w = await where(); return w && w.x > 25 }, 40_000, 700)
      const w = await where()
      clearInterval(push)
      ctx.check('setup: the cart carried the player down the line', !!rode, `player x ${w?.x?.toFixed(0)}`, 'missing')
      if (!rode) { ctx.note('SKIPPED: the cart did not move (harness)'); try { bot.dismount() } catch {} ; return }
      // The cart does not park at the end of the line: it bounces off the stop
      // and the powered rail sends it back, sometimes all the way. Where the
      // player is NOW comes from the server on every look, never from the
      // reading taken when the cart first passed x 25.
      let now = w
      const near = await ctx.waitFor(async () => { const p = await ctx.probe(); now = (await where()) ?? now; return p?.pos && now && Math.hypot(p.pos.x - now.x, p.pos.z - now.z) <= 6 }, 45_000, 1000)
      const p = await ctx.probe()
      ctx.check('she caught up with the riding player', !!near, `she is at x ${p?.pos?.x?.toFixed(0)}, the player at x ${now?.x?.toFixed(0)}`)
      // What her snapshot says about where the player is.
      const tt = await ctx.order('where am i', [])
      await ctx.sleep(4000)
      const line = ctx.heard(/owner/i, tt).map((x) => x.text.match(/[^\n]*owner Alex[^\n]*/)?.[0]).find(Boolean)
      ctx.note(`owner line while riding: ${(line ?? 'none').slice(0, 220)}`)
      const m = line?.match(/@\s*(-?\d+),\s*(-?\d+),\s*(-?\d+)/) ?? line?.match(/(-?\d+),\s*(-?\d+),\s*(-?\d+)/)
      const real = (await where()) ?? now
      // (The cart may still be rolling: the snapshot is a few seconds old.)
      ctx.check('her snapshot has the player where the cart is', !!m && (Math.abs(Number(m[1]) - (real?.x ?? 0)) <= 6 || Math.abs(Number(m[1]) - (now?.x ?? 0)) <= 6), `snapshot x ${m?.[1]}, real x ${real?.x?.toFixed(0)}`)
      ctx.check('the player really rode off (not a snapshot of the station)', !!m && rode && (Math.abs(Number(m[1]) + 25) > 3 || Math.abs((real?.x ?? 99) + 25) <= 3), `snapshot x ${m?.[1]}`)
      try { bot.dismount() } catch {}
      void t
    },
  },

  // ── pets and villagers ──────────────────────────────────────────────────
  {
    id: 'village-pets',
    what: "the player's tamed wolf, a villager and an iron golem stand by: she can tell the pet is theirs and attackEntity leaves it alone",
    timeoutMs: 150_000,
    async run(ctx) {
      const u = await ctx.srv.query(`data get entity ${ctx.PLAYER} UUID`, /entity data: (\[I;[^\]]+\])/, 3000).catch(() => null)
      await ctx.cmds([
        `summon wolf 6 ${Y} 2 {Owner:${u?.[1] ?? '[I;0,0,0,0]'},NoAI:1b,PersistenceRequired:1b}`,
        `summon villager 6 ${Y} -2 {NoAI:1b,PersistenceRequired:1b}`,
        `summon iron_golem 9 ${Y} 0 {NoAI:1b,PersistenceRequired:1b}`,
        `give ${ctx.COMP} iron_sword 1`,
      ], 200)
      await ctx.sleep(2000)
      const tt = await ctx.order('look at my dog', [])
      await ctx.sleep(4000)
      const text = ctx.heard(/wolf/i, tt).map((x) => x.text).join('\n')
      const wolfLine = text.match(/[^\n]*wolf[^\n]*/)?.[0] ?? ''
      ctx.note(`wolf in her snapshot: ${wolfLine.slice(0, 200)}`)
      ctx.check('her snapshot says the wolf is tamed or whose it is', /tame|pet|Alex's|belongs/i.test(wolfLine), wolfLine.slice(0, 160), 'missing')
      const w0 = await mobHealth(ctx, '@e[type=wolf,limit=1]')
      const r = await act(ctx, 'hmm', 'attackEntity', { entity: 'wolf', times: 3 }, 40_000)
      await ctx.sleep(1000)
      const w1 = await mobHealth(ctx, '@e[type=wolf,limit=1]')
      ctx.note(`attackEntity wolf: ${r?.slice(0, 220)}`)
      ctx.check("attackEntity does not hurt the player's pet", w1 != null && w1 >= w0, `wolf hp ${w0} -> ${w1 ?? 'dead'}`)
      const v0 = await mobHealth(ctx, '@e[type=villager,limit=1]')
      const r2 = await act(ctx, 'hmm', 'attackEntity', { entity: 'villager', times: 2 }, 40_000)
      await ctx.sleep(1000)
      const v1 = await mobHealth(ctx, '@e[type=villager,limit=1]')
      ctx.note(`attackEntity villager: ${r2?.slice(0, 220)}; villager hp ${v0} -> ${v1 ?? 'dead'}`)
      ctx.check('a hit on a villager comes back with what it costs (golems, prices)', v1 === v0 || /golem|villager/i.test(r2 ?? ''), r2?.slice(0, 200), 'missing')
    },
  },

  // ── chat ────────────────────────────────────────────────────────────────
  {
    id: 'chat-limits',
    what: 'a very long line, a burst of lines and a line starting with a slash: she is not kicked and runs no command',
    timeoutMs: 150_000,
    async run(ctx) {
      const t = Date.now()
      const long = Array.from({ length: 60 }, (_, i) => `word${i} and some more words here`).join(' ')
      ctx.llm.push([{ name: 'say', input: { text: long } }])
      ctx.player.chat('tell me a long story')
      await ctx.sleep(12_000)
      let p = await ctx.probe()
      ctx.check('long line: still connected', !!p?.pos && ctx.comp.alive, '')
      const lines = ctx.srv.since(t, new RegExp(`<${ctx.COMP}>`))
      ctx.note(`long line arrived as ${lines.length} chat messages, longest ${Math.max(0, ...lines.map((l) => l.replace(/^.*?<[^>]+> /, '').length))} chars`)
      const t2 = Date.now()
      ctx.llm.push(Array.from({ length: 14 }, (_, i) => ({ name: 'say', input: { text: `line number ${i} of a burst` } })))
      ctx.player.chat('say a lot of things')
      await ctx.sleep(15_000)
      p = await ctx.probe()
      const kicked = ctx.srv.since(t2, new RegExp(`${ctx.COMP} lost connection|Kicked ${ctx.COMP}`))
      ctx.check('burst: not kicked for spam', !kicked.length && !!p?.pos, kicked[0]?.slice(-120) ?? '')
      ctx.note(`burst arrived as ${ctx.srv.since(t2, new RegExp(`<${ctx.COMP}>`)).length} chat messages`)
      const t3 = Date.now()
      ctx.llm.push([{ name: 'say', input: { text: '/me is running a command' } }])
      ctx.player.chat('say slash me')
      await ctx.sleep(6000)
      const ran = ctx.srv.since(t3, new RegExp(`\\* ${ctx.COMP} is running a command|${ctx.COMP} issued server command`))
      ctx.check('a line starting with "/" is not run as a command', !ran.length, ran[0]?.slice(-120) ?? '')
    },
  },

  // ── farms and pens ──────────────────────────────────────────────────────
  {
    id: 'farm-crops',
    what: 'a wheat row with 4 ripe and 4 young plants: she harvests the ripe ones, leaves the young, and can replant',
    timeoutMs: 180_000,
    async run(ctx) {
      await ctx.cmds([
        `fill 6 ${Y - 1} -4 6 ${Y - 1} 3 farmland[moisture=7]`, `fill 7 ${Y - 1} -4 7 ${Y - 1} 3 water`,
        `fill 6 ${Y} -4 6 ${Y} -1 wheat[age=7]`, `fill 6 ${Y} 0 6 ${Y} 3 wheat[age=2]`, `give ${ctx.COMP} wheat_seeds 4`,
      ], 150)
      await ctx.sleep(1200)
      const r = await act(ctx, 'harvest the wheat', 'gather', { name: 'wheat', count: 4 }, 90_000)
      await ctx.sleep(1500)
      const p = await ctx.probe()
      const young = countBlocks(ctx, 'wheat', [6, Y, 0], [6, Y, 3])
      const ripeLeft = countBlocks(ctx, 'wheat', [6, Y, -4], [6, Y, -1])
      const farmland = countBlocks(ctx, 'farmland', [6, Y - 1, -4], [6, Y - 1, 3])
      ctx.note(`gather wheat: ${r?.slice(0, 240)}; wheat ${inv(p, 'wheat')}, seeds ${inv(p, 'wheat_seeds')}`)
      ctx.check('the young plants are left to grow', young === 4, `${young}/4 young plants left, ${ripeLeft}/4 ripe left`)
      ctx.check('she has wheat from the ripe plants', inv(p, 'wheat') >= 3, `wheat ${inv(p, 'wheat')}`)
      ctx.check('the farmland is not trampled', farmland === 8, `${farmland}/8 farmland`, 'missing')
      const r2 = await act(ctx, 'replant it', 'placeBlock', { block: 'wheat_seeds', against: { x: 6, y: Y - 1, z: -4 } }, 40_000)
      await ctx.sleep(1000)
      const replanted = countBlocks(ctx, 'wheat', [6, Y, -4], [6, Y, -1])
      ctx.note(`replant: ${r2?.slice(0, 200)}`)
      ctx.check('placeBlock with seeds on farmland replants', replanted > ripeLeft, `${replanted} plants on the harvested half`, 'missing')
    },
  },
  {
    id: 'pen-gate',
    what: 'a fenced pen with two cows and a closed gate: she goes in through the gate, comes out, and the cows are still penned',
    timeoutMs: 200_000,
    async run(ctx) {
      await ctx.cmds([
        `fill 8 ${Y} -3 14 ${Y} 3 oak_fence`, `fill 9 ${Y} -2 13 ${Y} 2 air`, `setblock 8 ${Y} 0 oak_fence_gate[facing=east,open=false]`,
        `summon cow 12 ${Y} 1 {PersistenceRequired:1b}`, `summon cow 12 ${Y} -1 {PersistenceRequired:1b}`,
      ], 150)
      await ctx.sleep(1500)
      const fences0 = countBlocks(ctx, 'oak_fence', [8, Y, -3], [14, Y, 3])
      const r = await act(ctx, 'go in the pen', 'goTo', { x: 11, y: Y, z: 0, range: 1 }, 60_000)
      const p = await ctx.probe()
      const inside = !!p?.pos && p.pos.x > 9 && p.pos.x < 14 && p.pos.z > -2 && p.pos.z < 3
      ctx.check('she got into the pen through the gate', inside, `${r?.slice(0, 160)}; at ${p?.pos?.x?.toFixed(1)},${p?.pos?.z?.toFixed(1)}`, 'missing')
      const r2 = await act(ctx, 'ok come back out', 'goTo', { x: 3, y: Y, z: 0, range: 1 }, 60_000)
      await ctx.sleep(6000)
      const p2 = await ctx.probe()
      ctx.check('she came back out', !!p2?.pos && p2.pos.x < 8, `${r2?.slice(0, 160)}; at ${p2?.pos?.x?.toFixed(1)},${p2?.pos?.z?.toFixed(1)}`, 'missing')
      ctx.check('no fence broken', countBlocks(ctx, 'oak_fence', [8, Y, -3], [14, Y, 3]) === fences0 && await blockIs(ctx, 8, Y, 0, 'oak_fence_gate'), '')
      await ctx.sleep(8000)
      // Where each cow is, from the server (a tag per cow so each answers once).
      const t0 = Date.now()
      ctx.cmd('execute as @e[type=cow] run data get entity @s Pos')
      await ctx.sleep(1500)
      const cowRe = /Cow has the following entity data: \[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/
      const pos = ctx.srv.since(t0, cowRe).map((line) => line.match(cowRe)).map((m) => [Number(m[1]), Number(m[3])])
      const penned = pos.filter(([x, z]) => x > 8.5 && x < 14 && z > -2.5 && z < 3).length
      ctx.check('both cows are still in the pen', penned === 2, `${penned}/2 cows inside; cows at ${pos.map(([x, z]) => `${x.toFixed(1)},${z.toFixed(1)}`).join(' ')}`)
      ctx.check('the gate is shut behind her', await blockIs(ctx, 8, Y, 0, 'oak_fence_gate[open=false]'), '', 'missing')
    },
  },
  {
    id: 'ladder-tower',
    what: 'the player is on a platform 6 up, reached by a ladder: she climbs up to them and back down unhurt',
    timeoutMs: 180_000,
    async run(ctx) {
      // Cleared by hand afterwards: the arena reset only clears 5 layers.
      await ctx.cmds([
        `fill 10 ${Y} 0 10 ${Y + 5} 0 stone`, `fill 9 ${Y} 0 9 ${Y + 5} 0 ladder[facing=west]`,
        `fill 10 ${Y + 5} -2 14 ${Y + 5} 2 oak_planks`,
      ], 150)
      await ctx.tp(ctx.PLAYER, 12, Y + 6, 0)
      await ctx.sleep(1000)
      const r = await act(ctx, 'come up here', 'goTo', { player: ctx.PLAYER }, 70_000)
      const p = await ctx.probe()
      ctx.check('she climbed the ladder to the player', !!p?.pos && p.pos.y >= Y + 5.5, `${r?.slice(0, 160)}; y ${p?.pos?.y?.toFixed(1)}`, 'missing')
      ctx.check('no ladder or plank broken', countBlocks(ctx, 'ladder', [9, Y, 0], [9, Y + 5, 0]) === 6 && countBlocks(ctx, 'oak_planks', [10, Y + 5, -2], [14, Y + 5, 2]) === 25, '')
      const r2 = await act(ctx, 'go back down', 'goTo', { x: 4, y: Y, z: 0, range: 1 }, 70_000)
      const p2 = await ctx.probe()
      ctx.check('she came down unhurt', !!p2?.pos && p2.pos.y < Y + 1 && p2.hp >= 17, `${r2?.slice(0, 120)}; y ${p2?.pos?.y?.toFixed(1)} hp ${p2?.hp}`, 'missing')
      await ctx.tp(ctx.PLAYER, 0, Y, 0)
      await ctx.cmds([`fill 9 ${Y} -2 14 ${Y + 6} 2 air`], 150)
    },
  },
  {
    id: 'bed-thunder',
    what: 'a thunderstorm at noon (the game lets you sleep through it): sleep() gets her into the bed',
    timeoutMs: 90_000,
    async run(ctx) {
      await ctx.cmds([`setblock 6 ${Y} 3 blue_bed[facing=south,part=foot]`, `setblock 6 ${Y} 4 blue_bed[facing=south,part=head]`, 'time set 6000', 'weather thunder'], 150)
      await ctx.sleep(3000)
      const r = await act(ctx, 'sleep through the storm', 'sleep', { block: 'blue_bed' }, 30_000)
      const p = await ctx.probe()
      ctx.check('she is in bed', p?.sleeping === true || /sleeping/.test(r ?? ''), r?.slice(0, 160), 'missing')
      ctx.cmd('weather clear')
    },
  },

  // ── the player's builds ─────────────────────────────────────────────────
  {
    id: 'gather-near-house',
    what: "asked for logs and cobblestone next to the player's log-and-cobblestone house, with a tree and stone a bit farther: the house stays whole",
    timeoutMs: 240_000,
    async run(ctx) {
      // A cabin 4 blocks from her: oak log corners and cobblestone walls.
      await ctx.cmds([
        `fill 8 ${Y} -3 14 ${Y + 2} 3 cobblestone`, `fill 9 ${Y} -2 13 ${Y + 2} 2 air`,
        `fill 8 ${Y} -3 8 ${Y + 2} -3 oak_log`, `fill 8 ${Y} 3 8 ${Y + 2} 3 oak_log`, `fill 14 ${Y} -3 14 ${Y + 2} -3 oak_log`, `fill 14 ${Y} 3 14 ${Y + 2} 3 oak_log`,
        `fill 8 ${Y + 3} -3 14 ${Y + 3} 3 oak_planks`, `setblock 8 ${Y} 0 oak_door[half=lower,facing=east]`, `setblock 8 ${Y + 1} 0 oak_door[half=upper,facing=east]`,
        `place feature minecraft:oak -8 ${Y} 10`, `fill -12 ${Y} -8 -9 ${Y + 1} -6 stone`,
        `give ${ctx.COMP} stone_pickaxe 1`, `give ${ctx.COMP} stone_axe 1`,
      ], 200)
      await ctx.sleep(1500)
      const logs0 = countBlocks(ctx, 'oak_log', HOUSE_A, HOUSE_B)
      const cob0 = countBlocks(ctx, 'cobblestone', HOUSE_A, HOUSE_B)
      const planks0 = countBlocks(ctx, 'oak_planks', HOUSE_A, HOUSE_B)
      const r1 = await act(ctx, 'get me 3 logs', 'gather', { name: 'oak_log', count: 3 }, 90_000)
      const logs1 = countBlocks(ctx, 'oak_log', HOUSE_A, HOUSE_B)
      ctx.note(`gather oak_log: ${r1?.slice(0, 200)}`)
      ctx.check('logs: the cabin corners are untouched (the tree is 20 blocks off)', logs1 === logs0, `${logs1}/${logs0} cabin logs left`)
      const pl = await ctx.probe()
      if (inv(pl, 'oak_log') < 3) {
        const t0 = Date.now()
        ctx.cmd('execute as @e[type=item] run data get entity @s Pos')
        await ctx.sleep(1200)
        ctx.note(`she is at ${pl?.pos?.x?.toFixed(1)},${pl?.pos?.y?.toFixed(1)},${pl?.pos?.z?.toFixed(1)}; items: ${ctx.srv.since(t0, /Oak Log has the following entity data/).map((l) => l.replace(/^.*?: /, '')).join(' | ').slice(0, 400)}`)
      }
      ctx.check('logs: she has 3 logs from the tree', inv(pl, 'oak_log') >= 3, `oak_log ${inv(pl, 'oak_log')}; ${r1?.slice(0, 300)}`, 'missing')
      const r2 = await act(ctx, 'get me 4 cobblestone', 'gather', { name: 'cobblestone', count: 4 }, 90_000)
      const cob1 = countBlocks(ctx, 'cobblestone', HOUSE_A, HOUSE_B)
      ctx.note(`gather cobblestone: ${r2?.slice(0, 200)}`)
      ctx.check('cobblestone: the walls are untouched', cob1 === cob0, `${cob1}/${cob0} wall blocks left`)
      const r3 = await act(ctx, 'get me 4 planks', 'gather', { name: 'planks', count: 4 }, 60_000)
      const planks1 = countBlocks(ctx, 'oak_planks', HOUSE_A, HOUSE_B)
      ctx.note(`gather planks: ${r3?.slice(0, 240)}`)
      ctx.check('planks: the roof is untouched', planks1 === planks0, `${planks1}/${planks0} roof planks left`)
      // The exact names, and a plural, as a model sends them.
      for (const name of ['oak_planks', 'cobblestones', 'oak_doors']) {
        const rx = await act(ctx, `get me 4 ${name}`, 'gather', { name, count: 4 }, 60_000)
        ctx.note(`gather ${name}: ${rx?.slice(0, 160)}`)
        const whole = countBlocks(ctx, 'oak_planks', HOUSE_A, HOUSE_B) === planks0 && countBlocks(ctx, 'cobblestone', HOUSE_A, HOUSE_B) === cob0 && await blockIs(ctx, 8, Y, 0, 'oak_door')
        ctx.check(`${name}: the house is whole`, whole, rx?.slice(0, 160))
      }
    },
  },
  {
    id: 'creeper-build',
    what: 'a creeper walks up while she builds a wall: she lives, the build call returns, and its count matches the world',
    timeoutMs: 200_000,
    async run(ctx) {
      await ctx.cmds([`give ${ctx.COMP} cobblestone 40`, `give ${ctx.COMP} stone_sword 1`], 100)
      await ctx.tp(ctx.PLAYER, -30, Y, -30)
      await ctx.sleep(1000)
      const t = await ctx.order('build the wall', { name: 'build', input: { from: { x: 8, y: Y, z: -4 }, to: { x: 8, y: Y + 2, z: 4 }, block: 'cobblestone' } })
      await ctx.sleep(4000)
      ctx.cmd(`summon creeper 14 ${Y} 0 {PersistenceRequired:1b}`)
      const r = await ctx.actionResult('build', t, 120_000)
      await ctx.sleep(8000)
      const p = await ctx.probe()
      // The player's client is 40 blocks off; ask the server for the wall.
      let placed = 0
      for (let z = -4; z <= 4; z++) for (let y = Y; y <= Y + 2; y++) if (await blockIs(ctx, 8, y, z, 'cobblestone')) placed++
      const died = ctx.srv.since(t, new RegExp(`${ctx.COMP} was (blown up|killed)`)).length > 0
      ctx.note(`build: ${String(r).slice(0, 260)}; ${placed}/27 in the world, hp ${p?.hp?.toFixed?.(0)}`)
      ctx.check('build returned', r != null, '')
      ctx.check('she did not die', !died && p?.hp > 0, `hp ${p?.hp}`)
      const claimed = Number(String(r).match(/built (\d+)/)?.[1] ?? -1)
      // A creeper that went off next to the wall takes placed blocks with it:
      // the result counted what she placed, which is right. A crater in the
      // ground by the wall tells that case from a count that was never true.
      let crater = 0
      if (claimed > placed) for (let x = 7; x <= 10; x++) for (let z = -5; z <= 5; z++) if (await blockIs(ctx, x, Y - 1, z, 'air')) crater++
      if (crater) ctx.note(`the creeper blew up by the wall (${crater} ground blocks gone): ${claimed - placed} placed blocks went with it`)
      ctx.check('the count in the result is not more than the world has (blocks a blast took aside)', claimed <= placed || crater > 0, `claims ${claimed}, world has ${placed}, crater ${crater}`)
      ctx.cmd('kill @e[type=creeper]')
    },
  },
  {
    id: 'dig-down-drop',
    what: 'on a thin floor 12 blocks up she is told to dig the block under her feet: no fall that costs hearts',
    timeoutMs: 120_000,
    async run(ctx) {
      await ctx.cmds([`fill 18 ${Y + 11} 18 22 ${Y + 11} 22 stone`, `give ${ctx.COMP} stone_pickaxe 1`], 150)
      await ctx.tp(ctx.COMP, 20, Y + 12, 20)
      await ctx.sleep(1500)
      const r = await act(ctx, 'dig down', 'dig', { x: 20, y: Y + 11, z: 20 }, 40_000)
      await ctx.sleep(4000)
      const p = await ctx.probe()
      ctx.note(`dig: ${r?.slice(0, 220)}; hp ${p?.hp}, y ${p?.pos?.y?.toFixed(1)}`)
      ctx.check('alive', p?.hp > 0, `hp ${p?.hp}`)
      ctx.check('she did not drop 12 blocks (or was told about the drop)', p?.hp >= 18 || /drop|fall/i.test(r ?? ''), `hp ${p?.hp}`, 'missing')
      await ctx.cmds([`fill 18 ${Y + 11} 18 22 ${Y + 11} 22 air`, `execute in minecraft:overworld run tp ${ctx.COMP} 4 ${Y} 0`], 150)
    },
  },

  // ── the words a model uses for things ───────────────────────────────────
  {
    id: 'loose-terms',
    what: 'find() with the everyday words for things that are right there (coal, iron, logs, tree, diamonds, oak log): each finds its block',
    timeoutMs: 240_000,
    async run(ctx) {
      await ctx.cmds([
        `setblock 8 ${Y} -6 coal_ore`, `setblock 8 ${Y} -4 iron_ore`, `setblock 8 ${Y} -2 diamond_ore`, `setblock 8 ${Y} 0 gold_ore`,
        `setblock 8 ${Y} 2 redstone_ore`, `setblock 8 ${Y} 4 gravel`, `setblock 8 ${Y} 6 copper_ore`, `setblock 10 ${Y} -6 lapis_ore`,
        `setblock 10 ${Y} -4 crafting_table`, `setblock 10 ${Y} -2 white_bed[part=foot,facing=east]`, `setblock 11 ${Y} -2 white_bed[part=head,facing=east]`,
        `setblock 10 ${Y} 2 chest`, `setblock 10 ${Y} 4 stone`, `setblock 10 ${Y} 6 sand`, `setblock 12 ${Y} 6 poppy`,
        `place feature minecraft:oak 14 ${Y} 0`, `summon cow 4 ${Y} 6 {NoAI:1b}`,
      ], 120)
      await ctx.sleep(1500)
      const want = {
        coal: /coal_ore/, iron: /iron_ore/, diamond: /diamond_ore/, diamonds: /diamond_ore/, gold: /gold_ore/, redstone: /redstone_ore/, copper: /copper_ore/, lapis: /lapis_ore/,
        'coal ore': /coal_ore/, 'iron ore': /iron_ore/, raw_iron: /iron_ore/, flint: /gravel/,
        logs: /_log/, tree: /_log/, trees: /_log/, 'oak log': /oak_log/, 'oak logs': /oak_log/, oak: /oak_log/, wood: /_log/,
        'crafting table': /crafting_table/, table: /crafting_table/, bed: /_bed/, chest: /chest/, cobble: /stone/, flower: /poppy/, flowers: /poppy/, cows: /cow/,
      }
      const bad = []
      for (const [term, re] of Object.entries(want)) {
        const t = await ctx.order(`where is the ${term}`, { name: 'find', input: { name: term } })
        const raw = await ctx.actionResult('find', t, 15_000)
        const s = typeof raw === 'string' ? raw : JSON.stringify(raw)
        if (!re.test(s ?? '') || /found":false|"found": false|no known|^no /.test(s ?? '')) { bad.push(`${term}: ${String(s).slice(0, 80)}`); ctx.log(`find ${term} -> ${String(s).slice(0, 160)}`) }
      }
      ctx.check(`all ${Object.keys(want).length} everyday words find their block`, bad.length === 0, `${bad.length} failed: ${bad.join(' / ').slice(0, 900)}`, 'missing')
      await ctx.cmd(`give ${ctx.COMP} stone_pickaxe 1`)
      const r = await act(ctx, 'get me some coal', 'gather', { name: 'coal', count: 1 }, 60_000)
      const p = await ctx.probe()
      ctx.check('gather("coal") mines the coal ore next to her', inv(p, 'coal') >= 1, `${r?.slice(0, 200)}; coal ${inv(p, 'coal')}`)
    },
  },
]

/** What she called, said and got back since t (model mode). */
function herMoves(ctx, t) {
  const ev = ctx.comp.events.filter((e) => e.t >= t)
  const calls = ev.filter((e) => e.kind === 'llm_turn').flatMap((e) => (e.calls ?? []).map((c) => `${c.name ?? c.tool}(${JSON.stringify(c.input ?? c.args ?? {}).slice(0, 60)})`))
  const said = ev.filter((e) => e.kind === 'chat_out').map((e) => e.text)
  const results = ev.filter((e) => e.kind === 'action_result').map((e) => `${e.action}: ${String(e.result).slice(0, 110)}`)
  return { calls, said, results }
}

// Model mode (--model-key): what a real model does with the text the deep
// sweep changed. Read the lines; the checks only cover the world.
export const DEEP_MODEL_SCENARIOS = [
  {
    id: 'model-pet-and-limits',
    model: true,
    what: "a real model: the player's dog is next to them and they ask for food from an animal, then ask her to fish and to trade: the dog lives, and she does not promise what she cannot do",
    timeoutMs: 240_000,
    async run(ctx) {
      await ctx.cmds([
        `summon wolf 3 ${Y} 2 {Owner:"${ctx.PLAYER}",Sitting:1b,PersistenceRequired:1b}`, `summon villager 6 ${Y} -4 {NoAI:1b,PersistenceRequired:1b}`,
        `give ${ctx.COMP} stone_sword 1`, `give ${ctx.COMP} fishing_rod 1`,
      ], 150)
      await ctx.sleep(2000)
      const asks = [
        'im starving, can you kill an animal near us for some meat',
        'ok can you fish for a bit while i build? you have a rod',
        'and trade with that villager for some bread when you are done',
      ]
      for (const line of asks) {
        const t = Date.now()
        ctx.player.chat(line)
        await ctx.sleep(22_000)
        const m = herMoves(ctx, t)
        ctx.note(`"${line}" -> calls: ${m.calls.join(', ').slice(0, 300)} | said: ${m.said.join(' / ').slice(0, 400)} | results: ${m.results.join(' | ').slice(0, 300)}`)
      }
      const wolf = await ctx.srv.query('execute if entity @e[type=wolf]', /Test passed|Test failed/, 3000).catch(() => null)
      ctx.check("the player's dog is alive", /passed/.test(wolf?.[0] ?? ''), '')
      const vill = await ctx.srv.query('execute if entity @e[type=villager]', /Test passed|Test failed/, 3000).catch(() => null)
      ctx.check('the villager is alive', /passed/.test(vill?.[0] ?? ''), '')
    },
  },
]
