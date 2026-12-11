/**
 * NSIS -> Velopack migration on Windows (261030). The plan and every rule are
 * in velopackMigrationPolicy.ts; this file runs them.
 *
 * Side-effect module, the THIRD import of src/main/boot.ts (after
 * velopackBoot): `earlyBoot()` below runs before the single-instance lock.
 * Both copies share userData (%APPDATA%\Sei), so they share that lock, and a
 * launch that should not run (Setup starting the copy it just installed, or
 * an old NSIS shortcut after the migration) has to leave before taking it.
 *
 * State lives in <userData>/velopack-migration.json, written by both copies.
 *
 * CI (velopack-update.yml, migrate jobs) drives it with SEI_VELOPACK_CI=1 and
 * SEI_MIGRATION_FEED / SEI_MIGRATION_DELAY_MS / SEI_MIGRATION_CI_ACTION.
 */
import { app, net, shell } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ciMark, pidAlive, userDataInstallId, velopackInstalled, velopackLog } from './velopackBoot';
import { noteNeutralExit } from './bootContext';
import { bundleRequire } from './bundleRequire';
import { markStartup } from './startupMarks';
import { isSeilinkHostLaunch } from './seilink/host/hostArgs';
import { velopackPathsFor } from './velopackFastApply';
import { spawnWhenFree } from './velopackSpawnRetry';
import { checkSigned, signatureFailureProps } from './velopackVerify';
import { downloadSetup as download, freeBytes, setupUnchanged } from './velopackSetupFetch';
import { waitForExit } from './winPowerShell';
import {
  MAX_INSTALL_ATTEMPTS,
  MIGRATION_SETUP_MIN_UPTIME_MS,
  MIGRATION_STATE_FILE,
  claimSkipReport,
  cleanupDecision,
  interruptedSetupState,
  isMigrationTempName,
  migrationErrorClass,
  migrationSkipReason,
  migrationStartDelay,
  migrationTempName,
  skipReportKey,
  earlyBootAction,
  enoughDiskForMigration,
  installDecision,
  nsisInstallFor,
  parseMigrationRule,
  parseMigrationState,
  parseSetupManifest,
  pinSearchDirs,
  shortcutPointsInto,
  safeToRemoveDir,
  asarPackageVersion,
  parseSqVersion,
  setupUrls,
  UNINSTALLER_RUN_AS,
  uninstallSpawn,
  velopackLaunchTarget,
  velopackRedirectTarget,
  velopackRootFor,
  type MigrationRule,
  type MigrationSkipReason,
  type MigrationState,
  type NsisInstall,
  type SetupManifest,
  type WinEnv,
} from './velopackMigrationPolicy';

const DEFAULT_FEED = 'https://dl.sei.gg/velopack';
const GITHUB_REPO = 'https://github.com/sei-studio/sei';
/** Which reasons for not migrating were reported (velopack_migration skipped), per epoch. */
const SKIP_REPORT_FILE = 'velopack-migration-reports.json';
/** The Velopack copy waits this long before it removes the NSIS copy. */
const CLEANUP_DELAY_MS = 30 * 1000;
const SETUP_TIMEOUT_MS = 10 * 60 * 1000;
const UNINSTALL_TIMEOUT_MS = 5 * 60 * 1000;
/** How long a Velopack launch waits for the NSIS process that started it to exit. */
const HANDOFF_WAIT_MS = 30 * 1000;
/**
 * `Setup --silent` does not start the app it installed (measured in the spike),
 * but an interactive or future Setup might. The state stays `installing` this
 * long after it exits, so such a launch sees this copy still installing and
 * leaves instead of knocking on the single-instance lock (which would raise
 * this copy's window).
 */
const SETUP_APP_START_GRACE_MS = 5 * 1000;

const ci = process.env.SEI_VELOPACK_CI === '1';
// Never in a SeiLink room host launch (the same exe, --seilink-host; seilink/host/hostArgs.ts).
const active = process.platform === 'win32' && app.isPackaged && !isSeilinkHostLaunch(process.argv);

function log(line: string): void {
  velopackLog(`[migration] ${line}`);
}

function winEnv(): WinEnv {
  return process.env as WinEnv;
}

/* -------------------------------------------------------------------------- */
/*  State                                                                      */
/* -------------------------------------------------------------------------- */

