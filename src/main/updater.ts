/**
 * In-app updater (quick/260604-uoy) — reverses D-63.
 *
 * Replaces the notify-and-redirect updateChecker.ts. Drives `electron-updater`
 * over the GitHub Releases channel, with update POLICY (changelog + mandatory
 * timing) carried by the existing https://sei.gg/version.json side-channel.
 *
 * `electron-updater` MUST only be loaded behind `app.isPackaged` — its
 * `autoUpdater` throws when the app is not packaged (no app-update.yml). In dev
 * the pure policy fns still run (deriveLevel/etc), but `autoUpdater` is never
 * touched and the what's-new check is skipped entirely (app.getVersion()
 * returns a dev string, and there's no install to update). The
 * `electron-updater` import lives ONLY in this file — never in updatePolicy.ts,
 * the renderer, or any pure-fn module.
 *
 * Flows (see PLAN.md):
 *   A. Startup auto-check — checkForUpdates() → on update-available:
 *      optional → push app:update-available (no download); mandatory →
 *      downloadUpdate() silently + stash pending; on downloaded honor apply.
 *   B. Settings "Check for updates" — manual check, surfaces checking/
 *      not-available/available/error to the renderer.
 *   C. Optional accept — downloadUpdate(), progress ticks, then ready-to-install.
 *      Both C and the mandatory on-restart tail are BACKGROUND on the renderer
 *      side (260801): progress and the ready prompt render in the sidebar
 *      "Update Sei" button (261023, was a corner pill), and nothing installs
 *      until the user clicks it or the app quits. Only apply:'now' still
 *      takes the window.
 *   D. Post-update what's-new — on launch, show stashed/ fallback changelog.
 *
 * Source:
 *   - src/main/updateChecker.ts (version.json net.request logic — ported here)
 *   - src/main/updatePolicy.ts (pure level/apply derivation)
 *   - src/main/updateStateStore.ts (device-global pending/lastSeen persistence)
 */
import { existsSync } from 'node:fs';
import { app, net, powerMonitor, autoUpdater as nativeUpdater, type BrowserWindow } from 'electron';
import { IpcChannel, type WhatsNewEvent } from '../shared/ipc';
import {
  applyMinSupported,
  deriveLevel,
  isMissingReleaseArtifacts,
  isPrereleaseVersion,
  normalizeApply,
  parseMinSupported,
  shouldShowWhatsNew,
  type ApplyTiming,
} from './updatePolicy';
import {
  INSTALL_HISTORY_MAX,
  loadUpdateState,
  measuredInstallSeconds,
  saveUpdateState,
} from './updateStateStore';
import { restartInstallArgs } from './updateInstall';
import {
  FailureDedupe,
  UpdateCheckReporter,
  classifyUpdateError,
  durationMs,
  heldByFrom,
  installOutcome,
  toMb,
  updaterKind,
  type UpdateCheckOutcome,
  type UpdateCheckTrigger,
  type UpdateStage,
  type UpdaterKind,
} from './updateTelemetry';
import { refreshNotices } from './notices';
import { updaterLog } from './updaterLog';
import { ciMark, velopackInstalled } from './velopackBoot';
import { noteNeutralExit } from './bootContext';
import { createVelopackAutoUpdater } from './velopackUpdater';
import { velopackLayoutBroken } from './velopackRepair';

// Tees to the console AND <userData>/logs/updater.log. Was console-only until
// 260803, which is why a week of failed Windows updates left no trace on disk
// (see updaterLog.ts for the full story).
const logger = updaterLog;

const VERSION_URL = 'https://sei.gg/version.json';
/**
 * Policy feed for the beta channel, read INSTEAD of version.json when the user
 * has opted into pre-releases. Optional on the site: if it is absent, the
 * fetch falls back to version.json (see fetchVersionPolicy).
 */
const VERSION_URL_BETA = 'https://sei.gg/version-beta.json';
const VERSION_FETCH_TIMEOUT_MS = 5000;
/** Brief window so the forced-restart overlay can paint before quitAndInstall. */
const FORCED_RESTART_DELAY_MS = 3500;
/**
 * Background re-check cadence (260710). The startup check alone meant a
 * long-running app never noticed a release — v0.4.4 sat invisible to every
 * open 0.4.3 instance until users happened to relaunch.
 *
 * Responsiveness now comes from EVENTS, not the clock (260722): a check fires
 * when the user returns to the app (window focus) or the machine wakes / the
 * screen unlocks — the moments a stale app is most likely and the user is right
 * there to act on it. The periodic timer below is just a backstop for a session
 * left continuously in the foreground. Every automatic check funnels through
 * maybeBackgroundCheck(), which enforces MIN_BACKGROUND_GAP_MS between checks so
 * focus-thrashing or a wake+unlock burst can't spam the feed.
 */
const PERIODIC_CHECK_INTERVAL_MS = 30 * 60 * 1000;
/**
 * Floor between two automatic (event- or timer-driven) checks. Bounds the feed
 * traffic from event triggers to at most one hit per this window, regardless of
 * how many focus/resume/unlock events fire.
 *
 * 5 minutes (260726, was 20). A check is 3 requests totalling ~8.7 KB measured:
 * releases.atom (~8 KB, the feed walk), the channel yml (~0.5 KB), and
 * notices.json (~0.1 KB, which rides this same clock). version.json is fetched
 * only when an update is actually found. So the worst case is ~288 checks and
 * ~2.5 MB per day, and only for a session that keeps triggering all day.
 * releases.atom is a github.com endpoint, NOT api.github.com, so it is not
 * subject to the 60/hr unauthenticated API limit.
 *
 * The floor exists to bound traffic, NOT to stop repeat popups: those are
 * already deduped per version per run by handledVersions in
 * handleUpdateAvailable, so shortening this cannot make the app nag.
 */
const MIN_BACKGROUND_GAP_MS = 5 * 60 * 1000;

/** Parsed, validated version.json policy fields used by the updater. */
interface VersionPolicy {
  version: string;
  apply: ApplyTiming;
  changelog: string | null;
  downloadUrl: string;
  /** Installs below this version must update (mandatory); null = no floor. */
  minSupported: string | null;
}

/** Module singleton — set once by initUpdater. */
let getMainWindow: (() => BrowserWindow | null) | null = null;
/** True once autoUpdater event handlers have been attached (packaged only). */
let wired = false;
/** Lazily-resolved autoUpdater (packaged only) — typed loosely to avoid a
 *  top-level electron-updater import leaking into the unpackaged graph. */
type AutoUpdater = {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  /**
   * Relaunch after a NON-silent quitAndInstall. electron-updater ignores the
   * isForceRunAfter argument unless isSilent is true and passes this instead
   * (BaseUpdater.quitAndInstall), so the Windows "Update Sei" restart
   * (restartInstallArgs = [false, true]) reopens Sei only while it is true.
   */
  autoRunAppAfterInstall: boolean;
  /** When true, GitHub pre-releases are eligible (the beta channel). */
  allowPrerelease: boolean;
  /**
   * electron-updater's own logger. Defaults to bare `console`, which is
   * invisible in a packaged build — every reason an update failed used to be
   * written there and nowhere else. Always assign this.
   */
  logger: unknown;
  checkForUpdates: () => Promise<unknown>;
  downloadUpdate: () => Promise<unknown>;
  quitAndInstall: (isSilent?: boolean, isForceRunAfter?: boolean) => void;
  /** BaseUpdater: the downloaded installer file, null before a download. */
  readonly installerPath?: string | null;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
  setFeedURL: (options: { provider: string; url: string; channel?: string }) => void;
};
let autoUpdater: AutoUpdater | null = null;

