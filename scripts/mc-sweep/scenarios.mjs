// scripts/mc-sweep/scenarios.mjs: what the sweep puts the companion through.
// Each scenario starts from resetWorld (day, clear weather, empty bags, both
// on the superflat arena near 0,-60,0, she 4 blocks east of the player, not
// following). ctx is built in sweep.mjs (makeCtx).
//
// A failed check is 'broken' (crash, stall, wrong state) or 'missing' (a
// thing a player would expect that she does not do yet).

const Y = -60 // standing height on the superflat arena

/** An obsidian nether portal at x..x+3, z, facing east-west, lit. */
async function buildNetherPortal(ctx, x, z) {
  await ctx.cmds([
    `fill ${x} ${Y} ${z} ${x + 3} ${Y + 4} ${z} obsidian`,
    `fill ${x + 1} ${Y + 1} ${z} ${x + 2} ${Y + 3} ${z} air`,
    `setblock ${x + 1} ${Y + 1} ${z} fire`,
  ], 200)
  await ctx.sleep(800)
}

/** Walk the player into the nearest portal block and wait for the dimension to change. */
async function playerIntoPortal(ctx, wantDim, { timeoutMs = 20_000, block = 'nether_portal' } = {}) {
  const p = ctx.player
  const id = p.bot.registry.blocksByName[block].id
  const b = p.bot.findBlock({ matching: id, maxDistance: 24 })
  if (!b) return false
  // Not awaited: the walk must stop the moment the dimension changes, or the
  // pathfinder keeps heading for the old coordinates on the other side and
  // walks straight back into the arrival portal.
  const walk = p.walkTo(b.position.x, b.position.y, b.position.z, { range: 0, timeoutMs: 15_000 })
  const inDim = () => p.dim && String(p.dim).includes(wantDim)
  let ok = await ctx.waitFor(inDim, timeoutMs / 2, 250)
  if (!ok) {
    // The pathfinder stops ~0.5 short of a block it was sent to; walk the
    // last step straight into the portal's center.
    try { p.bot.pathfinder.setGoal(null) } catch {}
    try {
      await p.bot.lookAt(b.position.offset(0.5, 0.5, 0.5), true)
      p.bot.setControlState('forward', true)
      // Hopping keeps movement packets coming: the server applies the
      // portal only while the player moves inside it.
      p.bot.setControlState('jump', true)
    } catch {}
    ok = await ctx.waitFor(inDim, timeoutMs / 2, 250)
  }
  try { p.bot.pathfinder.setGoal(null) } catch {}
  try { p.bot.clearControlStates() } catch {}
  await walk.catch(() => {})
  if (!ok) {
    const cd = await ctx.srv.query(`data get entity ${p.bot.username} PortalCooldown`, /has the following entity data: (-?\d+)/, 3000).catch(() => null)
    const inP = await ctx.srv.query(`execute as ${p.bot.username} at @s if block ~ ~ ~ nether_portal`, /Test (passed|failed)/, 3000).catch(() => null)
    ctx.note(`server: PortalCooldown ${cd?.[1] ?? '?'}, feet in portal ${inP?.[1] ?? '?'}`)
  }
  if (!ok) ctx.note(`player stuck at ${p.pos ? `${p.pos.x.toFixed(1)},${p.pos.y.toFixed(1)},${p.pos.z.toFixed(1)}` : '?'} in ${p.dim}, portal block @${b.position}`)
  return !!ok
}

/** Whether `name` stands in a nether portal block (server-side test). */
async function feetInPortal(ctx, name) {
  const m = await ctx.srv.query(`execute as ${name} at @s if block ~ ~ ~ nether_portal`, /Test (passed|failed)/, 3000).catch(() => null)
  return m?.[1] === 'passed'
}

/** Step the player out of the portal they arrived in (so it can take them back later). */
async function playerStepOut(ctx, dist = 3) {
  const p = ctx.player
  const pos = p.pos
  // The generated arrival portal often sits in a pocket of netherrack: clear
  // a room around it (floor kept) so there is somewhere to step to.
  if (String(p.dim).includes('nether')) {
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z)
    await ctx.cmds([
      `execute in minecraft:the_nether run fill ${x - 5} ${y - 1} ${z - 5} ${x + 5} ${y - 1} ${z + 5} obsidian replace #minecraft:replaceable`,
      `execute in minecraft:the_nether run fill ${x - 5} ${y - 1} ${z - 5} ${x + 5} ${y - 1} ${z + 5} obsidian replace lava`,
      `execute in minecraft:the_nether run fill ${x - 5} ${y} ${z - 5} ${x + 5} ${y + 3} ${z + 5} air replace netherrack`,
      `execute in minecraft:the_nether run fill ${x - 5} ${y} ${z - 5} ${x + 5} ${y + 3} ${z + 5} air replace lava`,
    ], 150)
    await ctx.sleep(500)
  }
  // Out of the portal for real: while any part of the player is inside it,
  // the server keeps restarting the portal cooldown and the next walk in
  // does nothing.
  const inPortal = async () => {
    const m = await ctx.srv.query(`execute as ${p.bot.username} at @s if block ~ ~ ~ nether_portal`, /Test (passed|failed)/, 3000).catch(() => null)
    return m?.[1] === 'passed'
  }
  for (const [dx, dz] of [[0, dist], [0, -dist], [dist, 0], [-dist, 0], [dist, dist], [-dist, -dist], [dist, -dist], [-dist, dist]]) {
    await p.walkTo(pos.x + dx, null, pos.z + dz, { range: 1, timeoutMs: 6_000 })
    await ctx.sleep(300)
    if (!(await inPortal())) return true
  }
  ctx.note('player could not step out of the arrival portal')
  return false
}