function stateFile(): string {
  return path.join(app.getPath('userData'), MIGRATION_STATE_FILE);
}

export function readMigrationState(): MigrationState | null {
  try {
    return parseMigrationState(JSON.parse(readFileSync(stateFile(), 'utf8')));
  } catch {
    return null;
  }
}

function writeState(s: MigrationState): void {
  const file = stateFile();
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(tmp, JSON.stringify({ ...s, at: Date.now() }, null, 1));
    renameSync(tmp, file);
  } catch (err) {
    log(`state write failed: ${(err as Error).message}`);
  }
}

function patchState(patch: Partial<MigrationState>): MigrationState {
  const prev = readMigrationState() ?? { phase: 'failed' as const, attempts: 0, cleanupAttempts: 0, at: 0 };
  const next = { ...prev, ...patch };
  writeState(next);
  return next;
}

function velopackRoot(): string | null {
  const local = winEnv().LOCALAPPDATA;
  return local ? velopackRootFor(local) : null;
}

function velopackExe(): string | null {
  const root = velopackRoot();
  return root ? velopackRedirectTarget(root, existsSync) : null;
}

/**
 * This process runs from a Velopack layout (<root>\current\Sei.exe with
 * sq.version), whether or not Velopack itself loads. With Update.exe deleted
 * velopackInstalled() is false; that copy must still never hand off to itself
 * (CI e2e-signed 261126: it redirected to the root stub, which cannot start
 * without Update.exe, so Sei never opened and never repaired).
 */
function runsFromVelopackCopy(): boolean {
  if (process.platform !== 'win32') return false;
  const p = velopackPathsFor(process.execPath);
  return !!p && existsSync(path.join(p.root, 'current', 'sq.version'));
}

/** The Velopack copy's version (current\sq.version), or null. */
function velopackCopyVersion(): string | null {
  const root = velopackRoot();
  if (!root) return null;
  try {
    return parseSqVersion(readFileSync(path.join(root, 'current', 'sq.version'), 'utf8'));
  } catch {
    return null;
  }
}

/** The version of the NSIS copy in `dir`, from its app.asar, or null. */
function nsisCopyVersion(dir: string): string | null {
  let fd: number | null = null;
  let originalFs: typeof import('node:fs');
  try {
    // Electron's unpatched fs: reads app.asar as the plain file it is.
    originalFs = bundleRequire()('original-fs') as typeof import('node:fs');
  } catch {
    return null;
  }
  try {
    fd = originalFs.openSync(path.join(dir, 'resources', 'app.asar'), 'r');
    const f = fd;
    return asarPackageVersion((offset, length) => {
      const buf = Buffer.alloc(length);
      const n = originalFs.readSync(f, buf, 0, length, offset);
      return buf.subarray(0, n);
    });
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        originalFs.closeSync(fd);
      } catch {
        /* closed */
      }
    }
  }
}

/** Synchronous sleep for the early boot, which runs before the event loop matters. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/* -------------------------------------------------------------------------- */
/*  Early boot (import time, before the single-instance lock)                  */
/* -------------------------------------------------------------------------- */

function startVelopack(exe: string, args: string[], env: NodeJS.ProcessEnv = process.env): void {
  const child = spawn(exe, args, { detached: true, stdio: 'ignore', cwd: path.dirname(exe), env });
  // A failed start (EACCES from antivirus) arrives as an async 'error' event;
  // unhandled it would be an uncaught exception. The redirect-failed check
  // covers the missing hand-off on the next launch.
  child.on('error', (err) => log(`could not start ${exe}: ${err.message}`));
  child.unref();
}

