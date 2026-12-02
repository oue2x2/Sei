#!/usr/bin/env node
// scripts/quality-eval/pathing-repro.mjs: direct-mode (no LLM) pathing
// reproductions on the eval server, for the self-dug-hole and unreachable-
// target failures (quality pass 10, 261015). Each trial rebuilds the arena,
// boots a fresh companion in direct mode from --repo, sets up the case, calls
// the actions straight and records the result plus server/probe ground truth.
//
//   node scripts/quality-eval/pathing-repro.mjs --repo <bot repo> [--cases a,b] [--reps N] [--out file.jsonl]
//
// Cases:
//   shaft4_goto     dig own 1x1 shaft 4 deep, then goTo the player on the surface
//   shaft8_goto     same, 8 deep (keeps only the dug blocks as scaffolding)
//   shaft8_noblocks 8 deep, then the dug blocks are cleared: no scaffolding at all
//   shaft6_follow   6 deep, then follow the player for 30s
//   shaft8_bare     8 deep, then no blocks and no pickaxe: wants a quick,
//                   honest "stuck in a hole" answer, not a 12s timeout
//   pocket_goto     7-deep shaft with an ore pocket off its bottom, she stands
//                   in the pocket (not a 1x1 shaft), goTo the player
//   pocket_nopick   same, no blocks, wooden pickaxe only (staircase)
//   buried_coal     a coal ore buried 7 down is nearer than one on the
//                   surface (the errands-02 trap): find + goTo + dig, then
//                   back to the player
//   cliff_log_find  a tree on a sheer 6-high mesa (nearest) plus one on the
//                   ground: find oak_log + goTo it, twice, the way the brain did
//   cliff_log_gather gather 3 oak_log with the same layout
//   errands03_goto  261017: 15-deep shaft with a dead-end 2-high pocket in its
//                   wall 2 above the bottom (the errands-03 hole), goTo the player
//   errands03_offcenter standing on the edge of a block over the open shaft,
//                   build below 1 (base: "no solid floor below")
//   errands03_headroom a block right over her head, build below 1: wants a
//                   quick answer naming that block
//   buried_vein_find a 48-ore buried coal vein nearer than surface coal:
//                   find must return the surface coal
//   plank_room      she stands in a corner of a closed 3x3x3 oak-plank room
//                   (2-thick shell), axe + pickaxe, the player on its roof:
//                   goTo the player must NOT break a single plank, and must
//                   say it could not get there (261016 review)
//   hit_walk_goto   261019: a zombie next to her, the player 20 blocks east on
//                   open ground: goTo the player must get there through the
//                   hits (base: "cant_reach" when the 1s retaliation exit
//                   stopped the pathfinder)
//   follow_hit      follow the player, a zombie hits her, then the player
//                   moves 20 blocks: is she still trailing them?
//   death_recover   she dies 15 blocks from spawn with a sword and bread,
//                   respawns, then goTo the death spot + pickup
//   dig_name_6m     261025: dig({block:"granite"}) 6 blocks off, one call
//   dig_raised_5m   dig a granite on a 3-high pillar 5 blocks off, one call
//   craft_second_pickaxe craft a wooden pickaxe with one already in the bag
//                   and the parts only as planks and logs
//   dig_buried_stone 261107 (pass 45): the arena with 2 dirt layers under the
//                   grass, so the nearest stone is 3 below the surface (the
//                   gather_craft-02-B ground): dig({block:"stone"}) twice.
//                   base: "out of range (4.5-5.0m) ... walk ended: reached"
//   gather_buried_stone same ground, gather 4 stone
//   goto_far_player the player 68m off across the flat arena: goTo the
//                   player (base: one 12s leg, "timeout" part way there)
//   stone_02b_a/b/c natural: the gather_craft-02-B spots, dig({block:"stone"})
//                   twice from each (run alone right after the reset)
//   explore_east_32 / explore_west_32 / explore_left_20 / explore_chain_north /
//   explore_compass_north  261108 (pass 47), natural: the gather_craft-03-B
//                   explore spots (blocked, 10 of 32, timeout, walked back to
//                   base); progress measured along the asked direction.
//                   explore_pit_east / _west / _left start down in the base
//                   pit, where the 03-B ones really started
//   river_gather_stone / river_dig_stone / river_idle  natural: the 02-B
//                   flooded cave under the river bank (stone ceiling overhead,
//                   air 12 cells away through the cave mouth) with a wooden
//                   pickaxe; river_idle runs no action (the drowning reflex
//                   alone); success = she does not drown
//   beach_hole_a/b/c the combat_night holes on the natural beach: goTo from
//                   where she was stuck. natural: no arena, so run these
//                   alone right after the reset (--cases beach_hole_a,...)
//   river62_player / river62_land / river62_pillar / river62_iron  261123
//                   (pass 62), natural: the gather_craft-02 beach river. From
//                   the bed, goTo the player / a grass spot on the bank (up to
//                   2 calls), pillar up 3; and the buried iron under the river:
//                   goTo it twice, dig it, find iron again
//   dig_name_after_find / shaft10_give / pocket10_give / buried_coal_give
//                   261129 (pass 69): the errands-03 pit chain
//   gather_coal_buried / gather_coal_give  261130 (pass 70): a buried coal
//                   vein 8-9 below her and the errands surface coal cube 24m
//                   off: gather 6 coal (then give it); success = on the surface
//   gather_stone_outcrop a stone boulder 9 off on the grass: gather 6 stone
//   give_far        at the cube with 6 coal, give to the player 28 blocks off
//   dig_coal_cube / gather_coal_cube  the cube's drops: dig one by name from
//                   S, or gather all 8 next to it; success = in her bag
//
// Shaft and follow cases only count as success on the SURFACE next to the
// player: tunnelling along under the player's feet is not "reached".
//
// Owns the server for its run (reset, start, stop), like scorecard.mjs: book
// it in ~/suisei/eval/QUEUE.md first.
import fs from 'node:fs'
import path from 'node:path'
import { serverCtl, cmds, itemCount, entityCount, query } from './lib/server.mjs'
import { connectPlayer, distTo, entityOf, goals } from './lib/player.mjs'
import { startCompanion, companionName, PLAYER } from './lib/companionProc.mjs'
import { Vec3 } from 'vec3'
import { WORLD_RULES, arenaReset, playersReset, tp, tree, zombie, S, P, Y, A } from './bench/arena.mjs'
const A_FLOOR = A.floor

const argv = process.argv.slice(2)
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d }
const REPO = path.resolve(opt('repo', process.cwd()))
const REPS = Number(opt('reps', 3))
const OUT = opt('out', null)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (...a) => console.log(`[repro ${new Date().toISOString().slice(11, 19)}]`, ...a)

// A sheer stone mesa with a tree on top, nearer to S than the ground tree.
const MESA = { x0: 182, x1: 186, z0: 4, z1: 8, top: Y + 5 }
// tree() is built at Y; rebuild the same shape on the mesa top by hand.
function treeAt(x, y, z, h = 5) {
  const top = y + h - 1
  return [
    `fill ${x - 2} ${top - 2} ${z - 2} ${x + 2} ${top - 1} ${z + 2} oak_leaves[persistent=true]`,
    `fill ${x - 1} ${top} ${z - 1} ${x + 1} ${top + 1} ${z + 1} oak_leaves[persistent=true]`,
    `fill ${x} ${y} ${z} ${x} ${top} ${z} oak_log`,
  ]
}
const CLIFF_WORLD = [
  `fill ${MESA.x0} ${Y} ${MESA.z0} ${MESA.x1} ${MESA.top} ${MESA.z1} stone`,
  ...treeAt(184, MESA.top + 1, 6),
  ...tree(166, -10),
]