/**
 * 260816 (china-compat): mirror fallback feed. GitHub's release-asset CDN is
 * unreliable from mainland China, so a failed check retries ONCE against the
 * generic feed on dl.sei.gg, which .github/workflows/mirror-release.yml
 * populates from every PUBLISHED release (all *.yml channels + artifacts,
 * flat). One-way for the session: once the mirror feed answers, there is no
 * reason to flap back, and a user whose GitHub route works never sees it.
 * The generic provider derives the feed filename from `channel`
 * (latest-mac.yml / beta-mac.yml), so the channel toggle re-arms it below.
 */
const MIRROR_FEED_URL = 'https://dl.sei.gg/updates';
let mirrorFeedActive = false;

function applyMirrorFeed(au: AutoUpdater): void {
  au.setFeedURL({
    provider: 'generic',
    url: MIRROR_FEED_URL,
    channel: allowPrerelease ? 'beta' : 'latest',
  });
}

/**
 * Retry a failed checkForUpdates against the mirror feed. Returns false when
 * the mirror is already active (no second fallback exists) so callers just
 * log the original failure.
 */
function retryOnMirror(au: AutoUpdater, why: string): boolean {
  if (mirrorFeedActive) return false;
  mirrorFeedActive = true;
  logger.warn(`updater: check failed (${why}); retrying on mirror feed ${MIRROR_FEED_URL}`);
  try {
    applyMirrorFeed(au);
  } catch (err) {
    logger.warn(`updater: mirror feed setup failed (${(err as Error).message})`);
    return false;
  }
  return true;
}

/**
 * The current update channel, mirrored onto `autoUpdater.allowPrerelease`.
 * false (default) = stable only — a normal user is NEVER offered a pre-release.
 * true = beta — any newer release, including GitHub pre-releases, is eligible.
 * Seeded from `config.advanced_updates` in initUpdater and flipped live by
 * setUpdateChannel when the Settings toggle changes; ensureAutoUpdater applies
 * it to the SDK instance on first wiring so the startup check honors it.
 */
let allowPrerelease = false;

/**
 * The apply timing for the in-flight mandatory download, captured at
 * update-available time so the update-downloaded handler knows whether to
 * force-restart. Null when the in-flight download is the optional (consented)
 * flow.
 */
let mandatoryApply: ApplyTiming | null = null;

/**
 * The optional update last offered through app:update-available, kept so an
 * accepted download can stash it as a `brief` pending record (261023). After
 * the relaunch the renderer then shows a small "Updated to vX" toast instead
 * of repeating the changelog the user already read in the popup.
 */
let offeredOptional: { version: string; changelog: string } | null = null;

/* -------------------------------------------------------------------------- */
/*  Telemetry (261126): update_downloaded / update_failed, shape only          */
/* -------------------------------------------------------------------------- */

/** The download in flight: when it started, its level, the size the progress reported. */
let download: { startedAt: number; level: 'mandatory' | 'optional'; bytes: number | null } | null = null;
/**
 * macOS: electron-updater says "downloaded" once Squirrel.Mac has fetched the
 * zip from its local proxy; Squirrel then unzips and checks the code signature
 * before the update can install (its own update-downloaded). The gap is
 * `prepare_ms`, and a click on "Update Sei" inside it waits for it.
 */
let macPrepare: { to: string; downloadedAt: number; props: Record<string, unknown>; timer: NodeJS.Timeout } | null = null;
let nativeReadyAt: number | null = null;
const MAC_PREPARE_WAIT_MS = 15 * 60 * 1000;
const failures = new FailureDedupe();

function currentUpdater(): UpdaterKind {
  return updaterKind(process.platform, process.platform === 'win32' && velopackInstalled());
}

function captureUpdate(event: string, props: Record<string, unknown>): void {
  // The Windows update CI launches real releases; they never report.
  if (process.env.SEI_VELOPACK_CI === '1') return;
  void import('./lazyAnalytics')
    .then(({ loadAnalytics }) => loadAnalytics())
    .then(({ capture }) => capture(event, props))
    .catch(() => {});
}

/**
 * update_check (261207): what the first check of this process saw, also when
 * it saw nothing, so an install that stops updating is not invisible.
 */
const checkReport = new UpdateCheckReporter();

function checkTrigger(): UpdateCheckTrigger {
  if (manualCheckInFlight) return 'manual';
  return backgroundCheck ? 'background' : 'startup';
}

function noteCheckEnded(outcome: UpdateCheckOutcome): void {
  const props = checkReport.finish(outcome, {
    updater: currentUpdater(),
    beta: allowPrerelease,
    version: app.getVersion(),
    now: Date.now(),
  });
  if (props) captureUpdate('update_check', props);
}

function versionOf(info: unknown): string | undefined {
  const v = info && typeof info === 'object' ? (info as { version?: unknown }).version : undefined;
  return typeof v === 'string' && v ? v : undefined;
}

/**
 * The shape-only signature-check fields (sig_class, check_ms, ps_lang) a
 * Velopack signature rejection carries on its error (velopackUpdater.ts).
 */
function signatureCheckProps(err: unknown): Record<string, unknown> {
  const p = err && typeof err === 'object' ? (err as { signatureCheck?: unknown }).signatureCheck : undefined;
  if (!p || typeof p !== 'object') return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p as Record<string, unknown>)) {
    if ((k === 'sig_class' || k === 'ps_lang') && typeof v === 'string') out[k] = v;
    if (k === 'check_ms' && typeof v === 'number') out[k] = v;
  }
  return out;
}

function noteUpdateFailure(stage: UpdateStage, message: string, err?: unknown): void {
  const cls = classifyUpdateError(message);
  if (!failures.first(stage, cls)) return;
  captureUpdate('update_failed', { updater: currentUpdater(), stage, class: cls, ...signatureCheckProps(err) });
}

function beginDownload(level: 'mandatory' | 'optional'): void {
  download = { startedAt: Date.now(), level, bytes: null };
  nativeReadyAt = null;
}

function finishMacPrepare(timedOut: boolean): void {
  const p = macPrepare;
  if (!p) return;
  macPrepare = null;
  clearTimeout(p.timer);
  if (timedOut) {
    noteUpdateFailure('prepare', 'timeout');
    return;
  }
  const prepare = nativeReadyAt === null ? undefined : Math.max(0, nativeReadyAt - p.downloadedAt);
  captureUpdate('update_downloaded', { ...p.props, prepare_ms: prepare });
}

/** electron-updater's update-downloaded: one update_downloaded event per download. */
function noteDownloaded(version: string | undefined, prepareMs?: number): void {
  const d = download;
  download = null;
  const now = Date.now();
  const prepare = typeof prepareMs === 'number' && prepareMs >= 0 ? Math.round(prepareMs) : undefined;
  const props: Record<string, unknown> = {
    updater: currentUpdater(),
    to: version ?? '',
    level: d?.level ?? 'mandatory',
    download_ms: durationMs(d?.startedAt, now - (prepare ?? 0)),
    download_mb: toMb(d?.bytes),
    prepare_ms: prepare,
  };
  if (process.platform !== 'darwin') {
    captureUpdate('update_downloaded', props);
    return;
  }
  if (macPrepare) finishMacPrepare(false);
  macPrepare = {
    to: version ?? '',
    downloadedAt: now,
    props,
    timer: setTimeout(() => finishMacPrepare(true), MAC_PREPARE_WAIT_MS),
  };
  macPrepare.timer.unref?.();
  if (nativeReadyAt !== null) finishMacPrepare(false);
}