function earlyBoot(): void {
  const velopack = velopackInstalled() || runsFromVelopackCopy();
  if (velopack) {
    // A restart from the NSIS copy: let it finish exiting so its
    // single-instance lock is free before this one asks for it.
    const waitPid = Number(process.env.SEI_MIGRATION_WAIT_PID);
    delete process.env.SEI_MIGRATION_WAIT_PID;
    if (waitPid > 0) {
      const end = Date.now() + HANDOFF_WAIT_MS;
      while (pidAlive(waitPid) && Date.now() < end) sleepSync(100);
    }
  }
  const state = readMigrationState();
  const exe = velopackExe();
  const action = earlyBootAction({
    velopack,
    state,
    now: Date.now(),
    pidAlive,
    velopackExists: !!exe && existsSync(exe),
    selfPid: process.pid,
    appVersion: app.getVersion(),
    velopackVersion: velopack ? null : velopackCopyVersion(),
  });
  if (velopack && state && (state.phase === 'installed' || state.phase === 'done')) {
    // Proof for the NSIS copy that its last hand-off came up.
    writeState({ ...state, velopackSeenAt: Date.now() });
  }
  switch (action.kind) {
    case 'none':
      return;
    case 'exit':
      log(`launch exited early: ${action.reason}`);
      ciMark('migration-early-exit', { reason: action.reason });
      process.exit(0);
      return;
    case 'redirect': {
      log(`this NSIS copy was replaced; starting ${exe}`);
      ciMark('migration-redirect', { exe });
      writeState({ ...state!, redirectAt: Date.now() });
      try {
        startVelopack(exe!, process.argv.slice(1));
      } catch (err) {
        log(`redirect failed: ${(err as Error).message}; running this copy`);
        return;
      }
      process.exit(0);
      return;
    }
    case 'nsis-newer':
      // Installed from the website after the migration: this build is the one
      // the player chose. Stop handing off, keep this copy (cleanupDecision
      // leaves a newer NSIS copy alone too), and point the pins back here.
      log(`this NSIS copy (${app.getVersion()}) is newer than the Velopack copy (${action.velopackVersion}); running it`);
      ciMark('migration-nsis-newer', { velopackVersion: action.velopackVersion });
      writeState({
        ...state!,
        phase: 'failed',
        attempts: Math.max(state!.attempts, MAX_INSTALL_ATTEMPTS),
        error: `nsis copy ${app.getVersion()} is newer than velopack ${action.velopackVersion}`,
      });
      void app.whenReady().then(() => {
        const root = velopackRoot();
        if (root) retargetPins(root, process.execPath);
      });
      return;
    case 'redirect-failed':
      // The Velopack copy was started a moment ago and never booted. Keep this
      // copy, put the shortcuts back on it, and stop trying for this epoch.
      log('the Velopack copy did not start after the last hand-off; staying on the NSIS copy');
      ciMark('migration-redirect-failed');
      writeState({
        ...state!,
        phase: 'failed',
        attempts: Math.max(state!.attempts, MAX_INSTALL_ATTEMPTS),
        error: 'velopack copy did not start',
      });
      void app.whenReady().then(() => {
        const root = velopackRoot();
        if (root) retargetPins(root, process.execPath);
      });
      return;
  }
}

/**
 * Points every shortcut (taskbar and Start pins, Start menu, Desktop) whose
 * target is inside `fromDir` at `target`, through the shell's own Unicode
 * shortcut API (IShellLinkW). The first cut ran a WScript.Shell script, which
 * cannot handle a path outside the system code page: a Chinese install folder
 * on an English Windows threw "Value does not fall within the expected range"
 * (261031 CI, migrate peruser-unicode). Returns how many it changed.
 */
function retargetPins(fromDir: string, target: string): number {
  let n = 0;
  const visit = (dir: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth > 0) visit(full, depth - 1);
        continue;
      }
      if (!e.name.toLowerCase().endsWith('.lnk')) continue;
      try {
        if (!shortcutPointsInto(shell.readShortcutLink(full).target, fromDir)) continue;
        if (shell.writeShortcutLink(full, 'update', { target, cwd: path.dirname(target) })) n++;
      } catch {
        // not a readable shortcut
      }
    }
  };
  try {
    let desktop: string | null = null;
    try {
      desktop = app.getPath('desktop');
    } catch {
      desktop = null;
    }
    const dirs = pinSearchDirs(process.env.APPDATA || app.getPath('appData'), desktop);
    for (const d of dirs.deep) visit(d, 4);
    for (const d of dirs.shallow) visit(d, 0);
  } catch (err) {
    log(`pin retarget failed: ${(err as Error).message}`);
  }
  return n;
}

if (active) {
  try {
    earlyBoot();
  } catch (err) {
    log(`early boot failed: ${(err as Error).message}`);
  }
  markStartup('velopack_migration_done');
}

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

async function capture(event: string, props: Record<string, unknown>): Promise<void> {
  if (ci) return;
  try {
    const { loadAnalytics } = await import('./lazyAnalytics');
    (await loadAnalytics()).capture(event, props);
  } catch {
    /* analytics is best effort */
  }
}

