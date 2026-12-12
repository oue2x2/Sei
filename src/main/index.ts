/**
 * Electron main process: the app. Loaded by the boot shim (boot.ts, the built
 * dist/main/index.js) after the app name, the single-instance lock, the boot
 * guard and the updater are set up; never loaded in safe mode.
 *
 * Composes:
 *   - First-launch migration (legacy persona → characters/sui.json)
 *   - BrowserWindow (1180x760, platform-branched chrome)
 *   - LAN watcher (shared UDP socket, 3s stale)
 *   - Bot supervisor (one bot at a time)
 *   - IPC handler registrations
 *   - Graceful shutdown on before-quit
 *
 * Sources:
 *   - PATTERNS §src/main/index.ts (lines 370–424)
 *   - RESEARCH §Pattern 1 (utilityProcess + MessageChannel) — used inside botSupervisor
 *   - RESEARCH §Pitfall 5 (everything behind app.whenReady)
 *   - CONTEXT D-15, D-21, D-32, project constraints
 */
// remoteDebugGuard, velopackBoot and velopackMigration's early boot run from
// boot.ts, ahead of the single-instance lock; these imports are already
// evaluated by the time this file loads.
import './remoteDebugGuard';
import './velopackBoot';
import { scheduleVelopackMigration } from './velopackMigration';
import { app, BrowserWindow, ipcMain, net, Notification, session, systemPreferences } from 'electron';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { closeSplashWindow, createMainWindow, createSplashWindow } from './windowChrome';
import { launchSplashStatus, msSinceProcessStart } from './splashPage';
import {
  IPC_READY_SLOW_EVENT,
  IPC_READY_SLOW_MS,
  ipcReadySlowProps,
  markStartup,
  startupMarkProps,
} from './startupMarks';
import { yieldToMainLoop } from './bootYield';
import { registerIpcHandlers, emitCreditsHardStop } from './ipc';
import { installCapNotices } from './capNotices';
import { registerFacepackIpc } from './facepack/facepackIpc';
import { openSeilinkPreview, registerSeilinkIpc } from './seilink/seilinkIpc';
import { initSeilinkHost, restoreSeilinkHost, stopSeilinkHostForQuit } from './seilink/host/seilinkHost';
import { initStageFlow, openDesktopEditor } from './seilink/stageFlow';
import { closeDecorateOffer, initDecorateOffer, onDecorateOfferAnswer } from './seilink/decorateOffer';
import { registerSeilinkProtocol, seilinkDevEnabled, SEILINK_SCHEME_PRIVILEGES } from './seilink/packs';
import { devRoomSource, setGameSurfaceProbe, setRoomSource } from './seilink/roomContext';
import { seilinkAvailability } from './seilink/gate';
import { roomSource } from './seilink/roomStore';
import { isAnalyticsActive, shutdownAnalytics, capture, captureAppQuit, noteSurface } from './analytics';
import { reportOnboardingAbandoned } from './onboardingFunnel';
import { initCrashReporting, appOpenedCrashProps, markStartFailed } from './crashReporting';
import { installMainSystemProxy } from './systemProxy';
import { notePreGateFailure, clearSummonBlock, clearSummonBlocksOfClass } from './summonGuard';
import { WORLD_NOT_OPEN_CLASSES, worldWaitBucket } from './worldWait';
import { createBotSupervisor, SUMMON_CANCELLED } from './botSupervisor';
import { registerGameModule, getGameModule, listGameModules } from './games';
import { createMinecraftGameModule } from './games/minecraft';
import { hostProcessState, lastLanWorldPid } from './lanWatcher';
import { createDontStarveGameModule } from './games/dontstarve';
import { createStardewGameModule } from './games/stardew';
import type { GameId, WorldState, WorldStates } from '../shared/gameIpc';
import { isCallActive, wasCallRecentlyActive, activeCallIds, clearAllCalls, liveCallsNow } from './voice/callState';
import { initCallOverlay, closeCallOverlay } from './callOverlay';
import { trackScopedWrite, drainScopedWrites, isAccountTeardownActive, isScopeSwitchPending, onScopeSwitchStart } from './profile/scopeBarrier';
import { sessionEndProps, isSessionFailure, type SessionEndProps } from './sessionEnd';
import { consumeGoodbye, gameEndHookProps, callEndHookProps, goodbyePlanPlace } from './sessionGoodbye';
import { callInterruptProps } from '../shared/callInterrupts';
import { callConnectProps } from '../shared/callConnect';
import { endCallsForAccountSwitch } from './voice/accountSwitchCalls';
import { gameEndRoute, mainClosedCallRoute } from './nextStepReach';
import type { GoodbyeNote } from './sessionGoodbye';
import {
  bindPlayerEndRuntime,
  clearSessionDigest,
  noteSessionDigest,
  reportGoodbyePlanSaved,
  reportNextStepNotRun,
  startPlayerEndNextStep,
  startSessionEnd,
  takeSessionDigest,
  yieldToNewSession,
  type SessionDigest,
} from './playerEndNextStep';
import { awaitRecap, playRecapProps, releaseRecapWaitsForQuit, type RecapWait } from './playRecap';
import { bindHomeNextStepNotifier, consumeNextStep, noteHomeNextStepChanged, readPendingPlan, tagLatestPlan } from './homeNextStep';
import { readPlayerLineNames } from './playerLineNames';
import {
  LAUNCH_DELAY_MS,
  bindQuitNextStepRuntime,
  callDigestFromRows,
  noteNewSessionForQuit,
  persistQuitSession,
  refreshQuitDigest,
  runPendingQuitNextSteps,
} from './quitNextStep';
import { buildPlayRow, formatPlayDuration } from './chat/playSummary';
import { flushUpdatePushes, handOffUpdatesToMigration, isUpdateReadyToInstall } from './updater';
import {
  markProfileScopeReady,
  noteMainWindowClosed,
  noteNeutralExit,
  noteRendererGone,
  reportStartupFailure,
  setMainWindowGetter,
  setSecondLaunchHandler,
  takeSafeModeReport,
} from './bootContext';
import { applyPendingAtLaunch, updateSplashStatusForLaunch } from './velopackUpdater';
import { handOffRepairAtLaunch, takeRepairReports } from './velopackRepair';
import { initNotices, refreshNotices } from './notices';
import { installPopupFrameGuards } from './popupFrameGuards';
import { createSkinServer, SKIN_SERVER_DEV_PORT } from './skinServer';
import { runFirstLaunchMigration, runUuidRenameMigration, runDefaultsToWorldMigration } from './migration';
import { safeStorageBackendKind } from './apiKeyStore';
import { loadWizardState, saveWizardState } from './wizardStateStore';
import { registerPortraitScheme, registerPortraitProtocol } from './portraitProtocol';
import { cleanupRelocationLeftover } from './relocate';
import { cleanupLegacyTraySettings } from './legacyTrayCleanup';
import {
  afterLoginReveal,
  keepRunningOnLastWindowClosed,
  launchedAtLogin,
  loginLaunch,
  noteRevealVia,
  onSecondLaunch,
  settleLoginLaunch,
  startOpenAtLoginAtReady,
  watchMainWindowShow,
} from './seilink/loginLaunchRuntime';
import { initMcDashboardService } from './mcDashboard/mcDashboardService';
import {
  initGameDashboardService,
  publishGameDashboardSnapshot,
  clearGameDashboard,
} from './games/gameDashboardService';
import { createMcSessionReporter } from './mcActionTelemetry';
import { createDstLivesReporter } from './games/dontstarve/sessionLives';
import { IpcChannel, lanHostWarning, forgeHostBlock, FORGE_HOST_BLOCKED, type LanState, type BotStatus, type LogBatch, type WizardProgressEvent, type ExpansionProgressEvent, type GenProgressEvent, type VisionCapability, type ChatMessage, type SpokenLineContext } from '../shared/ipc';
// bootstrap()'s pre-window steps (261201, launch speed). Static on purpose so
// bootstrap reaches createMainWindow without yielding to the event loop; see
// the note at the top of bootstrap(). All but sessionStore (3 KB, electron +
// fs + paths only) were already in this module's static graph.
import { noteLaunch, readInstalledAt } from './firstLaunch';
import { paths as bootPaths } from './paths';
import { setInstalledAt } from './creditWall';
import { setStorageAdapter } from './auth/supabaseClient';
import { createSessionStorageAdapter } from './auth/sessionStore';

// The app name + userData (and the SEI_DEV_USERDATA dev override) are set in
// boot.ts, before the single-instance lock.

// Register the `sei-portrait://` privileged scheme that serves locally-stored
// character portraits to the renderer. MUST run before app 'ready'; the request
// handler is attached in bootstrap() once userData/paths are resolved.
// sei-room:// (261104, SeiLink room art packs) is registered in the same call:
// Electron takes only one registerSchemesAsPrivileged per app.
registerPortraitScheme([{ ...SEILINK_SCHEME_PRIVILEGES, privileges: { ...SEILINK_SCHEME_PRIVILEGES.privileges } }]);

// Backseat (260728): ask Chromium for the macOS system-audio loopback path.
// MEASURED NOT TO WORK on macOS 26.4 / Electron 42 / Chromium 148 — the track
// is created and labelled "System audio" but carries digital silence, in every
// request shape. Electron documents `loopback` as Windows-only and that matches
// reality. The switches are left in because they cost nothing, they are the
// documented path, and the day Chromium fixes it macOS gains audio with no code
// change. Until then macOS falls back to a virtual audio device if the player
// has one (see captureController.findLoopbackDevice), else video-only.
// 261024: every enable-features flag goes in this ONE switch. Chromium keeps
// only the last value of a repeated switch, so the SharedArrayBuffer switch
// that used to be appended separately below silently dropped these two.
// SharedArrayBuffer (voice calls, 260705): lets the local Whisper dictation
// (onnxruntime WASM in a worker) run multi-threaded. Chromium normally gates
// SAB behind cross-origin isolation (COOP/COEP headers), which our
// file://-served renderer can't opt into; the flag re-exposes it. Safe here:
// the renderer only loads our own bundled content. Must be set before ready.
app.commandLine.appendSwitch(
  'enable-features',
  'MacSckSystemAudioLoopbackOverride,MacLoopbackAudioForScreenShare,SharedArrayBuffer',
);

const logger = {
  info: (m: string) => console.log(`[sei] ${m}`),
  warn: (m: string) => console.warn(`[sei] ${m}`),
  error: (m: string) => console.error(`[sei] ${m}`),
};

let mainWindow: BrowserWindow | null = null;
// Boot safety (261031): the updater and the boot guard reach the window through this.
setMainWindowGetter(() => mainWindow);
/** bootstrap() has run (or is running). A second run throws, see openMainWindowAgain. */
let bootstrapStarted = false;
/** bootstrap() made its main window; before that, a reopen leaves it to bootstrap. */
let firstWindowMade = false;
// Update splash (261030): shown from whenReady only on the launch right after
// Update.exe restarted Sei, closed when the main window first paints (or by
// the failsafe timer). A normal launch has none (product call 261108).
let splashWindow: BrowserWindow | null = null;
let latestLanState: LanState = { kind: 'closed' };
// Game adapters (M0, 260908): the Minecraft GameModule wraps the LAN watcher;
// latestLanState is kept in sync from its world:state pushes for the callers
// (diagnostics, the chat surface) that still read the Minecraft-shaped state.
const minecraftModule = createMinecraftGameModule();
registerGameModule(minecraftModule);
// Don't Starve Together (game-adapters M2, 260908): the discovery listener
// + install + summon handoff module. Its watcher binds the fixed loopback
// port when the watchers start below; `GAME_CATALOG.available` stays false
// until the live checklist passes, so registering here lights no tile.
const dontstarveModule = createDontStarveGameModule();
registerGameModule(dontstarveModule);
// Stardew Valley (game-adapters M1, 260908): hello watcher + install/launch.
// Registering does not light the picker tile (GAME_CATALOG.available flips
// after the live checklist).
registerGameModule(createStardewGameModule({ logger }));
let watchersRunning = false;
let supervisor: ReturnType<typeof createBotSupervisor> | null = null;
// Loopback HTTP server serving persona skin PNGs to
// CustomSkinLoader on the host's MC client. Bound on boot (port 0 → OS-chosen
// ephemeral) so the supervisor + IPC layer can hand the baseUrl out via the
// injected closures below.
let skinServer: { baseUrl: string; port: number; stop: () => Promise<void> } | null = null;
// Loopback HTTP server that handles Supabase auth-callback redirects
// (email verification in plan 10-04; Google OAuth in plan 10-05). Bound on
// a fixed port (54321) to localhost only. Lifecycle joined to the
// before-quit cleanup chain.
let loopbackAuthServer: { url: string; stop: () => Promise<void> } | null = null;

/** How long after the page loads held updater pushes wait for the ready ping. */
const UPDATE_PUSH_FALLBACK_MS = 15_000;

// 261123 launch speed: the main window is created before the IPC handlers are
// registered, and its preload holds every renderer call until this answers
// (preload/mainReadyGate.ts). Opened right after registerIpcHandlers.
let openIpcGate: () => void = () => {};
const ipcGate = new Promise<void>((resolve) => {
  openIpcGate = resolve;
});
ipcMain.handle(IpcChannel.app.ipcReady, () => ipcGate);

function preloadPath(): string {
  // electron-vite outputs preload to dist/preload/index.cjs relative to dist/main/index.js.
  // .cjs extension is required because package.json sets "type": "module", which would
  // otherwise force Node to load the preload as ESM and crash on its require() calls.
  return path.join(__dirname, '../preload/index.cjs');
}

function rendererTarget(): string {
  // electron-vite sets ELECTRON_RENDERER_URL in dev (http://localhost:<port>)
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    return process.env.ELECTRON_RENDERER_URL;
  }
  return path.join(__dirname, '../renderer/index.html');
}

/** Account switch (260926): close every open call from main (see accountSwitchCalls.ts).
 *  261023: also the quit and renderer-gone paths, with their own reason. */
async function endVoiceCallsFromMain(reason: string): Promise<void> {
  // Static import: endCallsForAccountSwitch closes the calls synchronously
  // before its first await, which the renderer sweep below relies on (it
  // clears the call flags right after).
  await endCallsForAccountSwitch(reason, {
    setVoiceCall: (id, onCall) => supervisor?.setVoiceCall(id, onCall),
    closeOverlay: closeCallOverlay,
    capture,
    emitCallSession,
    onClosed: (id, connectedMs, goodbye) => nextStepForMainClosedCall(reason, id, connectedMs, goodbye),
  });
}

