/**
 * Main-process entry shim (261031, T277): boot safety.
 *
 * This file is the built `dist/main/index.js`. It loads only what has to work
 * even when the rest of Sei does not, decides the start mode, starts the
 * updater, and only then loads the app (`./index`, built as `app.js`):
 *
 *   1. remoteDebugGuard / velopackBoot / velopackMigration: same order and
 *      same job as before, ahead of everything (see each file).
 *   2. App name + userData, then the single-instance lock.
 *   3. The boot guard (bootGuard.ts + bootContext.ts) reads
 *      `<userData>/boot-state.json`, counts the previous start if it never
 *      finished, and picks normal or safe mode (2 failed starts in a row =
 *      safe; `--safe-mode` or SEI_SAFE_MODE=1 forces it).
 *   4. Normal mode: the updater is initialised on `ready` BEFORE bootstrap,
 *      so an update can still reach a build whose bootstrap, renderer, native
 *      modules or game services fail. A failure to even load the app graph
 *      counts as a failed start.
 *      Safe mode: the app graph is never loaded. The updater and the small
 *      safe-mode window (safeMode/) are all that run.
 *   5. Failed starts reach crash analytics too (`<userData>/session.json`,
 *      sessionMarker.ts): crash reporting records the ones it sees
 *      (bootContext onStartFailed); this file records the ones it cannot, a
 *      start that died before whenReady and an app graph that failed to
 *      load (recordFailedStart). Safe-mode runs write no session marker.
 *
 * Anything imported statically here is loaded in safe mode too, so keep this
 * list short and keep heavy modules (games, auth, native addons) behind the
 * app import.
 */
import './remoteDebugGuard';
import './velopackBoot';
import './velopackMigration';
import { markStartup } from './startupMarks';
import { app, ipcMain } from 'electron';
import path from 'node:path';
import {
  focusableWindow,
  handleSecondLaunch,
  initBootGuard,
  setStartFailedFallback,
  isMainWindowSender,
  noteNeutralExit,
  noteQuitting,
  noteRendererReady,
  profileScopeReady,
  reportStartupFailure,
  setRelaunch,
  setSafeWindowGetter,
  updaterWindow,
} from './bootContext';
import { safeModeForced, type SafeModeReason } from './bootGuard';
import { bakedChannel, processSessionId, resolveChannel, uuidv7 } from './analyticsContext';
import { recordFailedStart, SESSION_MARKER_FILE } from './sessionMarker';
import { noteLaunch } from './firstLaunch';
import {
  flushUpdatePushes,
  handOffUpdatesToRepair,
  initUpdater,
  recheckAfterRepairHold,
  sendRepairFailed,
  sendRepairProgress,
  startUpdaterBackend,
} from './updater';
import { applyPendingAtLaunch } from './velopackUpdater';
import { handOffRepairAtLaunch, initVelopackRepair, scheduleVelopackRepair } from './velopackRepair';
import { IpcChannel } from '../shared/ipc';
import { isSeilinkHostLaunch } from './seilink/host/hostArgs';
import { deferUntilRendererReady, type DeferredBackend } from './updaterDefer';

markStartup('boot_entry');

// Declared before the top-level await below: start() suspends on the app
// import, and the ready handler that sets it runs during it (TDZ).
/** The deferred updater backend's trigger, set on ready (deferUpdaterBackend). */
let updaterBackend: DeferredBackend | null = null;

// A SeiLink room host launch (main spawns this same binary with --seilink-host to draw the
// companion's room as wallpaper, seilink/host/) is its own small program: no app name or
// userData change (it gets its own userData by argv), no single-instance lock, no boot guard,
// no updater.
if (isSeilinkHostLaunch(process.argv)) {
  await import('./seilink/host/hostEntry');
} else {
  // Lock the app name early so app.getPath('userData') resolves to "Sei"
  // (packaged) or "Sei Dev" (electron-vite dev), keeping dev state out of the
  // shipped build. SEI_DEV_USERDATA (dev only) gives a second dev build its own
  // userData dir and therefore its own single-instance lock.
  const devUserData = process.env.SEI_DEV_USERDATA?.trim() || 'Sei Dev';
  app.setName(app.isPackaged ? 'Sei' : devUserData);
  if (!app.isPackaged) {
    app.setPath('userData', path.join(app.getPath('appData'), devUserData));
  }

  // Single-instance lock: a second launch focuses the existing window and
  // never touches the boot state (it is not a start attempt).
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  } else {
    await start();
  }
}

