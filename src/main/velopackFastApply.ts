/**
 * Fast Windows updates on Velopack (261030): pure helpers, no electron import,
 * so they unit-test on any host.
 *
 * Sei ships a patched Velopack Update.exe (build/velopack/, see its README)
 * with three additions this module drives:
 *
 *   `Update.exe stage --package <nupkg>`
 *       Extracts the downloaded package next to the app while Sei is still
 *       running, at background priority, into packages\SeiStaged\v<version>.
 *       It writes v<version>.ok only once the copy is complete and verified,
 *       so a killed or failed stage is simply ignored. It skips itself when
 *       the disk is short (last-result.txt says why).
 *   `apply ... --noHooks`
 *       Applies without app hooks and starts the new Sei right after the
 *       folder swap, before the bookkeeping. With a staged copy the swap is
 *       two renames, so the restart gap is roughly "Sei quits + Sei starts".
 *   `apply ... --seiOverlay <dir>`
 *       Shows <dir>'s frames (Sei's own update splash with "Updating…",
 *       rendered by Sei) as a native topmost window, from before Update.exe
 *       waits for Sei to exit until the restarted Sei shows its own window.
 *
 * A stock Update.exe ignores the unknown flags (its parser has
 * ignore_errors), so an old updater still applies, just slowly.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { VELOPACK_SPLASH_ADDED } from '../shared/addedLanguageCopy';
import { formatMessage, joinSentences, type UiLanguage } from '../shared/uiLanguage';

/** Folder (inside the Velopack packages dir) the stage command writes to. */
export const STAGE_DIR = 'SeiStaged';
/** Folder (inside the packages dir) the overlay frames are written to. */
export const OVERLAY_DIR = 'SeiOverlay';
/** The overlay switches from "Updating…" to a time estimate after this. */
export const SLOW_AFTER_MS = 8000;
/** Time-estimate frames, in seconds. Anything longer shows the "few minutes" frame. */
export const ETA_BUCKETS = [10, 20, 30, 45, 60, 120] as const;
/** Longest Sei waits for a stage before it offers the restart anyway. */
export const STAGE_TIMEOUT_MS = 10 * 60 * 1000;
/** Longest the quitting Sei waits for the overlay to report it is on screen. */
export const OVERLAY_SHOWN_TIMEOUT_MS = 1500;

export interface VelopackPaths {
  /** %LOCALAPPDATA%\Sei (or wherever Setup.exe installed). */
  root: string;
  packagesDir: string;
  updateExe: string;
  stageDir: string;
  overlayDir: string;
}

/**
 * The install layout around a Velopack-installed Sei.exe, which always runs
 * from <root>\current\Sei.exe. Null for any other layout (NSIS, dev).
 */
export function velopackPathsFor(execPath: string, p: typeof path = path.win32): VelopackPaths | null {
  const bin = p.dirname(execPath);
  if (p.basename(bin).toLowerCase() !== 'current') return null;
  const root = p.dirname(bin);
  const packagesDir = p.join(root, 'packages');
  return {
    root,
    packagesDir,
    updateExe: p.join(root, 'Update.exe'),
    stageDir: p.join(packagesDir, STAGE_DIR),
    overlayDir: p.join(packagesDir, OVERLAY_DIR),
  };
}

export interface ApplyArgsInput {
  packagePath: string;
  waitPid: number;
  restart: boolean;
  root: string;
  packagesDir: string;
  /** Present: show the native overlay from this folder. */
  overlayDir?: string;
}

/** Arguments for Update.exe apply, the same base set the velopack npm package passes, plus Sei's flags. */
export function applyArgs(i: ApplyArgsInput): string[] {
  const args = ['apply', '--package', i.packagePath, '--waitPid', String(i.waitPid), '--silent'];
  if (!i.restart) args.push('--norestart');
  args.push('--root', i.root, '--packageDir', i.packagesDir, '--noHooks');
  if (i.overlayDir) args.push('--seiOverlay', i.overlayDir);
  return args;
}