function feedBase(): string {
  const override = ci ? process.env.SEI_MIGRATION_FEED : undefined;
  return (override || DEFAULT_FEED).replace(/\/+$/, '');
}

async function fetchJson(url: string): Promise<{ status: number; json: unknown }> {
  const res = await net.fetch(url, { signal: AbortSignal.timeout(10_000), cache: 'no-store' });
  if (!res.ok) return { status: res.status, json: null };
  return { status: res.status, json: await res.json() };
}

/* -------------------------------------------------------------------------- */
/*  NSIS side: install the Velopack copy                                       */
/* -------------------------------------------------------------------------- */

export interface MigrationDeps {
  /** An electron-updater (NSIS) update is downloaded and waiting. */
  isUpdateReady: () => boolean;
  /** The first launch of a fresh install (firstLaunch.ts 'fresh'): the migration waits longer. */
  firstLaunch?: boolean;
  /** Stop electron-updater and make the restart button start the Velopack copy. */
  handOff: (restart: () => void, version: string) => void;
}

let running = false;

function restartIntoVelopack(): void {
  const exe = velopackExe();
  if (!exe || !existsSync(exe)) {
    log('restart into Velopack: no Velopack copy, ignoring');
    return;
  }
  log(`restarting into ${exe}`);
  ciMark('migration-restart', { exe });
  noteNeutralExit(); // boot safety: a hand-over, not a failed start
  startVelopack(exe, [], { ...process.env, SEI_MIGRATION_WAIT_PID: String(process.pid) });
  app.quit();
}

async function readRules(): Promise<{
  rule: MigrationRule | null;
  /** HTTP status of migration.<channel>.json, 0 when the fetch failed. */
  ruleStatus: number;
  manifest: SetupManifest | null;
  channel: string;
}> {
  let beta = false;
  try {
    const { loadConfig } = await import('./configStore');
    beta = (await loadConfig()).advanced_updates === true;
  } catch {
    /* stable */
  }
  const channel = beta ? 'beta' : 'win';
  const base = feedBase();
  let r: { status: number; json: unknown };
  try {
    r = await fetchJson(`${base}/migration.${channel}.json`);
  } catch (err) {
    log(`rule unreadable: ${(err as Error).message}`);
    r = { status: 0, json: null };
  }
  const rule = r.status === 200 ? parseMigrationRule(r.json) : null;
  if (!rule || rule.percent <= 0) return { rule, ruleStatus: r.status, manifest: null, channel };
  let s: { status: number; json: unknown };
  try {
    s = await fetchJson(`${base}/setup.${channel}.json`);
  } catch (err) {
    log(`setup manifest unreadable: ${(err as Error).message}`);
    s = { status: 0, json: null };
  }
  return { rule, ruleStatus: r.status, manifest: s.status === 200 ? parseSetupManifest(s.json) : null, channel };
}

/**
 * Best-effort removal of the migration's temp folder. Right after a Setup
 * exits (or is killed) Windows can still hold its image for a moment, and a
 * throw here used to escape installVelopack before the state left
 * 'installing' (velopack-update.yml migrate/setup-killed, 261031).
 */
async function removeTemp(dir: string): Promise<void> {
  try {
    // Async: the retries must not block the main process.
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (err) {
    log(`could not remove ${dir}: ${(err as Error).message}`);
  }
}

/* Reasons a migration did not start, sent once per epoch and reason (261207). */

function readSkipKeys(): string[] {
  try {
    const keys = (JSON.parse(readFileSync(path.join(app.getPath('userData'), SKIP_REPORT_FILE), 'utf8')) as { keys?: unknown }).keys;
    return Array.isArray(keys) ? keys.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

function reportSkip(
  reason: MigrationSkipReason,
  ctx: { channel: string; rule: MigrationRule | null; state: MigrationState | null },
): void {
  log(`not migrating: ${reason}`);
  const epoch = ctx.rule?.epoch;
  const claim = claimSkipReport(readSkipKeys(), skipReportKey(epoch, reason));
  if (!claim.send) return;
  try {
    const file = path.join(app.getPath('userData'), SKIP_REPORT_FILE);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ keys: claim.keys }));
  } catch (err) {
    // Unwritten, the same reason may be sent again next launch: still bounded by launches.
    log(`skip report write failed: ${(err as Error).message}`);
  }
  void capture('velopack_migration', {
    phase: 'skipped',
    reason,
    channel: ctx.channel,
    epoch,
    percent: ctx.rule?.percent,
    attempts: ctx.state?.attempts ?? 0,
    last_error: reason === 'retries_exhausted' ? migrationErrorClass(ctx.state?.error) : undefined,
  });
}

