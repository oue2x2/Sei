// Install the system-proxy dispatcher (proxyDispatcher.js) as undici's global
// dispatcher, which Node's built-in fetch reads on every request (261103,
// T303).
//
// No static import of the undici package here, on purpose. Loading undici
// fills the empty global dispatcher slot with undici's own Agent, and the
// slot is shared with Node's built-in fetch, so a static import would move
// every request (DIRECT included) off Node's own Agent the moment this file
// loaded. installSystemProxy first lets the built-in fetch create its Agent
// (a `data:` fetch, no network), then installs the dispatcher and keeps that
// Agent as the DIRECT route, so a DIRECT request takes the path it took
// before.
//
// 261207 (T652, launch speed): the install no longer loads the undici
// package at all (proxyDispatcher.js loads it on the first proxied request).
// It fills the slot the way undici's setGlobalDispatcher does. The package
// import was ~80 ms of synchronous loading on Linux and 0.8-2 s on slow
// Windows launches, and it held up the main window's first page load.

const GLOBAL_DISPATCHER = Symbol.for('undici.globalDispatcher.1')

/**
 * undici's setGlobalDispatcher (lib/global.js), without loading the package.
 * @param {{ dispatch: Function }} agent
 */
function setGlobalDispatcher(agent) {
  if (!agent || typeof agent.dispatch !== 'function') {
    throw new TypeError('Argument agent must implement Agent')
  }
  Object.defineProperty(globalThis, GLOBAL_DISPATCHER, {
    value: agent,
    writable: true,
    enumerable: false,
    configurable: false,
  })
}

/** @type {Promise<import('./proxyDispatcher.js').SystemProxyDispatcher> | null} */
let installing = null

/**
 * Idempotent. Resolves to the installed dispatcher.
 * @param {import('./proxyDispatcher.js').SystemProxyOptions} opts
 * @returns {Promise<import('./proxyDispatcher.js').SystemProxyDispatcher>}
 */
export function installSystemProxy(opts) {
  if (installing) return installing
  const attempt = (async () => {
    const g = /** @type {Record<symbol, unknown>} */ (/** @type {unknown} */ (globalThis))
    if (g[GLOBAL_DISPATCHER] === undefined && typeof globalThis.fetch === 'function') {
      try {
        await (await globalThis.fetch('data:,')).arrayBuffer()
      } catch {
        /* no built-in fetch dispatcher: the undici package's Agent serves DIRECT */
      }
    }
    const builtIn = g[GLOBAL_DISPATCHER]
    const { SystemProxyDispatcher, loadUndici } = await import('./proxyDispatcher.js')
    if (builtIn instanceof SystemProxyDispatcher) return builtIn
    // No built-in Agent (no built-in fetch): load undici, which puts its own
    // Agent in the empty slot, and use that for DIRECT, as before.
    if (builtIn === undefined && !opts.direct) await loadUndici()
    const d = new SystemProxyDispatcher({
      ...opts,
      // Fall back to whatever undici put in the slot when it loaded.
      direct: opts.direct ?? /** @type {any} */ (builtIn ?? g[GLOBAL_DISPATCHER]),
    })
    setGlobalDispatcher(d)
    return d
  })()
  installing = attempt
  // A failed install may be tried again.
  attempt.catch(() => {
    if (installing === attempt) installing = null
  })
  return attempt
}

/** Test seam: forget the install so a test can install again. */
export function resetInstallForTest() {
  installing = null
}
