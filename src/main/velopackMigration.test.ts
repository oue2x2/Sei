/**
 * The NSIS side of the Velopack migration, end to end on a temp folder: feed,
 * download, signature (skipped: unsigned build), Setup start, state file. The
 * Setup start is a mocked spawn, the rest is the real code (T293: a busy
 * Setup start is retried and re-checked, and a start that keeps failing goes
 * through the ordinary failure path).
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  dir: '',
  feed: {} as Record<string, unknown>,
  setupBytes: Buffer.alloc(0),
  spawn: vi.fn(),
  waitForExit: vi.fn(),
  ciMark: vi.fn(),
  capture: vi.fn(),
  checkSigned: vi.fn(),
  fetches: [] as Array<{ name: string; range: string | null }>,
  appHandlers: {} as Record<string, Array<() => void>>,
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getVersion: () => '0.6.90',
    getPath: (name: string) => path.join(h.dir, name),
    whenReady: () => Promise.resolve(),
    quit: () => {},
    on: (event: string, fn: () => void) => {
      (h.appHandlers[event] ??= []).push(fn);
    },
  },
  net: {
    fetch: async (url: string, init?: { headers?: Record<string, string> }) => {
      const name = url.split('/').pop()!;
      const range = init?.headers?.Range ?? null;
      h.fetches.push({ name, range });
      if (name in h.feed) return new Response(JSON.stringify(h.feed[name]));
      if (name === 'Sei-win-Setup.exe') {
        const from = range ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
        if (!from) return new Response(h.setupBytes);
        const end = h.setupBytes.length - 1;
        return new Response(h.setupBytes.subarray(from), {
          status: 206,
          headers: { 'content-range': `bytes ${from}-${end}/${h.setupBytes.length}` },
        });
      }
      return new Response('', { status: 404 });
    },
  },
  shell: { readShortcutLink: () => ({ target: '' }), writeShortcutLink: () => false },
}));
vi.mock('node:child_process', () => ({ spawn: h.spawn }));
vi.mock('./winPowerShell', () => ({ waitForExit: h.waitForExit }));
vi.mock('./velopackBoot', () => ({
  ciMark: h.ciMark,
  pidAlive: () => false,
  userDataInstallId: () => 'install-1',
  velopackInstalled: () => false,
  velopackLog: () => {},
}));
vi.mock('./bootContext', () => ({ noteNeutralExit: () => {} }));
// The real check needs Windows; each test says what it returned.
vi.mock('./velopackVerify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./velopackVerify')>()),
  checkSigned: h.checkSigned,
}));
vi.mock('./configStore', () => ({ loadConfig: async () => ({}) }));
vi.mock('./lazyAnalytics', () => ({ loadAnalytics: async () => ({ capture: h.capture }) }));
// The real layout helpers build Windows paths; on this host the Velopack copy
// Setup "installs" has to be findable with the host's own separators.
vi.mock('./velopackMigrationPolicy', async (importOriginal) => {
  const real = await importOriginal<typeof import('./velopackMigrationPolicy')>();
  return {
    ...real,
    velopackRootFor: (local: string) => path.join(local, 'Sei'),
    velopackLaunchTarget: (root: string) => path.join(root, 'current', 'Sei.exe'),
  };
});

const { installVelopackForTest, setSetupNotBeforeForTest } = await import('./velopackMigration');
const { migrationBucket, migrationTempName, parseSetupManifest } = await import('./velopackMigrationPolicy');
const { SPAWN_BUSY_DELAYS_MS } = await import('./velopackSpawnRetry');

const nsis = { dir: '', exe: '', uninstaller: '', perMachine: false };
const deps = { isUpdateReady: () => false, handOff: vi.fn() };
const env = { LOCALAPPDATA: process.env.LOCALAPPDATA, APPDATA: process.env.APPDATA };

function spawnError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`spawn ${code}`), { code, syscall: 'spawn' });
}

function fakeChild() {
  return { pid: undefined, once: () => {}, on: () => {} };
}

/** What Setup --silent leaves behind when it works. */
function installVelopackCopy(): void {
  const root = path.join(h.dir, 'local', 'Sei');
  mkdirSync(path.join(root, 'current'), { recursive: true });
  for (const f of ['current/Sei.exe', 'current/sq.version', 'Update.exe']) writeFileSync(path.join(root, f), 'x');
}