function log(line: string): void {
  console.log(`[sei] boot: ${line}`);
}

async function start(): Promise<void> {
  app.on('second-instance', (_e, argv) => {
    // 261107: a login launch while Sei already runs, or no window to bring
    // forward (her desktop room kept Sei running), is the app's call.
    if (handleSecondLaunch(argv)) return;
    const w = focusableWindow();
    if (w && !w.isDestroyed()) {
      if (w.isMinimized()) w.restore();
      // 261106: the SeiLink desktop stage hides the window when it steps aside (macOS).
      else if (!w.isVisible()) {
        if (process.platform !== 'linux') w.setOpacity(1);
        w.show();
      }
      w.focus();
    }
  });

  const boot = initBootGuard({
    userData: app.getPath('userData'),
    appVersion: app.getVersion(),
    // Dev counts nothing unless asked to (SEI_BOOT_GUARD=1): a developer wants
    // the crash, not the safe-mode screen. --safe-mode works everywhere.
    persistent: app.isPackaged || process.env.SEI_BOOT_GUARD === '1',
    forceSafe: safeModeForced(process.argv, process.env),
  });

  recordFailedStartsForCrashAnalytics(boot.unfinished);
  // Windows Velopack self-repair (261120): read the last repair's result and
  // count this launch's updater signals. Exits when a repair is installing.
  initVelopackRepair({ safeMode: boot.mode === 'safe' });

  // A failed start (bootstrap threw, the renderer died or never loaded)
  // starts Sei again in a fresh process; the boot guard then picks normal or
  // safe mode from the count. Safe mode never shares a process with the app
  // that just failed.
  setRelaunch(() => {
    log('starting again after a failed start');
    app.relaunch();
    app.exit(0);
  });
  // Registered before the app's own before-quit handler (which ends in
  // app.exit), so the start is judged on every ordinary quit.
  app.on('before-quit', () => noteQuitting());

  // The main window's renderer mounted (App.tsx). Success after a short hold.
  ipcMain.on(IpcChannel.app.rendererReady, (e) => {
    if (!isMainWindowSender(e.sender)) return;
    noteRendererReady();
    flushUpdatePushes();
    updaterBackend?.rendererReady();
  });

  if (boot.mode === 'safe') {
    startSafeMode(boot.reason ?? 'unclean_exit');
    return;
  }

  // Normal mode. Classify the install first (firstLaunch.ts probes userData
  // for older Sei state, and the early updater's what's-new check writes
  // update-state.json, one of the probed files). bootstrap() calls it again
  // and gets the same answer. Never throws.
  noteLaunch(app.getPath('userData'), app.getVersion());
  // The updater goes first on ready; the app's own ready handler (registered
  // by the import below) runs after it. Its backend (electron-updater's module
  // graph) loads once the window is up instead (deferUpdaterBackend, T614).
  void app.whenReady().then(() => {
    markStartup('ready');
    try {
      initUpdater({
        getMainWindow: updaterWindow,
        channelReady: profileScopeReady,
        holdPushes: true,
        startupNotices: false,
        deferBackend: true,
      });
    } catch (err) {
      log(`updater init failed (${(err as Error)?.name ?? 'Error'})`);
    }
    scheduleRepair();
    markStartup('updater_started');
    deferUpdaterBackend();
  });
  markStartup('app_import_start');
  try {
    await import('./index');
    markStartup('app_imported');
  } catch (err) {
    log(`app failed to load (${(err as Error)?.name ?? 'Error'})`);
    // Nothing else will open a window: count it and start again (packaged),
    // or just exit (dev logs only).
    void app.whenReady().then(() => {
      reportStartupFailure('module_load', err);
      app.exit(1);
    });
  }
}

