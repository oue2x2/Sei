// The undici package and the fetch built into Electron's Node share one
// global dispatcher slot, so they must stay on the same major (261103, T303).
import { describe, it, expect, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { installSystemProxy, resetInstallForTest } from './systemProxy.js'

const require = createRequire(import.meta.url)
const root = new URL('../../../', import.meta.url)
const major = (v) => Number(String(v).split('.')[0])

/** process.versions.undici inside Electron's own Node, or null when Electron cannot run here. */
function electronUndici() {
  try {
    const bin = require('electron')
    return execFileSync(bin, ['-p', 'process.versions.undici'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      timeout: 30_000,
      encoding: 'utf8',
    }).trim()
  } catch {
    return null
  }
}

describe('undici dependency', () => {
  it('is pinned to an exact version', () => {
    const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
    expect(pkg.dependencies.undici).toMatch(/^\d+\.\d+\.\d+$/)
  })

  it("has the same major as the undici inside Electron's Node", () => {
    const installed = require('undici/package.json').version
    const builtIn = electronUndici()
    if (builtIn === null) {
      console.warn('electron could not run here; skipping the undici major check')
      return
    }
    // Plain `process.versions.undici` here is the test runner's Node (22 on
    // the dev server, undici 6), not what the app runs.
    expect(major(installed)).toBe(major(builtIn))
  })

  it('is never imported statically by the bot entry (no proxy = no undici)', () => {
    const src = readFileSync(new URL('src/bot/index.js', root), 'utf8')
    expect(src).not.toMatch(/^import[^\n]*['"]\.\/net\/systemProxy\.js['"]/m)
    expect(src).toMatch(/import\(['"]\.\/net\/systemProxy\.js['"]\)/)
  })
})

describe('installSystemProxy', () => {
  const SLOT = Symbol.for('undici.globalDispatcher.1')
  const before = globalThis[SLOT]
  afterEach(() => {
    // Node defines the slot non-configurable, so put the old value back
    // rather than deleting it.
    if (before !== undefined) globalThis[SLOT] = before
    resetInstallForTest()
  })

  it('does not load undici on import', () => {
    // Importing systemProxy.js (top of this file) left the shared slot empty;
    // the undici package would have filled it on load.
    expect(before).toBeUndefined()
    const src = readFileSync(new URL('src/bot/net/systemProxy.js', root), 'utf8')
    expect(src).not.toMatch(/^import[^\n]*from ['"]undici['"]/m)
  })

  // 261207 (T652): the undici package is ~110 files; loading it at install
  // held up the main window's first page on Windows. A fresh process shows
  // which undici files each step loads.
  it('installs without the undici package and loads it on the first proxied request', () => {
    // Runs in a fresh process: this file already holds undici. The global
    // fetch (no dispatcher argument) goes DIRECT to a loopback target, then
    // through a CONNECT proxy for a host the resolver sends there.
    const script = `
      import Module from 'node:module'
      import http from 'node:http'
      import net from 'node:net'
      const undiciFiles = () => Object.keys(Module._cache).filter((k) => /[\\\\/]undici[\\\\/]/.test(k))
      const hasIndex = () => undiciFiles().some((k) => /[\\\\/]undici[\\\\/]index\\.js$/.test(k))
      const target = http.createServer((req, res) => res.end('hello ' + req.headers.host))
      await new Promise((r) => target.listen(0, '127.0.0.1', r))
      const targetPort = target.address().port
      const connects = []
      const proxy = http.createServer((_q, res) => res.writeHead(405).end())
      proxy.on('connect', (req, socket, head) => {
        connects.push(req.url)
        const up = net.connect(targetPort, '127.0.0.1', () => {
          socket.write('HTTP/1.1 200 Connection Established\\r\\n\\r\\n')
          up.write(head)
          up.pipe(socket)
          socket.pipe(up)
        })
        up.on('error', () => socket.destroy())
        socket.on('error', () => up.destroy())
      })
      await new Promise((r) => proxy.listen(0, '127.0.0.1', r))
      const pac = 'PROXY 127.0.0.1:' + proxy.address().port
      const { installSystemProxy } = await import(${JSON.stringify(new URL('src/bot/net/systemProxy.js', root).href)})
      const d = await installSystemProxy({ resolve: (u) => (u.includes('proxied') ? pac : 'DIRECT') })
      const out = { installed: globalThis[Symbol.for('undici.globalDispatcher.1')] === d }
      out.afterInstall = undiciFiles().length
      out.indexAfterInstall = hasIndex()
      out.direct = await (await fetch('http://127.0.0.1:' + targetPort + '/')).text()
      out.indexAfterDirect = hasIndex()
      out.proxied = await (await fetch('http://proxied.invalid:' + targetPort + '/')).text()
      out.connects = connects
      out.indexAfterProxied = hasIndex()
      await d.close()
      target.close()
      proxy.close()
      console.log(JSON.stringify(out))
    `
    const out = JSON.parse(
      execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: new URL('.', root),
        timeout: 30_000,
        encoding: 'utf8',
      }).trim().split('\n').pop(),
    )
    expect(out.installed).toBe(true)
    // Only the Dispatcher base class: dispatcher.js, wrap-handler.js, errors.js.
    expect(out.afterInstall).toBeLessThanOrEqual(3)
    expect(out.indexAfterInstall).toBe(false)
    expect(out.direct).toMatch(/^hello 127\.0\.0\.1:/)
    expect(out.indexAfterDirect).toBe(false)
    expect(out.proxied).toMatch(/^hello proxied\.invalid:/)
    expect(out.connects).toEqual([expect.stringMatching(/^proxied\.invalid:\d+$/)])
    expect(out.indexAfterProxied).toBe(true)
  })

  it("keeps Node's built-in Agent for DIRECT and is idempotent", async () => {
    const d = await installSystemProxy({ resolve: () => 'DIRECT' })
    const { SystemProxyDispatcher } = await import('./proxyDispatcher.js')
    const { Agent } = await import('undici')
    expect(d).toBeInstanceOf(SystemProxyDispatcher)
    expect(globalThis[SLOT]).toBe(d)
    // The built-in fetch made its own Agent on the data: request; that is the
    // one DIRECT uses, not a fresh Agent from the undici package.
    expect(d.direct).toBeDefined()
    expect(d.direct).not.toBeInstanceOf(Agent)
    if (before !== undefined) expect(d.direct).toBe(before)
    expect(await installSystemProxy({ resolve: () => 'DIRECT' })).toBe(d)
  })
})
