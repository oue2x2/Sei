// scripts/mc-sweep/lib/server.mjs: one vanilla dedicated server owned by the
// sweep (its own dir and port, never the shared quality-eval server). The
// console is the process's stdin; stdout is parsed so a scenario can read a
// command's answer (`query`). The java process runs in its own
// `systemd-run --user --scope -p MemoryMax=3G` scope.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * The gamerule names changed to snake_case in 1.21.11 (keepInventory ->
 * keep_inventory, doDaylightCycle -> advance_time, ...). Scenarios use the
 * old camelCase names; this maps them for the running version.
 */
const RENAMED_1_21_11 = {
  doDaylightCycle: 'advance_time',
  doWeatherCycle: 'advance_weather',
  doMobSpawning: 'spawn_mobs',
  doInsomnia: 'spawn_phantoms',
  doImmediateRespawn: 'immediate_respawn',
  playersSleepingPercentage: 'players_sleeping_percentage',
  keepInventory: 'keep_inventory',
  mobGriefing: 'mob_griefing',
  doFireTick: 'fire_spread_radius_around_player',
  sendCommandFeedback: 'send_command_feedback',
  logAdminCommands: 'log_admin_commands',
  doPatrolSpawning: 'spawn_patrols',
  doTraderSpawning: 'spawn_wandering_traders',
  announceAdvancements: 'show_advancement_messages',
  spawnRadius: 'respawn_radius',
}

export function versionAtLeast(v, want) {
  const a = String(v).split('.').map(Number)
  const b = String(want).split('.').map(Number)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0, y = b[i] ?? 0
    if (x !== y) return x > y
  }
  return true
}

export class McServer extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir      server dir (created; world lives here)
   * @param {string} o.jar      path to the vanilla server jar
   * @param {string} o.version  e.g. '1.21.11'
   * @param {number} o.port
   * @param {string} [o.heap]
   * @param {(s:string)=>void} [o.log]  every stdout line
   */
  constructor({ dir, jar, version, port, heap = '1400M', log = () => {} }) {
    super()
    Object.assign(this, { dir, jar, version, port, heap, log })
    this.proc = null
    this.lines = []
  }

  gamerule(name) {
    if (versionAtLeast(this.version, '1.21.11')) return RENAMED_1_21_11[name] ?? name.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase())
    return name
  }

  setup({ fresh = false } = {}) {
    fs.mkdirSync(this.dir, { recursive: true })
    const jarLink = path.join(this.dir, 'server.jar')
    if (!fs.existsSync(jarLink)) fs.linkSync(this.jar, jarLink)
    fs.writeFileSync(path.join(this.dir, 'eula.txt'), 'eula=true\n')
    // A superflat world: a flat, known arena for every scenario. The nether
    // and the End generate normally on first visit.
    fs.writeFileSync(path.join(this.dir, 'server.properties'), [
      'online-mode=false', 'enforce-secure-profile=false', `server-port=${this.port}`, 'server-ip=127.0.0.1',
      'level-name=world', 'level-seed=sei-mc-sweep', 'level-type=minecraft\\:flat', 'generate-structures=false',
      'gamemode=survival', 'difficulty=normal', 'spawn-protection=0', 'view-distance=6', 'simulation-distance=6',
      'max-players=8', 'white-list=false', 'motd=Sei MC Sweep', 'pause-when-empty-seconds=-1', 'sync-chunk-writes=false',
      'allow-flight=true', 'spawn-monsters=true', 'allow-nether=true', 'enable-command-block=false', '',
    ].join('\n'))
    if (fresh) {
      for (const d of ['world']) {
        const p = path.join(this.dir, d)
        if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true })
      }
    }
    for (const f of ['ops.json', 'usercache.json', 'banned-players.json', 'banned-ips.json', 'whitelist.json']) {
      try { fs.rmSync(path.join(this.dir, f)) } catch {}
    }
  }

  get running() { return this.proc != null && this.proc.exitCode == null }

  async start({ timeoutMs = 240_000 } = {}) {
    if (this.running) return
    this.lines = []
    const args = ['--user', '--scope', '--quiet', '-p', 'MemoryMax=3G', 'java', `-Xms512M`, `-Xmx${this.heap}`, '-XX:+UseSerialGC', '-jar', 'server.jar', 'nogui']
    this.proc = spawn('systemd-run', args, { cwd: this.dir, stdio: ['pipe', 'pipe', 'pipe'] })
    const onData = (buf) => {
      for (const ln of String(buf).split('\n')) {
        if (!ln.trim()) continue
        this.lines.push({ t: Date.now(), s: ln })
        if (this.lines.length > 4000) this.lines.splice(0, 1000)
        this.log(ln)
        this.emit('line', ln)
      }
    }
    this.proc.stdout.on('data', onData)
    this.proc.stderr.on('data', onData)
    this.proc.stdin.on('error', () => {})
    const exited = new Promise((r) => this.proc.once('exit', r))
    const ready = this.waitLine(/Done \([\d.]+s\)!/, timeoutMs)
    const r = await Promise.race([ready.then(() => 'ready'), exited.then(() => 'exit')])
    if (r !== 'ready') throw new Error('server exited during startup')
  }

  cmd(c) {
    if (!this.running) throw new Error('server not running')
    this.proc.stdin.write(c.replace(/^\//, '') + '\n')
  }

  /** Wait for a stdout line matching re (only lines after now). */
  waitLine(re, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      const on = (ln) => { const m = re.exec(ln); if (m) { clearTimeout(t); this.off('line', on); resolve(m) } }
      const t = setTimeout(() => { this.off('line', on); reject(new Error(`no server line /${re.source}/ in ${timeoutMs}ms`)) }, timeoutMs)
      this.on('line', on)
    })
  }

  /** Run a console command and return the first answer line matching re. */
  async query(c, re, timeoutMs = 5000) {
    const p = this.waitLine(re, timeoutMs)
    this.cmd(c)
    return p
  }

  /** Lines since t that match re. */
  since(t, re) { return this.lines.filter((l) => l.t >= t && re.test(l.s)).map((l) => l.s) }

  async stop() {
    if (!this.running) return
    const exited = new Promise((r) => this.proc.once('exit', r))
    try { this.cmd('stop') } catch {}
    const r = await Promise.race([exited.then(() => 'ok'), sleep(60_000).then(() => 'slow')])
    if (r !== 'ok') { try { this.proc.kill('SIGKILL') } catch {} }
    this.proc = null
  }

  /** Hard kill (a crash, not a stop): no save. */
  kill() { try { this.proc?.kill('SIGKILL') } catch {} this.proc = null }
}

export { sleep }