/**
 * session.json is crash reporting's (crashReporting.ts), which starts in the
 * app's whenReady. Two failed starts never get that far, so they are written
 * here: the previous normal start, if it never finished and left no marker
 * of its own (it died before whenReady), and this start, if the app graph
 * fails to load (the fallback runs only when crash reporting never
 * registered). Both run in safe mode too: the start that failed before a
 * safe-mode run still counts. Never throws.
 */
function recordFailedStartsForCrashAnalytics(unfinished: { at: number; appVersion: string } | null): void {
  const file = path.join(app.getPath('userData'), SESSION_MARKER_FILE);
  const base = (version: string) => ({
    version,
    channel: resolveChannel({ packaged: app.isPackaged, baked: bakedChannel(), version }),
    packaged: app.isPackaged,
  });
  try {
    if (unfinished) {
      recordFailedStart(file, { ...base(unfinished.appVersion), sessionId: uuidv7(unfinished.at), startedAt: unfinished.at });
    }
  } catch {
    /* crash analytics never breaks a start */
  }
  setStartFailedFallback((_kind, startedAt) => {
    try {
      recordFailedStart(file, { ...base(app.getVersion()), sessionId: processSessionId(), startedAt });
    } catch {
      /* ignore */
    }
  });
}

/**
 * 261203 (T614, launch speed): electron-updater's module graph (~160 files)
 * used to load synchronously on ready, in front of the app's ready handler
 * and so in front of the main window: ~1.0 s p50 / 3.2 s p90 between `ready`
 * and `updater_started` on Windows 0.7.1, ~75 ms on Linux. It now loads a
 * short while after the main window's renderer has mounted, or on a fallback
 * timer (updaterDefer.ts). The startup check (it already waited for the
 * profile scope) goes with it. A manual check or the channel toggle before
 * then loads the backend on demand (updater.ts ensureAutoUpdater).
 */
function deferUpdaterBackend(): void {
  updaterBackend = deferUntilRendererReady((why) => {
    markStartup('updater_deferred_start');
    try {
      startUpdaterBackend();
    } catch (err) {
      log(`updater backend failed to start (${(err as Error)?.name ?? 'Error'})`);
    }
    markStartup('updater_deferred_done');
    log(`updater backend started (${why})`);
  });
}

/** The self-repair reports through the updater's own pushes (progress, ready, error). */
function scheduleRepair(): void {
  try {
    scheduleVelopackRepair({
      progress: sendRepairProgress,
      failed: sendRepairFailed,
      ready: handOffUpdatesToRepair,
      released: recheckAfterRepairHold,
    });
  } catch (err) {
    log(`repair schedule failed (${(err as Error)?.name ?? 'Error'})`);
  }
}

function startSafeMode(reason: SafeModeReason): void {
  log(`safe mode (${reason})`);
  app.on('window-all-closed', () => app.quit());
  // 261204 (T623): the safe-mode screen (safeMode/, page copy in five
  // languages) is only ever needed here, so it loads here instead of in the
  // entry's static graph, which every normal launch evaluates before
  // boot_entry. Started now so it loads while Electron gets ready; a failed
  // load still leaves the updater running below.
  const safeModeScreen = import('./safeMode/safeModeWindow');
  safeModeScreen.catch(() => {});
  void app.whenReady().then(async () => {
    // Windows Velopack: a staged update that never got applied is applied
    // now instead, exactly as a normal start would.
    const applying =
      (await handOffRepairAtLaunch().catch(() => false)) || (await applyPendingAtLaunch(null).catch(() => false));
    if (applying) {
      noteNeutralExit();
      return;
    }
    try {
      initUpdater({ getMainWindow: updaterWindow, safeMode: true, holdPushes: true });
    } catch (err) {
      log(`updater init failed (${(err as Error)?.name ?? 'Error'})`);
    }
    scheduleRepair();
    try {
      const { openSafeModeWindow, safeModeWindow } = await safeModeScreen;
      // The updater talks to the safe-mode screen once it is up (bootContext updaterWindow).
      setSafeWindowGetter(safeModeWindow);
      await openSafeModeWindow(reason);
    } catch (err) {
      log(`safe-mode window failed (${(err as Error)?.name ?? 'Error'})`);
      app.quit();
    }
  });
}
