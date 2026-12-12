// scripts/mc-sweep/lib/companion.mjs: the REAL companion (src/bot/index.js
// through scripts/quality-eval/companion.mjs, brain mode) as a child process,
// its LLM pointed at the fake Ollama server. Electron-as-node for the native
// ABI, in its own MemoryMax=3G scope.

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'

export class Companion extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.repo        bot repo (src/bot runs from here)
   * @param {string} o.workDir     per-run scratch (userData, logs)
   * @param {string} o.character   character JSON path
   * @param {number} o.port        MC server port
   * @param {string} o.player      owner username
   * @param {string} o.llmUrl      fake Ollama base URL
   * @param {string} [o.modelKeyFile] an Anthropic key file: the brain runs on
   *   the harness's default real model instead of the fake server (model mode)
   */
  constructor(o) {
    super()
    Object.assign(this, o)
    this.proc = null
    this.events = []
    this.crashes = []
    this.lifecycle = []
    this._probeSeq = 0
    this._n = 0
  }

  get alive() { return this.proc != null && this.proc.exitCode == null && this.proc.signalCode == null }

  start() {
    this._n++
    const req = createRequire(path.join(this.repo, 'package.json'))
    const electron = req('electron')
    const dir = path.join(this.workDir, `companion-${this._n}`)
    fs.mkdirSync(dir, { recursive: true })
    let keyFile = this.modelKeyFile
    if (!keyFile) {
      // A key that can never bill: the brain runs on the fake Ollama server.
      keyFile = path.join(this.workDir, 'no-anthropic-key')
      fs.writeFileSync(keyFile, 'sk-ant-sweep-none\n')
    }
    this.rawLog = path.join(dir, 'raw.log')
    const env = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      POSTHOG_KEY: '',
      POSTHOG_HOST: '',
      SEI_ANALYTICS_DISABLED: '1',
      QE_KEY_FILE: keyFile,
      QE_CHARACTER: this.character,
      QE_PORT: String(this.port),
      QE_PLAYER: this.player,
      QE_USERDATA: path.join(dir, 'userdata'),
      QE_RAW_LOG: this.rawLog,
      QE_EVENTS: path.join(dir, 'events.jsonl'),
      QE_BOT_REPO: this.repo,
      ...(this.modelKeyFile ? {} : {
        QE_LLM_PROVIDER: 'ollama',
        QE_LLM_MODEL: 'sweep-stub',
        QE_LLM_BASE_URL: this.llmUrl,
      }),
    }
    if (this.modelKeyFile) for (const k of ['QE_LLM_PROVIDER', 'QE_LLM_MODEL', 'QE_LLM_BASE_URL', 'QE_LLM_KEY_ENV', 'QE_LLM_EFFORT']) delete env[k]
    const script = path.join(this.repo, 'scripts', 'quality-eval', 'companion.mjs')
    this.proc = spawn('systemd-run', ['--user', '--scope', '--quiet', '-p', 'MemoryMax=3G', electron, script], {
      cwd: this.repo, env, stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.proc.stdin.on('error', () => {})
    let buf = ''
    this.proc.stdout.on('data', (c) => {
      buf += c
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const ln = buf.slice(0, i); buf = buf.slice(i + 1)
        if (!ln.startsWith('@@QE ')) continue
        let ev
        try { ev = JSON.parse(ln.slice(5)) } catch { continue }
        this.events.push(ev)
        if (this.events.length > 20000) this.events.splice(0, 5000)
        if (ev.kind === 'lifecycle') {
          this.lifecycle.push(ev)
          if (ev.data?.type === 'error' && ev.data?.error === 'BOT_CRASH') this.crashes.push(ev)
        }
        this.emit('event', ev)
      }
    })
    let errBuf = ''
    this.proc.stderr.on('data', (c) => { errBuf = (errBuf + c).slice(-20000); this.stderrTail = errBuf })
    this.proc.once('exit', (code, sig) => { this.emit('exit', { code, sig }) })
    return this.waitEvent((e) => e.kind === 'lifecycle' && e.data?.type === 'summon-ready', 90_000)
  }

  waitEvent(pred, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      const on = (e) => { if (pred(e)) { done(); resolve(e) } }
      const onExit = () => { done(); reject(new Error('companion exited')) }
      const t = setTimeout(() => { done(); reject(new Error(`companion event timeout (${timeoutMs}ms)`)) }, timeoutMs)
      const done = () => { clearTimeout(t); this.off('event', on); this.off('exit', onExit) }
      this.on('event', on)
      this.once('exit', onExit)
    })
  }

  send(msg) { if (this.alive) this.proc.stdin.write(JSON.stringify(msg) + '\n') }

  async probe(timeoutMs = 4000) {
    if (!this.alive) return null
    const id = `p${++this._probeSeq}`
    const p = this.waitEvent((e) => e.kind === 'qe_probe' && e.id === id, timeoutMs).catch(() => null)
    this.send({ type: 'qe-probe', id })
    return p
  }

  /** Raw bot log lines since byte offset (crash/err scan). */
  rawSince(offset) {
    try {
      const fd = fs.openSync(this.rawLog, 'r')
      const size = fs.fstatSync(fd).size
      const len = Math.max(0, size - offset)
      const b = Buffer.alloc(Math.min(len, 4_000_000))
      fs.readSync(fd, b, 0, b.length, offset)
      fs.closeSync(fd)
      return b.toString('utf8')
    } catch { return '' }
  }
  rawSize() { try { return fs.statSync(this.rawLog).size } catch { return 0 } }

  async stop() {
    if (!this.alive) return
    const exited = new Promise((r) => this.proc.once('exit', r))
    this.send({ type: 'stop' })
    const t = setTimeout(() => { try { this.proc.kill('SIGKILL') } catch {} }, 12_000)
    await exited
    clearTimeout(t)
  }
}