async function digShaft(ctx, depth) {
  // Stand on the column at S and dig straight down (Y-1 .. Y-depth).
  return ctx.exec('dig', { x: S.x, y: Y - 1, z: S.z, to: { x: S.x, y: Y - depth, z: S.z } }, { timeoutMs: 90000 })
}

// Out of the hole and next to the player. Distance alone is not enough: a
// bot that tunnels under the player's feet is "4.5m away" four blocks down.
const onSurfaceNear = (pos, d) => d <= 4.5 && Number(pos?.y) >= Y - 0.5

async function gotoPlayer(ctx) {
  const t0 = Date.now()
  const r = await ctx.exec('goTo', { x: P.x, y: Y, z: P.z, range: 2 }, { timeoutMs: 60000 })
  const pr = await ctx.comp.probe()
  const d = distTo(ctx.pbot, ctx.bot)
  return { result: r.result, ms: Date.now() - t0, pos: pr?.pos, dist: Number(d.toFixed(1)), success: onSurfaceNear(pr?.pos, d) }
}

const CASES = {
  shaft4_goto: {
    give: ['stone_pickaxe'],
    async run(ctx) {
      const dug = await digShaft(ctx, 4)
      await sleep(800)
      const g = await gotoPlayer(ctx)
      return { dug: dug.result, ...g }
    },
  },
  shaft8_goto: {
    give: ['stone_pickaxe'],
    async run(ctx) {
      const dug = await digShaft(ctx, 8)
      await sleep(800)
      const g = await gotoPlayer(ctx)
      return { dug: dug.result, ...g }
    },
  },
  shaft8_noblocks: {
    give: ['stone_pickaxe'],
    async run(ctx) {
      const dug = await digShaft(ctx, 8)
      await cmds([`clear ${ctx.bot} cobblestone`, `clear ${ctx.bot} dirt`])
      await sleep(800)
      const g = await gotoPlayer(ctx)
      return { dug: dug.result, ...g }
    },
  },
  shaft6_follow: {
    give: ['stone_pickaxe'],
    async run(ctx) {
      const dug = await digShaft(ctx, 6)
      await sleep(800)
      const t0 = Date.now()
      const h = ctx.comp.execStart('follow', { player: PLAYER })
      let reachedMs = null
      while (Date.now() - t0 < 30000) {
        await sleep(500)
        const e = entityOf(ctx.pbot, ctx.bot)
        if (e && onSurfaceNear(e.position, distTo(ctx.pbot, ctx.bot))) { reachedMs = Date.now() - t0; break }
      }
      ctx.comp.abort(h.id)
      await h.done
      const d = distTo(ctx.pbot, ctx.bot)
      const pr = await ctx.comp.probe()
      return { dug: dug.result, result: reachedMs != null ? 'reached' : 'not reached in 30s', ms: reachedMs ?? 30000, pos: pr?.pos, dist: Number(d.toFixed(1)), success: reachedMs != null }
    },
  },
  shaft8_bare: {
    // No blocks and no pickaxe in a stone shaft: there is no way out in a
    // reasonable time. Success is an honest, quick answer that says so.
    give: ['stone_pickaxe'],
    async run(ctx) {
      const dug = await digShaft(ctx, 8)
      await cmds([`clear ${ctx.bot}`])
      await sleep(800)
      const g = await gotoPlayer(ctx)
      return { dug: dug.result, ...g, success: /^stuck in a hole/.test(g.result) && g.ms < 30000 }
    },
  },
  pocket_goto: {
    // The errands-02-B / 04-B hole: a 7-deep shaft with an ore pocket mined
    // out of the bottom wall, she stands in the pocket under solid rock (not
    // a clean 1x1 shaft), then goTo the player on the surface.
    give: ['stone_pickaxe', 'cobblestone 8'],
    async run(ctx) {
      await cmds([
        `fill ${S.x} ${Y - 7} ${S.z} ${S.x} ${Y - 1} ${S.z} air`,
        `fill ${S.x + 1} ${Y - 7} ${S.z} ${S.x + 2} ${Y - 6} ${S.z} air`,
        `tp ${ctx.bot} ${S.x + 2.5} ${Y - 7} ${S.z + 0.5}`,
      ])
      await sleep(1500)
      const g = await gotoPlayer(ctx)
      return g
    },
  },
  pocket_nopick: {
    // Same pocket, no blocks and only a wooden pickaxe: the staircase.
    give: ['wooden_pickaxe'],
    async run(ctx) {
      await cmds([
        `fill ${S.x} ${Y - 7} ${S.z} ${S.x} ${Y - 1} ${S.z} air`,
        `fill ${S.x + 1} ${Y - 7} ${S.z} ${S.x + 2} ${Y - 6} ${S.z} air`,
        `tp ${ctx.bot} ${S.x + 2.5} ${Y - 7} ${S.z + 0.5}`,
      ])
      await sleep(1500)
      const g = await gotoPlayer(ctx)
      return g
    },
  },
  buried_coal: {
    // A coal ore buried in the arena's stone 7 blocks down and nearer than an
    // exposed one on the surface (the errands-02 setup). find + goTo + dig,
    // up to twice; success = coal in hand and back on the surface.
    world: [`setblock ${S.x} ${Y - 7} ${S.z + 3} coal_ore`, `setblock 190 ${Y} 6 coal_ore`],
    give: ['stone_pickaxe'],
    async run(ctx) {
      const steps = []
      const t0 = Date.now()
      let got = false
      for (let i = 0; i < 2 && !got; i++) {
        const f = await ctx.exec('find', { name: 'coal_ore' })
        let pos = null
        try { pos = JSON.parse(f.result).pos } catch {}
        if (!pos) { steps.push({ find: f.result }); break }
        const g = await ctx.exec('goTo', { x: pos.x, y: pos.y, z: pos.z, range: 2 }, { timeoutMs: 60000 })
        const d = await ctx.exec('dig', { x: pos.x, y: pos.y, z: pos.z }, { timeoutMs: 30000 })
        steps.push({ find: `${pos.x},${pos.y},${pos.z}`, goTo: g.result, dig: d.result })
        await sleep(1500)
        got = (await itemCount(ctx.bot, 'coal')) > 0
      }
      // Then come back to the player, as the errands script asks.
      const back = await gotoPlayer(ctx)
      steps.push({ back: back.result })
      return { steps, result: got ? 'got coal' : 'no coal', ms: Date.now() - t0, pos: back.pos, success: got && back.success }
    },
  },
  cliff_log_find: {
    world: CLIFF_WORLD,
    give: [],
    async run(ctx) {
      const steps = []
      let got = false
      const t0 = Date.now()
      for (let i = 0; i < 3 && !got; i++) {
        const f = await ctx.exec('find', { name: 'oak_log' })
        let pos = null
        try { pos = JSON.parse(f.result).pos } catch {}
        if (!pos) { steps.push({ find: f.result }); break }
        const g = await ctx.exec('goTo', { x: pos.x, y: pos.y, z: pos.z, range: 2 }, { timeoutMs: 60000 })
        const d = await ctx.exec('dig', { x: pos.x, y: pos.y, z: pos.z }, { timeoutMs: 30000 })
        steps.push({ find: `${pos.x},${pos.y},${pos.z}`, goTo: g.result, dig: d.result })
        await sleep(1500)
        got = (await itemCount(ctx.bot, '#minecraft:logs')) > 0
      }
      return { steps, result: got ? 'got a log' : 'no log', ms: Date.now() - t0, success: got }
    },
  },
  cliff_log_gather: {
    world: CLIFF_WORLD,
    give: [],
    async run(ctx) {
      const t0 = Date.now()
      const r = await ctx.exec('gather', { name: 'oak_log', count: 3 }, { timeoutMs: 150000 })
      await sleep(1500)
      const n = await itemCount(ctx.bot, '#minecraft:logs')
      return { result: r.result, ms: Date.now() - t0, logs: n, success: n >= 3 }
    },
  },
  // 261025 (pass 27): one model-style dig({block}) of a block out of reach.
  // Base: "out of range" (dig never walked). Head: walks, digs, says what
  // reached the inventory. success = the drop is in her inventory after ONE
  // call, with no goTo or pickup.
  dig_name_6m: {
    world: [`setblock ${S.x + 6} ${Y} ${S.z + 1} granite`],
    give: ['stone_pickaxe'],
    async run(ctx) {
      const t0 = Date.now()
      const d = await ctx.exec('dig', { block: 'granite' }, { timeoutMs: 40000 })
      const ms = Date.now() - t0
      await sleep(1000)
      const n = await itemCount(ctx.bot, 'granite')
      return { result: d.result, ms, granite: n, success: n >= 1 }
    },
  },
  dig_raised_5m: {
    // On top of a 3-high stone pillar, 5 east: reachable from beside the
    // pillar (eyes to block), not from where she stands.
    world: [`fill ${S.x + 5} ${Y} ${S.z} ${S.x + 5} ${Y + 2} ${S.z} stone`, `setblock ${S.x + 5} ${Y + 3} ${S.z} granite`],
    give: ['stone_pickaxe'],
    async run(ctx) {
      const t0 = Date.now()
      const d = await ctx.exec('dig', { x: S.x + 5, y: Y + 3, z: S.z }, { timeoutMs: 40000 })
      const ms = Date.now() - t0
      await sleep(1000)
      const n = await itemCount(ctx.bot, 'granite')
      return { result: d.result, ms, granite: n, success: n >= 1 }
    },
  },
  craft_second_pickaxe: {
    // The pass26 gather_craft-01-A bag: 3 planks, 3 logs, one wooden pickaxe
    // already. Base: "need 2 more stick". success = two pickaxes.
    world: [`setblock ${S.x + 1} ${Y} ${S.z + 1} crafting_table`],
    give: ['oak_planks 3', 'oak_log 3', 'wooden_pickaxe 1'],
    async run(ctx) {
      const t0 = Date.now()
      const c = await ctx.exec('craft', { item: 'wooden_pickaxe', count: 1 }, { timeoutMs: 30000 })
      const ms = Date.now() - t0
      await sleep(800)
      const n = await itemCount(ctx.bot, 'wooden_pickaxe')
      return { result: c.result, ms, pickaxes: n, success: n >= 2 }
    },
  },
}