/**
 * The install timing for the update paths that have no progress window
 * (Velopack, macOS); the NSIS path records its own (windowsUpdateInstall.ts).
 */
async function recordInstallStart(updater: UpdaterKind): Promise<void> {
  try {
    const state = await loadUpdateState();
    await saveUpdateState({ ...state, installTiming: { startedAt: Date.now(), fromVersion: app.getVersion(), updater } });
  } catch (err) {
    logger.warn(`updater: could not record the install start (${(err as Error).message})`);
  }
}

/**
 * True while the in-flight checkForUpdates() came from the background timer.
 * Read synchronously at the top of handleUpdateAvailable (the event fires
 * inside the check, before the finally that clears this). Background
 * discoveries are handled more gently than launch-time ones — see the two
 * uses below.
 */
let backgroundCheck = false;
/**
 * True while a manual "Check for updates" (Settings) is in flight. A manual
 * check always WINS over a concurrent background one: its checking/available/
 * not-available feedback is surfaced and version dedup is bypassed, even if it
 * overlaps a background check that set `backgroundCheck`. See isBackgroundDiscovery.
 */
let manualCheckInFlight = false;
/**
 * Whether a discovery from the in-flight check should be treated as background
 * (silent checking/not-available + per-run version dedup). Only when a
 * background check is running AND no manual check is in flight — a manual check
 * overrides, so the Settings flow always resolves to a terminal status.
 */
function isBackgroundDiscovery(): boolean {
  return backgroundCheck && !manualCheckInFlight;
}
/**
 * Versions already handled by handleUpdateAvailable this run. A background
 * re-check must not re-open the optional popup or re-download a mandatory
 * update every interval; manual checks bypass this so the Settings flow
 * always resolves to a terminal status event.
 */
const handledVersions = new Set<string>();
/** Wall-clock (ms) of the last automatic check's start — drives the throttle. */
let lastBackgroundCheckAt = 0;
/** True while an automatic check is in flight, so overlapping triggers dedup. */
let backgroundCheckInFlight = false;
/** True once the event-trigger listeners are attached (attach exactly once). */
let eventsWired = false;
/**
 * True once an update has finished downloading and is installable on quit
 * (260909). On Windows/Linux electron-updater's own quit hook installs it; on
 * macOS the downloaded zip is handed to Squirrel.Mac, which installs a staged
 * update when the PROCESS terminates. The macOS catch is that closing the last
 * window does not terminate anything (the app stays resident in the dock), so
 * index.ts reads this via isUpdateReadyToInstall() to quit for real when the
 * last window closes and nothing is still running — otherwise the staged
 * update is silently thrown away and re-downloaded next session.
 */
let updateReadyToInstall = false;
/** Version of the downloaded update (shown small in the Windows progress window). */
let downloadedVersion = '';

/** Whether a downloaded update is waiting to install on the next real quit. */
export function isUpdateReadyToInstall(): boolean {
  return updateReadyToInstall;
}

/**
 * Windows NSIS -> Velopack migration (261030, velopackMigration.ts). Once the
 * Velopack copy is installed beside this NSIS one, electron-updater stops: an
 * NSIS update applied on quit would rewrite the old copy and its shortcuts.
 * The sidebar's "Update Sei" button then restarts into the Velopack copy.
 */
let migrationRestart: (() => void) | null = null;

export function handOffUpdatesToMigration(restart: () => void, version: string): void {
  migrationRestart = restart;
  if (autoUpdater) autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater = null;
  updateReadyToInstall = false;
  logger.info(`updater: Velopack ${version} installed beside this copy; electron-updater stopped`);
  send(IpcChannel.app.updateDownloaded, { forced: false, onRestart: true, version });
}

/**
 * Windows Velopack self-repair (product call 261120, velopackRepair.ts). The
 * repair reinstalls Sei from a full Setup; once that Setup is downloaded and
 * verified the updater stops and the "Update Sei" button (or the safe-mode
 * screen's install) runs the repair. Its download shows as update progress.
 */
let repairRestart: (() => void) | null = null;
let repairOffer: Record<string, unknown> | null = null;

export function handOffUpdatesToRepair(restart: () => void, version: string, forced: boolean): void {
  repairRestart = restart;
  if (autoUpdater) autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater = null;
  updateReadyToInstall = false;
  logger.info(`updater: repair Setup ${version} ready; updater stopped`);
  repairOffer = forced ? { forced: true, version } : { forced: false, onRestart: true, version };
  send(IpcChannel.app.updateDownloaded, repairOffer);
}

export function sendRepairProgress(percent: number): void {
  send(IpcChannel.app.updateProgress, { percent });
}

export function sendRepairFailed(message: string): void {
  send(IpcChannel.app.updateError, message);
}

/** The self-repair stopped holding the updater after it skipped a check: check now. */
export function recheckAfterRepairHold(): void {
  if (!autoUpdater) return;
  lastBackgroundCheckAt = 0;
  maybeBackgroundCheck('repair-hold-released');
}

/* -------------------------------------------------------------------------- */
/*  version.json fetch (ported from updateChecker.ts)                          */
/* -------------------------------------------------------------------------- */

/**
 * Best-effort fetch of a policy feed. Returns null on any failure (no network,
 * timeout, bad JSON, non-2xx). Backward-compatible: the legacy
 * `{version, downloadUrl, notes}` shape still parses — `changelog` falls back
 * to `notes` and `apply` defaults to `on-restart` when absent.
 */
function fetchPolicyFrom(url: string): Promise<VersionPolicy | null> {
  return new Promise((resolve) => {
    const req = net.request({ url, method: 'GET', redirect: 'follow' });
    const timer = setTimeout(() => {
      try {
        req.abort();
      } catch {
        /* already settled */
      }
      resolve(null);
    }, VERSION_FETCH_TIMEOUT_MS);

    let body = '';
    req.on('response', (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        clearTimeout(timer);
        resolve(null);
        return;
      }
      res.on('data', (chunk) => {
        body += chunk.toString('utf8');
      });
      res.on('end', () => {
        clearTimeout(timer);
        try {
          const json = JSON.parse(body) as Record<string, unknown>;
          if (typeof json?.version !== 'string') {
            resolve(null);
            return;
          }
          const changelog =
            typeof json.changelog === 'string'
              ? json.changelog
              : typeof json.notes === 'string'
                ? json.notes
                : null;
          resolve({
            version: json.version,
            apply: normalizeApply(json.apply),
            changelog,
            downloadUrl:
              typeof json.downloadUrl === 'string' ? json.downloadUrl : 'https://sei.gg/',
            minSupported: parseMinSupported(json.minSupported),
          });
        } catch {
          resolve(null);
        }
      });
    });
    req.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    req.end();
  });
}

/**
 * Fetch the update policy for THIS client's channel.
 *
 * Beta clients read version-beta.json, stable clients read version.json, so a
 * changelog written for a pre-release never reaches users who never opted in.
 * The site does not have to carry the beta file: a missing or broken one falls
 * back to version.json, which is the pre-260726 behavior.
 *
 * LIMITATION worth remembering: the client that reads this is the one being
 * OFFERED the update, i.e. the older build. So a given release's notes are
 * segmented only if the build the user is upgrading FROM already had this code.
 * The first beta to benefit is the one after 0.5.0-beta.1 — every 0.4.7 client
 * offered 0.5.0-beta.1 still read the shared version.json, and there was no way
 * to segment it: the URL is a constant and the request carries no app version
 * (Electron's default UA has no app token).
 */