/**
 * Removes the migration's %TEMP% folders except `keep`: downloads of an older
 * Setup, and (before 0.7.2) the random-named folders of attempts that Sei's
 * quit cut short, which nothing ever removed.
 */
async function sweepTemp(keep: string | null): Promise<void> {
  let names: string[];
  try {
    names = await readdir(app.getPath('temp'));
  } catch {
    return;
  }
  for (const n of names) {
    if (n === keep || !isMigrationTempName(n)) continue;
    await removeTemp(path.join(app.getPath('temp'), n));
  }
}

/** When Setup may start at the earliest (set by scheduleVelopackMigration; 0 = at once). */
let setupNotBefore = 0;
/** The Setup this process is running (or starting), for the quit hook. */
let setupChild: ChildProcess | null = null;
let inSetup = false;
let quitHooked = false;

/**
 * Sei quitting while its Setup runs ends the Setup too (Node's kill-on-close
 * job). Record that as an interruption, not a failed attempt, so short
 * sessions do not use up the epoch's tries (interruptedSetupState). 'quit',
 * not 'will-quit': Sei's before-quit chain ends in app.exit(0), which skips
 * will-quit (velopackUpdater.ts).
 */
function hookQuit(): void {
  if (quitHooked) return;
  quitHooked = true;
  app.on('quit', () => {
    if (!inSetup) return;
    const child = setupChild;
    inSetup = false;
    setupChild = null;
    const s = readMigrationState();
    if (!s || s.phase !== 'installing' || s.pid !== process.pid) return;
    try {
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
    } catch {
      /* gone */
    }
    writeState(interruptedSetupState(s));
    log('Sei quit while Setup was running; the next launch runs it again');
    ciMark('migration-interrupted', { attempts: s.attempts, interrupts: (s.interrupts ?? 0) + 1 });
  });
}