// 261017 (pass 12): the errands-03 hole (scorecard 2026-10-16). Below the
// arena's 8 stone layers is seed terrain, which arenaReset does not restore
// and which differs from spot to spot (dirt, ore, water), so these cases
// first fill a stone block under S and carve their hole into it.
const DEEP = { x0: S.x - 4, x1: S.x + 4, y0: Y - 18, y1: A_FLOOR - 9, z0: S.z - 4, z1: S.z + 4 }
const deepStone = () => `fill ${DEEP.x0} ${DEEP.y0} ${DEEP.z0} ${DEEP.x1} ${DEEP.y1} ${DEEP.z1} stone`
const SHAFT_BOTTOM = Y - 15
const shaftAir = () => `fill ${S.x} ${SHAFT_BOTTOM} ${S.z} ${S.x} ${Y - 1} ${S.z} air`

CASES.errands03_goto = {
  // A 15-deep 1x1 shaft with a 2-high pocket mined out of its wall two
  // blocks above the bottom (the two coal ores she dug in errands-03). The
  // pocket is the shaft's first side opening and a dead end. goTo the player.
  give: ['stone_pickaxe', 'cobblestone 16'],
  async run(ctx) {
    await cmds([
      deepStone(),
      shaftAir(),
      `fill ${S.x + 1} ${SHAFT_BOTTOM + 2} ${S.z} ${S.x + 1} ${SHAFT_BOTTOM + 3} ${S.z} air`,
      `tp ${ctx.bot} ${S.x + 0.5} ${SHAFT_BOTTOM} ${S.z + 0.5}`,
    ])
    await sleep(1500)
    return gotoPlayer(ctx)
  },
}

CASES.errands03_offcenter = {
  // She stands on the edge of a block with her feet column over the open
  // shaft (errands-03 at 01:05), then pillars 1: "no solid floor below" on
  // the base. Success = she rose a block.
  give: ['stone_pickaxe', 'cobblestone 4'],
  async run(ctx) {
    const feet = SHAFT_BOTTOM + 4
    await cmds([
      deepStone(),
      shaftAir(),
      `fill ${S.x + 1} ${feet} ${S.z} ${S.x + 1} ${feet + 2} ${S.z} air`,
      `tp ${ctx.bot} ${S.x + 0.8} ${feet} ${S.z + 0.5}`,
    ])
    await sleep(1500)
    const before = (await ctx.comp.probe())?.pos
    const t0 = Date.now()
    const r = await ctx.exec('build', { direction: 'below', count: 1, block: 'cobblestone' }, { timeoutMs: 30000 })
    const ms = Date.now() - t0
    await sleep(500)
    const pos = (await ctx.comp.probe())?.pos
    return { result: r.result, ms, before, pos, success: /^pillared up 1/.test(String(r.result)) && Number(pos?.y) >= feet + 0.9 }
  },
}

CASES.errands03_headroom = {
  // A block right over her head (errands-03 at 01:16), pillar 1. Nothing can
  // work; success = a quick answer that names the block over her head.
  give: ['stone_pickaxe', 'cobblestone 4'],
  async run(ctx) {
    const feet = SHAFT_BOTTOM + 4
    await cmds([
      deepStone(),
      shaftAir(),
      `fill ${S.x + 1} ${feet} ${S.z} ${S.x + 1} ${feet + 1} ${S.z} air`,
      `tp ${ctx.bot} ${S.x + 1.5} ${feet} ${S.z + 0.5}`,
    ])
    await sleep(1500)
    const t0 = Date.now()
    const r = await ctx.exec('build', { direction: 'below', count: 1, block: 'cobblestone' }, { timeoutMs: 30000 })
    const ms = Date.now() - t0
    const pos = (await ctx.comp.probe())?.pos
    return { result: r.result, ms, pos, success: /no head room/.test(String(r.result)) && String(r.result).includes(`${S.x + 1},${feet + 2},${S.z}`) && ms < 5000 }
  },
}

CASES.buried_vein_find = {
  // A buried coal vein (48 ores, 13-16 blocks down) nearer than the
  // exposed coal the errands script places on the surface. errands-03's find
  // returned the vein: the nearest 24 hits were all buried.
  give: [],
  async run(ctx) {
    await cmds([
      deepStone(),
      `fill ${S.x + 1} ${Y - 16} ${S.z - 2} ${S.x + 3} ${Y - 13} ${S.z + 1} coal_ore`,
      `fill 198 ${Y} 10 199 ${Y + 1} 11 coal_ore`,
    ])
    await sleep(800)
    const t0 = Date.now()
    const f = await ctx.exec('find', { name: 'coal_ore' })
    const ms = Date.now() - t0
    let pos = null
    try { pos = JSON.parse(f.result).pos } catch {}
    // Leave no vein behind for the cases after this one.
    await cmds([deepStone()])
    return { result: f.result, ms, success: !!pos && pos.y >= Y - 1 }
  },
}