export function stageArgs(packagePath: string, root: string, packagesDir: string): string[] {
  return ['stage', '--package', packagePath, '--silent', '--root', root, '--packageDir', packagesDir];
}

/** True when stage left a complete copy of `version` (its .ok marker). */
export function stagedMarkerName(version: string): string {
  return `v${version}.ok`;
}

export interface StageResult {
  outcome: 'ok' | 'skipped' | 'failed' | 'unknown';
  line: string;
}

/** Parses packages\SeiStaged\last-result.txt ("ok 0.7.1 staged in 9123 ms", "skipped 0.7.1: low disk ..."). */
export function parseStageResult(text: string | null | undefined): StageResult {
  const line = (text ?? '').trim();
  const word = line.split(/\s+/, 1)[0];
  if (word === 'ok' || word === 'skipped' || word === 'failed') return { outcome: word, line };
  return { outcome: 'unknown', line };
}

/* -------------------------------------------------------------------------- */
/*  Update screen text                                                         */
/* -------------------------------------------------------------------------- */

export type UpdateLang = UiLanguage;

export interface UpdateScreenText {
  updating: string;
  error: string;
  /** Keyed by frame name: eta-10 .. eta-120, eta-long. */
  eta: Record<string, string>;
}

/**
 * The status line under the logo. Short on purpose: it sits in a 320 px wide
 * splash. The time estimate only appears when an update is slower than
 * expected (see SLOW_AFTER_MS); it keeps "Updating…" so the line never reads
 * as a different screen.
 */
export function updateScreenText(lang: UpdateLang): UpdateScreenText {
  if (lang !== 'en' && lang !== 'zh') {
    const c = VELOPACK_SPLASH_ADDED[lang];
    const eta: Record<string, string> = {};
    for (const s of ETA_BUCKETS) {
      let rest: string;
      if (s < 60) rest = formatMessage(c.secondsLeft, { s }, lang);
      else if (s === 60) rest = c.minuteLeft;
      else rest = formatMessage(c.minutesLeft, { n: s / 60 }, lang);
      eta[`eta-${s}`] = joinSentences(lang, c.updating, rest);
    }
    eta['eta-long'] = joinSentences(lang, c.updating, c.longer);
    return { updating: c.updating, error: c.error, eta };
  }
  const zh = lang === 'zh';
  const updating = zh ? '正在更新…' : 'Updating…';
  const eta: Record<string, string> = {};
  for (const s of ETA_BUCKETS) {
    let rest: string;
    if (s < 60) rest = zh ? `大约还需 ${s} 秒` : `about ${s} seconds left`;
    else if (s === 60) rest = zh ? '大约还需 1 分钟' : 'about a minute left';
    else rest = zh ? `大约还需 ${s / 60} 分钟` : `about ${s / 60} minutes left`;
    eta[`eta-${s}`] = zh ? `${updating}${rest}` : `${updating} ${rest}`;
  }
  eta['eta-long'] = zh ? `${updating}还需几分钟` : `${updating} a few more minutes`;
  return {
    updating,
    error: zh ? '更新失败，正在打开 Sei…' : "Couldn't update. Opening Sei…",
    eta,
  };
}

/** Every overlay frame: name -> status line. `updating` is required by Update.exe. */
export function overlayFrames(lang: UpdateLang): Record<string, string> {
  const t = updateScreenText(lang);
  return { updating: t.updating, error: t.error, ...t.eta };
}

/** <overlayDir>\overlay.txt for Update.exe: position in physical pixels plus frame files. */
export function overlaySpec(x: number, y: number, frameNames: readonly string[], slowAfterMs = SLOW_AFTER_MS): string {
  const lines = [`x=${Math.round(x)}`, `y=${Math.round(y)}`, `slowAfterMs=${slowAfterMs}`];
  for (const n of frameNames) lines.push(`frame.${n}=${n}.png`);
  return lines.join('\n') + '\n';
}