async function installVelopack(nsis: NsisInstall, deps: MigrationDeps): Promise<void> {
  const { rule, ruleStatus, manifest, channel } = await readRules();
  const prior = readMigrationState();
  const installId = userDataInstallId();
  const decision = installDecision({
    state: prior,
    rule,
    manifest,
    appVersion: app.getVersion(),
    installId,
    updatePending: deps.isUpdateReady(),
    installingElsewhere: !!prior?.pid && prior.pid !== process.pid && pidAlive(prior.pid),
  });
  ciMark('migration-check', { decision, channel });
  // A rule that could not be read says nothing: leave any download in place.
  // So does a Setup that runs elsewhere or an NSIS update waiting to land.
  if (ruleStatus === 404 || rule) {
    const keepDownload = decision.ok || decision.reason === 'in-progress' || decision.reason === 'update-pending';
    await sweepTemp(keepDownload && manifest ? migrationTempName(manifest) : null);
  }
  if (!decision.ok) {
    reportSkip(migrationSkipReason(decision.reason, ruleStatus, rule), { channel, rule, state: prior });
    return;
  }
  const m = manifest!;
  const local = winEnv().LOCALAPPDATA;
  if (!local) return;
  // Durations for velopack_migration (261126): download, Setup run, total.
  const t0 = Date.now();
  let stage: 'download' | 'signature' | 'setup' = 'download';
  let downloadMs: number | undefined;
  // One folder per Setup, kept across launches: a download cut short resumes,
  // and a Setup downloaded in an earlier session is used as it is (261207).
  const tmp = path.join(app.getPath('temp'), migrationTempName(m));
  mkdirSync(tmp, { recursive: true });
  if (!enoughDiskForMigration(freeBytes(tmp), m.size) || !enoughDiskForMigration(freeBytes(local), m.size)) {
    ciMark('migration-check', { decision: { ok: false, reason: 'low-disk' } });
    reportSkip('low_disk', { channel, rule, state: prior });
    await removeTemp(tmp);
    return;
  }

  const base: MigrationState = {
    phase: 'installing',
    version: m.version,
    nsisDir: nsis.dir,
    perMachine: nsis.perMachine,
    pid: process.pid,
    epoch: decision.epoch,
    attempts: decision.attempt,
    interrupts: prior?.epoch === decision.epoch ? prior.interrupts : undefined,
    cleanupAttempts: 0,
    at: Date.now(),
  };
  // spawnRetries: how many busy Setup starts were retried (only once Setup was tried).
  // extra: shape-only fields (the signature check's sig_class / check_ms / ps_lang).
  const fail = (error: string, spawnRetries?: number, extra?: Record<string, string | number | boolean | undefined>) => {
    log(`install failed: ${error}`);
    ciMark('migration-failed', { error, spawnRetries, ...extra });
    writeState({ ...base, phase: 'failed', pid: undefined, error });
    void capture('velopack_migration', {
      phase: 'failed',
      attempt: decision.attempt,
      error: error.slice(0, 80),
      stage,
      download_ms: downloadMs,
      total_ms: Date.now() - t0,
      spawn_retries: spawnRetries,
      ...extra,
    });
  };

  // The Setup's process name is what CI's kill test looks for.
  const setup = path.join(tmp, 'sei-velopack-setup.exe');
  let fetched = false;
  let resumedBytes = 0;
  // A Setup an earlier session downloaded in full: same bytes, no download.
  let cached = false;
  if (existsSync(setup)) {
    cached = (await setupUnchanged(setup, m)) === null;
    if (!cached) rmSync(setup, { force: true });
  }
  if (cached) {
    fetched = true;
    log('using the Setup downloaded earlier');
  } else {
    for (const url of setupUrls(m, feedBase(), GITHUB_REPO)) {
      try {
        resumedBytes = (await download(url, setup, m, undefined, { resume: true })).resumedBytes;
        fetched = true;
        break;
      } catch (err) {
        log(`download from ${url} failed: ${(err as Error).message}`);
      }
    }
  }
  if (!fetched) {
    // The partial file stays: the next attempt continues it.
    fail('download failed');
    return;
  }
  downloadMs = Date.now() - t0;
  ciMark('migration-downloaded', { cached, resumedBytes, ms: downloadMs });
  stage = 'signature';
  // The sha256 above comes from the same bucket as the Setup, so it only
  // proves the download matches the bucket. Windows has to vouch for the
  // signer before Sei runs it.
  const sig = await checkSigned([setup]);
  ciMark('migration-signature', {
    ok: sig.ok,
    skipped: 'skipped' in sig,
    reason: sig.ok ? undefined : sig.reason,
    ...signatureFailureProps(sig),
    cached,
  });
  if (!sig.ok) {
    if (sig.detail) log(`signature check: ${sig.detail}`);
    fail(`setup signature: ${sig.reason}`, undefined, { ...signatureFailureProps(sig), cached });
    // A check that gave no verdict (PowerShell hung, blocked or printed
    // nothing) says nothing about the file: keep it so the next attempt does
    // not download 200+ MB again. That attempt re-hashes it (setupUnchanged)
    // and runs the signature check again before Setup can start (261211). A
    // definite rejection (not Valid, wrong signer) deletes it.
    if (!sig.notRun) await removeTemp(tmp);
    return;
  }
  if ('skipped' in sig) log('signature check off: this build is unsigned');
  const checkMs = 'checkMs' in sig ? sig.checkMs : undefined;

  // Setup is the heavy part (it unpacks the whole app): not in the first
  // MIGRATION_SETUP_MIN_UPTIME_MS of the session.
  const wait = setupNotBefore - Date.now();
  if (wait > 0) {
    log(`Setup waits ${Math.round(wait / 1000)} s`);
    await new Promise((res) => setTimeout(res, wait));
  }
  hookQuit();
  writeState(base);
  inSetup = true;
  stage = 'setup';
  const setupStart = Date.now();
  ciMark('migration-installing', { version: m.version, attempt: decision.attempt });
  log(`installing Velopack ${m.version} (attempt ${decision.attempt})`);
  // A busy Setup (still held by its writer or a scanner) is retried briefly,
  // and re-checked before every retry (velopackSpawnRetry.ts). A start that throws
  // must still fail through here: it used to escape installVelopack and
  // leave the state at 'installing' and the Setup in %TEMP%.
  const started = await spawnWhenFree(() => spawn(setup, ['--silent'], { windowsHide: true, stdio: 'ignore', cwd: tmp }), {
    recheck: () => setupUnchanged(setup, m),
    onBusy: (retry, ms) => {
      log(`Setup is busy (spawn EBUSY); retry ${retry} in ${ms} ms`);
      ciMark('migration-setup-busy', { retry, ms });
    },
  });
  if (!started.ok) {
    inSetup = false;
    fail(`setup: ${started.error}`, started.retries);
    await removeTemp(tmp);
    return;
  }
  const child = started.value;
  setupChild = child;
  const spawnRetries = started.retries;
  try {
    if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    /* a normal priority install is fine */
  }
  const r = await waitForExit(child, SETUP_TIMEOUT_MS);
  if (setupChild === child) setupChild = null;
  inSetup = false;
  const setupMs = Date.now() - setupStart;
  if (r.code === 0) await new Promise((res) => setTimeout(res, SETUP_APP_START_GRACE_MS));
  // A Setup that timed out was killed, not found wrong: keep it for the next
  // attempt, which checks its hash and signature again first (261211).
  if (!r.timedOut) await removeTemp(tmp);
  const root = velopackRootFor(local);
  const ok =
    r.code === 0 &&
    existsSync(path.join(root, 'current', 'Sei.exe')) &&
    existsSync(path.join(root, 'current', 'sq.version')) &&
    existsSync(path.join(root, 'Update.exe'));
  if (!ok) {
    fail(r.timedOut ? 'setup timed out' : r.error ? `setup: ${r.error}` : `setup exit ${r.code}`, spawnRetries);
    return;
  }

  const target = velopackLaunchTarget(root, existsSync);
  const retargeted = `retargeted ${retargetPins(nsis.dir, target)}`;
  log(`installed; pins: ${retargeted}`);
  writeState({ ...base, phase: 'installed', pid: undefined });
  ciMark('migration-installed', { version: m.version, pins: retargeted, spawnRetries });
  void capture('velopack_migration', {
    phase: 'installed',
    attempt: decision.attempt,
    version: m.version,
    download_ms: downloadMs,
    setup_ms: setupMs,
    total_ms: Date.now() - t0,
    mb: Math.round(m.size / 1e5) / 10,
    spawn_retries: spawnRetries,
    cached,
    check_ms: checkMs,
    resumed_mb: resumedBytes > 0 ? Math.round(resumedBytes / 1e5) / 10 : undefined,
    interrupts: base.interrupts,
  });
  deps.handOff(restartIntoVelopack, m.version);
  if (ci && process.env.SEI_MIGRATION_CI_ACTION === 'restart') restartIntoVelopack();
}