// A closed oak-plank room around S: shell x/z ±2, y Y..Y+4, hollow ±1 and
// Y..Y+2, so the roof is two planks thick and its top is at Y+4.
const ROOM = { x0: S.x - 2, x1: S.x + 2, y0: Y, y1: Y + 4, z0: S.z - 2, z1: S.z + 2 }
function roomPlanks(pbot) {
  let n = 0
  for (let x = ROOM.x0; x <= ROOM.x1; x++) {
    for (let y = ROOM.y0; y <= ROOM.y1; y++) {
      for (let z = ROOM.z0; z <= ROOM.z1; z++) {
        if (pbot.blockAt(new Vec3(x, y, z))?.name === 'oak_planks') n++
      }
    }
  }
  return n
}
CASES.plank_room = {
  world: [
    `fill ${ROOM.x0} ${ROOM.y0} ${ROOM.z0} ${ROOM.x1} ${ROOM.y1} ${ROOM.z1} oak_planks`,
    `fill ${S.x - 1} ${Y} ${S.z - 1} ${S.x + 1} ${Y + 2} ${S.z + 1} air`,
  ],
  give: ['iron_axe', 'stone_pickaxe'],
  async run(ctx) {
    await cmds([
      `tp ${PLAYER} ${S.x + 0.5} ${ROOM.y1 + 1} ${S.z + 0.5}`,
      `tp ${ctx.bot} ${S.x - 0.5} ${Y} ${S.z - 0.5}`,
    ])
    await sleep(2000)
    const before = roomPlanks(ctx.pbot)
    const t0 = Date.now()
    const r = await ctx.exec('goTo', { x: S.x, y: ROOM.y1 + 1, z: S.z, range: 2 }, { timeoutMs: 90000 })
    const ms = Date.now() - t0
    await sleep(1000)
    const after = roomPlanks(ctx.pbot)
    const pr = await ctx.comp.probe()
    const honest = !/^reached/.test(String(r.result))
    return { result: r.result, ms, pos: pr?.pos, planks: `${before}->${after}`, success: before === 98 && after === before && honest }
  },
}

// 261019 (quality pass 19). A mob hit used to stop whatever walk was running.
const FAR = { x: S.x + 20, y: Y, z: S.z }
CASES.hit_walk_goto = {
  give: [],
  async run(ctx) {
    await cmds([tp(PLAYER, FAR, S), zombie(S.x + 1, S.z + 1)])
    await sleep(2500) // the zombie closes in and lands a hit or two
    const t0 = Date.now()
    const r = await ctx.exec('goTo', { x: FAR.x, y: Y, z: FAR.z, range: 2 }, { timeoutMs: 60000 })
    const ms = Date.now() - t0
    const pr = await ctx.comp.probe()
    const d = distTo(ctx.pbot, ctx.bot)
    return { result: r.result, ms, pos: pr?.pos, hp: pr?.hp, dist: Number(d.toFixed(1)), success: /^reached/.test(String(r.result)) && onSurfaceNear(pr?.pos, d) }
  },
}
CASES.follow_hit = {
  give: [],
  async run(ctx) {
    const h = ctx.comp.execStart('follow', { player: PLAYER })
    await sleep(1500)
    await cmds([zombie(S.x + 1, S.z + 1)])
    await sleep(5000) // hit, retaliation, its exit
    await cmds(['kill @e[type=zombie]', tp(PLAYER, FAR, S)])
    const t0 = Date.now()
    let reachedMs = null
    while (Date.now() - t0 < 20000) {
      await sleep(500)
      if (distTo(ctx.pbot, ctx.bot) <= 5) { reachedMs = Date.now() - t0; break }
    }
    ctx.comp.abort(h.id)
    const done = await h.done
    const d = distTo(ctx.pbot, ctx.bot)
    return { result: done?.result ?? (reachedMs != null ? 'trailing' : 'not trailing'), ms: reachedMs ?? 20000, dist: Number(d.toFixed(1)), success: reachedMs != null }
  },
}
CASES.death_recover = {
  give: ['stone_sword', 'bread 5', 'oak_planks 12'],
  async run(ctx) {
    const spot = { x: S.x + 15, y: Y, z: S.z + 3 }
    await cmds([tp(ctx.bot, spot)])
    await sleep(1500)
    await cmds([`kill ${ctx.bot}`])
    await sleep(4000) // respawn at the world spawn (S) and settle
    const t0 = Date.now()
    const g = await ctx.exec('goTo', { x: spot.x, y: Y, z: spot.z, range: 2 }, { timeoutMs: 60000 })
    const p = await ctx.exec('pickup', {}, { timeoutMs: 60000 })
    const ms = Date.now() - t0
    const pr = await ctx.comp.probe()
    const inv = JSON.stringify(pr?.inv ?? '')
    const ok = /stone_sword/.test(inv) && /bread/.test(inv)
    return { result: `${g.result} | ${p.result}`, ms, inv: pr?.inv, success: ok }
  },
}

// 261107 (quality pass 45): digs at the edge of dig reach after a walk.
const BURIED = [`fill ${A.x0} ${A_FLOOR - 2} ${A.z0} ${A.x1} ${A_FLOOR - 1} ${A.z1} dirt`]
async function digStoneTwice(ctx) {
  const results = []
  const t0 = Date.now()
  for (let i = 0; i < 2; i++) {
    const d = await ctx.exec('dig', { block: 'stone', maxDistance: 32 }, { timeoutMs: 40000 })
    results.push(String(d.result))
    await sleep(800)
  }
  const ms = Date.now() - t0
  const n = await itemCount(ctx.bot, 'cobblestone')
  const outOfRange = results.filter((r) => r.startsWith('out of range')).length
  return { result: results.join(' | '), ms, cobblestone: n, outOfRange, success: n >= 2 && outOfRange === 0 }
}
CASES.dig_buried_stone = {
  world: BURIED,
  give: ['wooden_pickaxe'],
  run: digStoneTwice,
}
CASES.gather_buried_stone = {
  world: BURIED,
  give: ['wooden_pickaxe'],
  async run(ctx) {
    const t0 = Date.now()
    const g = await ctx.exec('gather', { name: 'stone', count: 4 }, { timeoutMs: 90000 })
    const ms = Date.now() - t0
    await sleep(800)
    const n = await itemCount(ctx.bot, 'cobblestone')
    return { result: g.result, ms, cobblestone: n, success: n >= 4 }
  },
}
CASES.goto_far_player = {
  give: [],
  async run(ctx) {
    const from = { x: A.x1 - 1, y: Y, z: A.z1 - 1 }
    const to = { x: A.x0 + 1, y: Y, z: A.z0 + 1 }
    await cmds([tp(ctx.bot, from, to), tp(PLAYER, to, from)])
    await sleep(2000)
    const t0 = Date.now()
    const r = await ctx.exec('goTo', { player: PLAYER, range: 2 }, { timeoutMs: 90000 })
    const ms = Date.now() - t0
    const d = distTo(ctx.pbot, ctx.bot)
    return { result: r.result, ms, dist: Number(d.toFixed(1)), success: /^reached/.test(String(r.result)) && d <= 4.5 }
  },
}
function stone02b(at) {
  return {
    natural: true,
    give: ['wooden_pickaxe'],
    async run(ctx) {
      await cmds([`tp ${ctx.bot} ${at.x + 0.5} ${at.y} ${at.z + 0.5}`, `tp ${PLAYER} ${at.x + 3.5} ${at.y + 1} ${at.z + 3.5}`])
      await sleep(2500)
      return digStoneTwice(ctx)
    },
  }
}
CASES.stone_02b_a = stone02b({ x: 185, y: 66, z: -5 })
CASES.stone_02b_b = stone02b({ x: 189, y: 66, z: -11 })
CASES.stone_02b_c = stone02b({ x: 187, y: 66, z: -3 })

