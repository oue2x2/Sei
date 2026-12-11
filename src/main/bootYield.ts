/**
 * 261211 (T671, launch speed): let main's event loop breathe during boot.
 *
 * The main window's renderer fetches its preload with a synchronous IPC that
 * main's JS thread answers, and its navigation commits through main's UI
 * thread too. Between `loadFile` and `ipc_ready`, bootstrap() used to run as
 * one long uninterrupted stretch from the `migrations` mark to the IPC
 * handlers: every `await import()` there loads its chunk synchronously (Node's
 * ESM loader reads and compiles it in place) and resolves through microtasks
 * only, so nothing else on the main thread ran until the handlers were
 * registered. A preload request that arrived in that stretch waited for all
 * of it (field 0.7.2 betas, Windows: the preload started ~70 ms p50 after
 * `ipc_ready`, which it does not otherwise need).
 *
 * `await yieldToMainLoop()` between boot steps hands the thread back for one
 * turn of the loop (a macrotask, so Chromium's own queue, the preload request
 * among it, runs too), bounding the wait to the longest single step. Only use
 * it where the state between the two steps is one other main-thread work may
 * already see: the renderer's calls stay held until `ipc_ready`
 * (preload/mainReadyGate.ts), so a yield never exposes a missing handler.
 */
export function yieldToMainLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