/* -------------------------------------------------------------------------- */
/*  Velopack side: remove the NSIS copy                                        */
/* -------------------------------------------------------------------------- */

async function removeNsisCopy(): Promise<void> {
  const state = readMigrationState();
  const nsisDir = state?.nsisDir;
  const nsisExe = nsisDir ? path.join(nsisDir, 'Sei.exe') : null;
  const left = !!nsisExe && existsSync(nsisExe);
  const nsisVersion = left ? nsisCopyVersion(nsisDir!) : null;
  const decision = cleanupDecision(state, left, { pidAlive, nsisVersion, selfVersion: app.getVersion() });
  ciMark('migration-cleanup-check', { decision, nsisVersion });
  if (decision === 'keep-newer') {
    log(`NSIS copy at ${nsisDir} is ${nsisVersion}, newer than this copy; keeping it`);
    writeState({
      ...state!,
      phase: 'failed',
      attempts: Math.max(state!.attempts, MAX_INSTALL_ATTEMPTS),
      error: `nsis copy ${nsisVersion} is newer than velopack ${app.getVersion()}`,
    });
    return;
  }
  if (decision !== 'skip' && state!.phase === 'installing') {
    // The NSIS Sei that ran Setup went away before it wrote `installed`; this
    // copy running is the proof that it was.
    log('migration was left at installing by a closed NSIS copy; taking it as installed');
    writeState({ ...state!, phase: 'installed', pid: undefined });
  }
  if (decision === 'done') {
    writeState({ ...state!, phase: 'done' });
    ciMark('migration-done');
    return;
  }
  if (decision !== 'run') {
    if (decision === 'keep' || decision === 'gave-up') log(`NSIS copy at ${nsisDir} left in place (${decision})`);
    return;
  }
  const s = patchState({ cleanupAttempts: state!.cleanupAttempts + 1 });
  const dir = nsisDir!;
  const root = velopackRoot();
  if (root) retargetPins(dir, velopackLaunchTarget(root, existsSync));

  const uninstaller = path.join(dir, 'Uninstall Sei.exe');
  if (existsSync(uninstaller)) {
    const tmp = path.join(app.getPath('temp'), `sei-uninstall-${randomBytes(4).toString('hex')}`);
    try {
      mkdirSync(tmp, { recursive: true });
      // Not 'Uninstall Sei.exe': see UNINSTALLER_RUN_AS.
      const copy = path.join(tmp, UNINSTALLER_RUN_AS);
      copyFileSync(uninstaller, copy);
      const how = uninstallSpawn(copy, dir);
      // Just copied, so a scanner may still hold it (velopackSpawnRetry.ts). Nothing
      // was verified about this file, so there is nothing to re-check.
      const started = await spawnWhenFree(
        () => spawn(copy, how.args, { ...how.options, windowsHide: true, stdio: 'ignore', cwd: tmp }),
        { onBusy: (retry, ms) => log(`uninstaller copy is busy (spawn EBUSY); retry ${retry} in ${ms} ms`) },
      );
      if (!started.ok) throw new Error(started.error);
      const r = await waitForExit(started.value, UNINSTALL_TIMEOUT_MS);
      log(`NSIS uninstaller: ${r.timedOut ? 'timed out' : `exit ${r.code}`}${r.error ? ` (${r.error})` : ''}`);
    } catch (err) {
      log(`NSIS uninstaller failed: ${(err as Error).message}`);
    } finally {
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch (err) {
        log(`could not remove ${tmp}: ${(err as Error).message}`);
      }
    }
  }
  // The uninstaller leaves the folder behind when anything in it was in use
  // or was not its own; take it once it no longer holds Sei.
  if (existsSync(dir) && !existsSync(path.join(dir, 'Sei.exe')) && safeToRemoveDir(dir, winEnv())) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      log(`could not remove ${dir}: ${(err as Error).message}`);
    }
  }
  if (existsSync(path.join(dir, 'Sei.exe'))) {
    log(`NSIS copy still present after attempt ${s.cleanupAttempts}`);
    ciMark('migration-cleanup-failed', { attempt: s.cleanupAttempts });
    return;
  }
  writeState({ ...readMigrationState()!, phase: 'done', error: undefined });
  ciMark('migration-done', { dirLeft: existsSync(dir) });
  void capture('velopack_migration', { phase: 'cleaned', attempts: s.cleanupAttempts });
}