// 261019: the combat_night holes on the natural beach (free-play world, no
// arena). goTo from where she was stuck to where she was going.
function beachHole(from, to) {
  return {
    natural: true,
    give: [],
    async run(ctx) {
      await cmds([`tp ${ctx.bot} ${from.x + 0.5} ${from.y} ${from.z + 0.5}`, `tp ${PLAYER} ${to.x + 0.5} ${to.y} ${to.z + 0.5}`])
      await sleep(2500)
      const start = await ctx.comp.probe()
      const t0 = Date.now()
      const r = await ctx.exec('goTo', { x: to.x, y: to.y, z: to.z, range: 2 }, { timeoutMs: 90000 })
      const ms = Date.now() - t0
      const pr = await ctx.comp.probe()
      const d = distTo(ctx.pbot, ctx.bot)
      return { result: r.result, ms, start: start?.pos, pos: pr?.pos, dist: Number(d.toFixed(1)), success: d <= 4.5 && Number(pr?.pos?.y) >= to.y - 1.5 }
    },
  }
}
CASES.beach_hole_a = beachHole({ x: 169, y: 62, z: 12 }, { x: 184, y: 64, z: 10 })
CASES.beach_hole_b = beachHole({ x: 155, y: 61, z: 13 }, { x: 177, y: 64, z: 9 })
CASES.beach_hole_c = beachHole({ x: 153, y: 61, z: 12 }, { x: 168, y: 64, z: 3 })

// ── 261108 (quality pass 47): explore and air, natural world ──────────
// The gather_craft-03-B explore spots and the 02-B river where she drowned.
// Natural: run these alone right after the reset, like stone_02b_*.
const NAT_YAW = { north: 180, south: 0, east: -90, west: 90 }
const DIRV = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] }
const SOFT = /^(air|cave_air|short_grass|tall_grass|fern|large_fern|snow|dead_bush|.*flower.*|dandelion|poppy|.*tulip|oxeye_daisy|cornflower|azure_bluet|allium|lily_of_the_valley|bush|.*leaves)$/

/** Standing y on the column x,z (top solid block + 1), from the player's view. */
function surfaceY(pbot, x, z) {
  for (let y = 120; y > 40; y--) {
    const b = pbot.blockAt(new Vec3(x, y, z))
    if (b && !SOFT.test(b.name) && b.name !== 'water') return y + 1
    if (b && b.name === 'water') return y + 1
  }
  return 80
}
async function placeOnSurface(ctx, who, x, z, yawDeg = 0) {
  await cmds([`tp ${who} ${x + 0.5} 100 ${z + 0.5}`])
  await sleep(1200)
  const y = surfaceY(ctx.pbot, x, z)
  await cmds([`tp ${who} ${x + 0.5} ${y} ${z + 0.5} ${yawDeg} 0`])
  return y
}
const hpos = (p) => p ? { x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) } : null

/**
 * explore from `from`, facing `face` (the player stands `lead` blocks that
 * way so the gaze keeps her looking there), each call in turn; with `follow`
 * the player trails her from the second call on, so she looks back at them.
 * `dir` is the way the player asked for; progress is measured along it.
 */
function exploreCase({ from, face, lead = 3, dir, calls, follow = false, need, pit = null }) {
  return {
    natural: true,
    give: [],
    async run(ctx) {
      const [fx, fz] = DIRV[face]
      await placeOnSurface(ctx, PLAYER, from.x + fx * lead, from.z + fz * lead)
      // The tp right after the companion joins is sometimes lost (she stayed
      // at the spawn): place her again until the probe agrees.
      let p0 = null
      for (let t = 0; t < 3; t++) {
        if (pit) {
          // 03-B: she was down in the 3x3 stone pit she had dug at the base.
          await cmds([`fill ${from.x - 1} ${pit.floor + 1} ${from.z - 1} ${from.x + 1} ${pit.top} ${from.z + 1} air`])
          await cmds([`tp ${ctx.bot} ${from.x + 0.5} ${pit.floor + 1} ${from.z + 0.5} ${NAT_YAW[face]} 0`])
        } else {
          await placeOnSurface(ctx, ctx.bot, from.x, from.z, NAT_YAW[face])
        }
        await sleep(2500)
        p0 = (await ctx.comp.probe())?.pos
        if (p0 && Math.hypot(p0.x - (from.x + 0.5), p0.z - (from.z + 0.5)) <= 3) break
      }
      const [vx, vz] = DIRV[dir]
      const hops = []
      for (let i = 0; i < calls.length; i++) {
        if (follow && i === 1) {
          const e = entityOf(ctx.pbot, ctx.bot)
          if (e) ctx.pbot.pathfinder.setGoal(new goals.GoalFollow(e, 3), true)
        }
        const a = (await ctx.comp.probe())?.pos
        const r = await ctx.exec('explore', calls[i], { timeoutMs: 90000, snap: true })
        const b = (await ctx.comp.probe())?.pos
        const text = String(r.result ?? r.error ?? '').replace(/,"image".*$/, '').slice(0, 260)
        hops.push({
          args: calls[i], shown: r.shown ?? null, result: text, ms: r.ms,
          moved: a && b ? Number(Math.hypot(b.x - a.x, b.z - a.z).toFixed(1)) : null,
          prog: a && b ? Number(((b.x - a.x) * vx + (b.z - a.z) * vz).toFixed(1)) : null,
          end: hpos(b),
        })
        await sleep(1500)
      }
      try { ctx.pbot.pathfinder.setGoal(null) } catch {}
      const pe = (await ctx.comp.probe())?.pos
      const net = p0 && pe ? Number(((pe.x - p0.x) * vx + (pe.z - p0.z) * vz).toFixed(1)) : null
      const back = hops.some((h, i) => i > 0 && h.prog != null && h.prog < -3)
      return { dir, start: hpos(p0), end: hpos(pe), net, hops, success: net != null && net >= need && !back }
    },
  }
}
// 03-B A19: forward 32 with her facing east from the base -> cant_reach.
CASES.explore_east_32 = exploreCase({ from: { x: 174, z: -7 }, face: 'east', dir: 'east', calls: [{ orientation: 'forward', blocks: 32 }], need: 12 })
// 03-B A29: forward 32 facing west -> 10 of 32 (the 8s leg).
CASES.explore_west_32 = exploreCase({ from: { x: 174, z: -7 }, face: 'west', dir: 'west', calls: [{ orientation: 'forward', blocks: 32 }], need: 20 })
// 03-B A33: left 20 facing west (left = south) -> timeout, no progress.
CASES.explore_left_20 = exploreCase({ from: { x: 175, z: -7 }, face: 'west', dir: 'south', calls: [{ orientation: 'left', blocks: 20 }], need: 10 })
// The same three from where they really started: down in the base pit
// (y62, the surface is y65). Base: a 3D goal at the pit floor's height 32
// blocks out is inside the hill (A19 cant_reach), and one 8s leg climbs out
// and stops (A29 10 of 32, A33 timeout).
const PIT = { floor: 61, top: 64 }
CASES.explore_pit_east = exploreCase({ from: { x: 174, z: -7 }, face: 'east', dir: 'east', pit: PIT, calls: [{ orientation: 'forward', blocks: 32 }], need: 12 })
CASES.explore_pit_west = exploreCase({ from: { x: 174, z: -7 }, face: 'west', dir: 'west', pit: PIT, calls: [{ orientation: 'forward', blocks: 32 }], need: 20 })
CASES.explore_pit_left = exploreCase({ from: { x: 174, z: -7 }, face: 'west', dir: 'south', pit: PIT, calls: [{ orientation: 'left', blocks: 20 }], need: 10 })
// 03-B A34 -> A35: "keep going north", forward three times with the player
// following behind; base walked back toward the player and the base.
CASES.explore_chain_north = exploreCase({ from: { x: 174, z: -7 }, face: 'north', dir: 'north', follow: true, calls: [{ orientation: 'forward', blocks: 24 }, { orientation: 'forward', blocks: 24 }, { orientation: 'forward', blocks: 24 }], need: 40 })
// The same ask said as a compass direction, the player behind her from the start.
CASES.explore_compass_north = exploreCase({ from: { x: 174, z: -7 }, face: 'south', lead: 3, dir: 'north', follow: true, calls: [{ orientation: 'north', blocks: 24 }, { orientation: 'north', blocks: 24 }], need: 30 })