async function fetchVersionPolicy(): Promise<VersionPolicy | null> {
  if (allowPrerelease) {
    const beta = await fetchPolicyFrom(VERSION_URL_BETA);
    if (beta) return beta;
    logger.info('updater: no beta policy feed, falling back to version.json');
  }
  return fetchPolicyFrom(VERSION_URL);
}

/* -------------------------------------------------------------------------- */
/*  Renderer push helper                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Pushes held until the renderer says it is listening (261031, T277). The
 * updater now starts at whenReady, before the window exists, so a startup
 * check that answers quickly would otherwise push into nothing. null = not
 * holding (the default, and after flushUpdatePushes()).
 */
let heldPushes: Array<{ channel: string; payload: unknown }> | null = null;
const HELD_PUSHES_MAX = 32;

function send(channel: string, payload?: unknown): void {
  if (heldPushes) {
    // Progress only matters as its latest value.
    if (channel === IpcChannel.app.updateProgress) {
      heldPushes = heldPushes.filter((p) => p.channel !== IpcChannel.app.updateProgress);
    }
    if (heldPushes.length < HELD_PUSHES_MAX) heldPushes.push({ channel, payload });
    return;
  }
  const win = getMainWindow?.() ?? null;
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, payload);
  }
}

/** Start holding pushes (a new renderer is about to take over). */
export function holdUpdatePushes(): void {
  heldPushes = heldPushes ?? [];
}

/** True once the safe-mode screen owns the updater (startup or an in-process start failure). */
let safeModeActive = false;

/** The safe-mode screen took over in this process (an in-process start failure). */
export function enterUpdaterSafeMode(): void {
  safeModeActive = true;
  holdUpdatePushes();
}

/**
 * The renderer (main window or safe-mode screen) is mounted and listening:
 * deliver what was held and send directly from now on. Idempotent.
 */
export function flushUpdatePushes(): void {
  const held = heldPushes;
  heldPushes = null;
  if (!held) return;
  for (const p of held) send(p.channel, p.payload);
}

/* -------------------------------------------------------------------------- */
/*  autoUpdater wiring (packaged only)                                         */
/* -------------------------------------------------------------------------- */

/**
 * Lazily load + configure electron-updater's autoUpdater and attach the event
 * handlers ONCE. Returns null in dev (unpackaged) — the caller must guard on
 * app.isPackaged before relying on the return value. Any load failure
 * (corrupt install, missing app-update.yml) degrades to null + a warn so the
 * app still boots.
 */
function ensureAutoUpdater(): AutoUpdater | null {
  if (!app.isPackaged) {
    logger.info('updater disabled in dev (autoUpdater not loaded — unpackaged)');
    return null;
  }
  if (migrationRestart || repairRestart) return null;
  if (autoUpdater && wired) return autoUpdater;
  // A Velopack install whose Update.exe is gone looks like "not Velopack" to
  // velopackInstalled(); electron-updater would then install a second, NSIS
  // copy beside it. The self-repair reinstalls it instead.
  if (process.platform === 'win32' && velopackLayoutBroken()) {
    logger.warn('updater: Velopack install without a working updater; leaving it to the self-repair');
    return null;
  }
  try {
    // Windows (261030): a Velopack install updates through Velopack; an NSIS
    // install (and macOS) keeps electron-updater, so one build serves both
    // while NSIS users migrate.
    const velo = process.platform === 'win32' && velopackInstalled() ? createVelopackAutoUpdater() : null;
    if (velo) {
      logger.info('updater: Velopack install detected, using the Velopack UpdateManager');
      autoUpdater = velo;
    } else {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mod = require('electron-updater') as { autoUpdater: AutoUpdater };
      autoUpdater = mod.autoUpdater;
    }
  } catch (err) {
    logger.warn(`updater: failed to load electron-updater (${(err as Error).message})`);
    autoUpdater = null;
    return null;
  }

  // FIRST, before any other configuration: electron-updater logs the reason it
  // rejects a download (bad signature, checksum mismatch, failed rename) to its
  // own logger and to nothing else. Left at the default `console` those lines
  // are lost in a packaged build. 260803: that cost eight days on a Windows
  // update failure whose single explanatory line existed and was unreachable.
  autoUpdater.logger = updaterLog;

  // We branch download per level, so never auto-download; install pending
  // updates on the next quit by default (mandatory on-restart timing).
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  // The library default, pinned (261030): the Windows in-app restart is a
  // non-silent install, which relaunches Sei only through this flag (see
  // updateInstall.ts). The update-on-quit run never relaunches either way.
  autoUpdater.autoRunAppAfterInstall = true;
  // Channel: stable-only unless the user opted into advanced updates. Seeded
  // from config by initUpdater before this runs; setUpdateChannel flips it live.
  autoUpdater.allowPrerelease = allowPrerelease;

  // checking/not-available are FEEDBACK for the manual Settings button (and
  // the startup check) — a background re-check stays invisible unless it
  // actually finds something, so the Settings status label never flips on its
  // own when a focus/wake/timer check runs.
  autoUpdater.on('checking-for-update', () => {
    checkReport.begin(checkTrigger(), Date.now(), process.uptime());
    if (!isBackgroundDiscovery()) send(IpcChannel.app.updateChecking);
  });

  autoUpdater.on('update-not-available', (info: unknown) => {
    // The Velopack adapter says when a newer version exists but is held back here.
    const heldBy = heldByFrom(info);
    noteCheckEnded(heldBy ? { result: 'held', heldBy, to: versionOf(info) } : { result: 'none' });
    if (!isBackgroundDiscovery()) send(IpcChannel.app.updateNotAvailable);
  });

  autoUpdater.on('update-available', (info: unknown) => {
    const to = versionOf(info);
    noteCheckEnded({ result: 'found', to, level: to ? deriveLevel(app.getVersion(), to) : undefined });
    void handleUpdateAvailable(info);
  });

  autoUpdater.on('download-progress', (progress: unknown) => {
    const percent =
      progress && typeof progress === 'object' && typeof (progress as { percent?: unknown }).percent === 'number'
        ? (progress as { percent: number }).percent
        : 0;
    const total =
      progress && typeof progress === 'object' && typeof (progress as { total?: unknown }).total === 'number'
        ? (progress as { total: number }).total
        : null;
    if (download && total) download.bytes = total;
    send(IpcChannel.app.updateProgress, { percent });
  });

  autoUpdater.on('update-downloaded', (info: unknown) => {
    const version =
      info && typeof info === 'object' && typeof (info as { version?: unknown }).version === 'string'
        ? (info as { version: string }).version
        : undefined;
    // Velopack reports the time it spent staging and checking the package.
    const prepareMs =
      info && typeof info === 'object' && typeof (info as { prepareMs?: unknown }).prepareMs === 'number'
        ? (info as { prepareMs: number }).prepareMs
        : undefined;
    noteDownloaded(version, prepareMs);
    void handleUpdateDownloaded(version);
  });

  if (process.platform === 'darwin') {
    // Squirrel.Mac's own "ready to install" (see macPrepare).
    try {
      nativeUpdater.on('update-downloaded', () => {
        nativeReadyAt = Date.now();
        if (macPrepare) finishMacPrepare(false);
      });
    } catch (err) {
      logger.warn(`updater: could not watch Squirrel.Mac (${(err as Error).message})`);
    }
  }

  autoUpdater.on('error', (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    // A feed entry with no downloadable build behind it (a draft release's
    // tag, or a tag whose build has not landed) is "nothing to install", not a
    // failed check. Still logged at warn: a PUBLISHED release missing its .yml
    // looks identical from here and would otherwise go unnoticed.
    if (isMissingReleaseArtifacts(err)) {
      logger.warn(`updater: ignoring feed entry with no installable assets (${message})`);
      noteCheckEnded({ result: 'none' });
      if (!isBackgroundDiscovery()) send(IpcChannel.app.updateNotAvailable);
      return;
    }
    logger.warn(`updater error: ${message}`);
    const stage: UpdateStage = macPrepare ? 'prepare' : download ? 'download' : 'check';
    if (stage === 'check') noteCheckEnded({ result: 'error', errorClass: classifyUpdateError(message) });
    if (stage === 'download') download = null;
    if (stage === 'prepare') finishMacPrepare(false);
    noteUpdateFailure(stage, message, err);
    send(IpcChannel.app.updateError, message);
  });

  wired = true;
  return autoUpdater;
}

