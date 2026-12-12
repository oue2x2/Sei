#!/usr/bin/env node
// scripts/mc-sweep/sweep.mjs: headless mechanics sweep for the Minecraft
// companion. A vanilla dedicated server (superflat), a scripted player
// (plain mineflayer), and the REAL companion (src/bot/index.js, brain mode)
// whose LLM is a stand-in Ollama server answering with scripted tool calls.
// No model, no cost. See README.md in this folder.
//
//   node scripts/mc-sweep/sweep.mjs [--version 1.21.11] [--only a,b] [--skip c]
//        [--jar <server jar>] [--out <dir>] [--repo <bot repo>] [--port 25610]
//        [--list] [--keep-world]

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { McServer } from './lib/server.mjs'
import { startFakeLlm } from './lib/fakeLlm.mjs'
import { Companion } from './lib/companion.mjs'
import { joinPlayer } from './lib/player.mjs'
import { SCENARIOS as BASE_SCENARIOS, MODEL_SCENARIOS } from './scenarios.mjs'
import { DEEP_SCENARIOS, DEEP_MODEL_SCENARIOS } from './scenarios-deep.mjs'
import { mcName, readRow } from '../quality-eval/lib/character.mjs'

const SCENARIOS = [...BASE_SCENARIOS, ...DEEP_SCENARIOS, ...MODEL_SCENARIOS, ...DEEP_MODEL_SCENARIOS]
const here = path.dirname(fileURLToPath(import.meta.url))
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : dflt
}
const flag = (name) => process.argv.includes(`--${name}`)

if (flag('list')) {
  for (const s of SCENARIOS) console.log(`${s.id.padEnd(26)} ${s.what}`)
  process.exit(0)
}

const version = arg('version', '1.21.11')
const repo = path.resolve(arg('repo', path.resolve(here, '..', '..')))
const work = path.resolve(arg('work', process.env.MC_SWEEP_WORK || path.join(os.homedir(), '.cache', 'sei-mc-sweep')))
const jar = path.resolve(arg('jar', path.join(work, 'jars', `server-${version}.jar`)))
const port = Number(arg('port', 25610))
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const out = path.resolve(arg('out', path.join(work, 'out', `${version}-${stamp}`)))
const only = arg('only', '') ? new Set(arg('only').split(',')) : null
const skip = new Set((arg('skip', '') || '').split(',').filter(Boolean))
const PLAYER = 'Alex'
// Model mode (--model-key <anthropic key file>): the brain runs on the
// harness's default real model, and only scenarios marked `model: true` run
// (they script the player, never the brain). --character <fixture.json> picks
// who plays her. Every other run is the fake-brain sweep (no model), which skips them.
const modelKey = arg('model-key', '') ? path.resolve(arg('model-key')) : null