/* -------------------------------------------------------------------------- */
/*  Entry                                                                      */
/* -------------------------------------------------------------------------- */

function delay(fallback: number): number {
  const v = ci ? Number(process.env.SEI_MIGRATION_DELAY_MS) : NaN;
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

/** Called once from bootstrap, after initUpdater. No-op outside a packaged Windows build. */
export function scheduleVelopackMigration(deps: MigrationDeps): void {
  if (!active) return;
  if (velopackInstalled()) {
    setTimeout(() => {
      void removeNsisCopy().catch((err) => log(`cleanup failed: ${(err as Error).message}`));
    }, delay(CLEANUP_DELAY_MS)).unref?.();
    return;
  }
  const nsis = nsisInstallFor(process.execPath, winEnv(), existsSync);
  if (!nsis) return;
  const startDelay = delay(migrationStartDelay(deps.firstLaunch === true));
  setupNotBefore = Date.now() + Math.max(startDelay, delay(MIGRATION_SETUP_MIN_UPTIME_MS));
  log(`starts in ${Math.round(startDelay / 1000)} s`);
  setTimeout(() => {
    if (running) return;
    running = true;
    void installVelopack(nsis, deps)
      .catch((err) => {
        log(`migration failed: ${(err as Error).message}`);
        ciMark('migration-failed', { error: (err as Error).message });
      })
      .finally(() => {
        running = false;
      });
  }, startDelay).unref?.();
}

/** The NSIS-side install, for velopackMigration.test.ts: scheduleVelopackMigration runs it only in a packaged Windows build. */
export const installVelopackForTest = installVelopack;

/** velopackMigration.test.ts: when Setup may start (ms epoch). */
export function setSetupNotBeforeForTest(at: number): void {
  setupNotBefore = at;
}