/* -------------------------------------------------------------------------- */
/*  Flow A/B — update-available handling                                       */
/* -------------------------------------------------------------------------- */

/**
 * Handle electron-updater's `update-available`. Derives the level from semver,
 * fetches the version.json policy (changelog + apply + minSupported, which
 * raises optional to mandatory below it), and branches:
 *   - optional → push app:update-available (no download yet).
 *   - mandatory → downloadUpdate() silently + stash the pending changelog;
 *     the actual install timing is decided in handleUpdateDownloaded.
 */
async function handleUpdateAvailable(info: unknown): Promise<void> {
  // Captured before the first await — the event fires inside checkForUpdates(),
  // so a manual check that overlaps a background one is still in flight here and
  // correctly forces foreground treatment (feedback + no dedup).
  const fromBackground = isBackgroundDiscovery();
  const au = autoUpdater;
  if (!au) return;
  const latestVersion =
    info && typeof info === 'object' && typeof (info as { version?: unknown }).version === 'string'
      ? (info as { version: string }).version
      : '';
  const currentVersion = app.getVersion();
  const semverLevel = deriveLevel(currentVersion, latestVersion);
  if (semverLevel === 'none') {
    // electron-updater thinks newer, our policy says no (downgrade/equal/
    // unparseable) — treat as up to date (silently for a background check).
    if (!fromBackground) send(IpcChannel.app.updateNotAvailable);
    return;
  }
  if (fromBackground && handledVersions.has(latestVersion)) return;
  handledVersions.add(latestVersion);

  const policy = await fetchVersionPolicy();
  const changelog = policy?.changelog ?? undefined;
  const downloadUrl = policy?.downloadUrl ?? 'https://sei.gg/';
  // apply is the operator's severity lever (version.json):
  //   - "on-restart" (the DEFAULT for normal releases): silent download,
  //     dismissable "restart now / later" popup, installs on next quit.
  //   - "now" (CRITICAL releases only): forced restart after the download —
  //     including apps that discover it via a background check, i.e.
  //     mid-session. Reserve it for updates worth interrupting a live game or
  //     call for; everything else ships as on-restart.
  const apply = policy?.apply ?? 'on-restart';
  // minSupported (261031): an install below the feed's floor takes even a
  // minor/major update the mandatory way. Same apply timing as a patch.
  const level = applyMinSupported(semverLevel, currentVersion, policy?.minSupported);
  if (level !== semverLevel) {
    logger.info(`updater: ${currentVersion} is below minSupported ${policy?.minSupported}; ${latestVersion} is mandatory`);
  }

  if (level === 'optional') {
    mandatoryApply = null;
    offeredOptional = { version: latestVersion, changelog: changelog ?? '' };
    send(IpcChannel.app.updateAvailable, {
      latestVersion,
      currentVersion,
      downloadUrl,
      level: 'optional',
      changelog,
    });
    return;
  }

  // mandatory (patch-only, or below minSupported) → silent download. Stash
  // the changelog so it can be shown on the next launch (on-restart) or right
  // after the forced restart.
  mandatoryApply = apply;
  beginDownload('mandatory');
  try {
    const state = await loadUpdateState();
    await saveUpdateState({
      ...state,
      pending: { version: latestVersion, changelog: changelog ?? '' },
    });
  } catch (err) {
    logger.warn(`updater: failed to stash pending what's-new (${(err as Error).message})`);
  }
  try {
    await au.downloadUpdate();
  } catch (err) {
    const message = (err as Error).message;
    logger.warn(`updater: mandatory downloadUpdate failed (${message})`);
    if (download) {
      download = null;
      noteUpdateFailure('download', message, err);
    }
    send(IpcChannel.app.updateError, message);
  }
}

/* -------------------------------------------------------------------------- */
/*  Flow C tail / mandatory tail — update-downloaded handling                  */
/* -------------------------------------------------------------------------- */

/**
 * Handle electron-updater's `update-downloaded`. Behavior depends on which
 * flow drove the download:
 *   - mandatory + apply==='now'  → push downloaded{forced:true}, then
 *     quitAndInstall() after a brief overlay delay.
 *   - mandatory + apply==='on-restart' → push downloaded{forced:false,
 *     onRestart:true}; the renderer shows the sidebar "Update Sei" button.
 *     autoInstallOnAppQuit applies it on the next quit either way.
 *   - optional (consented) → push downloaded{forced:false}; same button,
 *     same deal. The renderer no longer auto-installs (260801): the user may have
 *     accepted the download minutes ago and be mid-game by the time it lands,
 *     so the restart is theirs to trigger via app:update-install.
 */
async function handleUpdateDownloaded(version?: string): Promise<void> {
  updateReadyToInstall = true;
  if (typeof version === 'string') downloadedVersion = version;
  // CI harness (velopack-update.yml): nobody clicks "Update Sei" on a runner.
  // SEI_VELOPACK_CI_TRIGGER names a file the harness creates when it is ready
  // (recording, file locks in place); without it the action runs at once.
  if (process.env.SEI_VELOPACK_CI === '1') {
    const mode = process.env.SEI_VELOPACK_CI_MODE ?? 'restart';
    ciMark('downloaded', { target: version, mode });
    const trigger = process.env.SEI_VELOPACK_CI_TRIGGER;
    if (trigger) {
      while (!existsSync(trigger)) await new Promise((r) => setTimeout(r, 100));
      ciMark('triggered', { mode });
    }
    if (mode === 'quit') {
      app.quit(); // the quit handler hands the package to Update.exe, no relaunch
    } else if (mode === 'restart') {
      void installDownloadedUpdate();
    } // 'download-only': CI kills the process, the next launch applies it
    return;
  }
  const apply = mandatoryApply;
  if (apply === null) {
    // Optional consented flow.
    send(IpcChannel.app.updateDownloaded, { forced: false, version });
    return;
  }
  // Mandatory flow.
  if (apply === 'now') {
    send(IpcChannel.app.updateDownloaded, { forced: true, version });
    setTimeout(() => {
      const au = autoUpdater;
      if (au) void restartIntoUpdate(au, 0);
    }, FORCED_RESTART_DELAY_MS);
    return;
  }
  // apply === 'on-restart' → surface the "ready, restart to apply" state so
  // the download indicator doesn't hang at 100% (it previously sent nothing
  // here, leaving the renderer stuck in the 'downloading' state). The update
  // still installs on the next quit via autoInstallOnAppQuit; the sidebar
  // "Update Sei" button just lets the user restart into it now.
  send(IpcChannel.app.updateDownloaded, { forced: false, onRestart: true, version });
  // "next quit" means a real process quit: Cmd-Q, or the quit-on-last-window-
  // close that index.ts adds on macOS when this update is ready. Closing the
  // window alone never installed anything on macOS (260909).
  logger.info('updater: mandatory update downloaded; applies on next quit (sidebar button offers restart now)');
}