if (!fs.existsSync(jar)) {
  console.error(`no server jar at ${jar} (download the vanilla ${version} server jar there, or pass --jar)`)
  process.exit(2)
}
fs.mkdirSync(out, { recursive: true })
const logFile = fs.createWriteStream(path.join(out, 'sweep.log'))
const srvLog = fs.createWriteStream(path.join(out, 'server.log'))
const log = (...a) => {
  const s = `[${new Date().toISOString().slice(11, 19)}] ${a.join(' ')}`
  console.log(s)
  logFile.write(s + '\n')
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

fs.mkdirSync(work, { recursive: true })
const character = arg('character', '') ? path.resolve(arg('character')) : path.join(work, 'sweep-character.json')
const COMP = arg('character', '') ? mcName(readRow(character)) : 'Sui'
if (!arg('character', '')) fs.writeFileSync(character, JSON.stringify({
  id: '00000000-0000-4000-8000-00000000c0de',
  name: 'Sui',
  username: 'Sui',
  persona_source: 'A calm, capable companion.',
  persona_expanded: 'Sui is a calm, capable Minecraft companion who keeps close to the player.',
  metadata: {},
}))

const srv = new McServer({ dir: path.join(work, `server-${version}`), jar, version, port, log: (l) => srvLog.write(l + '\n') })
const llm = await startFakeLlm({ log: (s) => logFile.write(`  [llm] ${s}\n`), turnsFile: path.join(out, 'turns.jsonl') })
let comp = null
let player = null
const extraPlayers = []

// ── context handed to each scenario ──────────────────────────────────────
function makeCtx(result) {
  const ctx = {
    srv, llm, version, PLAYER, COMP, out, modelMode: !!modelKey,
    get comp() { return comp },
    get player() { return player },
    log: (...a) => log('   ', ...a),
    sleep,
    cmd: (c) => srv.cmd(c),
    async cmds(list, gap = 80) { for (const c of list) { srv.cmd(c); await sleep(gap) } },
    gamerule: (name, val) => srv.cmd(`gamerule ${srv.gamerule(name)} ${val}`),
    /** A check: ok, or failed as 'broken' (a crash/stall/wrong) or 'missing' (a gap). */
    check(label, ok, detail = '', cls = 'broken') {
      result.checks.push({ label, ok: !!ok, detail: String(detail ?? ''), cls })
      log(`    ${ok ? 'ok  ' : cls === 'missing' ? 'MISS' : 'FAIL'} ${label}${detail ? ` (${detail})` : ''}`)
      return !!ok
    },
    note(s) { result.notes.push(s); log(`    note: ${s}`) },
    async probe() { return comp?.probe() ?? null },
    /** Companion and player distance (Infinity across dimensions / unknown). */
    async gap() {
      const p = await comp?.probe()
      const me = player?.pos
      if (!p?.pos || !me) return { d: Infinity, p }
      if (p.dim !== player.dim) return { d: Infinity, p, otherDim: true }
      return { d: Math.hypot(p.pos.x - me.x, p.pos.y - me.y, p.pos.z - me.z), p }
    },
    /** Poll fn until truthy; returns the value or null. */
    async waitFor(fn, timeoutMs = 10_000, everyMs = 500) {
      const end = Date.now() + timeoutMs
      while (Date.now() < end) {
        try { const v = await fn(); if (v) return v } catch {}
        await sleep(everyMs)
      }
      return null
    },
    /** Wait until she is within d of the player (same dimension). Returns seconds or null. */
    async waitNear(d, timeoutMs) {
      const t0 = Date.now()
      const r = await ctx.waitFor(async () => (await ctx.gap()).d <= d, timeoutMs, 1000)
      return r ? Math.round((Date.now() - t0) / 1000) : null
    },
    async tp(name, x, y, z, dim = 'overworld') { srv.cmd(`execute in minecraft:${dim} run tp ${name} ${x} ${y} ${z}`); await sleep(400) },
    /** The player tells her to follow (the scripted brain answers follow()). */
    async ensureFollow(timeoutMs = 20_000) {
      for (let i = 0; i < 3; i++) {
        llm.push({ name: 'follow', input: { player: PLAYER } })
        player.chat(i === 0 ? 'follow me' : 'come on, follow me')
        const ok = await ctx.waitFor(async () => (await comp.probe())?.follow === PLAYER, timeoutMs / 3, 700)
        if (ok) return true
      }
      return false
    },
    /**
     * A scripted brain turn: the player says `say`, the brain answers `calls`.
     * A non-empty batch starts with a short say(), as a real reply does: a
     * turn that leaves the player's line unanswered gets it re-delivered,
     * and that re-delivery drops the rest of a multi-tool batch.
     */
    async order(say, calls) {
      const t = Date.now()
      const list = Array.isArray(calls) ? calls : [calls]
      llm.push(list.length ? [{ name: 'say', input: { text: 'ok' } }, ...list] : list)
      player.chat(say)
      return t
    },
    /** The next action_result for `name` after t. */
    async actionResult(name, since, timeoutMs = 60_000) {
      const hit = () => comp.events.find((e) => e.t >= since && e.kind === 'action_result' && e.action === name)
      const r = await ctx.waitFor(() => hit(), timeoutMs, 500)
      return r?.result ?? null
    },
    heard: (re, since) => llm.heard(re, since),
    async addPlayer(name) {
      const p = await joinPlayer({ repo, port, username: name })
      extraPlayers.push(p)
      return p
    },
    async restartCompanion() { await startCompanion() },
    async restartPlayer() { try { await player?.quit() } catch {} player = await joinPlayer({ repo, port, username: PLAYER }); srv.cmd(`op ${PLAYER}`) },
    async serverStop() { await srv.stop() },
    async serverStart() { await srv.start(); srv.cmd(`op ${PLAYER}`) },
  }
  return ctx
}

async function startCompanion() {
  if (comp?.alive) await comp.stop()
  llm.clear()
  comp = new Companion({ repo, workDir: out, character, port, player: PLAYER, llmUrl: llm.url, modelKeyFile: modelKey })
  await comp.start()
  log('  companion up')
}

/** Every scenario starts from the same place: day, clear, both in the arena. */
async function resetWorld(ctx) {
  llm.clear()
  for (const p of extraPlayers.splice(0)) await p.quit()
  if (!player?.bot?.entity) await ctx.restartPlayer()
  // Not following: a trail left over from the scenario before would walk
  // her off the spot the next one puts her on.
  if ((await comp?.probe?.().catch(() => null))?.follow) {
    if (!modelKey) llm.push([{ name: 'say', input: { text: 'ok' } }, { name: 'unfollow', input: {} }])
    player.chat('stop following me for now')
    await ctx.waitFor(async () => { const p = await comp.probe().catch(() => null); return p && !p.follow }, 10_000, 500)
    llm.clear()
  }
  const g = (n, v) => ctx.gamerule(n, v)
  g('doDaylightCycle', 'false'); g('doWeatherCycle', 'false'); g('doMobSpawning', 'false'); g('doInsomnia', 'false')
  g('keepInventory', 'false'); g('doImmediateRespawn', 'false'); g('playersSleepingPercentage', '100'); g('spawnRadius', '0')
  await ctx.cmds([
    `deop ${COMP}`, 'difficulty normal', 'time set 1000', 'weather clear', 'gamemode survival @a',
    'setworldspawn 0 -60 0',
    `execute in minecraft:overworld run tp ${PLAYER} 0 -60 0`,
    `execute in minecraft:overworld run tp ${COMP} 4 -60 0`,
    'fill -40 -60 -40 39 -56 39 air', 'fill -40 -63 -40 39 -62 39 dirt', 'fill -40 -61 -40 39 -61 39 grass_block',
    'kill @e[type=!player]', 'effect clear @a', 'clear @a',
    'effect give @a minecraft:instant_health 1 10 true', 'effect give @a minecraft:saturation 2 10 true',
    `spawnpoint @a 0 -60 0`,
  ])
  await sleep(1500)
  if (player?.bot?.isSleeping) { try { await player.bot.wake() } catch {} }
}

// ── run ──────────────────────────────────────────────────────────────────
const results = []
let interrupted = false
process.on('SIGINT', () => { interrupted = true })

async function main() {
  log(`mc sweep: version ${version}, repo ${repo}, out ${out}`)
  srv.setup({ fresh: !flag('keep-world') })
  log('starting server')
  await srv.start()
  srv.cmd(`op ${PLAYER}`)
  player = await joinPlayer({ repo, port, username: PLAYER })
  log('player joined')
  await startCompanion()

  for (const sc of SCENARIOS) {
    if (interrupted) break
    if (only && !only.has(sc.id)) continue
    if (skip.has(sc.id)) continue
    if (!!sc.model !== !!modelKey) continue
    const result = { id: sc.id, what: sc.what, checks: [], notes: [], errors: [], ms: 0, status: 'works' }
    results.push(result)
    log(`== ${sc.id}: ${sc.what}`)
    const t0 = Date.now()
    const ctx = makeCtx(result)
    try {
      if (!srv.running) { await srv.start(); srv.cmd(`op ${PLAYER}`) }
      if (!comp?.alive) await startCompanion()
      await resetWorld(ctx)
      const crashes0 = comp.crashes.length
      const raw0 = comp.rawSize()
      const comp0 = comp
      await Promise.race([
        sc.run(ctx),
        sleep(sc.timeoutMs ?? 240_000).then(() => { throw new Error('scenario timeout') }),
      ])
      // Crash and error scan over what the bot logged while it ran.
      if (comp0 === comp) {
        if (comp.crashes.length > crashes0) ctx.check('no bot crash', false, comp.crashes.slice(crashes0).map((c) => c.data?.message).join(' | '))
        const raw = comp.rawSince(raw0)
        const errs = raw.split('\n').filter((l) => /uncaughtException|unhandledRejection|\bTypeError\b|\bReferenceError\b|Cannot read propert/.test(l))
        if (errs.length) { result.errors.push(...errs.slice(0, 8)); ctx.check('no errors in the bot log', false, errs[0].slice(0, 200)) }
        if (!comp.alive && !sc.endsCompanion) ctx.check('companion process alive', false, `exited; stderr: ${(comp.stderrTail || '').slice(-300)}`)
      }
    } catch (e) {
      ctx.check('scenario ran', false, e?.message ?? String(e))
    }
    result.ms = Date.now() - t0
    const failed = result.checks.filter((c) => !c.ok)
    result.status = failed.some((c) => c.cls === 'broken') ? 'broken' : failed.length ? 'missing' : 'works'
    log(`== ${sc.id}: ${result.status.toUpperCase()} (${Math.round(result.ms / 1000)}s)`)
    fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ version, repo, results }, null, 2))
  }
}

