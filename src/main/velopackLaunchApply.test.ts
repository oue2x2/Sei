/**
 * 261202 launch speed: applyPendingAtLaunch skips Velopack's pending-update
 * scan (it opens every full package in packages\, ~0.5 to 1 s on Windows)
 * when the stage folder holds nothing newer than the running version, and
 * takes the full path as before otherwise. The Velopack module, Update.exe
 * and Electron are mocked; the install layout is a temp folder.
 */
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VelopackPaths } from './velopackFastApply';

const h = vi.hoisted(() => ({
  dir: '',
  version: '0.7.2',
  paths: null as VelopackPaths | null,
  pending: null as { Version: string; FileName: string } | null,
  verdict: true,
  scanCostMs: 0,
  managerCtor: vi.fn(),
  pendingScan: vi.fn(),
  spawn: vi.fn(),
  quit: vi.fn(),
  verifyPackage: vi.fn(async () => ({ ok: true })),
  markStartup: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getVersion: () => h.version,
    getPath: (name: string) => path.join(h.dir, name),
    quit: h.quit,
    on: () => {},
    once: () => {},
  },
  BrowserWindow: { getAllWindows: () => [] },
  net: { fetch: async () => new Response('', { status: 404 }) },
  screen: {},
}));
vi.mock('node:child_process', () => ({ spawn: h.spawn }));
vi.mock('./velopackBoot', () => ({
  ciMark: () => {},
  velopackInstalled: () => true,
  velopackLog: () => {},
  velopackPaths: () => h.paths,
  velopackRestartedVersion: () => null,
  userDataInstallId: () => 'install-1',
  velopackModule: () => ({
    FileSource: class {
      constructor(public path: string) {}
    },
    UpdateManager: class {
      constructor() {
        h.managerCtor();
      }
      getUpdatePendingRestart() {
        h.pendingScan();
        // Stand-in for opening the full packages: a busy wait of scanCostMs.
        const end = performance.now() + h.scanCostMs;
        while (performance.now() < end) {
          /* spin */
        }
        return h.pending ? { ...h.pending, PackageId: 'Sei', Type: 'Full', Size: 1, NotesMarkdown: '' } : null;
      }
    },
  }),
}));
vi.mock('./windowChrome', () => ({
  closeSplashWindow: async () => {},
  createSplashWindow: () => null,
  renderSplashFrames: async () => [],
}));
vi.mock('./velopackVerify', () => ({
  hasPassingVerdict: () => h.verdict,
  verifyPackage: h.verifyPackage,
}));
vi.mock('./velopackRepair', () => ({
  noteApplyLaunched: () => {},
  noteCheckHeld: () => {},
  noteUpdaterFailure: async () => {},
  noteUpdaterHealthy: () => {},
  repairHoldsUpdates: () => false,
}));
vi.mock('./configStore', () => ({ loadConfig: async () => ({}) }));
vi.mock('./startupMarks', () => ({ markStartup: h.markStartup }));

const realPlatform = process.platform;

function fakeChild(): EventEmitter & { unref: () => void } {
  const child = Object.assign(new EventEmitter(), { unref: () => {} });
  setImmediate(() => child.emit('spawn'));
  return child;
}

/** Writes a complete stage of `version` (copy, marker, verdict) and its package. */
function stage(version: string, parts: { marker?: boolean; copy?: boolean } = {}): void {
  const p = h.paths!;
  mkdirSync(p.stageDir, { recursive: true });
  if (parts.copy !== false) mkdirSync(path.join(p.stageDir, `v${version}`), { recursive: true });
  if (parts.marker !== false) writeFileSync(path.join(p.stageDir, `v${version}.ok`), '');
  writeFileSync(path.join(p.packagesDir, `Sei-${version}-full.nupkg`), 'pkg');
}

beforeEach(() => {
  vi.resetModules();
  h.dir = mkdtempSync(path.join(os.tmpdir(), 'sei-vpk-launch-'));
  const root = path.join(h.dir, 'Sei');
  h.paths = {
    root,
    packagesDir: path.join(root, 'packages'),
    updateExe: path.join(root, 'Update.exe'),
    stageDir: path.join(root, 'packages', 'SeiStaged'),
    overlayDir: path.join(root, 'packages', 'SeiOverlay'),
  };
  mkdirSync(h.paths.packagesDir, { recursive: true });
  mkdirSync(path.join(h.dir, 'userData'), { recursive: true });
  // The installed version's own full package is always in packages\.
  writeFileSync(path.join(h.paths.packagesDir, `Sei-${h.version}-full.nupkg`), 'pkg');
  h.pending = null;
  h.verdict = true;
  h.scanCostMs = 0;
  for (const f of [h.managerCtor, h.pendingScan, h.spawn, h.quit, h.verifyPackage, h.markStartup]) f.mockClear();
  h.spawn.mockImplementation(fakeChild);
  Object.defineProperty(process, 'platform', { value: 'win32' });
});

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform });
  rmSync(h.dir, { recursive: true, force: true });
});

async function launch(): Promise<boolean> {
  const { applyPendingAtLaunch } = await import('./velopackUpdater');
  return applyPendingAtLaunch(null);
}