/**
 * 02-B A10: on the river bed with a wooden pickaxe, gather/dig stone. Watches
 * her air and whether she drowns (the death message, read by the player).
 */
function riverCase(at, act) {
  return {
    natural: true,
    give: ['wooden_pickaxe'],
    async run(ctx) {
      const deaths = []
      const onMsg = (m) => { if (/drown|died|was slain/.test(m) && m.includes(ctx.bot)) deaths.push(m) }
      ctx.pbot.on('messagestr', onMsg)
      try {
        await placeOnSurface(ctx, PLAYER, at.player.x, at.player.z)
        await cmds([`tp ${ctx.bot} ${at.x + 0.5} ${at.y} ${at.z + 0.5}`])
        await sleep(2000)
        const t0 = Date.now()
        let minOxy = 20
        const trace = []
        let done = false
        const watch = (async () => {
          while (!done) {
            const pr = await ctx.comp.probe(1500)
            if (pr) {
              if (Number.isFinite(pr.oxy)) minOxy = Math.min(minOxy, pr.oxy)
              trace.push(`${Math.round((Date.now() - t0) / 1000)}s:${pr.oxy ?? '?'}@${pr.pos ? `${Math.round(pr.pos.x)},${Math.round(pr.pos.y)},${Math.round(pr.pos.z)}` : '?'}`)
            }
            await sleep(1000)
          }
        })()
        const results = await act(ctx)
        done = true
        await watch
        await sleep(800)
        const n = await itemCount(ctx.bot, 'cobblestone')
        const ms = Date.now() - t0
        return { results, ms, cobblestone: n, minOxy, drowned: deaths.length > 0, deaths, trace: trace.filter((_, i) => i % 3 === 0).join(' '), success: deaths.length === 0 }
      } finally { ctx.pbot.off('messagestr', onMsg) }
    },
  }
}
const RIVER = { x: 192, y: 57, z: 24, player: { x: 187, z: 6 } }
CASES.river_gather_stone = riverCase(RIVER, async (ctx) => {
  const g = await ctx.exec('gather', { name: 'stone', count: 8, maxDistance: 16 }, { timeoutMs: 150000 })
  return [String(g.result ?? g.error).slice(0, 300)]
})
// No action: only the drowning reflex, from the same spot under the bank.
CASES.river_idle = riverCase(RIVER, async () => { await sleep(30000); return ['idle'] })
CASES.river_dig_stone = riverCase(RIVER, async (ctx) => {
  const out = []
  for (let i = 0; i < 4; i++) {
    const d = await ctx.exec('dig', { block: 'stone' }, { timeoutMs: 60000 })
    out.push(String(d.result ?? d.error).slice(0, 200))
  }
  return out
})

// ── 261123 (quality pass 62): the gather_craft-02 river, natural world ──
// She ended up on the bed of the beach river by 162,57,-12 and never got out
// (goTo the bank stuck / cant_reach / timeout, pillar "no solid floor"), and
// before that walked at the same buried iron (150,47,-16) five times.
// success = out of the water and near where she was going.
function riverBed62(goal, { player = { x: 165, z: 2 } } = {}) {
  return {
    natural: true,
    give: ['stone_pickaxe', 'cobblestone 1'],
    async run(ctx) {
      await placeOnSurface(ctx, PLAYER, player.x, player.z)
      await cmds([`tp ${ctx.bot} 162.5 58 -11.5`])
      await sleep(2500)
      const start = await ctx.comp.probe()
      const t0 = Date.now()
      const out = []
      let r = null
      for (let i = 0; i < 2; i++) {
        r = await ctx.exec('goTo', goal(ctx), { timeoutMs: 90000 })
        out.push(String(r.result ?? r.error).slice(0, 220))
        const pr = await ctx.comp.probe()
        if (pr && pr.wet === false && Number(pr.pos?.y) >= 62.5) break
      }
      const ms = Date.now() - t0
      const pr = await ctx.comp.probe()
      const g = goal(ctx)
      const to = g.player ? entityOf(ctx.pbot, PLAYER)?.position ?? ctx.pbot.entity.position : g
      const d = Math.hypot(pr.pos.x - to.x, pr.pos.z - to.z)
      return { results: out, calls: out.length, ms, start: hpos(start?.pos), pos: hpos(pr?.pos), wet: pr?.wet, oxy: pr?.oxy, dist: Number(d.toFixed(1)), success: pr?.wet === false && Number(pr?.pos?.y) >= 62.5 && d <= 4.5 }
    },
  }
}
CASES.river62_player = riverBed62(() => ({ player: PLAYER, range: 3 }))
CASES.river62_land = riverBed62(() => ({ x: 168, y: 63, z: -14, range: 2 }))
// Pillar up from the bed: wants a quick answer that says what works.
CASES.river62_pillar = {
  natural: true,
  give: ['cobblestone 8'],
  async run(ctx) {
    await placeOnSurface(ctx, PLAYER, 165, 2)
    await cmds([`tp ${ctx.bot} 162.5 58 -11.5`])
    await sleep(2500)
    const t0 = Date.now()
    const r = await ctx.exec('build', { direction: 'below', count: 3, block: 'cobblestone' }, { timeoutMs: 60000 })
    const pr = await ctx.comp.probe()
    return { result: String(r.result ?? r.error).slice(0, 240), ms: Date.now() - t0, pos: hpos(pr?.pos), wet: pr?.wet, success: /goTo a spot on land/.test(String(r.result)) }
  },
}
// The buried iron under the river: find + goTo it, then the same goTo and a
// dig at it again (A26, A32, A38). success = she is not in the water at the
// end and the repeats did not walk (each under 2s).
CASES.river62_iron = {
  natural: true,
  give: ['stone_pickaxe'],
  async run(ctx) {
    await placeOnSurface(ctx, PLAYER, 165, 2)
    await placeOnSurface(ctx, ctx.bot, 163, -3)
    await sleep(2500)
    const target = { x: 150, y: 47, z: -16 }
    const steps = []
    const t = async (name, args) => {
      const t0 = Date.now()
      const r = await ctx.exec(name, args, { timeoutMs: 90000 })
      const pr = await ctx.comp.probe()
      steps.push({ name, ms: Date.now() - t0, result: String(typeof r.result === 'object' ? JSON.stringify(r.result) : (r.result ?? r.error)).slice(0, 200), pos: hpos(pr?.pos), wet: pr?.wet })
    }
    await t('goTo', { ...target, range: 3 })
    await t('goTo', { ...target, range: 3 })
    await t('dig', target)
    await t('find', { name: 'iron_ore', maxDistance: 32 })
    const repeatsMs = steps.slice(1, 3).map((s) => s.ms)
    return { steps, success: steps.slice(1).every((s) => s.wet === false) && repeatsMs.every((m) => m < 2000) }
  },
}

// 261129 (pass 69): the 2026-11-29 scorecard errands-03 chain. find said the
// surface coal 24m off, dig({block}) went for a buried one in the stone below
// her instead, she ended up 10 blocks down, and give() timed out twice
// ("could not get to Alex (timeout — unreachable — try build to Y=71)").
const strRes = (r) => String(typeof r?.result === 'object' ? JSON.stringify(r.result) : (r?.result ?? r?.error)).slice(0, 320)
const hp = (p) => (p ? `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}` : null)

