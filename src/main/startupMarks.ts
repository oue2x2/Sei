/**
 * Launch timing marks (261123). Each boot phase stamps the time since the
 * process started (Node's performance clock starts with the process), logs it
 * once, and the first-show event (`app_window_shown`) carries them as flat
 * `<phase>_ms` props so slow launches can be split by phase in the field.
 *
 * Cheap on purpose: no I/O, no imports beyond node:perf_hooks and the
 * constants-only shared/firstViewMarks.ts, safe to import
 * from boot.ts (loaded in safe mode too). Only the first stamp of a phase
 * counts; a reopened window (macOS Dock) never moves the launch numbers.
 */
import { performance } from 'node:perf_hooks';
import { RENDERER_PHASES, rendererPhaseKey } from '../shared/firstViewMarks';

export type StartupPhase =
  /**
   * 261204 (T623): the entry's static module graph (the bundled boot chunks
   * plus zod and semver) is loaded and linked, and the first entry module body
   * (remoteDebugGuard.ts) is about to run. Up to here is Electron's own start
   * plus that load; from here to boot_entry is the side-effect modules below.
   */
  | 'entry_graph_loaded'
  /**
   * 261204 (T623), packaged Windows only: velopackBoot.ts loaded the velopack
   * native addon. From entry_graph_loaded is that load.
   */
  | 'velopack_loaded'
  /**
   * 261206 (T639), packaged Windows only: VelopackApp.run() was left its
   * package scan (it opens every *-full.nupkg in packages\, 1-3 s on slow
   * launches), stamped just before run(). Absent when every full package there
   * is the running version's, so the scan could do nothing and is pointed at
   * an empty folder (the usual launch). From velopack_loaded is the cheap
   * folder check that decides.
   */
  | 'velopack_run_scan'
  /** 261204 (T623), packaged Windows only: VelopackApp.run() returned (hooks, locator, package scan). */
  | 'velopack_run'
  /** 261204 (T623), packaged Windows only: velopackBoot.ts finished (UpdateManager probe, apply check). */
  | 'velopack_boot_done'
  /** 261204 (T623), packaged Windows only: velopackMigration.ts finished its early boot step. */
  | 'velopack_migration_done'
  /** boot.ts started evaluating (the entry graph is loaded by then). */
  | 'boot_entry'
  /** boot.ts is about to import the app graph (app.js). */
  | 'app_import_start'
  /** The app graph finished loading. */
  | 'app_imported'
  /** Electron's ready event. */
  | 'ready'
  /** The updater was initialised (boot.ts, on ready, before the app's own ready handler). */
  | 'updater_started'
  /**
   * 261203 (T614): the deferred updater backend (electron-updater's module
   * graph or the Velopack UpdateManager, the startup check, the check
   * triggers) started loading, a few seconds after the main window's
   * renderer mounted (or 20 s after ready at the latest). Up to
   * updater_deferred_done is that load. Present in app_first_view only when
   * it landed before the first view.
   */
  | 'updater_deferred_start'
  /** The deferred updater backend finished its synchronous start. */
  | 'updater_deferred_done'
  /**
   * 261201: the app's ready handler finished its synchronous setup and the
   * launch's update checks (Velopack self-repair hand-off, then the pending
   * update apply) started. Up to bootstrap_start is those checks alone.
   */
  | 'launch_update_check'
  /**
   * 261202: the Windows pending-update apply ran Velopack's package scan
   * (the stage folder may hold a newer staged copy). Absent when the cheap
   * stage-folder check skipped it, the usual launch.
   */
  | 'velopack_pending_scan'
  /** bootstrap() started (after the Windows pending-update check). */
  | 'bootstrap_start'
  /** The data scope is known (stored session read). */
  | 'scope'
  /** 261201: createMainWindow was called; up to window_created is the BrowserWindow itself. */
  | 'window_create_start'
  /** The main window was created and its renderer load started. */
  | 'window_created'
  /**
   * 261201: main's system-proxy dispatcher is installed (systemProxy.ts). Its
   * undici import blocked the main thread wherever it landed (0.8-2 s after
   * window_created on slow Windows launches, holding up the window's first
   * page). 261207 (T652): the install no longer loads the undici package
   * (only on the first proxied request), so this lands a few ms after
   * window_created.
   */
  | 'system_proxy'
  /** One-shot migrations and the other pre-window setup finished. */
  | 'migrations'
  /**
   * 261211 (T671): the bot supervisor and the game services are wired and
   * registerIpcHandlers is about to run. From migrations is that wiring, with
   * a yield to main's event loop between its steps (bootYield.ts); up to
   * ipc_ready is the handler registration alone.
   */
  | 'services'
  /** Every IPC handler is registered (the renderer's calls are answered from here on). */
  | 'ipc_ready'
  /** Main's auth state is loaded (auth:snapshot answers loaded:true). */
  | 'auth_ready'
  /** bootstrap() returned. */
  | 'bootstrap_done'
  /** The main window's ready-to-show. */
  | 'ready_to_show';