/* -------------------------------------------------------------------------- */
/*  Flow D — post-update what's-new (next launch)                              */
/* -------------------------------------------------------------------------- */

/**
 * Run on launch (packaged only). If a stashed `pending` matches the running
 * version, show it and clear the record. Otherwise fall back to a best-effort
 * version.json fetch IF lastSeenVersion → cur is a patch-only forward bump
 * (the user never saw a changelog up front). Always record lastSeenVersion=cur.
 *
 * Skipped entirely when !app.isPackaged: app.getVersion() is a benign dev
 * string there, and there's no real install to have updated — writing junk to
 * update-state.json would only confuse the next packaged run.
 */
// Holds the post-update changelog from this launch's check until the renderer
// pulls it (via getPendingWhatsNew). The `send()` push is fire-and-forget and
// races the renderer mounting its onWhatsNew listener — especially on a forced
// `apply:"now"` restart, where the push fires during early main bootstrap and
// is dropped because nothing is listening yet. Retaining it here lets the
// renderer pull it on mount, so the changelog is never silently lost. (260625)
let pendingWhatsNew: WhatsNewEvent | null = null;
// The launch check runs at most once; the pull awaits it so a renderer that
// mounts before the (async) check finishes still gets the right answer.
let whatsNewComputed: Promise<void> | null = null;

function ensureWhatsNewComputed(): Promise<void> {
  if (!whatsNewComputed) whatsNewComputed = runWhatsNewCheck();
  return whatsNewComputed;
}

/**
 * Renderer pull (app:whats-new-get): wait for this launch's what's-new check to
 * finish, then return the pending changelog event and consume it (so it shows
 * exactly once). Returns null when there's nothing to show.
 */
export async function getPendingWhatsNew(): Promise<WhatsNewEvent | null> {
  await ensureWhatsNewComputed();
  const ev = pendingWhatsNew;
  pendingWhatsNew = null;
  return ev;
}

async function runWhatsNewCheck(): Promise<void> {
  if (!app.isPackaged) {
    logger.info("updater: what's-new check skipped in dev (unpackaged)");
    return;
  }
  const cur = app.getVersion();
  let state;
  try {
    state = await loadUpdateState();
  } catch (err) {
    logger.warn(`updater: what's-new load failed (${(err as Error).message})`);
    return;
  }

  // 261005: `update_installed {from, to}`. An update relaunch otherwise only
  // shows up as another app_opened, which inflates "any event" retention.
  // lastSeenVersion is absent on a fresh install (nothing was updated).
  // 261030: a timed Windows restart-to-update becomes one install-time sample
  // (it sizes the next progress window's estimate) and rides update_installed.
  const installSec = measuredInstallSeconds(state.installTiming, cur, Date.now());
  const progressWindow = state.installTiming?.progressWindow;
  // 261126: which updater ran the timed restart (absent = an older NSIS record).
  const timedUpdater = state.installTiming?.updater ?? 'nsis';
  // Only NSIS samples feed the NSIS progress window's estimate.
  const installSeconds =
    installSec === null || timedUpdater !== 'nsis'
      ? state.installSeconds
      : [...(state.installSeconds ?? []), installSec].slice(-INSTALL_HISTORY_MAX);
  // Click to this process starting, without this launch's own bootstrap.
  const processStart = Math.round(performance.timeOrigin);
  const outcome = installOutcome(state.installTiming, cur, processStart);
  if (outcome?.kind === 'no_effect') {
    logger.warn(`updater: the restart-to-update from ${cur} relaunched on ${cur} (${timedUpdater})`);
    noteUpdateFailure('install', 'no_effect');
  }
  if (installSec !== null) {
    logger.info(`updater: restart-to-update took ${installSec} s (progress window: ${progressWindow === true})`);
  }

  if (state.lastSeenVersion && state.lastSeenVersion !== cur) {
    const from = state.lastSeenVersion;
    const viaApp = Boolean(state.pending && state.pending.version === cur);
    const timing =
      installSec === null
        ? {}
        : {
            install_s: installSec,
            restart_ms: outcome?.kind === 'installed' ? outcome.ms : undefined,
            progress_window: progressWindow === true,
          };
    void import('./lazyAnalytics')
      .then(({ loadAnalytics }) => loadAnalytics())
      .then(({ capture }) =>
        capture('update_installed', {
          from,
          to: cur,
          via: viaApp ? 'in_app' : 'other',
          updater: installSec === null ? currentUpdater() : timedUpdater,
          ...timing,
        }),
      )
      .catch(() => {});
  }

  let shown = false;
  if (state.pending && state.pending.version === cur) {
    pendingWhatsNew = state.pending.brief
      ? { version: cur, changelog: state.pending.changelog, brief: true }
      : { version: cur, changelog: state.pending.changelog };
    send(IpcChannel.app.whatsNew, pendingWhatsNew);
    shown = true;
  } else if (shouldShowWhatsNew(state.lastSeenVersion, cur)) {
    // Fallback: a patch-only bump with no stash (e.g. installed via the OS
    // quit path before we could stash). Best-effort fetch the changelog.
    const policy = await fetchVersionPolicy();
    if (policy && policy.changelog) {
      pendingWhatsNew = { version: cur, changelog: policy.changelog };
      send(IpcChannel.app.whatsNew, pendingWhatsNew);
    }
    shown = true;
  }

  try {
    await saveUpdateState({
      version: 1,
      lastSeenVersion: cur,
      // Clear pending once shown (or if it was for a different version — a
      // stale stash from an aborted update should not linger).
      pending: shown ? null : state.pending && state.pending.version === cur ? null : state.pending,
      // The timing is consumed on every launch: a relaunch at the SAME version
      // means that install did not land, and it must not count later.
      installTiming: null,
      ...(installSeconds && installSeconds.length > 0 ? { installSeconds } : {}),
    });
  } catch (err) {
    logger.warn(`updater: what's-new save failed (${(err as Error).message})`);
  }
}

/* -------------------------------------------------------------------------- */
/*  Public API                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Fire a background update check unless one ran within MIN_BACKGROUND_GAP_MS or
 * is still in flight. Shared by the periodic timer and every event trigger, so
 * the throttle and the background-only softenings (silent checking/
 * not-available, per-run version dedup in handleUpdateAvailable) apply
 * uniformly. No-op in dev / on load failure (no autoUpdater).
 */
function maybeBackgroundCheck(reason: string): void {
  if (backgroundCheckInFlight || manualCheckInFlight) return;
  const now = Date.now();
  if (now - lastBackgroundCheckAt < MIN_BACKGROUND_GAP_MS) return;
  lastBackgroundCheckAt = now;
  // Notices ride this exact clock (260725) — one throttle, one set of triggers,
  // one extra ~1KB GET per wake-up. It sits ABOVE the autoUpdater guard on
  // purpose: nothing about fetching a JSON feed is packaged-only, so notices
  // work in dev while the update check stays disabled there.
  void refreshNotices(reason);
  const au = autoUpdater;
  if (!au) return;
  backgroundCheckInFlight = true;
  backgroundCheck = true;
  logger.info(`updater: background re-check (${reason})`);
  au
    .checkForUpdates()
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(`updater: background checkForUpdates failed (${message})`);
      // Missing artifacts is a release-shape condition, not a network failure
      // — the mirror carries the same release, so flipping onto it would
      // strand a supported-region user there for nothing (260817, W10; the
      // manual check path has always filtered this).
      if (!isMissingReleaseArtifacts(err) && retryOnMirror(au, message)) {
        return au.checkForUpdates().catch((err2: unknown) => {
          logger.warn(`updater: mirror checkForUpdates failed (${(err2 as Error)?.message ?? err2})`);
        });
      }
      return undefined;
    })
    .finally(() => {
      backgroundCheck = false;
      backgroundCheckInFlight = false;
    });
}