function migrationState(): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(h.dir, 'userData', 'velopack-migration.json'), 'utf8'));
}

function tempLeft(): string[] {
  return readdirSync(path.join(h.dir, 'temp')).filter((n) => n.startsWith('sei-migration-'));
}

/** Handles this process holds on `file` (Linux only; elsewhere 0). */
function openHandlesTo(file: string): number {
  if (process.platform !== 'linux') return 0;
  return readdirSync('/proc/self/fd').filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === file;
    } catch {
      return false;
    }
  }).length;
}

function marks(name: string): Record<string, unknown>[] {
  return h.ciMark.mock.calls.filter((c) => c[0] === name).map((c) => c[1] as Record<string, unknown>);
}

/** Runs the install with fake setTimeout (retry waits, the post-Setup grace) and real I/O. */
async function runInstall(): Promise<void> {
  let settled = false;
  const p = installVelopackForTest(nsis, deps).finally(() => {
    settled = true;
  });
  for (let i = 0; !settled && i < 5000; i++) {
    await new Promise((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(50);
  }
  await p;
}

beforeEach(() => {
  h.dir = mkdtempSync(path.join(os.tmpdir(), 'sei-migration-test-'));
  for (const d of ['userData', 'temp', 'local']) mkdirSync(path.join(h.dir, d));
  process.env.LOCALAPPDATA = path.join(h.dir, 'local');
  process.env.APPDATA = path.join(h.dir, 'appData');
  nsis.dir = path.join(h.dir, 'nsis');
  h.setupBytes = randomBytes(3 * 1024 * 1024 + 17);
  h.feed = {
    'migration.win.json': { percent: 100, epoch: 0 },
    'setup.win.json': {
      version: '0.6.91',
      tag: 'v0.6.91',
      file: 'Sei-win-Setup.exe',
      sha256: createHash('sha256').update(h.setupBytes).digest('hex'),
      size: h.setupBytes.length,
    },
  };
  h.spawn.mockReset();
  h.waitForExit.mockReset().mockResolvedValue({ code: 0, timedOut: false });
  h.ciMark.mockReset();
  h.capture.mockReset();
  h.checkSigned.mockReset().mockResolvedValue({ ok: true, skipped: true });
  h.fetches = [];
  setSetupNotBeforeForTest(0);
  deps.handOff.mockReset();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
  process.env.LOCALAPPDATA = env.LOCALAPPDATA;
  process.env.APPDATA = env.APPDATA;
  rmSync(h.dir, { recursive: true, force: true });
});

describe('installVelopack: starting Setup', () => {
  it('retries a busy Setup, then installs', async () => {
    const handlesAtFirstStart: number[] = [];
    h.spawn
      .mockImplementationOnce((file: string) => {
        // The download's own write handle is closed before Setup starts.
        handlesAtFirstStart.push(openHandlesTo(file));
        throw spawnError('EBUSY');
      })
      .mockImplementationOnce(() => {
        installVelopackCopy();
        return fakeChild();
      });
    await runInstall();

    expect(handlesAtFirstStart).toEqual([0]);
    expect(h.spawn).toHaveBeenCalledTimes(2);
    expect(h.spawn.mock.calls[1][1]).toEqual(['--silent']);
    expect(marks('migration-setup-busy')).toEqual([{ retry: 1, ms: SPAWN_BUSY_DELAYS_MS[0] }]);
    expect(marks('migration-failed')).toEqual([]);
    expect(marks('migration-installed')).toEqual([expect.objectContaining({ version: '0.6.91', spawnRetries: 1 })]);
    expect(migrationState()).toMatchObject({ phase: 'installed', attempts: 1, version: '0.6.91' });
    expect(migrationState().pid).toBeUndefined();
    expect(h.capture).toHaveBeenCalledWith(
      'velopack_migration',
      expect.objectContaining({
        phase: 'installed',
        spawn_retries: 1,
        download_ms: expect.any(Number),
        setup_ms: expect.any(Number),
        total_ms: expect.any(Number),
        mb: expect.any(Number),
      }),
    );
    expect(deps.handOff).toHaveBeenCalledTimes(1);
    expect(tempLeft()).toEqual([]);
  });

  it('fails the attempt through the normal path when Setup stays busy', async () => {
    h.spawn.mockImplementation(() => {
      throw spawnError('EBUSY');
    });
    await runInstall();

    expect(h.spawn).toHaveBeenCalledTimes(SPAWN_BUSY_DELAYS_MS.length + 1);
    expect(h.waitForExit).not.toHaveBeenCalled();
    expect(marks('migration-installing')).toHaveLength(1);
    expect(marks('migration-failed')).toEqual([
      { error: 'setup: spawn EBUSY', spawnRetries: SPAWN_BUSY_DELAYS_MS.length },
    ]);
    // Not left at 'installing' (which a later Velopack launch reads as installed).
    expect(migrationState()).toMatchObject({ phase: 'failed', attempts: 1, error: 'setup: spawn EBUSY' });
    expect(migrationState().pid).toBeUndefined();
    expect(h.capture).toHaveBeenCalledWith('velopack_migration', {
      phase: 'failed',
      attempt: 1,
      error: 'setup: spawn EBUSY',
      stage: 'setup',
      download_ms: expect.any(Number),
      total_ms: expect.any(Number),
      spawn_retries: SPAWN_BUSY_DELAYS_MS.length,
    });
    expect(deps.handOff).not.toHaveBeenCalled();
    expect(tempLeft()).toEqual([]);
  });

  it('fails at once on an error other than EBUSY', async () => {
    h.spawn.mockImplementation(() => {
      throw spawnError('EPERM');
    });
    await runInstall();

    expect(h.spawn).toHaveBeenCalledTimes(1);
    expect(marks('migration-setup-busy')).toEqual([]);
    expect(marks('migration-failed')).toEqual([{ error: 'setup: spawn EPERM', spawnRetries: 0 }]);
    expect(migrationState()).toMatchObject({ phase: 'failed', error: 'setup: spawn EPERM' });
    expect(tempLeft()).toEqual([]);
  });

  it('never starts a Setup that changed while it was busy', async () => {
    h.spawn.mockImplementation((file: string) => {
      // Whatever held it rewrote it: same size, other bytes.
      writeFileSync(file, randomBytes(h.setupBytes.length));
      throw spawnError('EBUSY');
    });
    await runInstall();

    expect(h.spawn).toHaveBeenCalledTimes(1);
    expect(marks('migration-failed')).toEqual([{ error: 'setup: setup changed after its check', spawnRetries: 1 }]);
    expect(migrationState()).toMatchObject({ phase: 'failed' });
    expect(existsSync(path.join(h.dir, 'local', 'Sei'))).toBe(false);
    expect(tempLeft()).toEqual([]);
  });
});

/** The folder this Setup downloads to, and the Setup inside it. */
function setupPaths(): { dir: string; exe: string } {
  const m = parseSetupManifest(h.feed['setup.win.json'])!;
  const dir = path.join(h.dir, 'temp', migrationTempName(m));
  return { dir, exe: path.join(dir, 'sei-velopack-setup.exe') };
}

function setupFetches(): Array<string | null> {
  return h.fetches.filter((f) => f.name === 'Sei-win-Setup.exe').map((f) => f.range);
}

function skipped(): Record<string, unknown>[] {
  return h.capture.mock.calls.filter((c) => c[0] === 'velopack_migration' && c[1].phase === 'skipped').map((c) => c[1]);
}

describe('installVelopack: short sessions (261207)', () => {
  it('continues a download an earlier launch left half done', async () => {
    const { dir, exe } = setupPaths();
    mkdirSync(dir, { recursive: true });
    const half = Math.floor(h.setupBytes.length / 2);
    writeFileSync(`${exe}.part`, h.setupBytes.subarray(0, half));
    h.spawn.mockImplementation(() => {
      installVelopackCopy();
      return fakeChild();
    });
    await runInstall();

    expect(setupFetches()).toEqual([`bytes=${half}-`]);
    expect(marks('migration-downloaded')).toEqual([expect.objectContaining({ cached: false, resumedBytes: half })]);
    expect(migrationState()).toMatchObject({ phase: 'installed', attempts: 1 });
    expect(h.capture).toHaveBeenCalledWith('velopack_migration', expect.objectContaining({ phase: 'installed', resumed_mb: expect.any(Number) }));
    expect(tempLeft()).toEqual([]);
  });

  it('starts over when the partial file is not a prefix of the Setup', async () => {
    const { dir, exe } = setupPaths();
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${exe}.part`, randomBytes(1024)); // wrong bytes
    h.spawn.mockImplementationOnce(() => {
      installVelopackCopy();
      return fakeChild();
    });
    await runInstall();
    // The resumed file fails its sha256 and goes; the GitHub fallback downloads it whole.
    expect(setupFetches()).toEqual(['bytes=1024-', null]);
    expect(migrationState()).toMatchObject({ phase: 'installed', attempts: 1 });
  });

  it('uses a Setup an earlier session downloaded, without downloading it again', async () => {
    const { dir, exe } = setupPaths();
    mkdirSync(dir, { recursive: true });
    writeFileSync(exe, h.setupBytes);
    h.spawn.mockImplementation(() => {
      installVelopackCopy();
      return fakeChild();
    });
    await runInstall();

    expect(setupFetches()).toEqual([]);
    expect(marks('migration-downloaded')).toEqual([expect.objectContaining({ cached: true })]);
    expect(migrationState()).toMatchObject({ phase: 'installed' });
  });

  it('waits for the Setup start time after the download', async () => {
    setSetupNotBeforeForTest(Date.now() + 30_000);
    h.spawn.mockImplementation(() => {
      installVelopackCopy();
      return fakeChild();
    });
    let settled = false;
    const p = installVelopackForTest(nsis, deps).finally(() => {
      settled = true;
    });
    // Real I/O, no timers: the download runs on plain event-loop turns.
    for (let i = 0; i < 20000 && !marks('migration-downloaded').length; i++) await new Promise((r) => setImmediate(r));
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    expect(existsSync(setupPaths().exe)).toBe(true);
    expect(h.spawn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(h.spawn).not.toHaveBeenCalled();
    for (let i = 0; !settled && i < 5000; i++) {
      await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(50);
    }
    await p;
    expect(h.spawn).toHaveBeenCalledTimes(1);
  });

  it('a quit while Setup runs gives the attempt back and keeps the download', async () => {
    let release: (v: { code: number; timedOut: boolean }) => void = () => {};
    const child = { pid: undefined, exitCode: null, signalCode: null, kill: vi.fn(), once: () => {}, on: () => {} };
    h.spawn.mockImplementation(() => child);
    h.waitForExit.mockImplementation(() => new Promise((r) => (release = r)));
    let settled = false;
    const p = installVelopackForTest(nsis, deps).finally(() => {
      settled = true;
    });
    for (let i = 0; i < 2000 && !h.spawn.mock.calls.length; i++) {
      await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(migrationState()).toMatchObject({ phase: 'installing', attempts: 1, pid: process.pid });

    for (const fn of h.appHandlers.quit ?? []) fn();

    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(migrationState()).toMatchObject({ phase: 'failed', attempts: 0, interrupts: 1 });
    expect(marks('migration-interrupted')).toHaveLength(1);
    expect(existsSync(setupPaths().exe)).toBe(true);
    // (In the app the process ends here; let the test's promise finish.)
    release({ code: 1, timedOut: false });
    for (let i = 0; !settled && i < 5000; i++) {
      await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(50);
    }
    await p;
  });

  it('a quit outside Setup changes nothing', async () => {
    h.spawn.mockImplementation(() => {
      installVelopackCopy();
      return fakeChild();
    });
    await runInstall();
    const before = migrationState();
    for (const fn of h.appHandlers.quit ?? []) fn();
    expect(migrationState()).toEqual(before);
  });

  it('removes downloads of other Setups and of the old random-named attempts', async () => {
    const { dir } = setupPaths();
    for (const n of ['sei-migration-0a1b2c3d', 'sei-migration-ffffffffffffffff', 'sei-repair-0a1b2c3d', 'unrelated']) {
      mkdirSync(path.join(h.dir, 'temp', n), { recursive: true });
      writeFileSync(path.join(h.dir, 'temp', n, 'x'), 'x');
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'sei-velopack-setup.exe.part'), h.setupBytes.subarray(0, 10));
    h.spawn.mockImplementation(() => {
      installVelopackCopy();
      return fakeChild();
    });
    await runInstall();
    expect(readdirSync(path.join(h.dir, 'temp')).sort()).toEqual(['sei-repair-0a1b2c3d', 'unrelated']);
    expect(setupFetches()).toEqual(['bytes=10-']);
  });
});

describe('installVelopack: keeping the Setup across attempts (261211)', () => {
  function failedEvents(): Record<string, unknown>[] {
    return h.capture.mock.calls.filter((c) => c[0] === 'velopack_migration' && c[1].phase === 'failed').map((c) => c[1]);
  }

  it('keeps the Setup when the signature check did not run, and checks it again next time', async () => {
    h.checkSigned.mockResolvedValueOnce({
      ok: false,
      reason: 'the signature check did not run (timeout)',
      notRun: 'timeout',
      checkMs: 180_000,
    });
    await runInstall();

    expect(h.spawn).not.toHaveBeenCalled();
    expect(existsSync(setupPaths().exe)).toBe(true);
    expect(migrationState()).toMatchObject({ phase: 'failed', attempts: 1, error: 'setup signature: the signature check did not run (timeout)' });
    expect(failedEvents()).toEqual([
      expect.objectContaining({
        stage: 'signature',
        error: 'setup signature: the signature check did not run (timeout)',
        sig_class: 'timeout',
        check_ms: 180_000,
        cached: false,
      }),
    ]);

    // Next launch: no download, the hash and the signature are checked again, then Setup runs.
    h.checkSigned.mockResolvedValueOnce({ ok: true, checkMs: 2000 });
    h.spawn.mockImplementation(() => {
      installVelopackCopy();
      return fakeChild();
    });
    const fetchesBefore = setupFetches().length;
    await runInstall();
    expect(setupFetches().length).toBe(fetchesBefore);
    expect(marks('migration-downloaded').at(-1)).toMatchObject({ cached: true });
    expect(h.checkSigned).toHaveBeenCalledTimes(2);
    expect(h.checkSigned.mock.calls[1][0]).toEqual([setupPaths().exe]);
    expect(migrationState()).toMatchObject({ phase: 'installed', attempts: 2 });
    expect(h.capture).toHaveBeenCalledWith('velopack_migration', expect.objectContaining({ phase: 'installed', cached: true, check_ms: 2000 }));
    expect(tempLeft()).toEqual([]);
  });

  it('a kept Setup whose bytes changed is downloaded again, never run', async () => {
    h.checkSigned.mockResolvedValueOnce({ ok: false, reason: 'the signature check did not run (exit_1)', notRun: 'exit_1', checkMs: 4000 });
    await runInstall();
    writeFileSync(setupPaths().exe, randomBytes(h.setupBytes.length));
    const fetchesBefore = setupFetches().length;
    h.checkSigned.mockResolvedValueOnce({ ok: true, checkMs: 1 });
    h.spawn.mockImplementation(() => {
      installVelopackCopy();
      return fakeChild();
    });
    await runInstall();
    expect(setupFetches().length).toBe(fetchesBefore + 1);
    expect(marks('migration-downloaded').at(-1)).toMatchObject({ cached: false });
    expect(h.checkSigned).toHaveBeenCalledTimes(2);
  });

  it('deletes the Setup on a definite rejection', async () => {
    h.checkSigned.mockResolvedValueOnce({ ok: false, reason: 'file0: signed by CN=Someone Else', checkMs: 1500 });
    await runInstall();
    expect(h.spawn).not.toHaveBeenCalled();
    expect(tempLeft()).toEqual([]);
    expect(failedEvents()).toEqual([expect.objectContaining({ stage: 'signature', sig_class: 'rejected', check_ms: 1500 })]);
  });

  it('keeps the Setup after a Setup timeout, and checks it again before the next run', async () => {
    h.spawn.mockImplementation(() => fakeChild());
    h.waitForExit.mockResolvedValueOnce({ code: null, timedOut: true });
    await runInstall();
    expect(migrationState()).toMatchObject({ phase: 'failed', attempts: 1, error: 'setup timed out' });
    expect(existsSync(setupPaths().exe)).toBe(true);

    h.spawn.mockImplementation(() => {
      installVelopackCopy();
      return fakeChild();
    });
    const fetchesBefore = setupFetches().length;
    await runInstall();
    expect(setupFetches().length).toBe(fetchesBefore);
    expect(h.checkSigned).toHaveBeenCalledTimes(2);
    expect(migrationState()).toMatchObject({ phase: 'installed', attempts: 2 });
    expect(tempLeft()).toEqual([]);
  });

  it('still deletes the Setup when it exits with an error', async () => {
    h.spawn.mockImplementation(() => fakeChild());
    h.waitForExit.mockResolvedValueOnce({ code: 1, timedOut: false });
    await runInstall();
    expect(migrationState()).toMatchObject({ phase: 'failed', error: 'setup exit 1' });
    expect(tempLeft()).toEqual([]);
  });
});

describe('installVelopack: why it did not start (velopack_migration skipped)', () => {
  it('reports an install outside the rollout once per epoch', async () => {
    // Allowed means bucket < percent, so percent == bucket leaves this install out.
    const bucket = migrationBucket('install-1');
    expect(bucket).toBeGreaterThan(0);
    h.feed['migration.win.json'] = { percent: bucket, epoch: 0 };
    await runInstall();
    await runInstall();
    expect(skipped()).toEqual([
      { phase: 'skipped', reason: 'not_in_bucket', channel: 'win', epoch: 0, percent: bucket, attempts: 0, last_error: undefined },
    ]);
    expect(h.spawn).not.toHaveBeenCalled();
    h.feed['migration.win.json'] = { ...(h.feed['migration.win.json'] as object), epoch: 1 };
    await runInstall();
    expect(skipped().map((e) => [e.reason, e.epoch])).toEqual([
      ['not_in_bucket', 0],
      ['not_in_bucket', 1],
    ]);
  });

  it('reports a missing rule as no_rule, and gave-up with its last error class', async () => {
    delete h.feed['migration.win.json'];
    await runInstall();
    expect(skipped().map((e) => e.reason)).toEqual(['no_rule']);

    h.feed['migration.win.json'] = { percent: 100, epoch: 0 };
    writeFileSync(
      path.join(h.dir, 'userData', 'velopack-migration.json'),
      JSON.stringify({ phase: 'failed', attempts: 3, cleanupAttempts: 0, epoch: 0, at: 1, error: 'setup exit 1603' }),
    );
    await runInstall();
    expect(skipped()[1]).toMatchObject({ reason: 'retries_exhausted', attempts: 3, last_error: 'setup_exit' });
  });

  it('a rule it cannot read is reported and leaves a download alone', async () => {
    const { dir, exe } = setupPaths();
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${exe}.part`, h.setupBytes.subarray(0, 10));
    h.feed['migration.win.json'] = 'not a rule';
    await runInstall();
    expect(skipped().map((e) => e.reason)).toEqual(['rule_unreadable']);
    expect(existsSync(`${exe}.part`)).toBe(true);
  });
});