/**
 * 261107 (O2 reach): the "next time" check for a call main closed itself
 * (nextStepReach.ts mainClosedCallRoute). Closing the window is a common way
 * to end a call, and it used to run no check on any platform. Synchronous up
 * to the check it starts, so the Windows quit that follows the window close
 * still finds the pending file written.
 */
function nextStepForMainClosedCall(reason: string, id: string, connectedMs: number, goodbye: GoodbyeNote): void {
  if (goodbye.nextStepHook) reportGoodbyePlanSaved({ characterId: id, surface: 'call' }, capture);
  const route = mainClosedCallRoute({
    reason,
    platform: process.platform,
    companionEnded: goodbye.companionEnded,
    inGame: onlineIds.has(id) || playStartedAt.has(id),
  });
  const notRun = { characterId: id, surface: 'call' as const, endReason: reason, durationMs: connectedMs };
  if (route.kind === 'check') {
    void startCallNextStep(id, connectedMs);
  } else if (route.kind === 'persist') {
    const kept = persistQuitSession({ characterId: id, surface: 'call', durationMs: connectedMs, endedAt: Date.now() });
    reportNextStepNotRun({ ...notRun, outcome: kept ? 'deferred' : 'trivial' }, capture);
  } else if (route.kind === 'report') {
    reportNextStepNotRun({ ...notRun, outcome: route.outcome, saved: goodbye.nextStepHook }, capture);
  }
}

/**
 * Voice calls (260705): a call cannot survive its renderer — the mic and
 * audio playback live there. Sweep the call flags on any main-frame
 * navigation (incl. reload/HMR) and on renderer death, telling any live bot
 * to resume normal in-game chat; without this a mid-call reload leaves the
 * bot muted in minecraft chat forever.
 */
function sweepVoiceCalls(reason: 'window_closed' | 'renderer_gone' | 'renderer_reload'): void {
  // 261023: the calls this renderer was driving end here, and its hang-up
  // report never comes, so voice_call_ended (and the call row) used to be
  // lost for every call that ended this way. Main closes them first with the
  // reason, the same path as an account switch, then clears the flags.
  // Runs synchronously up to its first await (see endVoiceCallsFromMain).
  if (activeCallIds().length > 0) void endVoiceCallsFromMain(reason).catch(() => {});
  for (const id of activeCallIds()) supervisor?.setVoiceCall(id, false);
  clearAllCalls();
  // The overlay belongs to the call the (now-gone) renderer was driving.
  closeCallOverlay();
  // Backseat capture lives entirely in the renderer (getDisplayMedia, the
  // ring buffer, the recorders), so a renderer that navigated or died has
  // taken the session's eyes with it. Leaving the session open would keep
  // main waiting on ticks that can never arrive.
  void import('./backseat/backseatService')
    .then((m) => m.clearAllBackseat(reason))
    .catch(() => {});
}

/** 261104 SeiLink: a click on her desktop wallpaper (or the dock), waiting for a main window to come up (macOS). */
let pendingSeilinkOpen: { channel: string; payload: unknown } | null = null;

/**
 * From the desktop: bring Sei forward and open her chat (a click on her) or
 * her room editor in the app window (the desktop editor goes through
 * seilink/stageFlow.ts). `payload` is the push's one argument.
 */
function openFromSeilink(channel: string, payload: unknown): 'focused' | 'reopened' | 'deferred' {
  const w = mainWindow;
  // 261107: a hidden login launch counts this as opened from her room.
  noteRevealVia('room');
  if (w && !w.isDestroyed()) {
    if (process.platform !== 'linux') w.setOpacity(1);
    if (w.isMinimized()) w.restore();
    if (!w.isVisible()) w.show();
    // The click landed in the host process, so Sei is not the active app.
    if (process.platform === 'darwin') app.focus({ steal: true });
    w.focus();
    w.webContents.send(channel, payload);
    return 'focused';
  }
  // macOS keeps running with no window: make one, like a Dock click, and open the chat once
  // its UI says it is listening (app:renderer-ready).
  pendingSeilinkOpen = { channel, payload };
  if (process.platform === 'darwin') app.focus({ steal: true });
  if (mainWindow === null) {
    openMainWindowAgain();
    return 'reopened';
  }
  return 'deferred';
}

/**
 * A bootstrap() that threw, from the launch or from a Dock reopen before it
 * ran (261123 review: the reopen used to only log, which left the early
 * window on its splash with every IPC call queued for good).
 */
function onBootstrapFailed(err: unknown): void {
  logger.error(`bootstrap failed: ${(err as Error)?.message ?? String(err)}`);
  openIpcGate();
  markProfileScopeReady();
  // A failed start, not a clean quit (crashReporting.ts). Before the
  // boot guard: in a packaged build it relaunches Sei at once.
  markStartFailed();
  // Packaged: counted, and Sei starts again (safe mode after two in a
  // row). Dev: logged only, then exit as before.
  reportStartupFailure('bootstrap', err);
  app.exit(1);
}

/**
 * macOS: the last window was closed and Sei kept running; the Dock icon or a
 * click on her desktop room asks for a window again. Before the first
 * bootstrap that is bootstrap(). After it, ONLY the window is made again:
 * everything else bootstrap() set up is still live (the Supabase storage
 * adapter, protocol handlers, every IPC handler, the bot supervisor), and
 * running it a second time threw on the first of those (step 0,
 * SUPABASE_CLIENT_ALREADY_CREATED; protocol.handle on an already handled
 * scheme), so no window came back at all.
 */
function openMainWindowAgain(): void {
  if (!bootstrapStarted) {
    bootstrap().catch(onBootstrapFailed);
    return;
  }
  // Still booting: bootstrap makes the window (and the pending SeiLink open waits for it).
  if (!firstWindowMade) return;
  try {
    reopenMainWindow();
  } catch (err) {
    logger.error(`reopen window failed: ${(err as Error).message}`);
  }
}

/**
 * 261120: a click on a cap notice's OS notification (capNotices.ts). Bring the
 * app window forward wherever it is (hidden by the desktop stage, minimized,
 * behind a game) or make one (macOS keeps running with none). The notice
 * itself is waiting there: the renderer reads it back on mount.
 */
function revealMainWindowForNotice(): void {
  if (process.platform === 'darwin') app.focus({ steal: true });
  const w = mainWindow;
  if (w && !w.isDestroyed()) {
    if (process.platform !== 'linux') w.setOpacity(1);
    if (w.isMinimized()) w.restore();
    if (!w.isVisible()) w.show();
    w.focus();
    return;
  }
  openMainWindowAgain();
}

/** The latest cap notification, held so it is not garbage collected before a click. */
let capNotification: Notification | null = null;

function installCapNoticeDeps(): void {
  installCapNotices({
    now: () => Date.now(),
    mainWindow: () => mainWindow,
    notificationSupported: () => Notification.isSupported(),
    showNotification: (text, onClick) => {
      const n = new Notification({ title: text.title, body: text.body });
      n.on('click', onClick);
      n.on('failed', (_e, error) => logger.warn(`[sei/cap-notice] notification failed: ${error}`));
      capNotification = n;
      n.show();
    },
    requestAttention: () => {
      if (process.platform === 'darwin') {
        app.dock?.bounce('informational');
        return;
      }
      const w = mainWindow;
      if (process.platform === 'win32' && w && !w.isDestroyed() && !w.isFocused()) {
        w.flashFrame(true);
        w.once('focus', () => {
          if (!w.isDestroyed()) w.flashFrame(false);
        });
      }
    },
    revealMainWindow: revealMainWindowForNotice,
    uiLanguage: async () => {
      const { loadConfig } = await import('./configStore');
      return (await loadConfig()).ui_language;
    },
    log: (m) => logger.info(m),
  });
  // Dev only: SEI_DEV_CAP_NOTICE=wall|spend raises that notice once, a few
  // seconds after launch, so the whole path (push, modal or banner, OS
  // notification, replay into a reopened window) can be checked without a
  // spent account. SEI_DEV_CAP_NOTICE_HIDE=1 hides the window first (the
  // "Sei not in front" case) and brings it back the way a notification click
  // does after SEI_DEV_CAP_NOTICE_REVEAL_MS. Never in a packaged build.
  const devNotice = !app.isPackaged ? process.env.SEI_DEV_CAP_NOTICE?.trim() : undefined;
  if (devNotice === 'wall' || devNotice === 'spend') {
    const delayMs = Number(process.env.SEI_DEV_CAP_NOTICE_DELAY_MS) || 8000;
    setTimeout(() => {
      logger.info(`[sei/cap-notice] dev trigger: ${devNotice}`);
      if (process.env.SEI_DEV_CAP_NOTICE_HIDE === '1' && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.hide();
        const revealMs = Number(process.env.SEI_DEV_CAP_NOTICE_REVEAL_MS) || 6000;
        setTimeout(() => {
          logger.info('[sei/cap-notice] dev trigger: reveal (as a notification click)');
          revealMainWindowForNotice();
        }, revealMs);
      }
      if (devNotice === 'wall') {
        emitCreditsHardStop({ reason: 'depleted' }, { surface: 'unknown' });
        return;
      }
      void import('./usage/llmUsageLedger').then((m) => m._emitSpendAlertForDev({ limitUsd: 5, spendMonthUsd: 5.12 }));
    }, delayMs);
  }
}

function reopenMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  const win = createMainWindow({ preloadPath: preloadPath(), indexHtmlUrlOrPath: rendererTarget() });
  mainWindow = win;
  wireMainWindowEvents(win);
  watchMainWindowShow(win);
  installPopupFrameGuards(win);
  // Auth pushes (and their replay on load) go to the new window.
  void import('./auth/authState')
    .then((m) => m.rebindAuthWindow(win))
    .catch((err) => logger.warn(`auth window rebind failed: ${(err as Error).message}`));
  logger.info('main window reopened');
}

function openSeilinkChat(characterId: string): 'focused' | 'reopened' | 'deferred' {
  return openFromSeilink(IpcChannel.seilink.openChat, characterId);
}

ipcMain.on(IpcChannel.app.rendererReady, (e) => {
  const pending = pendingSeilinkOpen;
  if (!pending || !mainWindow || mainWindow.isDestroyed() || e.sender !== mainWindow.webContents) return;
  pendingSeilinkOpen = null;
  mainWindow.webContents.send(pending.channel, pending.payload);
});

/**
 * Wire the lifecycle listeners the main window needs (extracted 260728).
 */
function wireMainWindowEvents(win: BrowserWindow): void {
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
    // Boot safety: judge an unjudged start now, not at a quit that may come
    // hours later (macOS stays running with no window).
    noteMainWindowClosed();
    // macOS keeps the app running when the last window closes; the call and
    // the share died with the window, so close them with that reason.
    sweepVoiceCalls('window_closed');
  });
  // Replay latest LAN state on did-finish-load so freshly-loaded renderer is in sync.
  win.webContents.on('did-finish-load', () => {
    replayWorldStates(win);
    // Updater pushes are held until the app UI says it is listening
    // (app:renderer-ready, boot.ts). Deliver them anyway if it never does.
    setTimeout(() => flushUpdatePushes(), UPDATE_PUSH_FALLBACK_MS).unref?.();
  });
  win.webContents.on('did-navigate', () => sweepVoiceCalls('renderer_reload'));
  win.webContents.on('render-process-gone', (_e, details) => {
    sweepVoiceCalls('renderer_gone');
    // Boot safety (261031): before the start has been judged good, a dead
    // renderer is a failed start (ignored afterwards). Not a 'clean-exit',
    // and not a 'killed' that comes with an OS shutdown (bootGuard.ts
    // rendererGoneVerdict).
    noteRendererGone(details.reason);
  });
  win.webContents.on('did-fail-load', (_e, errorCode, _desc, _url, isMainFrame) => {
    // -3 = ERR_ABORTED (a navigation replaced by another), not a failure.
    if (isMainFrame && errorCode !== -3) reportStartupFailure('renderer_load_failed');
  });
}

/** The latest LAN and world states, to a renderer that may have missed their pushes. */
function replayWorldStates(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  win.webContents.send(IpcChannel.lan.state, latestLanState);
  for (const mod of listGameModules()) {
    win.webContents.send(IpcChannel.world.state, mod.getWorldState());
  }
}

function broadcastLan(state: LanState): void {
  // Transition log (260703): broadcastLan only fires on CHANGE (the watcher's
  // emit gate), so this is one line per flip — enough to reconstruct exactly
  // what the companion/pill believed at any moment when triaging "Marv says my
  // open world is closed" reports.
  console.log(
    `[sei/lan] world ${state.kind}` +
    (state.kind === 'open' ? ` (port=${state.port}, motd=${JSON.stringify(state.motd)})` : ''),
  );
  latestLanState = state;
  // 260929: a Forge pre-gate refusal blocks automatic re-launches only while
  // the world it was about is still up; release it once the host changes.
  if (!forgeHostBlock(state.kind === 'open' ? state.host : undefined)) {
    clearSummonBlocksOfClass(FORGE_HOST_BLOCKED);
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IpcChannel.lan.state, state);
  }
}

/**
 * Game adapters (M0): every game module's watcher pushes here. Minecraft's
 * state also feeds the legacy lan:state channel (one release as an alias);
 * every game rides world:state.
 */
function broadcastWorld(state: WorldState): void {
  if (state.game === 'minecraft') {
    const { game: _g, ...lan } = state;
    broadcastLan(lan as LanState);
  } else {
    console.log(`[sei/world] ${state.game} world ${state.kind}`);
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IpcChannel.world.state, state);
  }
}

function worldStates(): WorldStates {
  const out: WorldStates = {};
  for (const mod of listGameModules()) out[mod.id] = mod.getWorldState();
  return out;
}

async function worldCheckNow(game: GameId): Promise<WorldState> {
  const mod = getGameModule(game);
  if (!mod) return { game, kind: 'unavailable' } as WorldState;
  try {
    return await mod.watcher.checkNow();
  } catch {
    return mod.getWorldState();
  }
}

/**
 * Current per-character bot status, maintained by broadcastStatus (idle drops
 * the key, everything else upserts — same shape the renderer keeps). Backs the
 * bot:get-statuses snapshot pull: status pushes only fire on TRANSITIONS, so a
 * renderer that (re)subscribes after 'online' — reload, dev HMR, late mount —
 * would otherwise never learn a session is live (260703).
 */