/**
 * True when a rendered overlay frame looks like the splash: mostly transparent
 * (no page backdrop; the status pill, splashPage.ts, covers about a tenth of
 * it: rendered frames measure 39-48% clear vs the 30% floor) with some
 * opaque ink (the logo). `pixels` is
 * 4 bytes per pixel with alpha last (BGRA or RGBA). An offscreen window's
 * first paint can be solid white before the page commits (CI run 41028220016:
 * 3 of 8 runs cached a white `updating` frame and the overlay showed a white
 * box), and a capture before the logo decodes is fully transparent.
 */
export function overlayFrameLooksRight(pixels: Uint8Array): boolean {
  const n = Math.floor(pixels.length / 4);
  if (n === 0) return false;
  let clear = 0;
  let ink = 0;
  for (let i = 3; i < n * 4; i += 4) {
    const a = pixels[i];
    if (a < 16) clear++;
    else if (a > 200) ink++;
  }
  return clear / n >= 0.3 && ink / n >= 0.005;
}

/* -------------------------------------------------------------------------- */
/*  Launch during an apply                                                     */
/* -------------------------------------------------------------------------- */

/** An applying.pid older than this is stale (an apply never takes this long). */
export const APPLYING_MARKER_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * True when Update.exe is applying right now, so a Sei launched by the user
 * must not start (it would hold files the swap renames, or be killed by it).
 * It leaves a relaunch request instead, which the apply honours.
 */
export function applyInProgress(
  markerText: string | null,
  markerMtimeMs: number,
  nowMs: number,
  isAlive: (pid: number) => boolean,
): boolean {
  if (markerText == null) return false;
  const pid = Number.parseInt(markerText.trim(), 10);
  if (!Number.isFinite(pid) || pid <= 0) return false;
  if (nowMs - markerMtimeMs > APPLYING_MARKER_MAX_AGE_MS) return false;
  return isAlive(pid);
}

/**
 * The image name in `tasklist /FI "PID eq N" /FO CSV /NH` output, or null
 * when the pid is not listed (tasklist then prints an INFO line).
 */
export function tasklistImage(out: string | null | undefined): string | null {
  const m = /^"([^"]+)","(\d+)"/m.exec(out ?? '');
  return m ? m[1] : null;
}

/** applying.pid is written by Update.exe itself (sei_fast::mark_applying). */
export function isUpdaterImage(image: string): boolean {
  return /^(update|squirrel)\.exe$/i.test(image);
}

/** A relaunch request older than this, with no apply running, is a leftover. */
export const RELAUNCH_LEFTOVER_AGE_MS = 30 * 1000;

/* -------------------------------------------------------------------------- */
/*  Staged rollout                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Optional rollout.<channel>.json next to the Velopack feed, the equivalent of
 * electron-updater's stagingPercentage: `{ "version": "0.7.1", "percent": 20 }`
 * offers 0.7.1 to 20% of installs. No file (or another version) = everyone.
 */
export interface RolloutRule {
  version: string;
  percent: number;
}

export function parseRolloutRule(json: unknown): RolloutRule | null {
  if (!json || typeof json !== 'object') return null;
  const r = json as { version?: unknown; percent?: unknown };
  if (typeof r.version !== 'string' || typeof r.percent !== 'number' || !Number.isFinite(r.percent)) return null;
  return { version: r.version, percent: Math.max(0, Math.min(100, r.percent)) };
}

/** Stable 0..99 bucket for this install and version, so each version samples a different 20%. */
export function rolloutBucket(installId: string, version: string): number {
  const h = createHash('sha256').update(`${installId}:${version}`).digest();
  return h.readUInt32BE(0) % 100;
}

export function rolloutAllows(rule: RolloutRule | null, targetVersion: string, installId: string): boolean {
  if (!rule || rule.version !== targetVersion) return true;
  if (rule.percent >= 100) return true;
  return rolloutBucket(installId, targetVersion) < rule.percent;
}