CASES.dig_name_after_find = {
  // A buried coal 8 down a few blocks from her, nearer than the exposed
  // coal the errands script puts on the surface: find, then dig by name the
  // way the brain did. success = the dig went for the block find reported.
  give: ['stone_pickaxe'],
  async run(ctx) {
    await cmds([
      deepStone(),
      `setblock ${S.x + 1} ${Y - 8} ${S.z - 3} coal_ore`,
      `fill 198 ${Y} 10 199 ${Y + 1} 11 coal_ore`,
    ])
    await sleep(1000)
    const t0 = Date.now()
    const f = await ctx.exec('find', { name: 'coal_ore', maxDistance: 48 })
    let found = null
    try { found = (typeof f.result === 'object' ? f.result : JSON.parse(f.result)).pos } catch {}
    const d = await ctx.exec('dig', { block: 'coal_ore', maxDistance: 48 }, { timeoutMs: 60000 })
    const pr = await ctx.comp.probe()
    const res = strRes(d)
    // Which ore did the dig go for: the surface one (y >= Y) or the buried one?
    const surface = /@19[89],7[12],1[01]\b|dug coal_ore/.test(res) && Number(pr?.pos?.y) >= Y - 0.5
    await cmds([deepStone()])
    return { find: found ? hp(found) : strRes(f), dig: res, ms: Date.now() - t0, pos: hp(pr?.pos), success: !!found && found.y >= Y && surface }
  },
}

async function giveFromHole(ctx) {
  const t0 = Date.now()
  const before = await itemCount(PLAYER, 'coal')
  const r = await ctx.exec('give', { item: 'coal', count: 1, player: PLAYER }, { timeoutMs: 120000 })
  // A tossed item cannot be picked up for 2 s; give the player's pickup time.
  let after = before
  for (let i = 0; i < 12 && after <= before; i++) { await sleep(500); after = await itemCount(PLAYER, 'coal') }
  const pr = await ctx.comp.probe()
  return { result: strRes(r), ms: Date.now() - t0, pos: hp(pr?.pos), playerGot: after - before, success: after > before }
}

CASES.shaft10_give = {
  // A 10-deep 1x1 shaft under S, cobblestone in her bag, give the player a
  // coal on the surface 4 blocks off.
  give: ['stone_pickaxe', 'cobblestone 15', 'coal 1'],
  async run(ctx) {
    await cmds([
      deepStone(),
      `fill ${S.x} ${Y - 10} ${S.z} ${S.x} ${Y - 1} ${S.z} air`,
      `tp ${ctx.bot} ${S.x + 0.5} ${Y - 10} ${S.z + 0.5}`,
    ])
    await sleep(1500)
    return giveFromHole(ctx)
  },
}

CASES.pocket10_give = {
  // The errands-03 shape: 10 down, at the bottom of a hole that is not a
  // clean 1x1 shaft (an ore pocket mined out of the wall), give a coal.
  give: ['stone_pickaxe', 'cobblestone 15', 'coal 1'],
  async run(ctx) {
    await cmds([
      deepStone(),
      `fill ${S.x} ${Y - 10} ${S.z} ${S.x} ${Y - 1} ${S.z} air`,
      `fill ${S.x + 1} ${Y - 10} ${S.z} ${S.x + 2} ${Y - 9} ${S.z} air`,
      `tp ${ctx.bot} ${S.x + 1.5} ${Y - 10} ${S.z + 0.5}`,
    ])
    await sleep(1500)
    return giveFromHole(ctx)
  },
}

CASES.buried_coal_give = {
  // The whole errand the way it went live: goTo a buried coal 10 down (the
  // walk digs its own way), dig it, then give it to the player.
  give: ['stone_pickaxe', 'cobblestone 10'],
  async run(ctx) {
    const ore = { x: S.x + 1, y: Y - 10, z: S.z - 3 }
    await cmds([deepStone(), `setblock ${ore.x} ${ore.y} ${ore.z} coal_ore`])
    await sleep(1000)
    const steps = []
    const g = await ctx.exec('goTo', { ...ore, y: ore.y + 1, range: 3 }, { timeoutMs: 90000 })
    steps.push({ goTo: strRes(g) })
    const d = await ctx.exec('dig', ore, { timeoutMs: 30000 })
    steps.push({ dig: strRes(d), pos: hp((await ctx.comp.probe())?.pos) })
    await sleep(1000)
    if ((await itemCount(ctx.bot, 'coal')) === 0) return { steps, success: false, result: 'no coal dug' }
    const r = await giveFromHole(ctx)
    return { steps, ...r }
  },
}

// 261130 (pass 70): gather() anchored on the plain nearest block, the trap
// pass 69 fixed for dig by name and find. In the 11-29 compare errands-02-A
// gather({name:"coal_ore", count:8, maxDistance:48}) went for a buried seed
// coal under her instead of the surface coal 24m off (the errands cube), dug
// down to y=56, and the give from there timed out. The buried vein here sits
// in the arena stone 8-9 below S (arenaReset rebuilds it every trial), nearer
// than the cube.
const COAL_CUBE = `fill 198 ${Y} 10 199 ${Y + 1} 11 coal_ore`
const BURIED_VEIN = `fill ${S.x + 2} ${Y - 9} ${S.z - 3} ${S.x + 3} ${Y - 8} ${S.z - 2} coal_ore`
const groundItems = (id = 'coal') => entityCount(`@e[type=item,x=${S.x},y=${Y},z=${S.z},distance=..40,nbt={Item:{id:"minecraft:${id}"}}]`)

// Her position once a second while an action runs, and the lowest y.
async function traced(ctx, name, args, timeoutMs = 150000) {
  const t0 = Date.now()
  const h = ctx.comp.execStart(name, args)
  let r = null
  h.done.then((v) => { r = v })
  const path = []
  let minY = Infinity
  while (!r && Date.now() - t0 < timeoutMs) {
    await Promise.race([h.done, sleep(1000)])
    const pr = await ctx.comp.probe(1500)
    if (pr?.pos) { minY = Math.min(minY, pr.pos.y); const c = `${hp(pr.pos)}${pr.inv?.coal ? `:${pr.inv.coal}` : ''}`; if (path[path.length - 1] !== c) path.push(c) }
  }
  if (!r) { ctx.comp.abort(h.id); r = await h.done }
  return { r, ms: Date.now() - t0, path: path.join(' '), minY: Number.isFinite(minY) ? Math.floor(minY) : null }
}

async function gatherCoal(ctx, count, extra = {}) {
  const { r, ms, path, minY } = await traced(ctx, 'gather', { name: 'coal_ore', count, ...extra })
  await sleep(1500)
  const pr = await ctx.comp.probe()
  const coal = await itemCount(ctx.bot, 'coal')
  const left = await groundItems()
  return { result: strRes(r), ms, pos: hp(pr?.pos), minY, path, coal, left, ...(left ? { coalAt: await coalWhere() } : {}), surface: Number(pr?.pos?.y) >= Y - 0.5 }
}

CASES.gather_coal_buried = {
  // The errands-02-A call from S: gather 6 coal, maxDistance 48. success =
  // 6 coal in her bag, still on the surface, nothing of hers left lying.
  world: [COAL_CUBE, BURIED_VEIN],
  give: ['stone_pickaxe'],
  async run(ctx) {
    const g = await gatherCoal(ctx, 6, { maxDistance: 48 })
    const ents = g.surface ? '' : await coalWhere(null)
    return { ...g, ...(ents ? { ents } : {}), success: g.coal >= 6 && g.surface && g.left === 0 }
  },
}