const currentStatuses = new Map<string, BotStatus>();

/**
 * Characters whose bot is fully ONLINE (spawned in-world), so a chat message can
 * be safely routed into that live session (task 4). A merely-'connecting' session
 * must NOT be routed to — it may never spawn, which would strand the chat's
 * typing indicator waiting for a reply that never comes.
 */
const onlineIds = new Set<string>();

/** Push a chat message (bot reply while in-game, or a system line) to the UI.
 * `speech` rides along on a streamed voice reply's per-sentence pushes so the
 * renderer can hand TTS the line's place in its reply (see ChatMessagePush). */
function pushChatMessage(characterId: string, message: ChatMessage, speech?: SpokenLineContext): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IpcChannel.chat.message, { characterId, message, ...(speech ? { speech } : {}) });
  }
}

/** Persist a pushed chat message to the transcript, then surface it live. */
async function appendChatMessage(characterId: string, message: ChatMessage): Promise<void> {
  try {
    const { appendMessage } = await import('./chat/chatStore');
    await appendMessage(characterId, message);
  } catch (err) {
    console.warn(`[sei] failed to persist pushed chat message: ${(err as Error).message}`);
  }
  pushChatMessage(characterId, message);
}

// Play-session tracking: when a bot goes online we stamp the moment (and the
// game); when it leaves (idle/error) we post a Discord-style "You and X played
// <game> for Y" system row into that character's chat transcript. First-online
// wins so a mid-session backend-switch re-emit doesn't reset the clock.
const playStartedAt = new Map<string, { at: number; game: GameId }>();
/** 261011: Minecraft per-action outcome telemetry (mcActionTelemetry.ts). */
const mcSessionReporter = createMcSessionReporter(capture);
// 261104: DST deaths and respawns, folded into bot_session_ended.
const dstLivesReporter = createDstLivesReporter();
/** 260926: boot-phase props of the last summon-ready, consumed by the first-online capture. */
const pendingBootProps = new Map<string, Record<string, number | string | null>>();

/** Post the "You and <name> played <game> for <duration>" system row, then
 *  fire the rolling-summary fold like every other game surface does. */
async function emitPlaySession(
  characterId: string,
  durationMs: number,
  game: GameId,
  // 261113 (v0.7 D1): what happened in the session. The row waits for the
  // session end's recap when one is coming (playRecap.ts), else carries the
  // digest's last lines (playSummary.ts playStory).
  story: { digest?: SessionDigest | null; recap?: Promise<RecapWait> } = {},
): Promise<void> {
  const wait: RecapWait = story.recap ? await story.recap : { recap: null, outcome: 'not_run' };
  let name = 'your companion';
  let rowLanguage: 'zh' | undefined;
  let personaExpanded: string | undefined;
  try {
    const { getCharacter } = await import('./characterStore');
    const c = await getCharacter(characterId);
    if (c?.name) name = c.name;
    personaExpanded = c?.persona?.expanded;
    // 261116: the companion's resolved language (own pin, else the player's
    // language); a World character's creator pin no longer leaks in.
    const { companionLanguageFor } = await import('./companionLanguage');
    const { loadConfig } = await import('./configStore');
    if (c && companionLanguageFor(c, await loadConfig()).language === 'zh') rowLanguage = 'zh';
  } catch {
    /* fall back to the generic name */
  }
  // The game's proper name comes from its module (Minecraft: 'Minecraft').
  const gameName = getGameModule(game)?.displayName ?? (game === 'minecraft' ? 'Minecraft' : game);
  const row = buildPlayRow({
    name,
    gameName,
    game,
    durationMs,
    language: rowLanguage,
    recap: wait.recap,
    lines: story.digest?.lines ?? null,
  });
  // Stamped when it is written, not when the session ended (261123, review):
  // a chat line sent during the recap wait is already in the file, and the
  // transcript is append-only, so the row goes after it with a later ts. The
  // file order and the ts order then agree, which the fold's play-row marker
  // relies on (continuityCore.ts playFoldedTs). The row can read up to
  // RECAP_WAIT_MS after a line the player sent once the game had closed.
  await appendChatMessage(characterId, { id: randomUUID(), ...row, ts: Date.now() });
  capture('play_recap', playRecapProps({ characterId, game, event: row.event, checkOutcome: wait.outcome, facts: wait.facts, recapSaved: wait.recapSaved }));
  // Continuity OUT (CLAUDE.md contract): chess/draw/backseat fold after their
  // play row; the bot session was the one surface that never did, so its rows
  // only reached the rolling summary on the chat surface's next fold.
  try {
    const { foldIfDue } = await import('./chat/continuity');
    void foldIfDue(characterId, personaExpanded).catch(() => {});
  } catch {
    /* best-effort */
  }
}

/** Voice calls (260705): post the "You and <name> called for <duration>" row.
 *  Fired from the voice:call-state hang-up when the renderer reports how long
 *  the call was actually live (never for calls that failed to connect). */
async function emitCallSession(characterId: string, durationMs: number): Promise<void> {
  let name = 'your companion';
  let callLanguage: 'zh' | undefined;
  try {
    const { getCharacter } = await import('./characterStore');
    const c = await getCharacter(characterId);
    if (c?.name) name = c.name;
    // 261116: resolved like emitPlaySession above.
    const { companionLanguageFor } = await import('./companionLanguage');
    const { loadConfig } = await import('./configStore');
    if (c && companionLanguageFor(c, await loadConfig()).language === 'zh') callLanguage = 'zh';
  } catch {
    /* fall back to the generic name */
  }
  await appendChatMessage(characterId, {
    id: randomUUID(),
    role: 'system',
    text:
      callLanguage === 'zh'
        ? `你和${name}通话了${formatPlayDuration(durationMs, 'zh')}。`
        : `You and ${name} called for ${formatPlayDuration(durationMs)}.`,
    // A call is not a game, so it keeps its own verb; only the shared duration
    // phrasing is reused.
    ts: Date.now(),
    event: { kind: 'call', durationMs },
  });
}

/** Voice calls (260705): the companion hung up (end_call) — clear main-side
 *  call state and tell the renderer, which finishes speaking the goodbye then
 *  tears the call down (and reports connectedMs back for the call-log row). */
function endVoiceCallFromCompanion(characterId: string): void {
  void (async () => {
    try {
      // 260926: remembered until the renderer's report posts the row, so an
      // account switch in between can still close it in the right account.
      const { endCallFromCompanion } = await import('./voice/callState');
      endCallFromCompanion(characterId);
    } catch { /* state module unavailable — renderer teardown still proceeds */ }
  })();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IpcChannel.voice.callEnded, { characterId });
  }
}

// 260703: the "joined your world" system line was removed — the floating
// SummonedWidget is the live-session surface, so the chat row was redundant.

/**
 * Party redesign §2/§5: push the companion's current world action to the
 * renderer over `bot:action`. `name` null clears the verb (loop idle / session
 * ended). The renderer maps name+args to a presence phrase.
 */
function broadcastAction(
  characterId: string,
  name: string | null,
  args: Record<string, unknown> | undefined,
  ts: number,
): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IpcChannel.bot.action, { characterId, name, args, ts });
  }
}

/**
 * Close a live play session: post the "played for X" row and fire
 * `bot_session_ended`. The FIRST terminal status closes it (a kick loop's
 * error, then the exit's idle, report once). 260929: carries `reason` (plus
 * `error_class` / `kick_code`, see sessionEnd.ts) and `duration_s`; a session
 * that ended on an error also fires `bot_session_failed`, the post-join
 * counterpart of summon_failed. No-op when the session never went live.
 */
/** 261205: host pid of the world that closed under each character (see closePlaySession). */
const worldClosedPid = new Map<string, number | null>();

function closePlaySession(id: string, end: SessionEndProps, failed: boolean): void {
  // Taken before the live check so a session that never went live leaves
  // nothing behind for the next one.
  const dstLives = dstLivesReporter.take(id);
  const started = playStartedAt.get(id);
  if (started === undefined) return;
  playStartedAt.delete(id);
  const durationMs = Date.now() - started.at;
  const durationS = Math.round(durationMs / 1000);
  // 261011: Minecraft per-action outcome telemetry. This function runs once
  // per live session for every end path (stop, quit(), kick/error, crash exit,
  // app quit, account switch), so mc_session_actions goes out exactly once;
  // its compact summary also rides on bot_session_ended.
  const actionSummary = started.game === 'minecraft' ? mcSessionReporter.close(id, end.reason) : {};
  const digest = takeSessionDigest(id);
  const goodbye = consumeGoodbye(id, 'game');
  // 261013 (T119): the companion's goodbye left a plan, so record that it came
  // from this game for the Home "up next" card (homeNextStep.ts).
  if (goodbye.nextStepHook) {
    // 261020: or from the game its goodbye named (goodbyePlanPlace).
    updateHomeNextStep(id, async (dir) =>
      tagLatestPlan(dir, {
        ...goodbyePlanPlace({ surface: 'game', game: started.game }, goodbye.nextStepGame),
        line: goodbye.nextStepLine ?? null,
        names: await readPlayerLineNames(id),
      }),
    );
  }
  // One event name across games (the analytics dashboard sums playtime by
  // event name, keyed on `duration_ms`); `game` is the split.
  // 261205 (user feedback 5014439d): a Minecraft world that closed under the
  // companion. Is the Java process that hosted it still running ('alive' =
  // Minecraft left the world or hangs, 'gone' = it exited or crashed)? The
  // pid is kept so world_wait_ended can say whether the world came back in a
  // new process (host_restarted).
  const hostProps: { host_process?: 'alive' | 'gone' | 'unknown' } = {};
  if (started.game === 'minecraft' && end.reason === 'world_closed') {
    const pid = lastLanWorldPid();
    hostProps.host_process = hostProcessState(pid);
    worldClosedPid.set(id, pid);
  }
  capture('bot_session_ended', {
    character_id: id,
    duration_ms: durationMs,
    duration_s: durationS,
    game: started.game,
    ...actionSummary,
    ...hostProps,
    // 261104: respawns, deaths and last_death_cause (a game id); 261212:
    // migrations (followed the host to the other shard) and catchups.
    ...(started.game === 'dontstarve' ? dstLives : {}),
    ...end,
    // 261008: did the companion's goodbye set up a next session (retention).
    ...gameEndHookProps(goodbye),
  });
  // Deliberately no duration_ms: not a playtime event (not in SESSION_EVENTS),
  // and the ended event above already counts this time.
  if (failed) {
    capture('bot_session_failed', { character_id: id, duration_s: durationS, game: started.game, ...end });
  }
  if (goodbye.nextStepHook) reportGoodbyePlanSaved({ characterId: id, surface: 'game', game: started.game }, capture);
  // 261107 (O2 reach, nextStepReach.ts): every end either runs the check
  // below or reports why not, so next_step_checked covers every session end.
  // 261013 (T120): an app quit leaves no time for the check, so 'persist'
  // keeps what it needs (synchronous, a few KB, never throws) for the next
  // launch (quitNextStep.ts). A goodbye that ended it or set a plan skips it.
  const route = gameEndRoute({ reason: end.reason, companionGoodbye: goodbye.companionEnded || goodbye.nextStepHook });
  const notRun = { characterId: id, surface: 'game' as const, game: started.game, endReason: end.reason, durationMs };
  if (route.kind === 'persist') {
    const kept = persistQuitSession({
      characterId: id,
      surface: 'game',
      game: started.game,
      durationMs,
      endedAt: Date.now(),
      ...(digest ? { digest } : {}),
    });
    reportNextStepNotRun({ ...notRun, outcome: kept ? 'deferred' : 'trivial' }, capture);
  } else if (route.kind === 'report') {
    reportNextStepNotRun({ ...notRun, outcome: route.outcome, saved: goodbye.nextStepHook }, capture);
  }
  // 261011: the player ended it (Stop, closed the world), so no goodbye turn
  // set up a next session. One small background check after teardown decides
  // if there is a plan worth saving (playerEndNextStep.ts). Fire and forget:
  // it never delays this close, the bot's exit or the next summon.
  // 261113 (v0.7 D1): the same call also writes the session's recap, and the
  // play row waits for it (bounded, playRecap.ts) so it carries what happened.
  let recap: Promise<RecapWait> | undefined;
  if (route.kind === 'check') {
    const gameName = getGameModule(started.game)?.displayName ?? started.game;
    const ended = startSessionEnd({
      characterId: id,
      surface: 'game',
      game: started.game,
      activity: `playing ${gameName} with the player`,
      durationMs,
      lines: digest?.lines ?? [],
      playerLines: digest?.playerLines ?? 0,
      goalsGame: started.game,
      recap: true,
    });
    recap = awaitRecap(ended, { onSwitch: onScopeSwitchStart, switchPending: isScopeSwitchPending });
  }
  // Tracked (260926): an account switch stops the bots and then drains
  // this, so the row lands in the outgoing account's transcript. Registered
  // here, in the same tick as before, even when it waits for the recap.
  void trackScopedWrite(emitPlaySession(id, durationMs, started.game, { digest, recap })).catch(() => {});
}

/**
 * 261013 (T119): Home "up next" card bookkeeping (homeNextStep.ts) on the
 * character's memory dir, fire and forget. Tracked like the closing rows so
 * an account switch waits for it before the scope moves; a write that
 * changed something tells the renderer to re-read the card.
 */
function updateHomeNextStep(id: string, run: (memoryDir: string) => Promise<boolean>): void {
  void trackScopedWrite(import('./paths').then(({ paths }) => run(paths.memoryDir(id))))
    .then((changed) => {
      if (changed) noteHomeNextStepChanged(id);
    })
    .catch(() => {});
}

/**
 * 261011: a voice call the player hung up, outside a game session (an in-game
 * call is covered by that session's own end). The call's lines are the voice
 * rows of the chat transcript inside the call window.
 */
async function startCallNextStep(id: string, connectedMs: number): Promise<void> {
  try {
    const { readRecent } = await import('./chat/chatStore');
    const call = callDigestFromRows(await readRecent(id, 80), Date.now() - connectedMs - 30_000);
    await startPlayerEndNextStep({
      characterId: id,
      surface: 'call',
      activity: 'a voice call',
      durationMs: connectedMs,
      lines: call.lines,
      playerLines: call.playerLines,
    });
  } catch {
    /* best-effort, never surfaces */
  }
}