const marks = new Map<StartupPhase, number>();

/** Stamp `phase` (first call only) and log it. Never throws. */
export function markStartup(phase: StartupPhase): void {
  if (marks.has(phase)) return;
  try {
    const ms = Math.round(performance.now());
    marks.set(phase, ms);
    console.log(`[sei] startup: ${phase} +${ms}ms`);
  } catch {
    /* timing never breaks a start */
  }
}

/** The stamp of `phase` in ms since process start, if it happened. */
export function startupMark(phase: StartupPhase): number | undefined {
  return marks.get(phase);
}

/** Every stamp so far as flat analytics props: `{ <phase>_ms: number }`. Shape only. */
export function startupMarkProps(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [phase, ms] of marks) out[`${phase}_ms`] = ms;
  return out;
}

/** The phase stamped last so far (where a stalled launch is stuck after), or 'none'. */
export function lastStartupPhase(): StartupPhase | 'none' {
  let last: StartupPhase | 'none' = 'none';
  let at = -1;
  for (const [phase, ms] of marks) {
    if (ms >= at) {
      last = phase;
      at = ms;
    }
  }
  return last;
}

/**
 * 261123 review: the window shows before the IPC handlers exist, and the
 * renderer's calls wait for them. If they are still missing this long after
 * the window showed, the launch is hung behind the splash: log it and send
 * one shape-only event (index.ts watchIpcReadyAfterShow).
 */
export const IPC_READY_SLOW_MS = 60_000;
export const IPC_READY_SLOW_EVENT = 'app_ipc_ready_slow';

/** Props for IPC_READY_SLOW_EVENT, or null when ipc_ready already happened. Shape only. */
export function ipcReadySlowProps(nowMs: number = performance.now()): Record<string, unknown> | null {
  if (marks.has('ipc_ready')) return null;
  return {
    ms_since_process_start: Math.round(nowMs),
    last_phase: lastStartupPhase(),
    ...startupMarkProps(),
  };
}

/** The renderer's first-view event (renderer lib/firstView.ts). */
export const FIRST_VIEW_EVENT = 'app_first_view';

const FIRST_VIEW_KINDS = new Set([
  'home',
  'onboard',
  'signin',
  'skin-setup',
  'sui-meet',
  'awaken',
  'mc-setup',
  'games-picker',
]);

let firstViewSeen = false;

function boundedMs(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return undefined;
  return Math.min(Math.round(v), 30 * 60_000);
}

/**
 * `app_first_view` props, rebuilt in main (shape only): the view kind from a
 * closed list (anything else is `other`), the renderer's timings bounded
 * (its two totals plus, 261205 T627, its `renderer_<phase>_ms` boot phases
 * from shared/firstViewMarks.ts),
 * `ms_since_process_start` stamped here on arrival, and main's phase marks.
 * Only the first one per process counts as the launch's (`first_of_process`);
 * a renderer reload or a reopened window reports again with it false.
 */
export function firstViewProps(raw: unknown, nowMs: number = performance.now()): Record<string, unknown> {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const kind = typeof r.view_kind === 'string' && FIRST_VIEW_KINDS.has(r.view_kind) ? r.view_kind : 'other';
  const out: Record<string, unknown> = {
    view_kind: kind,
    ms_since_process_start: Math.max(0, Math.round(nowMs)),
    first_of_process: !firstViewSeen,
  };
  firstViewSeen = true;
  const waited = boundedMs(r.waited_auth_ms);
  if (waited !== undefined) out.waited_auth_ms = waited;
  const renderer = boundedMs(r.renderer_ms);
  if (renderer !== undefined) out.renderer_ms = renderer;
  for (const phase of RENDERER_PHASES) {
    const key = rendererPhaseKey(phase);
    const ms = boundedMs(r[key]);
    if (ms !== undefined) out[key] = ms;
  }
  return { ...out, ...startupMarkProps() };
}

/** Tests only. */
export function resetStartupMarksForTest(): void {
  marks.clear();
  firstViewSeen = false;
}