describe('applyPendingAtLaunch: nothing staged', () => {
  it('skips the Velopack scan when the stage folder does not exist', async () => {
    expect(await launch()).toBe(false);
    expect(h.managerCtor).not.toHaveBeenCalled();
    expect(h.pendingScan).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.quit).not.toHaveBeenCalled();
    expect(h.markStartup).not.toHaveBeenCalledWith('velopack_pending_scan');
  });

  it('skips it when the folder only holds the running or older versions and stage bookkeeping', async () => {
    stage(h.version); // left from the apply that brought this version
    stage('0.7.1');
    writeFileSync(path.join(h.paths!.stageDir, `v${h.version}.sig`), '{}');
    writeFileSync(path.join(h.paths!.stageDir, 'last-result.txt'), 'ok 0.7.2 staged in 9000 ms');
    writeFileSync(path.join(h.paths!.stageDir, 'relaunch'), '1');
    expect(await launch()).toBe(false);
    expect(h.pendingScan).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it('skips it when a newer package was downloaded but never staged (the full path would not apply it either)', async () => {
    writeFileSync(path.join(h.paths!.packagesDir, 'Sei-0.7.3-full.nupkg'), 'pkg');
    expect(await launch()).toBe(false);
    expect(h.pendingScan).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
  });
});

describe('applyPendingAtLaunch: staged update', () => {
  it('applies a staged newer version exactly as before: Update.exe apply with restart, then quit', async () => {
    stage('0.7.3');
    h.pending = { Version: '0.7.3', FileName: 'Sei-0.7.3-full.nupkg' };
    expect(await launch()).toBe(true);
    expect(h.markStartup).toHaveBeenCalledWith('velopack_pending_scan');
    expect(h.pendingScan).toHaveBeenCalledTimes(1);
    expect(h.spawn).toHaveBeenCalledTimes(1);
    const [exe, args] = h.spawn.mock.calls[0] as [string, string[]];
    expect(exe).toBe(h.paths!.updateExe);
    expect(args.slice(0, 3)).toEqual(['apply', '--package', path.join(h.paths!.packagesDir, 'Sei-0.7.3-full.nupkg')]);
    expect(args).not.toContain('--norestart');
    expect(h.quit).toHaveBeenCalledTimes(1);
    const state = JSON.parse(readFileSync(path.join(h.dir, 'userData', 'update-launch-apply.json'), 'utf8'));
    expect(state).toEqual({ version: '0.7.3', attempts: 1 });
  });

  it('lets an upper-case marker through to the full check (Windows names are case-insensitive)', async () => {
    // Only the pre-check is asserted: the full path's existsSync is
    // case-insensitive on Windows but not on this Linux host.
    stage('0.7.3', { marker: false });
    writeFileSync(path.join(h.paths!.stageDir, 'V0.7.3.OK'), '');
    h.pending = { Version: '0.7.3', FileName: 'Sei-0.7.3-full.nupkg' };
    await launch();
    expect(h.pendingScan).toHaveBeenCalledTimes(1);
  });

  it('applies a staged beta over an older beta', async () => {
    h.version = '0.7.3-beta.1';
    try {
      stage('0.7.3-beta.2');
      h.pending = { Version: '0.7.3-beta.2', FileName: 'Sei-0.7.3-beta.2-full.nupkg' };
      expect(await launch()).toBe(true);
      expect(h.spawn).toHaveBeenCalledTimes(1);
    } finally {
      h.version = '0.7.2';
    }
  });
});

describe('applyPendingAtLaunch: partial or corrupt stage takes the full path', () => {
  it('a newer staged copy without its marker runs the scan and does not apply (as before)', async () => {
    stage('0.7.3', { marker: false });
    h.pending = { Version: '0.7.3', FileName: 'Sei-0.7.3-full.nupkg' };
    expect(await launch()).toBe(false);
    expect(h.pendingScan).toHaveBeenCalledTimes(1);
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.quit).not.toHaveBeenCalled();
  });

  it('an unreadable stage folder runs the scan', async () => {
    // A file where the folder should be: readdir fails with ENOTDIR.
    writeFileSync(h.paths!.stageDir, 'not a folder');
    expect(await launch()).toBe(false);
    expect(h.pendingScan).toHaveBeenCalledTimes(1);
  });

  it('a marker whose package is gone from Velopack runs the scan and boots normally', async () => {
    stage('0.7.3');
    h.pending = null;
    expect(await launch()).toBe(false);
    expect(h.pendingScan).toHaveBeenCalledTimes(1);
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it('a staged copy with a bad signature is discarded by the full path, as before', async () => {
    stage('0.7.3');
    h.pending = { Version: '0.7.3', FileName: 'Sei-0.7.3-full.nupkg' };
    h.verdict = false;
    h.verifyPackage.mockResolvedValueOnce({ ok: false, reason: 'unsigned' } as never);
    expect(await launch()).toBe(false);
    expect(h.verifyPackage).toHaveBeenCalledTimes(1);
    expect(h.spawn).not.toHaveBeenCalled();
  });
});

describe('launch cost with nothing staged (mocked scan)', () => {
  it('does not pay for the package scan', async () => {
    // The field gap on slow Windows launches was ~1 s; stand in with 200 ms.
    h.scanCostMs = 200;
    const { applyPendingAtLaunch } = await import('./velopackUpdater');
    const t0 = performance.now();
    expect(await applyPendingAtLaunch(null)).toBe(false);
    const fast = performance.now() - t0;
    expect(h.pendingScan).not.toHaveBeenCalled();
    // The old path, forced by a newer copy without its marker: pays the scan.
    stage('0.7.3', { marker: false });
    const t1 = performance.now();
    expect(await applyPendingAtLaunch(null)).toBe(false);
    const full = performance.now() - t1;
    expect(h.pendingScan).toHaveBeenCalledTimes(1);
    console.log(`[launch-apply timing] skipped: ${fast.toFixed(2)} ms, full scan: ${full.toFixed(2)} ms`);
    expect(fast).toBeLessThan(50);
    expect(full).toBeGreaterThanOrEqual(200);
  });
});