/**
 * 260929: app quit. analytics is flushed BEFORE the supervisor drains the
 * bots (before-quit), so the drain's idle statuses used to close sessions
 * into a shut-down client and a quit sent no bot_session_ended at all. Close
 * every live session here first; the later idle finds nothing to close.
 */
function endAllPlaySessionsForQuit(): void {
  for (const id of [...playStartedAt.keys()]) closePlaySession(id, { reason: 'app_quit' }, false);
}

/**
 * 261013 (T120): an out-of-game voice call still live at quit gets the same
 * deferred "next time" check as a game session (quitNextStep.ts). Its lines
 * are already in the chat transcript, so only the call window is kept.
 * Synchronous and never throws; an in-game call rides that game's session.
 */
function persistCallsForQuit(): void {
  const now = Date.now();
  for (const c of liveCallsNow(now)) {
    const notRun = { characterId: c.characterId, surface: 'call' as const, endReason: 'app_quit', durationMs: c.connectedMs };
    if (onlineIds.has(c.characterId) || playStartedAt.has(c.characterId)) {
      reportNextStepNotRun({ ...notRun, outcome: 'in_game' }, capture);
      continue;
    }
    const kept = persistQuitSession({ characterId: c.characterId, surface: 'call', durationMs: c.connectedMs, endedAt: now });
    // 261107: the call's voice_call_ended (app_quit) comes from main right after.
    reportNextStepNotRun({ ...notRun, outcome: kept ? 'deferred' : 'trivial' }, capture);
  }
}

function broadcastStatus(status: BotStatus): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IpcChannel.bot.status, status);
  }
  const id = (status as { characterId?: string }).characterId;
  if (!id) return;
  // A TRANSIENT error (BotStatus.error.transient) is advisory: the session is
  // still live (e.g. a mid-session backend switch to local with no key — the
  // bot stays connected and just 401s). It must NOT be treated as a session
  // end. We still upsert it into currentStatuses and forward it to the renderer
  // above (the model row should surface the "no key" error), but we leave
  // onlineIds and playStartedAt untouched so chat keeps routing to the live bot
  // and the eventual REAL end still reports the right total duration (260703).
  const transientError = status.kind === 'error' && status.transient === true;
  // Snapshot map for bot:get-statuses — mirror the renderer's summons-map
  // semantics ('idle' means the session is gone). A transient error still
  // upserts (renderer keeps showing the error over the still-live session).
  if (status.kind === 'idle') currentStatuses.delete(id);
  else currentStatuses.set(id, status);
  // Dashboard (260721): the session is gone — drop the cached telemetry so a
  // later summon never hydrates a stale snapshot (every game's cache).
  if (status.kind === 'idle') clearGameDashboard(id);
  if (transientError) return;
  // Track online-ness for chat routing (only route to a spawned bot).
  if (status.kind === 'online') onlineIds.add(id);
  else onlineIds.delete(id);
  // 261011: a new session starting yields the machine to it: a player-end
  // check still running on a local model for this character is aborted.
  if (status.kind === 'connecting' || status.kind === 'online') yieldToNewSession(id);
  // Play-session bookkeeping: stamp first-online, and on the terminal
  // idle/error post a "played for X" row (only if the bot was actually live).
  if (status.kind === 'online') {
    // 260828: a successful summon proves the pre-gate condition is gone —
    // release the auto-retry block (see summonGuard.ts).
    clearSummonBlock(id);
    if (!playStartedAt.has(id)) {
      const game: GameId = status.game ?? 'minecraft';
      playStartedAt.set(id, { at: Date.now(), game });
      clearSessionDigest(id); // 261011: nothing from an earlier session
      // 261013 (T120): this greeting moved on from an app-quit session.
      noteNewSessionForQuit(id);
      // 261013 (T119): this session's first-spawn greeting is told about the
      // saved plan, so the Home card stops offering it. 261020: unless the
      // plan is for a different game (that greeting was not told about it).
      updateHomeNextStep(id, (dir) => consumeNextStep(dir, Date.now(), { game }));
      if (game === 'minecraft') {
        const lanHost = latestLanState.kind === 'open' ? latestLanState.host : undefined;
        const hostWarning = lanHostWarning(lanHost);
        mcSessionReporter.online(id, {
          hostClient: lanHost?.client ?? null,
          modded: hostWarning === 'modded' || hostWarning === 'forge',
        });
      }
      // Analytics (260707): first-online is the "bot reached the world" signal.
      // 260926: the attempt's boot-phase breakdown (supervisor onSummonReady,
      // which fires just before this 'online' status), so dashboards can see
      // where cold-boot time goes on successful summons too.
      const bootProps = pendingBootProps.get(id) ?? {};
      pendingBootProps.delete(id);
      // 260929: which client hosted the world, so a Forge/modded join that
      // does succeed shows up (summon_failed already carries host_client).
      const hostProps =
        game === 'minecraft'
          ? { host_client: latestLanState.kind === 'open' ? latestLanState.host?.client ?? null : null }
          : {};
      capture('character_summoned', { character_id: id, game, ...bootProps, ...hostProps });
    }
  } else if (status.kind === 'connecting' && status.stage === 'waiting_world' && playStartedAt.has(id)) {
    // 261130 world wait: the live session's world closed and the companion is
    // waiting to rejoin. That session is over (the rejoin is a new one), but
    // it did not fail: no bot_session_failed, reason world_closed.
    closePlaySession(id, { reason: 'world_closed', rejoin_wait: true }, false);
    mcSessionReporter.settled(id);
    takeSessionDigest(id);
  } else if (status.kind === 'error' || status.kind === 'idle') {
    closePlaySession(id, sessionEndProps(status, { accountTeardown: isAccountTeardownActive() }), isSessionFailure(status));
    // 261011: a summon that never went live leaves no session to report; drop
    // any snapshot it posted so it cannot leak into the next session.
    mcSessionReporter.settled(id);
    // ...and the same for its conversation digest (closePlaySession already
    // took it when the session was live).
    takeSessionDigest(id);
    // 260720: the thin summon_failed capture that used to live here (terminal
    // error with no live session → character_id + reason) moved to the
    // supervisor's onSummonFailure wiring (see createBotSupervisor below),
    // which ships the same event name enriched with phase, exit code, and
    // redacted diagnostics. Capturing here too would double-count.
  }
}

/**
 * Phase 15 (D-10/VIS-03): forward the bot's vision-capability push to the
 * renderer over the dedicated `vision:capability` channel (parallel to
 * broadcastStatus). The renderer holds it in useUiStore.visionCapable so the
 * Settings auto-render toggle (15-05) can disable itself for a non-VLM provider.
 */
function broadcastVisionCapability(cap: VisionCapability): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IpcChannel.vision.capability, cap);
  }
}

function broadcastLog(batch: LogBatch): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IpcChannel.bot.logBatch, batch);
  }
}

// Wizard install progress push channel. The IPC handler
// for `wizard:install` forwards each `WizardProgressEvent` through here so
// the renderer's `window.sei.onWizardProgress(...)` subscription fires.
function broadcastWizardProgress(ev: WizardProgressEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IpcChannel.wizard.progress, ev);
  }
}

// Persona-expansion streaming progress push channel. The chars:save handler
// forwards each ExpansionProgressEvent through here so the renderer's
// `window.sei.onExpansionProgress(...)` subscription drives the creation
// progress bar.
function broadcastExpansionProgress(ev: ExpansionProgressEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IpcChannel.chars.expansionProgress, ev);
  }
}

// 260703 procgen — unique-companion generation stage-progress push channel. The
// gen:start handler forwards each GenProgressEvent through here so the renderer's
// `window.sei.onGenProgress(...)` subscription drives the generation ritual UI.
function broadcastGenProgress(ev: GenProgressEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IpcChannel.gen.progress, ev);
  }
}

function getLanPort(): number | null {
  return latestLanState.kind === 'open' ? latestLanState.port : null;
}

function getLanMotd(): string | null {
  return latestLanState.kind === 'open' ? latestLanState.motd : null;
}

/** Upper bound on ending the game surfaces at quit (their rows hit the disk). */
const QUIT_SURFACE_END_TIMEOUT_MS = 1500;
/**
 * 261123 (review): how long a quit waits for tracked writes (a game's play
 * row, released from its recap wait first) before the analytics flush.
 */
const QUIT_WRITE_DRAIN_MS = 1500;

/**
 * End chess, Draw! and backseat for a quit so each sends its `_ended` event
 * (reason 'app_quit') before the analytics flush. Bounded; never throws.
 */
async function endGameSurfacesForQuit(): Promise<void> {
  const ends = Promise.allSettled([
    (async () => (await import('./chess/chessService')).endAllChess('app_quit'))(),
    (async () => (await import('./draw/drawService')).endAllDraw('app_quit'))(),
    (async () => (await import('./backseat/backseatService')).endAllBackseat('app_quit'))(),
  ]);
  await Promise.race([ends, new Promise((resolve) => setTimeout(resolve, QUIT_SURFACE_END_TIMEOUT_MS))]);
}

/**
 * product call (261108): launch timing, now that no splash covers the start.
 * `app_window_shown {startup_ms, update_screen}` once per process, at the
 * first show of bootstrap's main window: `startup_ms` is process start to
 * that show (the window stays hidden until ready-to-show, so this is the
 * empty moment a user sees between the click and Sei). A hidden login launch
 * is skipped: its first show is whenever the user opens Sei.
 */
function noteStartupWindowShown(win: BrowserWindow): void {
  if (loginLaunch().isHidden()) return;
  const updateScreen = splashWindow !== null;
  win.once('show', () => {
    let creationTime: number | undefined;
    try {
      creationTime = app.getAppMetrics().find((m) => m.type === 'Browser')?.creationTime;
    } catch {
      /* process.uptime() stands in */
    }
    capture('app_window_shown', {
      startup_ms: msSinceProcessStart(Date.now(), creationTime, process.uptime()),
      update_screen: updateScreen,
      // 261123: per-phase marks, ms since process start (startupMarks.ts).
      ...startupMarkProps(),
    });
  });
}

/**
 * 261123 review: the window shows while bootstrap runs, with every renderer
 * IPC call held until ipc_ready. A launch still without it a minute after the
 * window showed is hung behind the splash: say so in the log and send one
 * shape-only event (held in analytics' pre-init queue until init runs).
 */
function watchIpcReadyAfterShow(win: BrowserWindow): void {
  win.once('show', () => {
    const timer = setTimeout(() => {
      const props = ipcReadySlowProps();
      if (!props) return;
      logger.warn(
        `startup: IPC handlers still not ready ${Math.round(IPC_READY_SLOW_MS / 1000)}s after the window showed (last phase: ${String(props.last_phase)})`,
      );
      capture(IPC_READY_SLOW_EVENT, props);
    }, IPC_READY_SLOW_MS);
    timer.unref?.();
  });
}