/* -------------------------------------------------------------------------- */
/*  Applying a pending update at launch                                        */
/* -------------------------------------------------------------------------- */

/** A launch-time apply of the same version is attempted at most this often before it waits for a fresh download. */
export const MAX_LAUNCH_APPLY_ATTEMPTS = 2;

export interface LaunchApplyState {
  version: string;
  attempts: number;
}

/**
 * 261202 launch speed: can the stage folder (packages\SeiStaged) hold an
 * update this launch might apply? `entries` is its listing: [] when the
 * folder does not exist, null when it could not be read.
 *
 * Velopack's getUpdatePendingRestart() opens every *-full.nupkg in packages\
 * to read its manifest, and the installed version's own full package always
 * sits there (~0.5 to 1 s on Windows, synchronous, in front of the window).
 * shouldApplyAtLaunch only says yes for a version whose `v<version>.ok`
 * marker is in this folder and that is newer than the running one, so a
 * listing without any newer `v<version>` entry (marker, verdict or staged
 * copy) means the full check cannot apply anything and is skipped. Anything
 * newer, even a stage without its marker, and an unreadable folder take the
 * full check as before.
 */
export function stageMayHoldUpdate(entries: readonly string[] | null, currentVersion: string): boolean {
  if (entries === null) return true;
  for (const name of entries) {
    const m = /^v(.+?)(?:\.ok|\.sig)?$/i.exec(name);
    if (m && compareVersions(m[1], currentVersion) > 0) return true;
  }
  return false;
}

/**
 * Should this launch apply the pending (downloaded and staged) update before
 * Sei starts? Not right after Update.exe restarted us (that apply just ran;
 * if we are still old, it failed), and not after repeated failed attempts at
 * the same version (no update loop).
 */
export function shouldApplyAtLaunch(
  pendingVersion: string | null,
  currentVersion: string,
  staged: boolean,
  restartedByUpdater: boolean,
  state: LaunchApplyState | null,
): boolean {
  if (!pendingVersion || !staged || restartedByUpdater) return false;
  if (compareVersions(pendingVersion, currentVersion) <= 0) return false;
  if (state && state.version === pendingVersion && state.attempts >= MAX_LAUNCH_APPLY_ATTEMPTS) return false;
  return true;
}

/** Semver-ish compare (major.minor.patch, then prerelease: none > any). */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): { nums: number[]; pre: string } => {
    const [main, ...pre] = v.replace(/^v/, '').split('-');
    return { nums: main.split('.').map((n) => Number.parseInt(n, 10) || 0), pre: pre.join('-') };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  const xa = pa.pre.split('.');
  const xb = pb.pre.split('.');
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    if (xa[i] === undefined) return -1;
    if (xb[i] === undefined) return 1;
    const na = Number(xa[i]);
    const nb = Number(xb[i]);
    if (Number.isFinite(na) && Number.isFinite(nb)) {
      if (na !== nb) return na < nb ? -1 : 1;
    } else if (xa[i] !== xb[i]) {
      return xa[i] < xb[i] ? -1 : 1;
    }
  }
  return 0;
}

/**
 * The locator VelopackApp.run() would build for itself (create_config_from_root_dir in
 * Velopack's locator.rs), as the velopack package's setLocator() takes it.
 */
export interface VelopackLocatorConfig {
  RootAppDir: string;
  UpdateExePath: string;
  PackagesDir: string;
  ManifestPath: string;
  CurrentBinaryDir: string;
  IsPortable: boolean;
}