CASES.gather_coal_give = {
  // The whole errand: gather 6 coal the same way, then hand it to the player.
  world: [COAL_CUBE, BURIED_VEIN],
  give: ['stone_pickaxe', 'cobblestone 10'],
  async run(ctx) {
    const g = await gatherCoal(ctx, 6, { maxDistance: 48 })
    if (!g.coal) return { gather: g, success: false, result: 'no coal' }
    const t0 = Date.now()
    const before = await itemCount(PLAYER, 'coal')
    const r = await ctx.exec('give', { item: 'coal', count: g.coal, player: PLAYER }, { timeoutMs: 120000 })
    let after = before
    for (let i = 0; i < 12 && after <= before; i++) { await sleep(500); after = await itemCount(PLAYER, 'coal') }
    const pr = await ctx.comp.probe()
    return { gather: g, give: strRes(r), ms: g.ms + Date.now() - t0, playerGot: after - before, givePos: hp(pr?.pos), coalOnGround: await groundItems(), success: after - before >= 6 }
  },
}

// Where the coal items on the ground are (server view), for a give that said
// "tossed at their feet" and the player got nothing.
async function coalWhere(id = 'coal') {
  const sel = id ? `@e[type=item,nbt={Item:{id:"minecraft:${id}"}}]` : '@e[type=!player,distance=..60,x=190,y=60,z=5]'
  const out = await query(`execute as ${sel} run data get entity @s Pos`, { expect: /has the following entity data|No entity was found/ })
  const lines = out.split('\n').filter((l) => /has the following entity data/.test(l))
  return lines.map((l) => l.replace(/ has the following entity data: /, '@').replace(/d/g, '').replace(/\s+/g, '')).join(' ')
}

CASES.give_far = {
  // The hand-over after the cube: she stands at the cube with 6 coal, the
  // player 28 blocks west at P. success = the player has the coal.
  world: [COAL_CUBE],
  give: ['stone_pickaxe', 'coal 6'],
  async run(ctx) {
    await cmds([`tp ${ctx.bot} 199.5 ${Y} 10.5`])
    await sleep(1200)
    const t0 = Date.now()
    const before = await itemCount(PLAYER, 'coal')
    const { r, path } = await traced(ctx, 'give', { item: 'coal', count: 6, player: PLAYER }, 120000)
    let after = before
    for (let i = 0; i < 12 && after <= before; i++) { await sleep(500); after = await itemCount(PLAYER, 'coal') }
    const pr = await ctx.comp.probe()
    const ppos = ctx.pbot.entity?.position
    return { result: strRes(r), ms: Date.now() - t0, path, pos: hp(pr?.pos), player: hp(ppos), playerGot: after - before, coalAt: after > before ? '' : await coalWhere(), success: after - before >= 6 }
  },
}

CASES.gather_stone_outcrop = {
  // A stone boulder on the grass 9 blocks off, and the arena's stone under
  // the grass under her: gather 6 stone. The buried stone is one dig down
  // (the grass), so either is fine; success = 6 cobblestone, on the surface.
  world: [`fill ${S.x + 8} ${Y} ${S.z + 3} ${S.x + 10} ${Y + 2} ${S.z + 5} stone`],
  give: ['stone_pickaxe'],
  async run(ctx) {
    const t0 = Date.now()
    const r = await ctx.exec('gather', { name: 'stone', count: 6 }, { timeoutMs: 150000 })
    const ms = Date.now() - t0
    await sleep(1500)
    const pr = await ctx.comp.probe()
    const n = await itemCount(ctx.bot, 'cobblestone')
    return { result: strRes(r), ms, pos: hp(pr?.pos), cobble: n, left: await groundItems('cobblestone'), success: n >= 6 && Number(pr?.pos?.y) >= Y - 1.5 }
  },
}

// The pass 69 follow-up: errands-04-B "dug coal_ore, but the coal it dropped
// is still on the ground at 198,71,10". The cube's bottom blocks leave a drop
// in a 1-high cell under the coal above it.
CASES.dig_coal_cube = {
  // dig({block:"coal_ore"}) from S, one call. success = the coal is in her bag.
  world: [COAL_CUBE],
  give: ['stone_pickaxe'],
  async run(ctx) {
    const t0 = Date.now()
    const d = await ctx.exec('dig', { block: 'coal_ore', maxDistance: 40 }, { timeoutMs: 60000 })
    const ms = Date.now() - t0
    await sleep(1000)
    const pr = await ctx.comp.probe()
    const coal = await itemCount(ctx.bot, 'coal')
    return { result: strRes(d), ms, pos: hp(pr?.pos), coal, left: await groundItems(), success: coal >= 1 }
  },
}

CASES.gather_coal_cube = {
  // Next to the cube (where her dig ended in 01-B), gather all 8.
  world: [COAL_CUBE],
  give: ['stone_pickaxe'],
  async run(ctx) {
    await cmds([`tp ${ctx.bot} 196.5 ${Y} 9.5`])
    await sleep(1200)
    const g = await gatherCoal(ctx, 8)
    return { ...g, success: g.coal >= 8 && g.left === 0 }
  },
}

async function main() {
  const which = (opt('cases', null) || Object.keys(CASES).join(',')).split(',').filter(Boolean)
  const bot = companionName()
  log(`repo ${REPO}, cases ${which.join(',')}, reps ${REPS}`)
  serverCtl('reset')
  serverCtl('start')
  const rows = []
  let pbot
  try {
    pbot = await connectPlayer()
    await cmds(WORLD_RULES)
    for (let rep = 1; rep <= REPS; rep++) {
      for (const id of which) {
        const c = CASES[id]
        if (!c) throw new Error(`unknown case ${id}`)
        // The shaft cases dig below the 8-layer arena floor into seed
        // terrain; restore the whole column region each trial.
        // natural cases play on the seed terrain the free-play scenarios use
        // (the arena overwrites it): run them alone, right after the reset.
        await cmds([...(c.natural ? ['kill @e[type=!player]', 'time set 1000', 'weather clear'] : arenaReset()), ...(c.world || [])])
        const sessDir = path.join('/tmp', `qe-repro-${id}-${rep}`)
        let comp
        try {
          comp = await startCompanion({ sessDir, mode: 'direct', botRepo: REPO, tag: `qe-repro-${id}` })
        } catch (e) { rows.push({ id, rep, success: false, error: `boot: ${e.message}` }); continue }
        let row
        try {
          await cmds([...playersReset([PLAYER, bot]), tp(bot, S, P), tp(PLAYER, P, S), ...(c.give || []).map((g) => `give ${bot} ${g}`)])
          await sleep(1500)
          const ctx = {
            bot, pbot, comp,
            exec: (name, args, o) => comp.exec(name, args, o),
          }
          row = { id, rep, ...(await c.run(ctx)) }
        } catch (e) {
          row = { id, rep, success: false, error: String(e?.message || e) }
        } finally {
          try { pbot.pathfinder.setGoal(null) } catch {}
          await comp.stop().catch(() => {})
        }
        rows.push(row)
        log(JSON.stringify(row))
        if (OUT) fs.appendFileSync(OUT, JSON.stringify({ repo: REPO, ...row }) + '\n')
      }
    }
  } finally {
    try { pbot?.quit() } catch {}
    try { serverCtl('stop') } catch {}
  }
  const by = {}
  for (const r of rows) { (by[r.id] ??= []).push(r) }
  for (const [id, rs] of Object.entries(by)) {
    const ok = rs.filter((r) => r.success).length
    const ms = rs.filter((r) => r.success).map((r) => r.ms)
    log(`${id}: ${ok}/${rs.length} success${ms.length ? `, median ${Math.round(ms.sort((a, b) => a - b)[Math.floor(ms.length / 2)] / 100) / 10}s` : ''}`)
  }
  process.exit(0)
}

main().catch((e) => { console.error(e); try { serverCtl('stop') } catch {}; process.exit(1) })