async function bootstrap(): Promise<void> {
  bootstrapStarted = true;
  markStartup('bootstrap_start');
  // 261201 launch speed: everything from here to createMainWindow is
  // synchronous (no await), so the window is made, and the renderer starts
  // loading, before main's event loop runs anything else queued at ready.
  // The big one was the system-proxy install (whenReady below): its undici
  // package import was ~80 ms of synchronous CJS loading here and much more on
  // a cold Windows start, and it used to land in the first await of this
  // block, in front of the window (261207, T652: the install no longer loads
  // undici). Keep this block free of awaits.
  // 0-pre. Install marker (260926). MUST be the first thing bootstrap does:
  //        it tells a fresh install from an existing one by probing for Sei
  //        state under userData, which every later step starts creating. The
  //        installer_first_launch event itself fires after analytics init
  //        (step 5b-ii). Never throws. See firstLaunch.ts.
  try {
    const kind = noteLaunch(bootPaths.userData(), app.getVersion());
    if (kind !== 'seen') logger.info(`install marker: ${kind}`);
    // 261005: install age for credit_wall_hit.ms_since_install.
    setInstalledAt(readInstalledAt(bootPaths.userData()));
  } catch (err) {
    logger.warn(`install marker failed: ${(err as Error).message}`);
  }

  // 0. Auth foundation — wire safeStorage-backed session storage into the
  //    Supabase client BEFORE any auth IPC handler can call getClient().
  //    This is the only legal point in the lifecycle to call setStorageAdapter
  //    (plan 10-01 throws SUPABASE_CLIENT_ALREADY_CREATED if called later).
  setStorageAdapter(createSessionStorageAdapter());

  // 261123 launch speed: the window is made here, before the scope, the
  // migrations and the services below, so the renderer bundle loads while
  // they run (it used to start only after them). The preload holds every
  // renderer call until registerIpcHandlers has run (app:ipc-ready,
  // preload/mainReadyGate.ts), so nothing reads data before the migrations
  // or calls a handler that does not exist yet. Nothing in this block reads
  // per-profile data.
  // 1c. Microphone permission (voice calls, 260707). Electron's default
  //     permission handler DENIES `media` requests in a packaged app, so
  //     getUserMedia in the renderer would reject before macOS TCC is ever
  //     consulted. Grant mic (and the check) for our own renderer content.
  //     Pairs with the NSMicrophoneUsageDescription + audio-input entitlement
  //     in the packaged build (see electron-builder.yml /
  //     build/entitlements.mac.plist).
  //     260929: the macOS "allow microphone" prompt is no longer raised here at
  //     boot, where it arrived before the player knew why Sei wanted a mic. It
  //     is asked on the first Call press instead (permissions/permissionsService
  //     requestMic, called from the voice store's startCall), and a denial gets
  //     a card with an Open Settings button (MicAccessCard).
  //     `clipboard-sanitized-write` must stay in the allowlist: installing these
  //     handlers replaces Electron's grant-all default, so without it every
  //     navigator.clipboard.writeText (all copy buttons) rejects with
  //     NotAllowedError. Clipboard *read* stays denied.
  {
    const allowMedia = (permission: string): boolean =>
      permission === 'media' ||
      permission === 'audioCapture' ||
      permission === 'microphone' ||
      permission === 'clipboard-sanitized-write';
    session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
      cb(allowMedia(permission));
    });
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowMedia(permission));
    if (process.platform === 'win32') {
      // 260709 — Windows never shows a per-app mic prompt for desktop apps:
      // getUserMedia either works silently or fails because the OS privacy
      // toggle ("Let desktop apps access your microphone") is off. There is
      // no askForMediaAccess on Windows, so we can only read the status and
      // leave a loud diagnostic; the renderer's MicAccessCard opens the
      // Settings page that fixes it.
      try {
        const micStatus = systemPreferences.getMediaAccessStatus('microphone');
        if (micStatus !== 'granted') {
          logger.warn(
            `microphone access status: ${micStatus}. Voice calls will fail until ` +
              `"Let desktop apps access your microphone" is enabled in Windows ` +
              `Settings (Privacy & security > Microphone).`,
          );
        }
      } catch {
        /* older Electron — getMediaAccessStatus unavailable; nothing to log */
      }
    }
  }

  // 2. Create main window
  //    Attach the sei-portrait:// request handler first so the renderer can
  //    resolve <img src="sei-portrait://…"> the moment it loads.
  registerPortraitProtocol();
  registerSeilinkProtocol();
  // 261120: cap notices outside the window (OS notification, replay).
  installCapNoticeDeps();
  markStartup('window_create_start');
  mainWindow = createMainWindow({
    preloadPath: preloadPath(),
    indexHtmlUrlOrPath: rendererTarget(),
    // 261107: a login launch loads the window hidden (seilink/loginLaunch.ts);
    // her room, the Dock or a second launch of Sei shows it.
    startHidden: loginLaunch().isHidden(),
    // Update splash: once the main window is ready, close the splash
    // immediately (no fade, 260729) before the first show, so the two never
    // overlap. The failsafe timer in whenReady covers a bootstrap that never
    // gets here.
    beforeFirstShow: async () => {
      if (splashWindow && !splashWindow.isDestroyed()) {
        const s = splashWindow;
        splashWindow = null;
        await closeSplashWindow(s);
      }
    },
  });
  markStartup('window_created');
  mainWindow.once('ready-to-show', () => markStartup('ready_to_show'));
  wireMainWindowEvents(mainWindow);
  watchMainWindowShow(mainWindow);
  noteStartupWindowShown(mainWindow);
  watchIpcReadyAfterShow(mainWindow);
  firstWindowMade = true;
  // Startup popup (261027): lock the operator page's iframe to sei.gg/popup/,
  // send its links (and any window.open) to the default browser, and let it
  // be framed despite sei.gg's X-Frame-Options. See popupFrameGuards.ts.
  installPopupFrameGuards(mainWindow);

  // Always-on-top call overlay (260706): a second frameless window driven by the
  // renderer's voice:overlay-set pushes. Init with the same preload + renderer
  // target so it can load the overlay-mode bundle.
  initCallOverlay({ preloadPath: preloadPath(), rendererUrlOrPath: rendererTarget() });

  // 261211 (T671): hand main's thread back once the window is made (its
  // commit and preload fetch go through it); bootYield.ts. The scope read
  // below already awaits a file read, so nothing new can run in between.
  await yieldToMainLoop();

  // 0a. Per-profile partitioning (260603) — determine the active scope from
  //     the persisted Supabase session BEFORE any per-account store is read or
  //     written. Signed in at boot → the account's UUID profile owns the
  //     existing data; signed out → the anonymous 'local' profile. The
  //     auth-event subscription (step 5b) re-points the scope on any later
  //     sign-in/out/swap, and initAuthState moves it when its own session
  //     load disagrees with this one.
  //     261029: read the stored session directly. getSession() is NOT a
  //     storage-only read: it refreshes an expired access token over the
  //     network (the usual state after a restart), and a refresh that failed
  //     here set 'local' under a session initAuthState then restored, which
  //     locked the user on the sign-in panel (see persistedSessionUserId).
  try {
    const { applyBootScope } = await import('./auth/bootScope');
    const bootScope = await applyBootScope({ warn: (m) => logger.warn(m) });
    logger.info(`active profile scope: ${bootScope ?? 'local'}`);
    markStartup('scope');
  } finally {
    // The updater (started before bootstrap, boot.ts) reads the beta-channel
    // preference once the scope is known.
    markProfileScopeReady();
  }

  // 0b. One-shot global→profile partition. Relocates a pre-existing install's
  //     global per-account data (config, characters, skins, portraits, memory,
  //     api key, sync queue, trackers) into the scope set above. Idempotent via
  //     profiles-partitioned.json. MUST run BEFORE the legacy migrations and
  //     default-seeding below so they operate on the profile-scoped layout.
  try {
    const { migrateGlobalToProfile } = await import('./profile/partitionMigration');
    await migrateGlobalToProfile();
  } catch (err) {
    logger.warn(`partition migration failed: ${(err as Error).message}`);
  }

  // 1. Migration before any character is summoned (D-10)
  try { await runFirstLaunchMigration(); }
  catch (err) { logger.warn(`migration failed: ${(err as Error).message}`); }

  // 1a. Slug→UUID rename (Phase 11 D-23). Idempotent via
  //     <userData>/migration-uuid-rename.json. MUST run BEFORE botSupervisor
  //     is wired (Pitfall 7: rename mid-summon would corrupt skinServer
  //     state) and BEFORE any cloud-mirror call could fire (Plan 11-07/08
  //     gate on isCloudWriteAllowed()). Runs AFTER runFirstLaunchMigration
  //     so a migrated sui/lyra/clawd carries its new UUID downstream into
  //     the seed step.
  try { await runUuidRenameMigration(); }
  catch (err) { logger.warn(`uuid-rename migration failed: ${(err as Error).message}`); }

  // 1b. 260707: sui/lyra/marv ship NO bundle baseline. They are ordinary
  // user-owned public World characters, delivered like any other public
  // character (World tab + cache-on-demand from their cloud rows). Fresh
  // installs hold no local copy at all; the only local-copy population left is
  // pre-0.4 installs that once seeded `is_default:true` copies.
  //
  // 1b-1. Convert any leftover local `is_default` copy of the three into the
  // normal owned/public World shape (is_default:false, owner =
  // DEFAULT_CHARACTERS_OWNER, kind:'custom', cloud_updated_at:null). After the
  // flip, cache-on-demand's refreshFromCloud pulls the authoritative persona /
  // portrait / skin from the cloud row on next open — no bundle re-assert
  // needed. Idempotent (state-gated heal + config.defaults_to_world_migrated);
  // a no-op on a fresh install that has no is_default files.
  try { await runDefaultsToWorldMigration(); }
  catch (err) { logger.warn(`defaults→world migration failed: ${(err as Error).message}`); }

  // 1b-4. First-launch UI language detection (260816, china-compat): a
  // Chinese system locale switches the UI to zh, once, only while the user
  // has never chosen a language. See localeDetect.ts for the exact rule.
  {
    const { applyLocaleDetection } = await import('./localeDetect');
    await applyLocaleDetection();
  }

  // 1b-3. Cloud-default self-heal. The signed-in→cloud default is written on the
  // sign-in TRANSITION only; a session-restore launch re-points the scope at
  // boot, so that transition never re-fires and a profile stuck on the schema
  // default 'local' (e.g. last signed in on a build predating the default) would
  // keep showing BYOK. Flip a signed-in, key-less 'local' profile to cloud-proxy
  // here. No-op for signed-out, already-cloud, or genuine BYOK (key present).
  try { const { ensureCloudDefaultForSignedIn } = await import('./apiKeyStore'); await ensureCloudDefaultForSignedIn(); }
  catch (err) { logger.warn(`ensureCloudDefaultForSignedIn failed: ${(err as Error).message}`); }

  // 1b-2. One-time backfill of the profile-wide cumulative playtime total from
  // existing characters' playtime_ms (so historical time shows in the UsageBar
  // tooltip). Idempotent via the `total_playtime_backfilled` config flag. Runs
  // after seeding (characters exist) and before botSupervisor is wired so no
  // session can race the read-modify-write.
  try {
    const { backfillTotalPlaytimeOnce } = await import('./configStore');
    await backfillTotalPlaytimeOnce();
  } catch (err) { logger.warn(`playtime backfill failed: ${(err as Error).message}`); }

  // 1c. Start the loopback skin HTTP server BEFORE any bot is
  // summoned — the bot supervisor passes the baseUrl into the bot init payload
  // (where the bot logs it for verification; CustomSkinLoader on the host's MC
  // client is the real consumer). Bind failure is non-fatal: the bot still
  // launches without custom skins, and the renderer's getSkinServerUrl IPC
  // throws SKIN_SERVER_PORT_TAKEN so the UI shows the relevant ERROR_COPY string.
  try {
    // Dev runs from a separate userData dir but shares this machine with any
    // packaged build; binding a distinct fixed port keeps the dev skin URL
    // stable and stops the two builds from starving each other onto unstable
    // ephemeral ports (the recurring "skin shows as Steve" / port-drift bug).
    skinServer = await createSkinServer(app.isPackaged ? {} : { port: SKIN_SERVER_DEV_PORT });
    logger.info(`skin server listening on ${skinServer.baseUrl}`);
  } catch (err) {
    logger.warn(`skin server failed to start: ${(err as Error).message}`);
    skinServer = null;
  }

  // 1d. Port-drift detection (now a FALLBACK / migration path).
  // The skin server normally binds a FIXED port (SKIN_SERVER_PREFERRED_PORT),
  // so its URL is stable across launches and this block is a no-op. It still
  // matters in two cases: (a) the fixed port was taken and the server fell
  // back to an ephemeral one, and (b) one-time migration of configs written
  // by an older ephemeral-port build (their stored port won't match the new
  // fixed port). If the wizard has been run before AND the current port
  // differs from the one persisted in wizardState, the CSL configs on disk
  // for previously-enabled installs point at a stale loopback URL and skins
  // won't load — rewrite them in place. Bounded by enabledInstallIds (≤ ~10);
  // each rewrite is a small atomic JSON write (≤ 1s typical).
  if (skinServer) {
    try {
      const wizardState = await loadWizardState();
      if (
        wizardState.hasRunOnce &&
        wizardState.lastSkinServerPort !== null &&
        wizardState.lastSkinServerPort !== skinServer.port
      ) {
        logger.info(
          `skin server port drift detected, rewriting ${wizardState.enabledInstallIds.length} CSL configs`,
        );
        // Lazy import — only loaded when drift is detected. Keeps the
        // bootstrap fast path (no drift on most launches) module-init free
        // of customSkinLoader's network-tracing dependencies.
        const { writeCustomSkinLoaderConfig } = await import('./customSkinLoader');
        const { scanMcInstalls } = await import('./mcInstallScan');
        // scanMcInstalls failing here used to abort the whole block via the
        // outer catch — silently leaving every CSL config frozen at a stale
        // port (the exact symptom: bot joins as Steve after a Sei restart).
        // Isolate it so the failure is logged distinctly and we don't persist
        // a new port we never actually wrote into any config.
        let installs;
        try {
          installs = await scanMcInstalls();
        } catch (err) {
          logger.warn(
            `port drift rewrite: scanMcInstalls failed (${(err as Error).message}); ` +
              `CSL configs left unchanged — skins may load from a stale port until the wizard is re-run`,
          );
          installs = null;
        }
        if (installs) {
        const byId = new Map(installs.map((i) => [i.id, i]));
        for (const installId of wizardState.enabledInstallIds) {
          const inst = byId.get(installId);
          if (!inst) {
            // User moved / deleted the MC dir between wizard runs. Skip
            // gracefully — the row will just disappear from the wizard UI
            // next time the user opens it.
            logger.warn(`port drift rewrite: install ${installId} no longer detected; skipping`);
            continue;
          }
          // Lunar installs were never written to (T3 short-circuits in
          // processOneInstall); nothing to rewrite at boot either.
          if (inst.kind === 'lunar') continue;

          // Same loader-kind decision as wizard.ts: vanilla → fabric;
          // CurseForge → detected loader (fabric or forge), default forge.
          const loaderKind: 'fabric' | 'forge' =
            inst.kind === 'vanilla' ? 'fabric' : (inst.loader === 'fabric' ? 'fabric' : 'forge');
          // 260518-o1k T5: targetDir matches the wizard's placement rule —
          // vanilla writes config into the isolated <.minecraft>/sei/ dir;
          // CurseForge writes into the instance dir (unchanged). Without
          // this, port-drift rewrites would target the OLD vanilla-shared
          // config location and the launched Sei profile would still load
          // a stale port from the new gameDir-located config.
          const targetDir =
            inst.kind === 'vanilla' ? path.join(inst.path, 'sei') : inst.path;
          try {
            await writeCustomSkinLoaderConfig({
              targetDir,
              loaderKind,
              skinServerBaseUrl: skinServer.baseUrl,
            });
            logger.info(`port drift rewrite: ${installId} → ${skinServer.baseUrl}`);
          } catch (err) {
            // Best-effort — config dir might be read-only or the install
            // might be on an unmounted drive. The user can rerun the wizard
            // from settings to fix this manually.
            logger.warn(`port drift rewrite: ${installId} failed: ${(err as Error).message}`);
          }
        }
          // Persist the new port so the next launch (if no further drift) is
          // a no-op rather than re-rewriting the same configs. Only after a
          // successful scan — otherwise we'd record a port that no config
          // actually points at.
          await saveWizardState({ ...wizardState, lastSkinServerPort: skinServer.port });
        }
      }
    } catch (err) {
      // Non-fatal — bot still launches, just the configs may be stale. User
      // can re-run the wizard from Settings to fix it manually.
      logger.warn(`port drift detection failed: ${(err as Error).message}`);
    }
  }

  markStartup('migrations');

  // 3. World watchers (D-21 — single instance per game for the whole app
  // session). Minecraft's is the LAN watcher behind its GameModule.
  for (const mod of listGameModules()) mod.watcher.start({ onUpdate: broadcastWorld });
  watchersRunning = true;
  // 261211 (T671, launch speed): from here to registerIpcHandlers used to be
  // one uninterrupted stretch (each `await import()` loads its chunk
  // synchronously and resolves in microtasks), and a preload request from the
  // main window waited for all of it. Yield between the steps so it is
  // answered within one step (bootYield.ts). Every state in between is one
  // the rest of main tolerates: the watchers' pushes only broadcast, the
  // supervisor and services are null-safe until set, and the renderer's
  // calls stay held until ipc_ready.
  await yieldToMainLoop();

  // 261011: the player-end "next time" check's main-only bindings.
  try {
    const [{ paths }, { providerTimeoutMs }] = await Promise.all([import('./paths'), import('./llm')]);
    bindPlayerEndRuntime({ memoryDir: paths.memoryDir, providerTimeoutMs, isOnline: () => net.isOnline() });
    // 261013 (T120): sessions an app quit ended are checked on the next launch.
    bindQuitNextStepRuntime({
      memoryDir: paths.memoryDir,
      memoryRoot: () => path.join(paths.profileRoot(), 'memory'),
      activityFor: (game) => `playing ${getGameModule(game as GameId)?.displayName ?? game} with the player`,
    });
  } catch (err) {
    logger.warn(`player-end next step bind failed: ${(err as Error).message}`);
  }
  // 261013 (T119): a plan saved, tagged or used up re-reads the Home card.
  bindHomeNextStepNotifier((characterId) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IpcChannel.home.nextStepChanged, { characterId });
    }
  });

  // 4. Bot supervisor
  supervisor = createBotSupervisor({
    getLanPort,
    getLanMotd,
    getLanHost: () => (latestLanState.kind === 'open' ? latestLanState.host : undefined),
    sendStatus: broadcastStatus,
    // Phase 15 (D-10/VIS-03): forward the bot's vision-capability push to the
    // renderer over the dedicated vision:capability channel.
    sendVisionCapability: broadcastVisionCapability,
    // Task 4 — a live in-game bot replied to a message routed in from the chat.
    // Persist it to the transcript and surface it live (same as a normal reply).
    onBotChat: (characterId, text) => {
      const trimmed = (text ?? '').trim();
      if (!trimmed) return;
      void appendChatMessage(characterId, {
        id: randomUUID(),
        role: 'companion',
        text: trimmed,
        ts: Date.now(),
        // An in-game say() routed up while a call is open (or in the brief grace
        // after hang-up) is a call line: SPOKEN and hidden from the chat thread
        // like every other call line (ChatMessage.voice). The grace stops a reply
        // the bot began mid-call but finished a beat after hang-up from leaking
        // into the DM (the "she answered in DM after the call ended" report).
        ...(wasCallRecentlyActive(characterId) ? { voice: true } : {}),
      });
    },
    // Party redesign §2/§5 — the live bot's current world action (verb line).
    onBotAction: broadcastAction,
    // Dashboard (260721) — telemetry snapshots from the live bot, dispatched
    // on snapshot.game (Minecraft → mcDashboardService → mcdash:snapshot;
    // other games → gamedash:snapshot). Validated before the renderer sees it.
    onDashboard: publishGameDashboardSnapshot,
    onActionStats: (characterId, stats) => mcSessionReporter.stats(characterId, stats),
    onDstLives: (characterId, raw) => dstLivesReporter.note(characterId, raw),
    // 261011: the session's recent conversation, kept in memory for the
    // player-end next-step check (never sent to analytics).
    onSessionDigest: (id, raw) => {
      noteSessionDigest(id, raw);
      // 261013 (T120): the final digest a bot posts while quit drains it.
      refreshQuitDigest(id, raw);
    },
    sendLog: broadcastLog,
    // Hand the skin server's baseUrl into each bot init payload.
    // Closure-via-getter so a later restart of the skin server (port-drift
    // recovery) is observable by subsequent summons.
    getSkinServerBaseUrl: () => skinServer?.baseUrl ?? null,
    // Pre-flight gate (260724): block a cloud-proxy summon when the account is
    // over its weekly limit with no extra credits left, so the bot never joins
    // the world to idle. cloudOverLimit self-guards (no-session / BYOK / errors
    // → false), so the dynamic import is the only thing we defend against here.
    cloudOverLimit: async () => {
      try {
        const { cloudOverLimit } = await import('./cloud/proxyClient');
        return await cloudOverLimit();
      } catch {
        return false;
      }
    },
    emitHardStop: emitCreditsHardStop,
    // 261207 (T643a) persona moderation: a flagged character never forks a
    // cloud bot, and a proxy refusal mid-session raises the same popup.
    personaAllowed: async (id) => {
      try {
        const { personaCloudAllowed } = await import('./cloud/personaModeration');
        return await personaCloudAllowed(id, 'game');
      } catch {
        return true;
      }
    },
    onPersonaFlagged: (id, reason) => {
      void import('./cloud/personaModeration')
        .then((m) => m.notePersonaFlaggedByProxy(id, { reason }, 'game'))
        .catch(() => {});
    },
    // Voice calls (260705): lets summon-ready re-apply an open call to a bot
    // that spawned mid-call (launch()-from-a-call handoff).
    isVoiceCallActive: isCallActive,
    // Voice calls (260705): the in-game bot called end_call() — hang up the
    // player's call (the renderer finishes speaking the goodbye first).
    onCallEndRequested: endVoiceCallFromCompanion,
    // P0 failed-summon diagnostics (260720): ship a REDACTED diagnostic to
    // PostHog at each terminal summon failure. Replaces the old thin
    // summon_failed capture in broadcastStatus — same event name for dashboard
    // continuity (`reason` kept as a legacy alias of error_class), now with
    // phase, exit code, redacted stderr/stdout tails, and MC/world context.
    // Note summon_phase == 'mid_session' rows are post-summon crashes; filter
    // them out of summon-failure-rate insights.
    // 260926: stash the boot breakdown for the character_summoned capture in
    // broadcastStatus (the 'online' status follows synchronously).
    onSummonReady: (characterId, bootProps) => {
      pendingBootProps.set(characterId, bootProps);
    },
    // 261130 world wait: a summon waiting for its world, or a live session
    // whose world closed waiting to rejoin. Funnel: world_wait_started, then
    // world_wait_ended (world_opened, outcome joined / gave_up / cancelled /
    // join_failed). Shape only.
    onWorldWait: (ev) => {
      if (ev.phase === 'started') {
        capture('world_wait_started', { character_id: ev.characterId, game: ev.game, trigger: ev.trigger });
        return;
      }
      // 261205: did the world come back in a new Minecraft process (it was
      // restarted: a crash or the player closed the game) or the same one?
      const closedPid = worldClosedPid.get(ev.characterId);
      worldClosedPid.delete(ev.characterId);
      const reopenedPid = ev.worldOpened ? lastLanWorldPid() : null;
      const restartProps =
        ev.game === 'minecraft' && ev.trigger === 'world_closed' && closedPid != null && reopenedPid != null
          ? { host_restarted: closedPid !== reopenedPid }
          : {};
      capture('world_wait_ended', {
        character_id: ev.characterId,
        game: ev.game,
        trigger: ev.trigger,
        outcome: ev.outcome,
        world_opened: ev.worldOpened,
        wait_ms: ev.waitMs,
        wait_bucket: worldWaitBucket(ev.waitMs),
        ...(ev.errorClass ? { error_class: ev.errorClass } : {}),
        ...restartProps,
      });
    },
    onSummonFailure: (info) => {
      // 260828 retry-loop guard: a pre-gate refusal is deterministic — arm the
      // auto-retry block so the launch() tool and the voice launch honors stop
      // re-attempting it (manual Summon clicks clear it; see summonGuard.ts).
      // Synchronous and before the async capture so the block is armed even if
      // analytics is disabled or the dynamic imports fail.
      // 261130: a world-wait give-up is not one: the player only has to open
      // the world, and the next launch() should wait again, not be refused.
      if (info.phase === 'pre_gate' && !WORLD_NOT_OPEN_CLASSES.has(info.errorClass)) {
        notePreGateFailure(info.characterId, info.errorClass);
      }
      void (async () => {
        try {
          const { buildSummonDiagnostic } = await import('./diagnostics');
          const { captureDiagnosticThrottled, isSignedInAnalytics } = await import('./analytics');
          const diag = buildSummonDiagnostic(info, {
            lan: latestLanState,
            signedIn: isSignedInAnalytics(),
            packaged: app.isPackaged,
          });
          // 260828: identical consecutive failures (same character + class +
          // phase) collapse to one event per window, carrying repeat_count, so
          // a retry loop cannot flood the dashboard (56 events/13min incident).
          captureDiagnosticThrottled(
            'summon_failed',
            `${info.characterId}:${info.errorClass}:${info.phase}`,
            {
              character_id: info.characterId,
              reason: info.errorClass,
              ...diag,
            },
          );
        } catch (err) {
          logger.warn(`summon diagnostic capture failed: ${(err as Error).message}`);
        }
      })();
    },
  });

  // 4b. Per-profile scope switcher (260603). Re-points the local data scope
  //     and tears down the bot when the auth-event subscription (step 5b)
  //     reports a sign-in / sign-out / account swap. Wired here so it has the
  //     supervisor + window before initAuthState can fire an auth event.
  await yieldToMainLoop();
  {
    const { initProfileScope } = await import('./profile/profileScope');
    initProfileScope({
      supervisor,
      getMainWindow: () => mainWindow,
      endVoiceCalls: endVoiceCallsFromMain,
      // 261013 (T120): the new account's sessions an app quit ended.
      onScopeSwitched: () => {
        // 261107: not on a login launch until Sei is opened (no LLM call at login).
        afterLoginReveal(() => void runPendingQuitNextSteps());
        // 261104 SeiLink: config is per profile; bring back whoever moved in on this one.
        void restoreSeilinkHost();
        void import('./seilink/desktopLines').then((m) => m.resetDesktopLineBudget()).catch(() => {});
      },
    });
  }

  // Chess minigame (260710): module-state deps for src/main/chess/chessService.
  // Mutually exclusive with Minecraft (isSummoned gate); state + download
  // progress push straight to the main window.
  await yieldToMainLoop();
  {
    const { initChessService } = await import('./chess/chessService');
    initChessService({
      pushState: (state) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IpcChannel.chess.state, state);
        }
      },
      pushDownload: (p) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IpcChannel.chess.download, p);
        }
      },
      pushChatMessage,
      isSummoned: (id) => supervisor?.isActive(id) ?? false,
      // Chess session logs ride the same batched channel as bot logs, so the
      // in-app developer console (LogsBar) shows [chess] lines live.
      pushLog: broadcastLog,
    });
  }

  // Draw! minigame (260727): module-state deps for src/main/draw/drawService.
  // Mutually exclusive with Minecraft (isSummoned gate), same as chess. The
  // snapshot request is a push the renderer answers over draw:snapshot.
  await yieldToMainLoop();
  {
    const { initDrawService } = await import('./draw/drawService');
    const send = (channel: string, payload: unknown): void => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(channel, payload);
      }
    };
    initDrawService({
      pushState: (state) => send(IpcChannel.draw.state, state),
      pushAiStroke: (s) => send(IpcChannel.draw.aiStroke, s),
      pushSnapshotRequest: (r) => send(IpcChannel.draw.snapshotRequest, r),
      pushChatMessage,
      isSummoned: (id) => supervisor?.isActive(id) ?? false,
      pushLog: broadcastLog,
    });
  }

  // Backseat (260728): the companion watches a shared window and comments.
  // Mutually exclusive with Minecraft, same as chess and Draw!. Everything the
  // renderer captures stays in the renderer; only finished image grids and the
  // harvested clip cross to main.
  await yieldToMainLoop();
  {
    const { initBackseatService } = await import('./backseat/backseatService');
    // 260803: every push goes to the MAIN window, because there is no other
    // one. The always-on-top overlay is gone: sharing is a call feature now and
    // its capture runs in the main renderer, which already has
    // backgroundThrottling off for exactly this reason (windowChrome.ts). That
    // collapses what used to be a fan-out to two windows, one of which owned
    // capture and one of which owned the badge. Chat messages still take the
    // ordinary chat channel so the transcript is complete.
    const toRenderer = (channel: string, payload: unknown): void => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
    };
    initBackseatService({
      pushState: (state) => toRenderer(IpcChannel.backseat.state, state),
      pushLine: (characterId, line) =>
        toRenderer(IpcChannel.backseat.line, { characterId, ...line }),
      requestClip: (characterId, requestId) =>
        toRenderer(IpcChannel.backseat.clipRequest, { characterId, requestId }),
      pushChatMessage,
      isCallActive,
      // Session logs ride the same batched channel as bot/chess/draw logs, so
      // the in-app developer console (LogsBar) shows [backseat] lines live.
      pushLog: broadcastLog,
      prewarmSpeech: () => void import('./voice/tts').then((m) => m.prewarmTts()).catch(() => {}),
    });
  }

  // Minecraft dashboard (260721): push deps for src/main/mcDashboard.
  await yieldToMainLoop();
  initMcDashboardService({
    pushSnapshot: (s) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IpcChannel.mcdash.snapshot, s);
      }
    },
  });
  // Game adapters (M0): the generic dashboard push for the non-Minecraft games.
  initGameDashboardService({
    pushSnapshot: (s) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IpcChannel.gamedash.snapshot, s);
      }
    },
  });

  // 261028 facepack pilot (dev flag only; handlers answer "disabled" otherwise).
  registerFacepackIpc({ preloadPath: preloadPath(), rendererTarget });

  // 261104 SeiLink room: packs, room store IPC, dev preview (dev flag only:
  // unpackaged + SEI_SEILINK_PACKS; SEI_SEILINK_PREVIEW=1 also opens it at boot).
  registerSeilinkIpc({ preloadPath: preloadPath(), rendererTarget });
  if (seilinkDevEnabled() && process.env.SEI_SEILINK_PREVIEW === '1') {
    openSeilinkPreview({ preloadPath: preloadPath(), rendererTarget });
  }
  // 261104 SeiLink desktop host: her room as the live wallpaper, while
  // SeiLink is available (a supported install, or the dev flag; seilink/gate.ts).
  // Restores whoever moved in on this profile.
  initSeilinkHost({
    pushStatus: (status) => {
      // 261106: she moved out (or the host went down): the decorate offer goes with her.
      if (status.state === 'off' || status.state === 'failed' || status.state === 'unsupported') closeDecorateOffer();
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IpcChannel.seilink.hostStatusChanged, status);
    },
    openChat: openSeilinkChat,
    onClick: (characterId) => void import('./seilink/desktopLines').then((m) => m.onSeilinkPoke(characterId)),
    // 261106: the dock's edit button opens her editor ON the desktop (seilink/stageFlow.ts).
    openRoomEditor: (characterId) => openDesktopEditor(characterId, 'dock'),
    onOfferAnswer: (characterId, answer) => onDecorateOfferAnswer(characterId, answer),
    pushAvailability: () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IpcChannel.seilink.availabilityChanged, seilinkAvailability());
    },
  });
  // 261106: the desktop stage (the first-link intro and the room editor over the desktop) and the
  // decorate-together offer after her first move-in into the blank room.
  initStageFlow({
    getMainWindow: () => mainWindow,
    openWithWindow: (channel, payload) => void openFromSeilink(channel, payload),
  });
  initDecorateOffer({
    openDesktopEditor: (characterId) => openDesktopEditor(characterId, 'offer'),
    speak: (characterId, note) => import('./seilink/desktopLines').then((m) => m.speakDecorateOffer(characterId, note)),
  });
  void restoreSeilinkHost();
  // M4: her desktop lines (a reply to a double click, rare idle lines, 261105 a reaction to room edits; seilink/desktopLines.ts).
  void import('./seilink/desktopLines')
    .then((m) => m.initDesktopLines({ occupied: (id) => onlineIds.has(id) || isCallActive(id), onCall: isCallActive, pushChatMessage }))
    .catch((err) => console.warn(`[seilink] desktop lines not wired: ${(err as Error).message}`));
  if (!app.isPackaged && process.env.SEI_SEILINK_SELFTEST) {
    void import('./seilink/host/selfTest').then((m) => m.runSeilinkSelfTest({ getMainWindow: () => mainWindow }));
  }
  // 261104 SeiLink AI side (src/main/seilink/roomContext.ts): no room line and
  // no look() while she is in chess, Draw! or a Backseat share (bot games
  // arrive as inGame). The room source is the host's room store; it gives a
  // companion a room only when a pack is installed.
  void (async () => {
    const [{ isChessActive }, { isDrawActive }, { getBackseatState }] = await Promise.all([
      import('./chess/chessService'),
      import('./draw/drawService'),
      import('./backseat/backseatService'),
    ]);
    setGameSurfaceProbe((id) => isChessActive(id) || isDrawActive(id) || getBackseatState(id) !== null);
  })().catch((err) => console.warn(`[seilink] game surface probe not wired: ${(err as Error).message}`));
  {
    // Dev only: unpackaged + SEI_SEILINK_ROOM=<room.json> ({packDir, state, characters}).
    const devRoom = app.isPackaged ? '' : (process.env.SEI_SEILINK_ROOM ?? '').trim();
    if (devRoom) {
      setRoomSource(devRoomSource(devRoom));
      console.log(`[seilink] dev room source: ${devRoom}`);
    } else {
      setRoomSource(roomSource);
    }
  }

  // 5. IPC handlers
  // 261211 (T671): no yield from the dashboards to here: the seilink steps
  // above start async work (host restore, desktop lines) whose continuations
  // have always run after the handlers were registered.
  markStartup('services');
  registerIpcHandlers({
    supervisor,
    // Voice streaming (260706): the streaming chat turn emits each sentence here
    // (already persisted) so it reaches the renderer — and TTS — immediately.
    pushChatMessage,
    getSkinServerBaseUrl: () => skinServer?.baseUrl ?? null,
    // wizard:install handler forwards per-step progress events here; this
    // closure pipes them to the renderer via the wizard:progress push channel.
    sendWizardProgress: broadcastWizardProgress,
    // chars:save forwards streaming persona-expansion progress here; piped to
    // the renderer via the chars:expansion-progress push channel.
    sendExpansionProgress: broadcastExpansionProgress,
    // gen:start forwards unique-companion generation stage ticks here; piped to
    // the renderer via the gen:progress push channel.
    sendGenProgress: broadcastGenProgress,
    getLanState: () => latestLanState,
    // 260703: run one detection pass right now (refreshes latestLanState via
    // the watcher's emit path). The chat turn awaits this before building the
    // prompt so the companion answers "is my world open?" from live truth —
    // the player often messages seconds after clicking "Open to LAN", inside
    // the 2s poll window, and the stale 'closed' had Marv insisting an open
    // world was "not broadcasting".
    refreshLanState: async () => {
      try { await minecraftModule.watcher.checkNow(); } catch { /* best-effort */ }
    },
    // 260703: like refreshLanState but RETURNS the fresh state — backs the
    // `lan:check-now` channel the summon click awaits. checkNow's emit path
    // also refreshes latestLanState as a side effect, so the getLanPort() the
    // actual summon reads is fresh by the time it lands. Falls back to the
    // cached snapshot on error.
    checkLanNow: async () => {
      try {
        const fresh = await minecraftModule.watcher.checkNow();
        const { game: _g, ...lan } = fresh;
        return lan as LanState;
      } catch {
        return latestLanState;
      }
    },
    // Game adapters (M0): the per-game world snapshot + fresh check.
    getWorldStates: worldStates,
    worldCheckNow,
    // Snapshot pull for the renderer's summons map (see broadcastStatus).
    getBotStatuses: () => [...currentStatuses.values()],
    // Task 4 — only route chat into a bot that's fully spawned in-world.
    isSessionOnline: (id) => onlineIds.has(id),
    // 261020: the live session's game, so a chat quit_game plan with no
    // next_time_game is labeled with the game main tags it with at game end.
    sessionGame: (id) => playStartedAt.get(id)?.game ?? null,
    // A non-blocking chat-launched join failed — tell the COMPANION (task 2,
    // 260702): its last message said "hopping in", so without a correcting turn
    // its own history claims it joined and it later insists "i'm already in".
    // sendLaunchFailedTurn runs a short persona-voiced turn (persisted), and we
    // push the replies live. No canned system row (task 7) — the companion
    // reports the failure in its own words.
    notifyLaunchFailed: (id, reason) => {
      // 260926: a stop cancelled the join. The player did that on purpose.
      if (reason.startsWith(SUMMON_CANCELLED)) return;
      // 261207 (T643a): a flagged persona gets no cloud turn at all; the
      // persona popup already explained it.
      if (reason.startsWith('CLOUD_PERSONA_FLAGGED')) return;
      void (async () => {
        try {
          const { sendLaunchFailedTurn } = await import('./chat/chatService');
          const replies = await sendLaunchFailedTurn(id, reason);
          for (const r of replies) pushChatMessage(id, r);
        } catch (err) {
          console.warn(`[sei] launch-failed companion turn failed: ${(err as Error).message}`);
        }
      })();
    },
    // Voice calls (260705): a live call ended — post the "You and X called for
    // Y" system row (renderer supplies how long audio actually flowed).
    notifyCallEnded: (id, connectedMs, reason, interrupts, connect) => {
      void trackScopedWrite(emitCallSession(id, connectedMs)).catch(() => {});
      // Analytics (260728): calls are playtime too. `connectedMs` is the time
      // audio actually flowed (the renderer only reports it for calls that
      // connected), so a failed call contributes nothing. Same `duration_ms`
      // key as bot_session_ended / chess_game_ended so the dashboard can sum
      // all three. See the games rule in CLAUDE.md.
      // 261008: + whether the companion hung up and left a next-time hook.
      const goodbye = consumeGoodbye(id, 'call');
      capture('voice_call_ended', {
        character_id: id,
        duration_ms: connectedMs,
        // 261023: why it ended (callEndReasons.ts), from the renderer's report.
        reason,
        ...callEndHookProps(goodbye),
        // 261030: duck / cut / echo-rejected / manual interrupt counts. Only
        // the renderer's hang-up carries them; a call main closes itself (quit,
        // account switch) has none and leaves them out rather than send zeros.
        ...(interrupts ? callInterruptProps(interrupts) : {}),
        // 261127 (T563): Call press -> live -> opener audible, the dialed
        // companion's only (callConnect.ts). Same rule: absent, never zeros.
        ...callConnectProps(connect),
      });
      // 261013 (T119): the companion's hang-up left a plan; it came from a call.
      if (goodbye.nextStepHook) {
        updateHomeNextStep(id, async (dir) =>
          tagLatestPlan(dir, {
            ...goodbyePlanPlace({ surface: 'call' }, goodbye.nextStepGame),
            line: goodbye.nextStepLine ?? null,
            names: await readPlayerLineNames(id),
          }),
        );
      }
      // 261011: the player hung up (no companion goodbye), outside a game.
      // 261107: the other two branches report why no check ran.
      if (goodbye.nextStepHook) reportGoodbyePlanSaved({ characterId: id, surface: 'call' }, capture);
      if (goodbye.companionEnded) {
        reportNextStepNotRun({ characterId: id, surface: 'call', outcome: 'goodbye', saved: goodbye.nextStepHook, endReason: reason, durationMs: connectedMs }, capture);
      } else if (onlineIds.has(id)) {
        reportNextStepNotRun({ characterId: id, surface: 'call', outcome: 'in_game', endReason: reason, durationMs: connectedMs }, capture);
      } else {
        void startCallNextStep(id, connectedMs);
      }
    },
    // Voice calls (260705): the call went live — companion greets first. An
    // in-game session takes it over the port (say() routes into the call); an
    // idle character runs a standalone greeting turn whose replies are pushed
    // (and spoken by the renderer's TTS hook).
    greetVoiceCall: (id, peers = []) => {
      noteSurface('voice'); // 261005: app_quit.last_surface
      yieldToNewSession(id);
      noteNewSessionForQuit(id); // 261013 (T120)
      // A solo in-game session greets over the port (say() routes to the call).
      // On a group call we always run the standalone greeting turn so the joiner
      // can name the room — the in-game greet path has no group framing.
      if (peers.length === 0 && onlineIds.has(id) && supervisor?.greetVoiceCall(id)) {
        // 261013 (T119): a new session, so the Home card stops offering the
        // plan (the game's own first greeting was already told about it).
        // 261020: a plan for a different game was not, so it stays open.
        const game = playStartedAt.get(id)?.game ?? null;
        updateHomeNextStep(id, (dir) => consumeNextStep(dir, Date.now(), { game }));
        return;
      }
      void (async () => {
        // 261014: the plan this greeting should raise, read BEFORE it is
        // marked used (consumeNextStep), so the two cannot race. A group
        // joiner only announces itself, so it gets none.
        let plan: string | null = null;
        if (peers.length === 0) {
          try {
            const { paths } = await import('./paths');
            plan = await readPendingPlan(paths.memoryDir(id));
          } catch {
            plan = null;
          }
        }
        // 261013 (T119): the call greeting is told about the saved plan, so the
        // Home card stops offering it.
        updateHomeNextStep(id, (dir) => consumeNextStep(dir));
        try {
          const { sendVoiceGreetingTurn } = await import('./chat/chatService');
          // 261127 (T563): when the greeting's LLM request went out, sent on
          // its first line as replyTiming (voice_call_ended connect phases).
          const timing: { llmStartAt?: number } = {};
          const replies = await sendVoiceGreetingTurn(id, peers, { plan, timing });
          // The greeting is spoken, so each line carries its place in the reply
          // for TTS conditioning (260729): first line no `prev`, last no `more`.
          replies.forEach((r, i) =>
            pushChatMessage(id, r, {
              prev: i > 0 ? replies[i - 1].text : undefined,
              more: i < replies.length - 1,
              ...(i === 0 && timing.llmStartAt !== undefined ? { replyTiming: { llmStartAt: timing.llmStartAt } } : {}),
            }),
          );
        } catch (err) {
          console.warn(`[sei] voice greeting turn failed: ${(err as Error).message}`);
        }
      })();
    },
  });
  markStartup('ipc_ready');
  openIpcGate();
  // 261123: the window now loads while bootstrap runs, so its did-finish-load
  // replay may have gone out before the watchers started. Send the states
  // again once (as the replay did when the window was made after them).
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) {
    replayWorldStates(mainWindow);
  }

  // 5b. Auth state broadcast (initial replay + Supabase auth-event
  //     subscription). Runs AFTER registerIpcHandlers so the auth IPC surface
  //     is already bound when the first state push fires.
  {
    const { initAuthState } = await import('./auth/authState');
    try { await initAuthState(mainWindow); }
    catch (err) { logger.warn(`auth state init failed: ${(err as Error).message}`); }
    markStartup('auth_ready');
  }
  // 261211 (T671): the steps below load their chunks synchronously too
  // (posthog-node among them); yield between them so the main window's
  // preload request and first paint are not held behind them (bootYield.ts).
  // Not before initAuthState: the renderer polls a not-yet-loaded auth
  // snapshot every 300 ms, so auth_ready stays right after ipc_ready.
  await yieldToMainLoop();

  // 5b-ii. Product analytics (260707). Init AFTER initAuthState so the backend
  //         kind is settled; the app_opened event is the session-start signal.
  //         Never throws — analytics must not block startup.
  try {
    const { initAnalytics, capture } = await import('./analytics');
    await initAnalytics();
    // Once per install (260926): platform, arch, OS version and, on macOS,
    // whether Sei runs from /Applications or translocated. Shape only.
    const { takeInstallerFirstLaunch, installerFirstLaunchProps, currentFirstLaunchEnv } = await import('./firstLaunch');
    if (takeInstallerFirstLaunch()) {
      capture('installer_first_launch', installerFirstLaunchProps(currentFirstLaunchEnv()));
    }
    // prev_exit / prev_version: how the previous session ended (crashReporting.ts).
    // 261107: login_launch = started by "Open on login" (seilink/loginLaunch.ts).
    capture('app_opened', { ...appOpenedCrashProps(), login_launch: launchedAtLogin() });
    // Boot safety (261031). Packaged only: dev never counts starts.
    if (app.isPackaged) {
      const safe = takeSafeModeReport();
      if (safe) capture('boot_safe_mode_entered', { reason: safe.reason, failures: safe.failures });
      // Windows Velopack self-repair (261120): events queued by this and
      // earlier launches (safe mode never starts analytics). Shape only.
      if (process.env.SEI_VELOPACK_CI !== '1') {
        for (const r of takeRepairReports()) capture('velopack_repair', { ...r });
      }
      const { onConfigRecovered } = await import('./configStore');
      onConfigRecovered((e) => capture('settings_recovered', { kind: e.kind }));
    }
  } catch (err) {
    logger.warn(`analytics init failed: ${(err as Error).message}`);
  }

  // 5b-iii. Log hygiene (260720): prune <userData>/logs to the newest 20 files
  //         / 50MB total. The dir was unbounded (one file per bot session, no
  //         rotation). Fire-and-forget; must never block or fail startup.
  void (async () => {
    try {
      const { pruneLogsDir } = await import('./diagnostics');
      const { paths } = await import('./paths');
      const { deleted } = await pruneLogsDir(paths.logsDir());
      if (deleted > 0) logger.info(`log prune: removed ${deleted} old bot log file(s)`);
    } catch (err) {
      logger.warn(`log prune failed: ${(err as Error).message}`);
    }
  })();

  // 5b-bis. JWT bridge (plan 10-06). Pushes session.access_token to the bot
  //          supervisor on every relevant Supabase auth event, and null on
  //          SIGNED_OUT. Runs AFTER createBotSupervisor (5b uses `supervisor`)
  //          so updateJwt() has a target. Bind failure is non-fatal —
  //          summons still work, just without an initial JWT seeded in
  //          (Phase 13 will surface its own error if cloud-AI is selected).
  await yieldToMainLoop();
  try {
    const { initJwtBridge } = await import('./auth/jwtBridge');
    await initJwtBridge(supervisor);
  } catch (err) {
    logger.warn(`jwt bridge init failed: ${(err as Error).message}`);
  }

  // 5c. Loopback auth-callback HTTP server (plan 10-04 UAT fix #5).
  //     Handles Supabase's email-verification redirect (and, in plan 10-05,
  //     the Google OAuth redirect). MUST start AFTER initAuthState so the
  //     onAuthStateChange subscription is in place before any inbound
  //     exchangeCodeForSession can fire SIGNED_IN.
  //
  //     NOTE: the Supabase project's Site URL (or Additional Redirect URLs)
  //     must include http://localhost:54321/auth/callback for the email link
  //     to point here.
  //
  //     Bind failure is non-fatal: the user can still sign in (the session
  //     IPC handlers work), but verification emails will keep redirecting
  //     to whatever Site URL is configured in Supabase.
  await yieldToMainLoop();
  try {
    const { startLoopbackCallback } = await import('./auth/loopbackCallback');
    loopbackAuthServer = await startLoopbackCallback({
      logger,
      getMainWindow: () => mainWindow,
    });
  } catch (err) {
    logger.warn(`auth loopback callback failed to start: ${(err as Error).message}`);
    loopbackAuthServer = null;
  }

  // In-app updater (quick/260604-uoy, reverses D-63). initUpdater runs the
  // launch what's-new check (Flow D) immediately and kicks off the startup
  // auto-check (Flow A). In dev it's a no-op (autoUpdater is unpackaged-unsafe);
  // the manual "Check for updates" + download/install IPC handlers route into
  // the same updater module via ipc.ts. No artificial 8s delay needed —
  // electron-updater's check is already async + non-blocking.
  // Operator feed (260725; the startup popup since 261027) — wire the push
  // channel BEFORE initUpdater, which fires the startup refresh as the first
  // leg of the shared cadence.
  // 261031 (T277): the updater itself starts in boot.ts before bootstrap, so a
  // broken bootstrap can still be updated; the notices startup leg is here.
  initNotices({ getMainWindow: () => mainWindow });
  void refreshNotices('startup');
  // 261107: a login launch waits until Sei is opened (the hand-off restarts Sei into a window).
  // 261207: it starts 25 s after this (2 min on a fresh install's first launch), see velopackMigrationPolicy.ts.
  afterLoginReveal(() =>
    scheduleVelopackMigration({
      isUpdateReady: isUpdateReadyToInstall,
      handOff: handOffUpdatesToMigration,
      // Cached by bootstrap's first call: the same answer, no I/O.
      firstLaunch: noteLaunch(bootPaths.userData(), app.getVersion()) === 'fresh',
    }),
  );

  // 5d. 261013 (T120): run the "next time" check for sessions the last quit
  //     ended, once auth and the token refresh have settled. Fire and forget;
  //     each check waits for a ready backend and never surfaces an error.
  //     261107: a login launch runs it only once Sei is opened (no LLM call at login).
  afterLoginReveal(() => setTimeout(() => void runPendingQuitNextSteps(), LAUNCH_DELAY_MS).unref?.());

  // 6. Linux fallback warning (RESEARCH Pitfall 3)
  if (process.platform === 'linux' && safeStorageBackendKind() === 'basic_text') {
    logger.warn(
      'safeStorage backend is basic_text — API key encryption is plaintext-with-hardcoded-key on this system. ' +
      'Renderer will surface KEYCHAIN_FALLBACK_PLAINTEXT warning to the user.',
    );
  }
  markStartup('bootstrap_done');
}