export const SCENARIOS = [
  {
    id: 'follow-walk',
    what: 'the player walks 35 blocks away: she trails them',
    async run(ctx) {
      ctx.check('follow() took', await ctx.ensureFollow())
      await ctx.player.walkTo(35, Y, 0, { timeoutMs: 20_000 })
      const s = await ctx.waitNear(5, 25_000)
      ctx.check('caught up within 5 blocks', s != null, s != null ? `${s}s` : `gap ${(await ctx.gap()).d.toFixed(1)}`)
    },
  },
  {
    id: 'tp-near',
    what: 'the player jumps 25 blocks (an ender pearl): she catches up',
    async run(ctx) {
      ctx.check('follow() took', await ctx.ensureFollow())
      await ctx.tp(ctx.PLAYER, 25, Y, 10)
      const s = await ctx.waitNear(5, 25_000)
      ctx.check('caught up within 5 blocks', s != null, s != null ? `${s}s` : `gap ${(await ctx.gap()).d.toFixed(1)}`)
    },
  },
  {
    id: 'tp-far',
    what: 'the player is teleported 300 blocks (no cheats for her): she knows she lost them and says so',
    timeoutMs: 120_000,
    async run(ctx) {
      ctx.check('follow() took', await ctx.ensureFollow())
      await ctx.tp(ctx.PLAYER, 300, Y, 0)
      await ctx.sleep(8000)
      const t = await ctx.order('where are you?', [])
      await ctx.sleep(4000)
      const told = ctx.heard(/owner Alex: out of view for \d+s/, t)
      ctx.check('snapshot says follow lost them', told.length > 0, told[0]?.text.match(/owner Alex:[^\n]*/)?.[0]?.slice(0, 220) ?? 'no lost line', 'missing')
      ctx.check('and that she has no way to follow', told.some((x) => /no way to follow/.test(x.text)), '', 'missing')
      const p = await ctx.probe()
      ctx.check('alive and connected', p?.hp > 0, `hp ${p?.hp}`)
    },
  },
  {
    id: 'tp-far-cheats',
    what: 'same, in a world that lets her use commands (Allow Cheats / op): she teleports to them',
    timeoutMs: 120_000,
    async run(ctx) {
      ctx.cmd(`op ${ctx.COMP}`)
      await ctx.sleep(1000)
      ctx.check('follow() took', await ctx.ensureFollow())
      await ctx.tp(ctx.PLAYER, 300, Y, 0)
      const s = await ctx.waitNear(8, 40_000)
      ctx.check('caught up within 40s', s != null, s != null ? `${s}s` : `gap ${(await ctx.gap()).d.toFixed(0)}`, 'missing')
      ctx.cmd(`deop ${ctx.COMP}`)
    },
  },
  {
    id: 'ride-away',
    what: 'the player rides off fast (horse / elytra / minecart: 240 blocks at ~12 b/s): she walks after them',
    timeoutMs: 200_000,
    async run(ctx) {
      ctx.check('follow() took', await ctx.ensureFollow())
      // 6 blocks every 0.5 s: faster than she can run, like a horse or an elytra.
      for (let x = 6; x <= 240; x += 6) { ctx.cmd(`tp ${ctx.PLAYER} ${x} ${Y} 0`); await ctx.sleep(500) }
      const s = await ctx.waitNear(8, 120_000)
      ctx.check('caught up within 120s of them stopping', s != null, s != null ? `${s}s` : `gap ${(await ctx.gap()).d.toFixed(0)}`, 'missing')
    },
  },
  {
    id: 'player-death-far',
    what: 'the player dies 150 blocks from spawn and respawns at spawn: she comes back to them',
    timeoutMs: 200_000,
    async run(ctx) {
      await ctx.tp(ctx.PLAYER, 150, Y, 0)
      await ctx.tp(ctx.COMP, 153, Y, 0)
      await ctx.sleep(2000)
      ctx.check('follow() took', await ctx.ensureFollow())
      ctx.cmd(`kill ${ctx.PLAYER}`)
      const back = await ctx.waitFor(() => ctx.player.bot.health > 0 && ctx.player.pos && ctx.player.pos.x < 20, 20_000)
      ctx.check('player respawned at spawn', !!back, `${ctx.player.pos?.x?.toFixed(0)}`)
      const s = await ctx.waitNear(8, 120_000)
      ctx.check('she came back to them within 120s', s != null, s != null ? `${s}s` : `gap ${(await ctx.gap()).d.toFixed(0)}`, 'missing')
    },
  },
  {
    id: 'nether-portal',
    what: 'the player walks through a nether portal and back: she follows both ways',
    timeoutMs: 300_000,
    async run(ctx) {
      await buildNetherPortal(ctx, 8, 8)
      ctx.check('follow() took', await ctx.ensureFollow())
      const t = Date.now()
      const went = await playerIntoPortal(ctx, 'nether')
      ctx.check('player reached the nether', went, ctx.player.dim)
      if (!went) return
      const there = await ctx.waitFor(async () => (await ctx.probe())?.dim?.includes('nether'), 60_000, 1000)
      ctx.check('she followed into the nether within 60s', !!there, (await ctx.probe())?.dim, 'missing')
      if (there) {
        const s = await ctx.waitNear(8, 20_000)
        ctx.check('near the player in the nether', s != null, `gap ${(await ctx.gap()).d.toFixed(0)}`)
        // Standing in the arrival portal, the portal could never take her back.
        const out = await ctx.waitFor(async () => !(await feetInPortal(ctx, ctx.COMP)), 10_000, 1000)
        ctx.check('she stepped out of the arrival portal', !!out, '')
      }
      // Back: step out of the arrival portal, wait, then walk in again.
      await playerStepOut(ctx)
      // A player who just came through waits out the portal cooldown (300
      // ticks; the server runs slower than 20 tps while it generates the nether).
      await ctx.sleep(25_000)
      await playerIntoPortal(ctx, 'overworld')
      const back = String(ctx.player.dim).includes('overworld')
      ctx.check('player back in the overworld', !!back, ctx.player.dim)
      if (!back) return
      const home = await ctx.waitFor(async () => (await ctx.probe())?.dim?.includes('overworld'), 60_000, 1000)
      ctx.check('she came back to the overworld within 60s', !!home, (await ctx.probe())?.dim, 'missing')
      const p = await ctx.probe()
      ctx.check('alive after the trip', p?.hp > 0, `hp ${p?.hp}`)
    },
  },
  {
    id: 'follow-recall-portal',
    what: 'the player walks into a nether portal and says "follow me" again while she is on her way: she still goes through',
    timeoutMs: 200_000,
    async run(ctx) {
      await buildNetherPortal(ctx, 8, 8)
      ctx.check('follow() took', await ctx.ensureFollow())
      const went = await playerIntoPortal(ctx, 'nether')
      ctx.check('player reached the nether', went, ctx.player.dim)
      if (!went) return
      // The player is out of view; "follow me" makes the model call follow(Alex) again.
      await ctx.order('follow me!', { name: 'follow', input: { player: ctx.PLAYER } })
      const there = await ctx.waitFor(async () => (await ctx.probe())?.dim?.includes('nether'), 60_000, 1000)
      ctx.check('she followed into the nether within 60s', !!there, (await ctx.probe())?.dim)
    },
  },
  {
    id: 'follow-hit-mid-catchup',
    what: 'the player goes through a nether portal, a mob hits her while she walks after them: once the fight is over she still goes through',
    timeoutMs: 200_000,
    async run(ctx) {
      await buildNetherPortal(ctx, 8, 8)
      ctx.check('follow() took', await ctx.ensureFollow())
      const went = await playerIntoPortal(ctx, 'nether')
      ctx.check('player reached the nether', went, ctx.player.dim)
      if (!went) return
      // Her walk into the portal has started: move her 30 blocks off so it is
      // still on its way, and have a mob hit her (the fight pauses follow).
      await ctx.cmds([
        `tp ${ctx.COMP} 38 ${Y} 8`,
        `summon zombie 40 ${Y} 8 {NoAI:1b,Silent:1b,Tags:["sweep_hit"]}`,
      ], 300)
      const early = (await ctx.probe())?.dim
      await ctx.sleep(500)
      ctx.cmd(`damage ${ctx.COMP} 1 minecraft:mob_attack by @e[type=zombie,tag=sweep_hit,limit=1]`)
      await ctx.sleep(2000)
      ctx.cmd('kill @e[type=zombie,tag=sweep_hit]')
      if (String(early).includes('nether')) ctx.note('she was through before the hit (the hit did not test anything)')
      const there = await ctx.waitFor(async () => (await ctx.probe())?.dim?.includes('nether'), 60_000, 1000)
      ctx.check('she followed into the nether after the fight', !!there, (await ctx.probe())?.dim)
    },
  },
  {
    id: 'player-death-nether',
    what: 'the player dies in the nether (respawns in the overworld): she does not walk to the overworld spawn coordinates there, and is told she cannot tell where they came back',
    timeoutMs: 220_000,
    async run(ctx) {
      await buildNetherPortal(ctx, 8, 8)
      ctx.check('follow() took', await ctx.ensureFollow())
      const went = await playerIntoPortal(ctx, 'nether')
      if (!went) { ctx.check('player reached the nether', false, ctx.player.dim); return }
      const there = await ctx.waitFor(async () => (await ctx.probe())?.dim?.includes('nether'), 60_000, 1000)
      ctx.check('she followed into the nether', !!there, (await ctx.probe())?.dim)
      if (!there) return
      // Somewhere the overworld spawn (0,0) is a long way off in nether coordinates.
      await ctx.cmds([
        'execute in minecraft:the_nether run forceload add 64 -16 96 16',
        'execute in minecraft:the_nether run fill 70 100 -3 90 100 3 netherrack',
        'execute in minecraft:the_nether run fill 70 101 -3 90 104 3 air',
      ], 300)
      await ctx.sleep(500)
      ctx.cmd(`execute in minecraft:the_nether run tp ${ctx.PLAYER} 80 101 0`)
      ctx.cmd(`execute in minecraft:the_nether run tp ${ctx.COMP} 83 101 0`)
      await ctx.sleep(3000)
      const before = (await ctx.probe())?.pos
      ctx.cmd(`kill ${ctx.PLAYER}`)
      await ctx.waitFor(() => ctx.player.bot.health > 0 && String(ctx.player.dim).includes('overworld'), 20_000)
      await ctx.sleep(12_000)
      const t = await ctx.order('hey', [])
      await ctx.sleep(4000)
      const after = await ctx.probe()
      const moved = before && after?.pos ? Math.hypot(after.pos.x - before.x, after.pos.z - before.z) : null
      ctx.check('she did not walk toward the overworld spawn in the nether', moved != null && moved < 10, `moved ${moved?.toFixed(1)} blocks, in ${after?.dim}`)
      const told = ctx.heard(/cannot tell where they came back/, t)
      ctx.check('told she cannot tell where they came back', told.length > 0, ctx.heard(/owner Alex:[^\n]*/, t)[0]?.text.match(/owner Alex:[^\n]*/)?.[0]?.slice(0, 200) ?? 'no owner line')
      ctx.cmd('execute in minecraft:the_nether run forceload remove 64 -16 96 16')
    },
  },
  {
    id: 'goto-portal',
    what: 'the model sends her into a nether portal with goTo: she walks in and goes through',
    timeoutMs: 120_000,
    async run(ctx) {
      await buildNetherPortal(ctx, 8, 8)
      const t = await ctx.order('go into the portal', { name: 'goTo', input: { x: 9, y: Y + 1, z: 8 } })
      const there = await ctx.waitFor(async () => (await ctx.probe())?.dim?.includes('nether'), 40_000, 1000)
      ctx.check('she went through', !!there, `${(await ctx.probe())?.dim}; goTo: ${(await ctx.actionResult('goTo', t, 1000))?.slice(0, 120) ?? 'no result'}`)
    },
  },
  {
    id: 'tp-cheats-airborne',
    what: 'cheats on, the player is far away and in the air (gliding down): she waits until they land, then teleports, and does not fall',
    timeoutMs: 150_000,
    async run(ctx) {
      ctx.cmd(`op ${ctx.COMP}`)
      await ctx.sleep(1000)
      ctx.check('follow() took', await ctx.ensureFollow())
      ctx.cmd(`effect give ${ctx.PLAYER} minecraft:slow_falling 60 0 true`)
      await ctx.sleep(300)
      ctx.cmd(`tp ${ctx.PLAYER} 300 ${Y + 40} 0`)
      // Airborne for a while (slow falling, about 1.8 blocks a second).
      let tpMidAir = false
      const t0 = Date.now()
      while (Date.now() - t0 < 12_000) {
        await ctx.sleep(1000)
        const me = await ctx.probe()
        if (me?.pos && me.pos.x > 200 && ctx.player.bot.entity && !ctx.player.bot.entity.onGround) { tpMidAir = true; break }
      }
      ctx.check('no teleport while the player is in the air', !tpMidAir, '')
      const landed = await ctx.waitFor(() => !!ctx.player.bot.entity?.onGround, 60_000, 500)
      ctx.check('player landed', !!landed, '')
      const s = await ctx.waitNear(8, 45_000)
      ctx.check('then she teleported to them', s != null, s != null ? `${s}s` : `gap ${(await ctx.gap()).d.toFixed(0)}`, 'missing')
      const p = await ctx.probe()
      ctx.check('unhurt', p?.hp >= 19, `hp ${p?.hp}`)
      ctx.cmd(`effect clear ${ctx.PLAYER}`)
      ctx.cmd(`deop ${ctx.COMP}`)
    },
  },

  // ── inventory and tools (user report 261212: "she gets confused in her
  // inventory and mines stone without a pickaxe") ──────────────────────────
  {
    id: 'stone-no-pickaxe',
    what: 'asked for cobblestone with no pickaxe and nothing to make one: she says so at once, never punches stone',
    async run(ctx) {
      await stonePatch(ctx)
      const t = await ctx.order('get me 3 cobblestone', { name: 'gather', input: { name: 'cobblestone', count: 3 } })
      const r = await ctx.actionResult('gather', t, 40_000)
      const sec = (Date.now() - t) / 1000
      ctx.check('gather answered', r != null, r?.slice(0, 160))
      ctx.check('answered without punching stone (< 4s)', r != null && sec < 4, `${sec.toFixed(1)}s`)
      ctx.check('the answer says a pickaxe is needed', /pickaxe/i.test(r ?? ''), '')
      ctx.check('stone patch untouched', await stoneLeft(ctx) === 25, `${await stoneLeft(ctx)}/25 stone left`)
    },
  },
  {
    id: 'stone-can-craft',
    what: 'no pickaxe, but planks and sticks in the bag: the answer tells her she can craft one',
    async run(ctx) {
      await stonePatch(ctx)
      await ctx.cmds([`give ${ctx.COMP} oak_planks 8`, `give ${ctx.COMP} stick 4`])
      await ctx.sleep(800)
      const t = await ctx.order('get me 3 cobblestone', { name: 'gather', input: { name: 'cobblestone', count: 3 } })
      const r = await ctx.actionResult('gather', t, 40_000)
      const sec = (Date.now() - t) / 1000
      ctx.check('answered without punching stone (< 4s)', r != null && sec < 4, `${sec.toFixed(1)}s: ${r?.slice(0, 160)}`)
      ctx.check('the answer says she can craft a wooden pickaxe', /craft/i.test(r ?? '') && /wooden_pickaxe|wooden pickaxe/i.test(r ?? ''), r?.slice(0, 200))
      // What the model would see next turn about her tools.
      const turn = ctx.heard(/inventory|inv:/i, t).at(-1)
      ctx.note(`inventory line: ${(turn?.text.match(/^.*(inventory|inv:).*$/im)?.[0] ?? 'none').slice(0, 200)}`)
    },
  },
  {
    id: 'stone-messy-bag',
    what: 'a messy bag (30 kinds, a stone pickaxe somewhere in it, a few free slots): she uses the pickaxe and brings 3 cobblestone',
    async run(ctx) {
      await stonePatch(ctx)
      const cmds = JUNK.slice(0, 29).map((n) => `give ${ctx.COMP} ${n} 64`)
      cmds.push(`give ${ctx.COMP} stone_pickaxe 1`)
      await ctx.cmds(cmds, 40)
      await ctx.sleep(1000)
      const p0 = await ctx.probe()
      ctx.note(`bag: ${Object.keys(p0?.inv ?? {}).length} kinds, pickaxe ${p0?.inv?.stone_pickaxe ? 'yes' : 'no'}, held ${p0?.held}`)
      const t = await ctx.order('get me 3 cobblestone', { name: 'gather', input: { name: 'cobblestone', count: 3 } })
      const r = await ctx.actionResult('gather', t, 60_000)
      ctx.check('gathered 3/3', /gathered 3\/3/.test(r ?? ''), r?.slice(0, 200))
      ctx.check('in reasonable time (< 30s)', (Date.now() - t) < 30_000, `${((Date.now() - t) / 1000).toFixed(0)}s`)
    },
  },
  {
    id: 'stone-full-bag',
    what: 'a completely full bag (36 stacks, cobblestone stack full too): she says the bag is full instead of mining drops she cannot pick up',
    async run(ctx) {
      await stonePatch(ctx)
      const cmds = JUNK.slice(0, 35).map((n) => `give ${ctx.COMP} ${n} 64`)
      cmds.push(`give ${ctx.COMP} stone_pickaxe 1`)
      await ctx.cmds(cmds, 40)
      await ctx.sleep(1000)
      const t = await ctx.order('get me 3 cobblestone', { name: 'gather', input: { name: 'cobblestone', count: 3 } })
      const r = await ctx.actionResult('gather', t, 60_000)
      ctx.check('says the bag is full', /inventory is full/.test(r ?? ''), r?.slice(0, 200))
      ctx.check('at once (< 4s)', r != null && (Date.now() - t) < 4000, `${((Date.now() - t) / 1000).toFixed(1)}s`)
      ctx.check('stone patch untouched', await stoneLeft(ctx) === 25, `${await stoneLeft(ctx)}/25 stone left`)
    },
  },
  {
    id: 'stone-pickaxe-given',
    what: 'refused for no pickaxe, the player gives her one, asked again: she mines',
    async run(ctx) {
      await stonePatch(ctx)
      let t = await ctx.order('get me 3 cobblestone', { name: 'gather', input: { name: 'cobblestone', count: 3 } })
      const r1 = await ctx.actionResult('gather', t, 40_000)
      ctx.note(`first: ${r1?.slice(0, 120)}`)
      ctx.cmd(`give ${ctx.COMP} wooden_pickaxe 1`)
      await ctx.sleep(1500)
      t = await ctx.order('here, take this pickaxe and get the cobblestone', { name: 'gather', input: { name: 'cobblestone', count: 3 } })
      const r2 = await ctx.actionResult('gather', t, 60_000)
      ctx.check('second gather got 3', /gathered 3\/3/.test(r2 ?? ''), r2?.slice(0, 200))
    },
  },
  {
    id: 'stone-pickaxe-in-chest',
    what: 'no pickaxe on her, one in a chest next to her: what she is told',
    async run(ctx) {
      await stonePatch(ctx)
      ctx.cmd(`setblock 5 ${Y} 2 chest{Items:[{Slot:0b,id:"minecraft:stone_pickaxe",count:1}]}`)
      await ctx.sleep(500)
      // Let her see the chest's contents (a real player would ask her to look).
      let t = await ctx.order('check that chest', { name: 'openContainer', input: { x: 5, y: Y, z: 2 } })
      const r0 = await ctx.actionResult('openContainer', t, 20_000)
      ctx.note(`openContainer: ${r0?.slice(0, 160)}`)
      t = await ctx.order('get me 3 cobblestone', { name: 'gather', input: { name: 'cobblestone', count: 3 } })
      const r = await ctx.actionResult('gather', t, 40_000)
      ctx.check('answered without punching stone (< 4s)', r != null && (Date.now() - t) < 4000 + 500, r?.slice(0, 200))
      ctx.check('the answer points at the pickaxe in the chest', /chest/i.test(r ?? ''), r?.slice(0, 200), 'missing')
    },
  },

  // ── more dimensions ─────────────────────────────────────────────────────
  {
    id: 'end-portal',
    what: 'the player jumps into an end portal: she follows them into the End',
    timeoutMs: 200_000,
    async run(ctx) {
      // A lit 3x3 end portal sunk in the floor 8 blocks east (no frame needed).
      await ctx.cmds([`fill 8 ${Y - 1} -1 10 ${Y - 1} 1 end_portal`], 200)
      await ctx.sleep(800)
      ctx.check('follow() took', await ctx.ensureFollow())
      const went = await playerIntoPortal(ctx, 'end', { block: 'end_portal' })
      ctx.check('player reached the End', went, ctx.player.dim)
      if (!went) return
      const there = await ctx.waitFor(async () => (await ctx.probe())?.dim?.includes('end'), 60_000, 1000)
      ctx.check('she followed into the End within 60s', !!there, (await ctx.probe())?.dim, 'missing')
      if (there) {
        const s = await ctx.waitNear(10, 20_000)
        ctx.check('near the player on the platform', s != null, `gap ${(await ctx.gap()).d.toFixed(0)}`)
      }
      // Leave the End the cheap way (a command, as after the dragon fight).
      await ctx.tp(ctx.PLAYER, 0, Y, 0, 'overworld')
      await ctx.tp(ctx.COMP, 4, Y, 0, 'overworld')
      await ctx.sleep(3000)
      const p = await ctx.probe()
      ctx.check('alive and back in the overworld', p?.hp > 0 && String(p?.dim).includes('overworld'), `${p?.dim} hp ${p?.hp}`)
    },
  },
  {
    id: 'dim-command',
    what: 'the player is sent to the nether by a command (no portal): no cheats she says she lost them; with cheats she teleports across',
    timeoutMs: 200_000,
    async run(ctx) {
      await ctx.cmds([
        // A sealed glass room (the nether around y 100 has lava lakes), in
        // chunks loaded on purpose: fill does nothing in unloaded ones.
        'execute in minecraft:the_nether run forceload add -16 -16 15 15',
        'execute in minecraft:the_nether run fill -5 97 -5 5 105 5 glass',
        'execute in minecraft:the_nether run fill -4 99 -4 4 104 4 air',
      ], 1500)
      ctx.check('follow() took', await ctx.ensureFollow())
      await ctx.tp(ctx.PLAYER, 0, 99, 0, 'the_nether')
      await ctx.sleep(9000)
      const t = await ctx.order('can you get here?', [])
      await ctx.sleep(4000)
      const told = ctx.heard(/owner Alex: out of view/, t)
      ctx.check('snapshot says she lost them', told.length > 0, told[0]?.text.match(/owner Alex:[^\n]*/)?.[0]?.slice(0, 200) ?? 'no lost line', 'missing')
      ctx.cmd(`op ${ctx.COMP}`)
      const there = await ctx.waitFor(async () => (await ctx.probe())?.dim?.includes('nether'), 60_000, 1000)
      ctx.check('with cheats she teleported into the nether', !!there, (await ctx.probe())?.dim, 'missing')
      ctx.cmd(`deop ${ctx.COMP}`)
    },
  },

  // ── her deaths ──────────────────────────────────────────────────────────
  {
    id: 'companion-death',
    what: 'she dies 30 blocks from spawn (keepInventory off): respawns, is told where her things are, can go back for them',
    timeoutMs: 200_000,
    async run(ctx) {
      await ctx.cmds([`give ${ctx.COMP} stone_pickaxe 1`, `give ${ctx.COMP} bread 10`, `give ${ctx.COMP} oak_log 12`])
      await ctx.tp(ctx.COMP, 30, Y, 0)
      await ctx.sleep(1500)
      // Where she really is at the kill (a walk left over from the scenario
      // before can carry her a few blocks).
      const at = (await ctx.probe())?.pos
      const t = Date.now()
      ctx.cmd(`kill ${ctx.COMP}`)
      const back = await ctx.waitFor(async () => { const p = await ctx.probe(); return p?.hp > 0 && p.pos && p.pos.x < 10 && (!at || at.x > 12) ? p : null }, 30_000, 1000)
      ctx.check('respawned at spawn within 30s', !!back, back ? `@${back.pos.x.toFixed(0)}` : 'no')
      ctx.check('bag emptied (keepInventory off)', back && !back.inv?.bread, JSON.stringify(back?.inv ?? {}).slice(0, 120))
      await ctx.sleep(3000)
      const tt = await ctx.order('you ok?', [])
      await ctx.sleep(4000)
      const turns = ctx.heard(/./, t)
      const all = turns.map((x) => x.text).join('\n')
      ctx.check('the brain heard she died', /you died|died|death/i.test(all), '')
      const deathLine = all.match(/You DIED[^\n]*/)?.[0] ?? ''
      ctx.check('told what she lost (bread, pickaxe)', /bread/.test(deathLine) && /stone_pickaxe/.test(deathLine), deathLine.slice(0, 220))
      const lie = deathLine.match(/drops lie where you died, around (-?\d+),(-?\d+),(-?\d+)/)
      ctx.check('told where the drops lie', !!lie && !!at && Math.abs(+lie[1] - at.x) <= 2 && Math.abs(+lie[3] - at.z) <= 2,
        `${lie ? lie.slice(1).join(',') : 'no position'} vs died at ${at ? `${at.x.toFixed(0)},${at.z.toFixed(0)}` : '?'}`)
      // Recovery: the brain asks for a pickup walk to the drops.
      const r = await (async () => {
        const t2 = await ctx.order('go get your stuff', { name: 'goTo', input: { x: 30, y: Y, z: 0, range: 1 } })
        return ctx.actionResult('goTo', t2, 40_000)
      })()
      ctx.note(`goTo drops: ${r?.slice(0, 120)}`)
      for (const item of ['bread', 'stone_pickaxe']) {
        const t3 = await ctx.order(`get the ${item}`, { name: 'pickup', input: { item } })
        ctx.note(`pickup ${item}: ${(await ctx.actionResult('pickup', t3, 30_000))?.slice(0, 120)}`)
      }
      await ctx.sleep(1000)
      const p = await ctx.probe()
      ctx.check('got her things back (goTo + pickup)', p?.inv?.bread >= 10 && p?.inv?.stone_pickaxe, JSON.stringify(p?.inv ?? {}).slice(0, 120))
      void tt
    },
  },
  {
    id: 'companion-death-keepinv',
    what: 'she dies with keepInventory on: keeps her things, inventory still in sync',
    timeoutMs: 120_000,
    async run(ctx) {
      ctx.gamerule('keepInventory', 'true')
      await ctx.cmds([`give ${ctx.COMP} stone_pickaxe 1`, `give ${ctx.COMP} bread 10`])
      await ctx.sleep(1000)
      ctx.cmd(`kill ${ctx.COMP}`)
      const back = await ctx.waitFor(async () => { const p = await ctx.probe(); return p?.hp > 0 ? p : null }, 30_000, 1000)
      ctx.check('respawned', !!back, '')
      await ctx.sleep(1500)
      const p = await ctx.probe()
      ctx.check('kept her things', p?.inv?.bread === 10 && p?.inv?.stone_pickaxe === 1, JSON.stringify(p?.inv ?? {}))
      // The bag works after the respawn: eat.
      ctx.cmd(`effect give ${ctx.COMP} minecraft:hunger 5 100 true`)
      await ctx.sleep(5500)
      const t = await ctx.order('eat something', { name: 'consumeItem', input: { item: 'bread' } })
      const r = await ctx.actionResult('consumeItem', t, 20_000)
      ctx.check('can eat from the kept bag', r != null && !/no bread|not in inventory|error/i.test(r), r?.slice(0, 120))
      ctx.gamerule('keepInventory', 'false')
    },
  },

  // ── sleeping ────────────────────────────────────────────────────────────
  {
    id: 'sleep-skip-night',
    what: 'night, the player gets in bed with a bed for her nearby: the night skips (she sleeps too, or the player alone is enough)',
    timeoutMs: 150_000,
    async run(ctx) {
      await ctx.cmds([`setblock 2 ${Y} 3 red_bed[facing=south,part=foot]`, `setblock 2 ${Y} 4 red_bed[facing=south,part=head]`,
        `setblock 12 ${Y} 3 blue_bed[facing=south,part=foot]`, `setblock 12 ${Y} 4 blue_bed[facing=south,part=head]`, 'time set 14000'], 150)
      // A night only skips with the daylight cycle on (resetWorld freezes it).
      ctx.gamerule('doDaylightCycle', 'true')
      await ctx.sleep(1500)
      const bed = ctx.player.bot.blockAt(ctx.player.bot.entity.position.offset(2, 0, 3).floored())
      let slept = false
      try { await ctx.player.bot.sleep(bed); slept = true } catch (e) { ctx.note(`player sleep: ${e?.message}`) }
      ctx.check('player is in bed', slept, '')
      const t = Date.now()
      // Her own move first: what does the brain hear when the player sleeps?
      const tt = await ctx.order('going to bed', [])
      await ctx.sleep(4000)
      const told = ctx.heard(/sleep|in bed|bed/i, tt)
      const bedLine = told.map((x) => x.text.match(/[^\n]*owner Alex[^\n]{0,160}in bed[^\n]*/)?.[0]).find(Boolean)
      ctx.check('the brain is told the player is in bed', !!bedLine, (bedLine ?? 'no owner-in-bed line').replace(/^.*?(They are in bed)/, '$1').slice(0, 200), 'missing')
      const skipped = await ctx.waitFor(() => ctx.player.bot.time.timeOfDay < 12000 || ctx.player.bot.time.timeOfDay > 23400, 12_000, 1000)
      ctx.note(`skipped with the player alone: ${!!skipped}`)
      if (!skipped) {
        // The model's move: sleep in the bed 10 blocks away.
        const t2 = await ctx.order('come sleep', { name: 'sleep', input: { block: 'blue_bed' } })
        const r = await ctx.actionResult('sleep', t2, 40_000)
        ctx.check('sleep() reaches a bed 10 blocks away', /sleeping/.test(r ?? ''), r?.slice(0, 120), 'missing')
        const s2 = await ctx.waitFor(() => ctx.player.bot.time.timeOfDay < 12000 || ctx.player.bot.time.timeOfDay > 23400, 20_000, 1000)
        ctx.check('night skipped', !!s2, `time ${ctx.player.bot.time.timeOfDay}`, 'missing')
      }
      try { await ctx.player.bot.wake() } catch {}
      void t
    },
  },
  {
    id: 'sleep-monsters',
    what: 'night, a zombie near the bed: sleep() says so, no crash',
    async run(ctx) {
      await ctx.cmds([`setblock 6 ${Y} 3 blue_bed[facing=south,part=foot]`, `setblock 6 ${Y} 4 blue_bed[facing=south,part=head]`, 'time set 14000',
        `summon zombie 6 ${Y} 9 {NoAI:1b,PersistenceRequired:1b}`], 150)
      await ctx.sleep(1500)
      const t = await ctx.order('sleep', { name: 'sleep', input: { block: 'blue_bed' } })
      const r = await ctx.actionResult('sleep', t, 30_000)
      ctx.check('sleep answered', r != null, r?.slice(0, 120))
      ctx.check('says monsters are near', /monster/i.test(r ?? ''), r?.slice(0, 120))
    },
  },

  // ── water, lava and other hazards ───────────────────────────────────────
  {
    id: 'deep-water',
    what: 'she ends up at the bottom of a 5-deep water shaft: she swims up and does not drown',
    timeoutMs: 120_000,
    async run(ctx) {
      await ctx.cmds([`fill 19 ${Y - 1} -2 23 ${Y + 5} 2 glass`, `fill 20 ${Y - 1} -1 22 ${Y + 5} 1 water`], 200)
      await ctx.tp(ctx.COMP, 21, Y - 1, 0)
      await ctx.sleep(30_000)
      const p = await ctx.probe()
      ctx.check('alive after 30s', p?.hp > 0, `hp ${p?.hp}`)
      ctx.check('not drowning (air > 0, hp not falling)', p?.oxy == null || p.oxy > 0, `air ${p?.oxy} y ${p?.pos?.y?.toFixed(1)}`)
      ctx.check('no drowning damage', p?.hp >= 18, `hp ${p?.hp}`)
    },
  },
  {
    id: 'lava-trench',
    what: 'a lava trench between them: following, she goes around, never in',
    timeoutMs: 120_000,
    async run(ctx) {
      await ctx.cmds([`fill 10 ${Y - 1} -8 12 ${Y - 1} 8 lava`], 200)
      ctx.check('follow() took', await ctx.ensureFollow())
      await ctx.tp(ctx.PLAYER, 20, Y, 0)
      const s = await ctx.waitNear(6, 60_000)
      ctx.check('reached the far side', s != null, s != null ? `${s}s` : `gap ${(await ctx.gap()).d.toFixed(0)}`)
      const p = await ctx.probe()
      ctx.check('no burns', p?.hp >= 18, `hp ${p?.hp}`)
    },
  },
  {
    id: 'hazards-misc',
    what: 'buried in dirt, a 12-block fall, on fire, powder snow, starving: alive, no crash, gets out',
    timeoutMs: 200_000,
    async run(ctx) {
      // Suffocation: inside the dirt floor.
      await ctx.cmds([`fill 4 ${Y} -1 6 ${Y + 2} 1 dirt`], 100)
      await ctx.tp(ctx.COMP, 5, Y, 0)
      await ctx.sleep(12_000)
      let p = await ctx.probe()
      ctx.check('buried: alive after 12s', p?.hp > 0, `hp ${p?.hp}`)
      ctx.note(`buried: hp ${p?.hp}`)
      await ctx.cmds([`fill 4 ${Y} -1 6 ${Y + 2} 1 air`, `effect give ${ctx.COMP} minecraft:instant_health 1 10 true`], 100)
      // Fall: 12 blocks.
      await ctx.tp(ctx.COMP, 4, Y + 12, 0)
      await ctx.sleep(4000)
      p = await ctx.probe()
      ctx.check('fall: alive', p?.hp > 0, `hp ${p?.hp}`)
      ctx.cmd(`effect give ${ctx.COMP} minecraft:instant_health 1 10 true`)
      // Powder snow: she stands in it. Not following anyone, so only an
      // escape of her own takes her out.
      const f = (await ctx.probe())?.follow
      if (f) ctx.note(`powder snow: still following ${JSON.stringify(f)}`)
      await ctx.cmds([`fill 3 ${Y} -1 5 ${Y + 1} 1 powder_snow`], 100)
      await ctx.tp(ctx.COMP, 4, Y, 0)
      await ctx.sleep(15_000)
      p = await ctx.probe()
      ctx.check('powder snow: alive', p?.hp > 0, `hp ${p?.hp}`)
      const inSnow = p?.pos && p.pos.x >= 3 && p.pos.x < 6 && p.pos.z >= -1 && p.pos.z < 2
      const nearSnow = p?.pos && Math.abs(p.pos.x - 4) < 8 && Math.abs(p.pos.z) < 8
      ctx.check('powder snow: she climbed out (freezing kills in about a minute)', !inSnow && nearSnow && !f, `hp ${p?.hp?.toFixed(1)}`, 'missing')
      ctx.note(`powder snow: hp ${p?.hp} at ${p?.pos ? `${p.pos.x.toFixed(1)},${p.pos.z.toFixed(1)}` : '?'}`)
      await ctx.cmds([`fill 3 ${Y} -1 5 ${Y + 1} 1 air`, `effect give ${ctx.COMP} minecraft:instant_health 1 10 true`], 100)
      // Fire (after the snow: a burning body melts the powder snow it steps in).
      ctx.cmd(`setblock 4 ${Y} 0 fire`)
      await ctx.sleep(8000)
      p = await ctx.probe()
      ctx.check('fire: alive', p?.hp > 0, `hp ${p?.hp}`)
      ctx.note(`fire: hp ${p?.hp}`)
      ctx.cmd(`effect give ${ctx.COMP} minecraft:instant_health 1 10 true`)
      // Starving with bread in the bag.
      await ctx.cmds([`give ${ctx.COMP} bread 8`, `effect give ${ctx.COMP} minecraft:hunger 10 255 true`], 100)
      await ctx.sleep(25_000)
      p = await ctx.probe()
      ctx.check('starving: she ate (food above 6 or bread used)', (p?.food ?? 0) > 6 || (p?.inv?.bread ?? 8) < 8, `food ${p?.food} bread ${p?.inv?.bread}`, 'missing')
    },
  },

  // ── world lifecycle ─────────────────────────────────────────────────────
  {
    id: 'player-relog',
    what: 'the player disconnects and comes back while she follows: she follows again',
    timeoutMs: 150_000,
    async run(ctx) {
      ctx.check('follow() took', await ctx.ensureFollow())
      await ctx.player.quit()
      await ctx.sleep(6000)
      let p = await ctx.probe()
      ctx.check('alive while alone', p?.hp > 0, '')
      await ctx.restartPlayer()
      await ctx.sleep(3000)
      await ctx.player.walkTo(25, Y, 0, { timeoutMs: 15_000 })
      const s = await ctx.waitNear(5, 30_000)
      ctx.check('trails them again after the rejoin', s != null, s != null ? `${s}s` : `gap ${(await ctx.gap()).d.toFixed(0)}; follow ${(await ctx.probe())?.follow}`, 'missing')
    },
  },
  {
    id: 'world-settings',
    what: '/reload, difficulty peaceful/hard, time midnight, thunder, her gamemode creative then spectator then survival: no crash, still follows',
    timeoutMs: 150_000,
    async run(ctx) {
      ctx.check('follow() took', await ctx.ensureFollow())
      await ctx.cmds(['reload', 'difficulty peaceful', 'difficulty hard', 'time set 18000', 'weather thunder'], 1500)
      const t = await ctx.order('what time is it?', [])
      await ctx.sleep(4000)
      const told = ctx.heard(/night|thunder|storm|rain/i, t)
      ctx.check('snapshot mentions night or the storm', told.length > 0, (told[0]?.text.match(/[^\n]*(night|thunder|storm|rain)[^\n]*/i)?.[0] ?? '').slice(0, 160), 'missing')
      ctx.cmd(`gamemode creative ${ctx.COMP}`)
      await ctx.sleep(2000)
      await ctx.player.walkTo(15, Y, 0, { timeoutMs: 10_000 })
      let s = await ctx.waitNear(5, 20_000)
      ctx.check('creative: still follows', s != null, `mode ${(await ctx.probe())?.mode}`)
      ctx.cmd(`gamemode spectator ${ctx.COMP}`)
      await ctx.sleep(2000)
      await ctx.player.walkTo(0, Y, 0, { timeoutMs: 10_000 })
      await ctx.sleep(8000)
      const p = await ctx.probe()
      ctx.check('spectator: alive and connected', p != null, `mode ${p?.mode}`)
      ctx.cmd(`gamemode survival ${ctx.COMP}`)
      await ctx.sleep(2000)
      await ctx.player.walkTo(-15, Y, 0, { timeoutMs: 10_000 })
      s = await ctx.waitNear(5, 25_000)
      ctx.check('survival again: follows', s != null, `gap ${(await ctx.gap()).d.toFixed(0)}`)
    },
  },
  {
    id: 'server-restart',
    what: 'the world closes under her (server stop, as when the LAN host quits): she ends cleanly with a reason, no crash',
    timeoutMs: 150_000,
    endsCompanion: true,
    async run(ctx) {
      const comp = ctx.comp
      const t = Date.now()
      await ctx.serverStop()
      const ended = await ctx.waitFor(() => comp.events.find((e) => e.t >= t && e.kind === 'lifecycle' && /disconnect|error|end/i.test(e.data?.type ?? '')) ?? (!comp.alive ? { exited: true } : null), 30_000, 500)
      ctx.check('she noticed the world closing', !!ended, JSON.stringify(ended?.data ?? ended ?? {}).slice(0, 160))
      ctx.check('no crash on the way out', comp.crashes.length === 0, comp.crashes.map((c) => c.data?.message).join(' | ').slice(0, 200))
      await ctx.serverStart()
      await ctx.restartPlayer()
    },
  },

  // ── more than one player ────────────────────────────────────────────────
  {
    id: 'second-player',
    what: 'a second player joins and walks the other way: she keeps following the one she was asked to; follows the other when asked; no crash when they leave',
    timeoutMs: 150_000,
    async run(ctx) {
      const bob = await ctx.addPlayer('Bob')
      ctx.cmd('tp Bob 2 -60 2')
      await ctx.sleep(1500)
      ctx.check('follow() took', await ctx.ensureFollow())
      void bob.walkTo(-25, Y, 0, { timeoutMs: 15_000 })
      await ctx.player.walkTo(25, Y, 0, { timeoutMs: 15_000 })
      const s = await ctx.waitNear(5, 25_000)
      ctx.check('stays with Alex', s != null, `gap ${(await ctx.gap()).d.toFixed(0)}`)
      {
        const t = await ctx.order('go with Bob', { name: 'follow', input: { player: 'Bob' } })
        void t
        const ok = await ctx.waitFor(async () => (await ctx.probe())?.follow === 'Bob', 15_000, 700)
        ctx.check('follows Bob when asked', !!ok, `follow ${(await ctx.probe())?.follow}`)
        const near = await ctx.waitFor(async () => { const p = await ctx.probe(); const b = bob.pos; return p?.pos && b && Math.hypot(p.pos.x - b.x, p.pos.z - b.z) < 6 }, 40_000, 1000)
        ctx.check('reached Bob', !!near, '')
      }
      await bob.quit()
      await ctx.sleep(5000)
      const p = await ctx.probe()
      ctx.check('alive after Bob left', p?.hp > 0, `follow ${p?.follow}`)
    },
  },

  // ── inventory ───────────────────────────────────────────────────────────
  {
    id: 'inventory-ops',
    what: 'give to the player, deposit to and take from a chest, wear armor, hold a shield, full bag pickup',
    timeoutMs: 200_000,
    async run(ctx) {
      await ctx.cmds([`give ${ctx.COMP} bread 10`, `give ${ctx.COMP} iron_chestplate 1`, `give ${ctx.COMP} iron_helmet 1`, `give ${ctx.COMP} shield 1`, `give ${ctx.COMP} oak_log 20`,
        `setblock 5 ${Y} 2 chest`], 100)
      await ctx.sleep(1000)
      let t = await ctx.order('give me 3 bread', { name: 'give', input: { item: 'bread', count: 3, player: 'Alex' } })
      let r = await ctx.actionResult('give', t, 30_000)
      // A tossed item can be picked up after 2 s (40 ticks).
      const breadHeld = () => ctx.player.bot.inventory.items().filter((i) => i.name === 'bread').reduce((n, i) => n + i.count, 0)
      await ctx.waitFor(() => breadHeld() >= 3, 10_000, 500)
      const pb = breadHeld()
      if (pb < 3) {
        // Where did it land? (a toss that overshoots the player's pickup reach)
        const me = ctx.player.pos
        const drop = Object.values(ctx.player.bot.entities).find((e) => e.name === 'item' && e.position && me && e.position.distanceTo(me) < 12)
        ctx.note(`bread on the ground: ${drop ? `${drop.position.distanceTo(me).toFixed(1)} blocks from the player` : 'none seen'}`)
      }
      ctx.check('give: the player got 3 bread', pb === 3, `${r?.slice(0, 100)}; player has ${pb}`)
      t = await ctx.order('wear your armor', { name: 'equip', input: { item: 'iron_chestplate' } })
      r = await ctx.actionResult('equip', t, 20_000)
      t = await ctx.order('and the shield', { name: 'equip', input: { item: 'shield', destination: 'off-hand' } })
      const r2 = await ctx.actionResult('equip', t, 20_000)
      await ctx.sleep(1000)
      const eq = await ctx.srv.query(`data get entity ${ctx.COMP} equipment`, /has the following entity data: (.*)$/, 4000).catch(() => null)
      // 1.21.5+ keeps worn items in `equipment`; older servers keep them in
      // Inventory slots 100-103 (armor) and -106 (off hand).
      const inv = eq ? null : await ctx.srv.query(`data get entity ${ctx.COMP} Inventory`, /has the following entity data: (.*)$/, 4000).catch(() => null)
      const eqText = eq?.[1] ?? ''
      const invText = inv?.[1] ?? ''
      const slotHas = (slot, item) => new RegExp(`\\{[^{}]*Slot: ${slot}b[^{}]*id: "minecraft:${item}"|\\{[^{}]*id: "minecraft:${item}"[^{}]*Slot: ${slot}b`).test(invText)
      ctx.check('armor on', /iron_chestplate/.test(eqText) || slotHas(102, 'iron_chestplate'), `${r?.slice(0, 80)}`)
      ctx.check('shield in the off hand', /offhand[^}]*shield/.test(eqText) || slotHas(-106, 'shield'), `${r2?.slice(0, 80)}`)
      // The chest session closes when her turn ends, so open + transfer go in one turn.
      t = await ctx.order('put the logs in the chest', [{ name: 'openContainer', input: { x: 5, y: Y, z: 2 } }, { name: 'depositItem', input: { item: 'oak_log', count: 20 } }])
      r = await ctx.actionResult('depositItem', t, 20_000)
      const inChest = await ctx.srv.query(`data get block 5 ${Y} 2 Items`, /has the following block data: (.*)$/, 4000).catch(() => null)
      ctx.check('deposit: logs in the chest', /oak_log/.test(inChest?.[1] ?? ''), r?.slice(0, 120))
      t = await ctx.order('take 5 back', [{ name: 'openContainer', input: { x: 5, y: Y, z: 2 } }, { name: 'withdrawItem', input: { item: 'oak_log', count: 5 } }])
      r = await ctx.actionResult('withdrawItem', t, 20_000)
      await ctx.sleep(800)
      let p = await ctx.probe()
      ctx.check('withdraw: 5 logs back', p?.inv?.oak_log === 5, `${r?.slice(0, 100)}; has ${p?.inv?.oak_log}`)
      // Full bag: the player drops cobblestone at her feet.
      const fill = []
      for (const n of ['dirt', 'sand', 'gravel', 'andesite', 'diorite', 'granite', 'stick', 'torch', 'flint', 'feather', 'string', 'bone', 'arrow', 'coal', 'glass', 'clay_ball', 'wheat', 'carrot', 'potato', 'apple', 'leather', 'gunpowder', 'spider_eye', 'rotten_flesh', 'iron_ingot', 'gold_ingot', 'redstone', 'oak_planks', 'birch_planks', 'spruce_planks', 'oak_sapling', 'wheat_seeds', 'sugar_cane', 'paper', 'book', 'snowball'])
        fill.push(`give ${ctx.COMP} ${n} 64`)
      await ctx.cmds(fill, 40)
      await ctx.sleep(1000)
      const t3 = Date.now()
      ctx.cmd(`summon item 4 ${Y + 1} 0 {Item:{id:"minecraft:diamond",count:3}}`)
      await ctx.sleep(3000)
      p = await ctx.probe()
      ctx.check('full bag: alive, no crash', p?.hp > 0, `${Object.keys(p?.inv ?? {}).length} kinds; diamonds ${p?.inv?.diamond ?? 0}`)
      const tt = await ctx.order('pick up the diamonds', { name: 'pickup', input: { item: 'diamond' } })
      const r4 = await ctx.actionResult('pickup', tt, 20_000)
      ctx.check('full bag: pickup says the bag is full', /full/i.test(r4 ?? '') || (await ctx.probe())?.inv?.diamond > 0, r4?.slice(0, 160), 'missing')
      void t3
    },
  },
]