/**
 * Initialize the updater. Wires autoUpdater (packaged only), runs the launch
 * what's-new check, then kicks off the startup auto-check (Flow A). Safe to
 * call in dev — it just logs "disabled in dev" and runs nothing that touches
 * autoUpdater.
 */
/** How long the startup check waits for the profile scope before reading the channel anyway. */
const CHANNEL_GATE_MAX_MS = 15_000;

/**
 * The startup channel read (advanced_updates), so a manual check from the
 * safe-mode screen never races it onto the wrong feed. Null before init.
 */
let channelInit: Promise<void> | null = null;

export interface UpdaterInitDeps {
  getMainWindow: () => BrowserWindow | null;
  /**
   * 261031 (T277): the startup check waits for this (at most
   * CHANNEL_GATE_MAX_MS) before reading the beta-channel preference, because
   * the updater now starts before bootstrap has picked the profile scope.
   */
  channelReady?: Promise<void>;
  /** Hold renderer pushes until flushUpdatePushes() (the renderer's ready ping). */
  holdPushes?: boolean;
  /** Run the notices startup refresh here (default true). Early boot leaves it to bootstrap. */
  startupNotices?: boolean;
  /**
   * Safe mode: no what's-new, no notices, no automatic startup check (the
   * safe-mode screen asks for one so it gets the checking/up-to-date
   * feedback), and a pre-release build stays on the beta channel so a broken
   * beta can reach the beta that fixes it.
   */
  safeMode?: boolean;
  /**
   * 261203 (T614, launch speed): leave the update backend to a later
   * startUpdaterBackend() call instead of starting it here. The backend is
   * electron-updater's module graph (about 160 files, ~75 ms of synchronous
   * loading on a fast Linux box and the bulk of a ~1 s ready -> window gap on
   * Windows) or the Velopack UpdateManager, plus the startup check and the
   * focus/wake/timer check triggers. Everything else (pushes held, what's-new,
   * the channel read) still starts here. A renderer call that needs the
   * backend before then (manual check, channel toggle) loads it on demand.
   */
  deferBackend?: boolean;
}

/** True once initUpdater ran (startUpdaterBackend does nothing before). */
let initialized = false;
/** True once startUpdaterBackend ran (it runs at most once). */
let backendStarted = false;

export function initUpdater(deps: UpdaterInitDeps): void {
  getMainWindow = deps.getMainWindow;
  if (deps.holdPushes) heldPushes = heldPushes ?? [];
  const safeMode = deps.safeMode === true;
  safeModeActive = safeMode;
  initialized = true;
  // Flow D — what's-new on launch (skipped in dev internally). Memoized so the
  // renderer's pull (getPendingWhatsNew) shares this one computation.
  // Not in safe mode: it records lastSeenVersion, and the changelog belongs
  // to the normal app that can show it.
  if (!safeMode) void ensureWhatsNewComputed();

  // Seed the throttle so the window's own launch-time focus event doesn't
  // immediately fire a redundant second check. Done before anything else so it
  // holds on the dev path too (where the notices refresh below is the only
  // thing riding the cadence).
  lastBackgroundCheckAt = Date.now();
  // Notices — startup leg of the shared cadence (260725). Runs in dev as well.
  if (!safeMode && deps.startupNotices !== false) void refreshNotices('startup');

  // Seed the channel from persisted config BEFORE the first check, so an
  // advanced-updates user checks the beta feed from the first check on. Config
  // load is async and best-effort: on any failure we keep the safe stable
  // default (a normal user must never be silently moved onto a beta). The lazy
  // import keeps configStore out of updater's cold-start graph. The backend
  // may load before or after this settles: ensureAutoUpdater seeds it from
  // allowPrerelease, and this sets it on a backend that is already there.
  channelInit = (async () => {
    if (deps.channelReady) {
      await Promise.race([
        deps.channelReady,
        new Promise<void>((r) => setTimeout(r, CHANNEL_GATE_MAX_MS).unref?.()),
      ]);
    }
    try {
      const { loadConfig } = await import('./configStore');
      const cfg = await loadConfig();
      allowPrerelease = cfg.advanced_updates === true;
    } catch (err) {
      logger.warn(`updater: advanced-updates config read failed (${(err as Error).name})`);
    }
    if (safeMode && isPrereleaseVersion(app.getVersion())) allowPrerelease = true;
    if (autoUpdater) autoUpdater.allowPrerelease = allowPrerelease;
  })();

  if (!deps.deferBackend) startUpdaterBackend();
}

/**
 * Load the update backend (electron-updater or the Velopack UpdateManager),
 * start the startup auto-check (Flow A) and attach the automatic check
 * triggers. initUpdater runs this itself unless `deferBackend` was set, in
 * which case boot.ts calls it once the first window is up (T614). Runs once;
 * does nothing before initUpdater.
 */
export function startUpdaterBackend(): void {
  if (!initialized || backendStarted) return;
  backendStarted = true;
  // A manual check or the channel toggle may have loaded it already; then
  // this returns that same, already wired instance.
  const au = ensureAutoUpdater();
  // Not while the safe-mode screen owns the updater (from the start, or an
  // in-process start failure since): it asks for its own check.
  if (au && !safeModeActive) {
    // Flow A — startup auto-check, on the channel read at init.
    void (async () => {
      await channelInit;
      au.checkForUpdates().catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        logger.warn(`updater: startup checkForUpdates failed (${message})`);
        // Same release-shape filter as the background path (260817, W10).
        if (!isMissingReleaseArtifacts(err) && retryOnMirror(au, message)) {
          au.checkForUpdates().catch((err2: unknown) => {
            logger.warn(`updater: mirror checkForUpdates failed (${(err2 as Error)?.message ?? err2})`);
          });
        }
      });
    })();
  }

  // Flow A' — self-notice a release without a relaunch. Responsiveness is
  // event-driven (see maybeBackgroundCheck); the periodic timer is only a
  // backstop for a session left continuously in the foreground. All triggers
  // share the same throttle + background-only softenings: an already-seen
  // version is not re-handled, and checking/not-available stay silent. apply is
  // NOT softened — "now" means critical, so running apps restart too (see
  // handleUpdateAvailable). The throttle was seeded at init, so attaching
  // these a few seconds later changes no check.
  setInterval(() => maybeBackgroundCheck('periodic'), PERIODIC_CHECK_INTERVAL_MS);

  if (!eventsWired) {
    eventsWired = true;
    // The user just returned to the app — the most likely moment to act on an
    // update, after any length of time away.
    app.on('browser-window-focus', () => maybeBackgroundCheck('window-focus'));
    // The machine woke or the screen unlocked — likely a long gap since the
    // last check. powerMonitor is main-process only and safe post-ready.
    powerMonitor.on('resume', () => maybeBackgroundCheck('resume'));
    powerMonitor.on('unlock-screen', () => maybeBackgroundCheck('unlock-screen'));
  }
}

/**
 * Flow B — manual "Check for updates" (Settings). In dev, immediately reports
 * not-available so the UI resolves. In packaged, triggers a real check whose
 * events flow through the same handlers as the startup check.
 */