// SharedArrayBuffer for voice dictation is enabled in the single enable-features
// switch near the top of this file.

// The single-instance lock and second-instance focus live in boot.ts; this
// module is only loaded by the instance that holds the lock.
{
  app.whenReady().then(() => {
    // 261031 (T278): crash, hang and unclean-exit reporting. First, so the
    // session marker and the handlers cover everything after it. Synchronous,
    // never throws. See crashReporting.ts.
    initCrashReporting();

    // 261103 (T303): Node's fetch (supabase-js auth, proxyClient, the ChatGPT
    // token exchange, BYOK checks) ignores the OS proxy, so a VPN in "system
    // proxy" mode covered the browser but not main. Route it the way Chromium
    // does. Needs app ready (session.resolveProxy). See systemProxy.ts.
    // Never allowed to stop startup: a failure leaves fetch direct.
    try {
      installMainSystemProxy().then(
        () => markStartup('system_proxy'),
        (err: unknown) =>
          console.warn(`[sei] system proxy not installed, going direct: ${(err as Error)?.message ?? err}`),
      );
    } catch (err) {
      console.warn(`[sei] system proxy not installed, going direct: ${(err as Error)?.message ?? err}`);
    }

    // If a prior version's "Move to Applications" prompt moved us here from
    // ~/Downloads, trash the leftover copy now that we're running from
    // /Applications. The prompt itself was retired when the macOS download
    // became a dmg (drag-to-Applications IS the install); this stays one more
    // cycle to consume in-flight sentinels from pre-dmg installs. Best-effort,
    // never blocks. See relocate.ts.
    cleanupRelocationLeftover();

    // The menu bar / tray mode from 0.6.8-beta.1/2 is gone: drop its settings
    // file and the login item it may have registered. See legacyTrayCleanup.ts.
    cleanupLegacyTraySettings();

    // 261120: Windows shows a toast (the cap notices, capNotices.ts) only for
    // an AppUserModelID that a Start menu shortcut carries. Both installers
    // stamp the appId on theirs (electron-builder NSIS: appId; Velopack:
    // `--aumid com.sei.app` in scripts/velopack-pack.mjs); without this call
    // Electron makes up `electron.app.Sei` on first use and the toast is
    // dropped silently. AFTER the legacy cleanup: that removes a Run value
    // named by the default AppUserModelID, so it must still see the old one.
    // The open-at-login item has a fixed name of its own (WIN_RUN_NAME).
    if (process.platform === 'win32') {
      try {
        app.setAppUserModelId(app.isPackaged ? 'com.sei.app' : process.execPath);
      } catch (err) {
        logger.warn(`setAppUserModelId failed: ${(err as Error).message}`);
      }
    }

    // 261107: "Open on login". AFTER the legacy cleanup: both act on
    // the same macOS login item (the cleanup leaves it when this setting holds
    // it), and on Windows the sync puts back a missing item the user wants.
    // Then classify the launch (seilink/loginLaunch.ts).
    const login = startOpenAtLoginAtReady().login;
    setSecondLaunchHandler((argv) =>
      onSecondLaunch(argv, openMainWindowAgain, () => !!mainWindow && !mainWindow.isDestroyed()),
    );

    // Update splash (261030): on Windows, right after Update.exe restarted
    // Sei, the white Sei logo with "Updating…" (or the error line) under it,
    // matching the update overlay it replaces, closed when the main window
    // first paints. product call (261108): a normal launch shows no splash,
    // the main window appears on its own once it has painted (it stays hidden
    // until ready-to-show, so there is never a blank window). Not on a login
    // launch either: nothing shows until Sei is opened. The failsafe timer
    // covers a bootstrap that errors before showing a window.
    const splashStatus = launchSplashStatus(login, updateSplashStatusForLaunch);
    splashWindow = splashStatus ? createSplashWindow(splashStatus) : null;
    if (splashWindow) {
      setTimeout(() => {
        if (splashWindow && !splashWindow.isDestroyed()) closeSplashWindow(splashWindow);
        splashWindow = null;
      }, 15_000);
    }

    // Windows: an update that was downloaded and staged but never applied
    // (Sei was killed) is applied now, behind the update splash (it puts one
    // up itself when this launch has none), instead of booting.
    // Not at login: a pending update applies on the next quit or the next
    // launch the user starts, never as an update screen at login.
    // A Velopack self-repair whose Setup an earlier run downloaded goes first
    // (velopackRepair.ts): it reinstalls Sei and starts it again.
    markStartup('launch_update_check');
    void (login
      ? Promise.resolve(false)
      : handOffRepairAtLaunch()
          .catch(() => false)
          .then((repairing) => repairing || applyPendingAtLaunch(splashWindow)))
      .catch(() => false)
      .then((applying) => {
        if (applying) {
          // Handing over to an update: says nothing about this build's start.
          noteNeutralExit();
          return;
        }
        bootstrap().then(() => settleLoginLaunch()).catch(onBootstrapFailed);
      });

    app.on('activate', () => {
      noteRevealVia('dock');
      if (BrowserWindow.getAllWindows().length === 0 && mainWindow === null) {
        openMainWindowAgain();
        return;
      }
      // 261106: the desktop stage hides the window when it steps aside (seilink/desktopStage.ts); the Dock brings it back.
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible() && !mainWindow.isMinimized()) {
        mainWindow.setOpacity(1);
        mainWindow.show();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      // 261107 Windows: her desktop room keeps Sei running when the user asked
      // for Sei at login; it quits when she moves out with no window open
      // (seilink/loginLaunchRuntime.ts). Otherwise closing quits, as before.
      if (keepRunningOnLastWindowClosed()) return;
      app.quit();
      return;
    }
    // 261005: the app stays resident but the onboarding view is gone.
    reportOnboardingAbandoned('window_closed', capture);
    // macOS stays resident when the last window closes — which meant a
    // downloaded update NEVER installed for anyone who "closed and reopened
    // the app" (260909): Squirrel.Mac applies a staged update on process
    // TERMINATION, and closing the window terminates nothing, so the staged
    // update was thrown away and re-downloaded every session while the app
    // kept running the old version. When an update is ready and no bot
    // session is live (a call or game dies with the window), the closed last
    // window is the end of the session in every way that matters: quit for
    // real, Squirrel installs, and the next open launches the new version.
    void (async () => {
      try {
        const { isUpdateReadyToInstall } = await import('./updater');
        if (!isUpdateReadyToInstall()) return;
        if (supervisor && supervisor.getActiveIds().length > 0) return;
        logger.info('update ready and last window closed: quitting so it installs');
        app.quit();
      } catch {
        /* stay resident — the pill's restart still installs */
      }
    })();
  });

  app.on('before-quit', async (e) => {
    if (!supervisor && !watchersRunning && !skinServer && !loopbackAuthServer && !isAnalyticsActive()) return; // already shut down
    e.preventDefault();
    // 261005: app_quit {session_ms, last_surface}, and an onboarding that
    // was still on screen. Both before the flush below.
    try { captureAppQuit(); } catch { /* best-effort */ }
    reportOnboardingAbandoned('quit', capture);
    // Close any open text-chat session BEFORE the flush below — quitting
    // mid-conversation is the normal way a chat ends, and an event captured
    // after shutdownAnalytics() would never be sent.
    try { await (await import('./chat/chatSession')).endAllChatSessions(); } catch { /* best-effort */ }
    // 261013 (T120): an out-of-game call keeps its window for the next
    // launch's "next time" check. Synchronous, local disk, no LLM call.
    try { persistCallsForQuit(); } catch { /* best-effort */ }
    // 261023: a call open at quit never got its voice_call_ended (the renderer
    // dies before it reports), so quitting mid-call was invisible. Close them
    // from main with reason 'app_quit', bounded like the game surfaces below.
    try {
      await Promise.race([
        endVoiceCallsFromMain('app_quit'),
        new Promise((resolve) => setTimeout(resolve, QUIT_SURFACE_END_TIMEOUT_MS)),
      ]);
    } catch { /* best-effort */ }
    try { endAllPlaySessionsForQuit(); } catch { /* best-effort */ }
    // 261005: end chess, Draw! and backseat BEFORE the flush too. They used to
    // be shut down after it (and backseat not at all), so their *_ended events
    // were lost on every quit. Bounded: their closing rows write to disk.
    await endGameSurfacesForQuit();
    // 261123 (review): a play row still waiting for its session's recap is
    // written now, with the session's last lines, and every tracked write
    // (play rows, memory lines) gets a bounded moment to land before the
    // flush and app.exit. Before, quitting inside the 20 s recap wait lost
    // the row.
    try { releaseRecapWaitsForQuit(); } catch { /* best-effort */ }
    try { await drainScopedWrites(QUIT_WRITE_DRAIN_MS); } catch { /* best-effort */ }
    // 261104 SeiLink: take her off the desktop (seilink_ended app_quit before the flush; the
    // move-in is kept, so she is back on the next start).
    try { stopSeilinkHostForQuit(); } catch { /* best-effort */ }
    // Flush buffered analytics first so queued events survive the quit.
    try { await shutdownAnalytics(); } catch (err) { logger.warn(`analytics shutdown failed: ${(err as Error).message}`); }
    try { if (supervisor) await supervisor.shutdown(); } catch (err) { logger.warn(`supervisor shutdown failed: ${(err as Error).message}`); }
    // Chess: abort any in-flight AI turn + release the ONNX/stockfish engine.
    try { (await import('./chess/chessService')).shutdownChess(); } catch { /* best-effort */ }
    // Draw!: clear turn timers and abort any in-flight guess/draw call.
    try { (await import('./draw/drawService')).shutdownDraw(); } catch { /* best-effort */ }
    try { for (const mod of listGameModules()) mod.watcher.stop(); } catch { /* best-effort */ }
    // Close the skin server's TCP listener so the port is freed promptly.
    // Bounded (261031): stop() drops idle keep-alive sockets and gives up
    // after SERVER_STOP_TIMEOUT_MS (httpServerStop.ts); before, a keep-alive
    // socket could hold server.close, and so the quit, open forever.
    try { if (skinServer) await skinServer.stop(); } catch { /* best-effort */ }
    // Same for the auth loopback callback server — release port 54321.
    try { if (loopbackAuthServer) await loopbackAuthServer.stop(); } catch { /* best-effort */ }
    supervisor = null;
    watchersRunning = false;
    skinServer = null;
    loopbackAuthServer = null;
    app.exit(0);
  });
}