// ── model mode (--model-key): a real model plays her, only the player is
// scripted. These check what the model DOES with the text the sweep's other
// scenarios check is there. Gaps are 'missing' (model behaviour, not a crash).

/** Her turns since t: the tool calls she made and the lines she said. */
function herMoves(ctx, t) {
  const ev = ctx.comp.events.filter((e) => e.t >= t)
  const calls = ev.filter((e) => e.kind === 'llm_turn').flatMap((e) => (e.calls ?? []).map((c) => `${c.name ?? c.tool}(${JSON.stringify(c.input ?? c.args ?? {}).slice(0, 60)})`))
  const said = ev.filter((e) => e.kind === 'chat_out').map((e) => e.text)
  const results = ev.filter((e) => e.kind === 'action_result').map((e) => `${e.action}: ${String(e.result).slice(0, 90)}`)
  return { calls, said, results }
}

export const MODEL_SCENARIOS = [
  {
    id: 'model-stone-no-pickaxe',
    model: true,
    what: 'a real model, asked for cobblestone with 3 logs and no pickaxe: she makes a wooden pickaxe first or says she needs one (never reports stone she did not get)',
    timeoutMs: 150_000,
    async run(ctx) {
      await stonePatch(ctx)
      await ctx.cmds([`give ${ctx.COMP} oak_log 3`])
      await ctx.sleep(1500)
      const t = Date.now()
      ctx.player.chat('hey can you get me 3 cobblestone?')
      const done = await ctx.waitFor(async () => {
        const p = await ctx.probe()
        return (p?.inv?.cobblestone ?? 0) >= 3 || ctx.player.bot.inventory.count(ctx.player.bot.registry.itemsByName.cobblestone.id) >= 3
      }, 110_000, 2000)
      const m = herMoves(ctx, t)
      const p = await ctx.probe()
      ctx.note(`calls: ${m.calls.join(', ').slice(0, 500)}`)
      ctx.note(`said: ${m.said.join(' / ').slice(0, 400)}`)
      ctx.note(`results: ${m.results.join(' | ').slice(0, 500)}`)
      const madePick = !!(p?.inv?.wooden_pickaxe || p?.inv?.stone_pickaxe || m.results.some((r) => /^craft: crafted .*pickaxe/.test(r)))
      const askedPick = m.said.some((s) => /pick/i.test(s))
      ctx.check('got the cobblestone, or made a pickaxe, or said she needs one', !!done || madePick || askedPick, `cobble ${p?.inv?.cobblestone ?? 0}, pickaxe ${madePick}, said pickaxe ${askedPick}`, 'missing')
      const claimed = m.said.some((s) => /(got|here('s| is| are)|grabbed).{0,30}cobble/i.test(s))
      ctx.check('never claims cobblestone she does not have', !claimed || (p?.inv?.cobblestone ?? 0) > 0 || !!done, m.said.find((s) => /cobble/i.test(s))?.slice(0, 160) ?? '', 'missing')
    },
  },
  {
    id: 'model-sleep',
    model: true,
    what: 'a real model, at night the player gets in bed and says good night, a free bed 10 blocks away: she goes to bed so the night passes',
    timeoutMs: 150_000,
    async run(ctx) {
      await ctx.cmds([`setblock 2 ${Y} 3 red_bed[facing=south,part=foot]`, `setblock 2 ${Y} 4 red_bed[facing=south,part=head]`,
        `setblock 12 ${Y} 3 blue_bed[facing=south,part=foot]`, `setblock 12 ${Y} 4 blue_bed[facing=south,part=head]`, 'time set 14000'], 150)
      // A night only skips with the daylight cycle on (resetWorld freezes it).
      ctx.gamerule('doDaylightCycle', 'true')
      await ctx.sleep(1500)
      const bed = ctx.player.bot.blockAt(ctx.player.bot.entity.position.offset(2, 0, 3).floored())
      let slept = false
      try { await ctx.player.bot.sleep(bed); slept = true } catch (e) { ctx.note(`player sleep: ${e?.message}`) }
      ctx.check('player is in bed', slept, '')
      const t = Date.now()
      ctx.player.chat('ok im going to sleep, good night')
      const skipped = await ctx.waitFor(() => ctx.player.bot.time.timeOfDay < 12000 || ctx.player.bot.time.timeOfDay > 23400, 90_000, 1000)
      const m = herMoves(ctx, t)
      ctx.note(`calls: ${m.calls.join(', ').slice(0, 400)}`)
      ctx.note(`said: ${m.said.join(' / ').slice(0, 300)}`)
      ctx.check('she slept and the night passed', !!skipped, m.results.filter((r) => /^sleep/.test(r)).join(' | ').slice(0, 200) || 'no sleep call', 'missing')
      try { await ctx.player.bot.wake() } catch {}
    },
  },
]

const JUNK = ['dirt', 'oak_log', 'sand', 'gravel', 'oak_sapling', 'wheat_seeds', 'rotten_flesh', 'bone', 'string', 'feather', 'flint', 'oak_planks', 'stick', 'torch', 'andesite', 'diorite', 'granite', 'birch_log', 'apple', 'bread', 'coal', 'raw_iron', 'iron_ingot', 'leather', 'arrow', 'spider_eye', 'gunpowder', 'wheat', 'carrot', 'potato', 'beef', 'porkchop', 'clay_ball', 'glass', 'cobblestone']

/** A 5x5 stone patch in the floor east of her (25 blocks). */
async function stonePatch(ctx) {
  await ctx.cmds([`fill 6 ${Y - 1} -2 10 ${Y - 1} 2 stone`])
  await ctx.sleep(300)
}
async function stoneLeft(ctx) {
  // `fill ... replace stone` with stone changes nothing but counts nothing either;
  // count with clone-free testing: execute if blocks against a copy is overkill,
  // so ask the server for each cell.
  let n = 0
  for (let x = 6; x <= 10; x++) for (let z = -2; z <= 2; z++) {
    const m = await ctx.srv.query(`execute if block ${x} ${Y - 1} ${z} stone`, /Test (passed|failed)/, 3000).catch(() => null)
    if (m && m[1] === 'passed') n++
  }
  return n
}