function writeTable() {
  const rows = results.map((r) => {
    const bad = r.checks.filter((c) => !c.ok).map((c) => `${c.label}${c.detail ? `: ${c.detail}` : ''}`)
    const evidence = bad.length ? bad.join('; ') : r.checks.map((c) => c.label + (c.detail ? ` (${c.detail})` : '')).join('; ')
    return `| \`${r.id}\` | ${r.status} | ${Math.round(r.ms / 1000)}s | ${evidence.replace(/\|/g, '/').slice(0, 400)}${r.notes.length ? ` / notes: ${r.notes.join('; ').replace(/\|/g, '/').slice(0, 300)}` : ''} |`
  })
  const md = [`# MC sweep ${version} (${stamp})`, '', `repo ${repo}`, '', '| scenario | status | time | evidence |', '|---|---|---|---|', ...rows, ''].join('\n')
  fs.writeFileSync(path.join(out, 'results.md'), md)
  return md
}

let code = 0
try { await main() } catch (e) { log(`sweep aborted: ${e?.stack || e}`); code = 1 }
finally {
  const md = writeTable()
  console.log('\n' + md)
  try { await comp?.stop() } catch {}
  try { await player?.quit() } catch {}
  for (const p of extraPlayers) { try { await p.quit() } catch {} }
  try { await srv.stop() } catch {}
  llm.server?.close()
  log(`results: ${path.join(out, 'results.md')}`)
  logFile.end(); srvLog.end()
  setTimeout(() => process.exit(code || (results.some((r) => r.status === 'broken') ? 1 : 0)), 300)
}