/** id, version and channel from current\sq.version (the package's nuspec), or null when any is missing. */
export function parseAppManifest(xml: string | null | undefined): { id: string; version: string; channel: string } | null {
  if (!xml) return null;
  const tag = (name: string): string | null => {
    const all = [...xml.matchAll(new RegExp(`<${name}>([^<]*)</${name}>`, 'g'))];
    // One of each, plain text: anything else (an entity, a second element) is not a manifest we can judge.
    if (all.length !== 1) return null;
    const v = all[0][1].trim();
    return v && !v.includes('&') ? v : null;
  };
  const id = tag('id');
  const version = tag('version');
  if (!id || !version) return null;
  const channel = /<channel>/.test(xml) ? tag('channel') : '';
  if (channel === null) return null;
  return { id, version, channel };
}

export interface QuietRunInput {
  /** process.execPath. */
  execPath: string;
  /** process.argv. */
  argv: readonly string[];
  /** Text of <root>\current\sq.version, null when unreadable. */
  manifestXml: string | null;
  /** Names in <root>, null when unreadable. */
  rootEntries: readonly string[] | null;
  /** Names in <root>\packages, null when unreadable (missing, or a file). */
  packagesEntries: readonly string[] | null;
  /** <root>\current\Update.exe exists (Velopack would then take current\ as the root). */
  currentHasUpdateExe: boolean;
}

/**
 * 261206 launch speed (T639): a locator for VelopackApp.run() that leaves out
 * its package scan when that scan cannot do anything, else null (run() then
 * locates the install itself, exactly as before).
 *
 * On a normal launch run() locates the install, sets the process AUMID, then
 * opens every *-full.nupkg in packages\ to read the manifest inside (a 200+ MB
 * zip each; 1.2 s and 3.2 s on field launches, synchronous, before anything
 * else) only to (a) auto-apply a newer one, which Sei turns off, and (b)
 * delete full packages that are neither the running version nor a newer
 * pending one. Hooks (--veloapp-*) run and exit before that, and the
 * first-run / restarted callbacks only read environment variables.
 *
 * When every *-full.nupkg in packages\ is named for the running version
 * (Setup.exe writes `<id>-<version>-full.nupkg`, a download keeps the feed's
 * `<id>-<version>-<channel>-full.nupkg`), the scan would find only that package
 * and delete nothing. Then run() gets the same locator it builds for itself
 * (create_config_from_root_dir) except that PackagesDir is the install root,
 * which holds no *-full.nupkg (checked), so the scan finds nothing and costs
 * nothing. A custom PackagesDir that is not writable makes Velopack fall back
 * to its own default, so the worst case is the old behaviour.
 *
 * Anything unexpected (a hook launch, an unreadable folder or manifest, any
 * other full package, a layout Velopack would locate differently) returns
 * null: the full run() as before.
 */
export function quietRunLocator(i: QuietRunInput, p: typeof path = path.win32): VelopackLocatorConfig | null {
  if (i.argv.slice(1).some((a) => a.toLowerCase().startsWith('--veloapp-'))) return null;
  const paths = velopackPathsFor(i.execPath, p);
  if (!paths || i.currentHasUpdateExe) return null;
  const m = parseAppManifest(i.manifestXml);
  if (!m || !i.rootEntries || !i.packagesEntries) return null;
  const lower = (s: string): string => s.toLowerCase();
  const rootNames = i.rootEntries.map(lower);
  if (!rootNames.includes('update.exe') || !rootNames.includes('current')) return null;
  const isFull = (n: string): boolean => n.endsWith('-full.nupkg');
  if (rootNames.some(isFull)) return null;
  const own = [`${m.id}-${m.version}-full.nupkg`];
  if (m.channel) own.push(`${m.id}-${m.version}-${m.channel}-full.nupkg`);
  const ownNames = own.map(lower);
  if (!i.packagesEntries.map(lower).filter(isFull).every((n) => ownNames.includes(n))) return null;
  const current = p.join(paths.root, 'current');
  return {
    RootAppDir: paths.root,
    UpdateExePath: paths.updateExe,
    PackagesDir: paths.root,
    ManifestPath: p.join(current, 'sq.version'),
    CurrentBinaryDir: current,
    IsPortable: rootNames.includes('.portable'),
  };
}