export async function checkForUpdatesManual(): Promise<void> {
  // A manual check refreshes notices too — same cadence, and the user asking
  // "is there anything new" is exactly when an unseen announcement should land.
  // Not from the safe-mode screen: it cannot show a popup.
  if (!safeModeActive) void refreshNotices('manual');
  // The startup channel read first, so the check hits the right feed.
  if (channelInit) await channelInit;
  const au = ensureAutoUpdater();
  if (!au) {
    // A repair Setup waiting to run is what this check would find.
    if (repairOffer) send(IpcChannel.app.updateDownloaded, repairOffer);
    else send(IpcChannel.app.updateNotAvailable);
    return;
  }
  // Take priority over any in-flight background check for the duration (see
  // isBackgroundDiscovery), so the Settings flow always gets its feedback. Also
  // count as a check for the throttle, so a focus/wake event right after a
  // manual check doesn't fire a redundant background one.
  manualCheckInFlight = true;
  lastBackgroundCheckAt = Date.now();
  send(IpcChannel.app.updateChecking);
  try {
    await au.checkForUpdates();
  } catch (err) {
    const message = (err as Error).message;
    if (isMissingReleaseArtifacts(err)) {
      logger.warn(`updater: manual check found no installable release (${message})`);
      send(IpcChannel.app.updateNotAvailable);
    } else if (retryOnMirror(au, message)) {
      try {
        await au.checkForUpdates();
      } catch (err2) {
        const message2 = (err2 as Error).message;
        logger.warn(`updater: mirror checkForUpdates failed (${message2})`);
        send(IpcChannel.app.updateError, message2);
      }
    } else {
      logger.warn(`updater: manual checkForUpdates failed (${message})`);
      send(IpcChannel.app.updateError, message);
    }
  } finally {
    manualCheckInFlight = false;
  }
}

/**
 * Switch the update channel (Settings "Experimental updates" toggle). The renderer
 * persists `advanced_updates` in config; this applies the choice to the live
 * updater so it takes effect without a re-launch.
 *
 *   - `advanced` true  → beta channel: `allowPrerelease = true`, so any newer
 *     release (including GitHub pre-releases) is offered. A check fires now so a
 *     waiting beta surfaces immediately instead of at the next focus/timer tick.
 *   - `advanced` false → stable only: `allowPrerelease = false`. No check is
 *     fired — the user simply stops being offered pre-releases; a build already
 *     installed is not downgraded (electron-updater's default), so they hold
 *     until stable catches up.
 *
 * No-op beyond recording the flag in dev / on load failure (no autoUpdater).
 */
export function setUpdateChannel(advanced: boolean): void {
  allowPrerelease = advanced;
  const au = ensureAutoUpdater();
  if (!au) {
    logger.info(`updater: channel = ${advanced ? 'beta' : 'stable'} (no autoUpdater — dev/load failure)`);
    return;
  }
  au.allowPrerelease = advanced;
  // The generic mirror feed encodes the channel in its feed FILENAME
  // (latest-mac.yml vs beta-mac.yml), so when the mirror is active the toggle
  // must re-arm the feed URL too — allowPrerelease alone only affects the
  // GitHub provider's release filtering.
  if (mirrorFeedActive) {
    try {
      applyMirrorFeed(au);
    } catch (err) {
      logger.warn(`updater: mirror feed re-arm failed (${(err as Error).message})`);
    }
  }
  logger.info(`updater: channel = ${advanced ? 'beta (pre-releases included)' : 'stable only'}`);
  // Enabling may reveal a waiting beta. Route through the manual path so the
  // Settings status line gets its checking/available/not-available feedback,
  // and so a background check running concurrently doesn't suppress it.
  if (advanced) void checkForUpdatesManual();
}

/**
 * Flow C — consent to download an available OPTIONAL update. download-progress
 * ticks push app:update-progress; on completion handleUpdateDownloaded pushes
 * app:update-downloaded {forced:false}.
 */
export async function downloadAcceptedUpdate(): Promise<void> {
  const au = ensureAutoUpdater();
  if (!au) return;
  mandatoryApply = null; // optional/consented flow.
  // Stash the accepted version so the relaunch confirms it ("Updated to vX")
  // without repeating the changelog the user just read. It also makes the
  // launch's update_installed event report via:'in_app' for this path.
  const offered = offeredOptional;
  if (offered && offered.version) {
    try {
      const state = await loadUpdateState();
      await saveUpdateState({
        ...state,
        pending: { version: offered.version, changelog: offered.changelog, brief: true },
      });
    } catch (err) {
      logger.warn(`updater: failed to stash accepted update (${(err as Error).message})`);
    }
  }
  beginDownload('optional');
  try {
    await au.downloadUpdate();
  } catch (err) {
    const message = (err as Error).message;
    logger.warn(`updater: downloadUpdate failed (${message})`);
    if (download) {
      download = null;
      noteUpdateFailure('download', message, err);
    }
    send(IpcChannel.app.updateError, message);
  }
}

/**
 * Restart into the downloaded update. macOS: quitAndInstall() as always.
 * Windows NSIS (261030): Sei's own progress window first, then the silent
 * installer under it; the stock installer window when that window cannot
 * start (windowsUpdateInstall.ts). Windows Velopack: quitAndInstall() is the
 * Velopack update screen, no progress window. `minHoldMs` = how long after
 * the call the stock installer may start at the earliest (the renderer's
 * restart note stays readable that long).
 */
async function restartIntoUpdate(au: AutoUpdater, minHoldMs: number): Promise<void> {
  // Boot safety (261031): an update hand-over says nothing about this start.
  noteNeutralExit();
  // A Velopack install (velopackUpdater.ts) has its own update screen and no
  // NSIS installer to watch: its quitAndInstall is the whole restart.
  if (process.platform === 'win32' && !velopackInstalled()) {
    try {
      const { installWithProgressWindow } = await import('./windowsUpdateInstall');
      await installWithProgressWindow({
        quitAndInstall: (...args) => au.quitAndInstall(...args),
        installerPath: au.installerPath,
        version: downloadedVersion,
        minHoldMs,
      });
      return;
    } catch (err) {
      // Only a failed module load lands here (the installer path never throws).
      logger.warn(`updater: progress window path failed (${(err as Error).message})`);
    }
  }
  // Velopack and macOS: the next launch turns this into install_s / restart_ms
  // on update_installed, or an install failure (no_effect) when it relaunches
  // on the same version.
  await recordInstallStart(currentUpdater());
  try {
    au.quitAndInstall(...restartInstallArgs(process.platform));
  } catch (err) {
    logger.warn(`updater: quitAndInstall failed (${(err as Error).message})`);
    noteUpdateFailure('install', (err as Error).message);
  }
}

/**
 * How long the Windows restart note stays up before the STOCK installer
 * window replaces Sei (fallback path only; Sei's own progress window goes up
 * as soon as it is ready). Was a renderer-side hold before 261030.
 */
const WINDOWS_RESTART_NOTE_MS = 3_000;

/**
 * Quit and install a downloaded update (the sidebar "Update Sei" button). On
 * Windows Sei's own progress window covers the install and Sei reopens when
 * it is done (see restartIntoUpdate and updateInstall.ts). No-op in dev.
 */
export async function installDownloadedUpdate(): Promise<void> {
  // NSIS -> Velopack migration: the Velopack copy is installed and
  // electron-updater is stopped, so the button restarts into that copy.
  if (migrationRestart) {
    migrationRestart();
    return;
  }
  if (repairRestart) {
    repairRestart();
    return;
  }
  const au = ensureAutoUpdater();
  if (!au) return;
  await restartIntoUpdate(au, WINDOWS_RESTART_NOTE_MS);
}
