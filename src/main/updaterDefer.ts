/**
 * 261203 (T614, launch speed): when boot.ts starts the deferred updater
 * backend (updater.ts startUpdaterBackend). Kept apart from boot.ts, which
 * runs on import, so the timing can be tested.
 *
 * The backend starts `settleMs` after the main window's renderer first says
 * it is ready (App.tsx mounted, so the window is up and its first IPC calls
 * are on their way), or `fallbackMs` after this is called if that never
 * happens (a renderer that fails to load, an update applied at launch).
 * Whichever comes first; `run` runs exactly once.
 */

/** After the renderer's ready ping, the backend waits this long (its first IPC burst). */
export const UPDATER_BACKEND_SETTLE_MS = 3_000;
/** The backend starts this long after ready at the latest. */
export const UPDATER_BACKEND_FALLBACK_MS = 20_000;

export type BackendStartReason = 'renderer_ready' | 'fallback';

export interface DeferredBackend {
  /** The main window's renderer is ready. Only the first call counts. */
  rendererReady(): void;
}

export function deferUntilRendererReady(
  run: (why: BackendStartReason) => void,
  opts: { settleMs?: number; fallbackMs?: number } = {},
): DeferredBackend {
  const settleMs = opts.settleMs ?? UPDATER_BACKEND_SETTLE_MS;
  const fallbackMs = opts.fallbackMs ?? UPDATER_BACKEND_FALLBACK_MS;
  let started = false;
  let settling = false;
  const start = (why: BackendStartReason): void => {
    if (started) return;
    started = true;
    clearTimeout(fallback);
    run(why);
  };
  const fallback = setTimeout(() => start('fallback'), fallbackMs);
  fallback.unref?.();
  return {
    rendererReady(): void {
      if (started || settling) return;
      settling = true;
      setTimeout(() => start('renderer_ready'), settleMs).unref?.();
    },
  };
}
