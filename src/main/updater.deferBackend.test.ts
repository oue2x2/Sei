/**
 * 261203 (T614, launch speed): initUpdater({deferBackend: true}) must not
 * load the update backend (electron-updater's module graph, or the Velopack
 * UpdateManager); startUpdaterBackend() does, once, and runs the startup
 * check then. A renderer call before that loads the backend on demand.
 *
 * The backend here is a fake Velopack updater (process.platform is set to
 * win32 and velopackInstalled() is true), so nothing real is required.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IpcChannel } from '../shared/ipc';

const h = vi.hoisted(() => ({
  created: 0,
  checks: 0,
  allowPrereleaseAtCheck: [] as boolean[],
  powerMonitorOn: vi.fn(),
  appOn: vi.fn(),
  refreshNotices: vi.fn(async () => {}),
  config: { advanced_updates: false } as Record<string, unknown>,
  fake: null as null | Record<string, any>,
}));

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '1.2.3', on: h.appOn },
  net: { fetch: async () => new Response('', { status: 404 }) },
  powerMonitor: { on: h.powerMonitorOn },
  autoUpdater: { on: vi.fn() },
}));
vi.mock('./updaterLog', () => ({ updaterLog: { info: () => {}, warn: () => {}, error: () => {} } }));
vi.mock('./notices', () => ({ refreshNotices: h.refreshNotices }));
vi.mock('./velopackBoot', () => ({ ciMark: () => {}, velopackInstalled: () => true }));
vi.mock('./bootContext', () => ({ noteNeutralExit: () => {} }));
vi.mock('./velopackRepair', () => ({ velopackLayoutBroken: () => false }));
vi.mock('./lazyAnalytics', () => ({ loadAnalytics: async () => ({ capture: () => {} }) }));
vi.mock('./configStore', () => ({ loadConfig: async () => h.config }));
vi.mock('./updateStateStore', () => ({
  INSTALL_HISTORY_MAX: 5,
  measuredInstallSeconds: () => null,
  loadUpdateState: async () => {
    throw new Error('not in this test');
  },
  saveUpdateState: async () => {},
}));
vi.mock('./velopackUpdater', () => ({
  createVelopackAutoUpdater: () => {
    h.created += 1;
    const fake: Record<string, any> = {
      autoDownload: true,
      autoInstallOnAppQuit: false,
      autoRunAppAfterInstall: false,
      allowPrerelease: false,
      logger: null,
      listeners: {} as Record<string, Array<(...a: unknown[]) => void>>,
      on(event: string, fn: (...a: unknown[]) => void) {
        (fake.listeners[event] ??= []).push(fn);
      },
      setFeedURL: () => {},
      checkForUpdates: async () => {
        h.checks += 1;
        h.allowPrereleaseAtCheck.push(fake.allowPrerelease);
        for (const fn of fake.listeners['checking-for-update'] ?? []) fn();
        for (const fn of fake.listeners['update-not-available'] ?? []) fn();
        return null;
      },
      downloadUpdate: async () => {},
      quitAndInstall: () => {},
    };
    h.fake = fake;
    return fake;
  },
}));

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
afterAll(() => {
  Object.defineProperty(process, 'platform', realPlatform);
});

type Updater = typeof import('./updater');
let updater: Updater;
const sent: Array<{ channel: string; payload: unknown }> = [];
const win = {
  isDestroyed: () => false,
  webContents: { send: (channel: string, payload: unknown) => sent.push({ channel, payload }) },
};
let resolveScope: () => void = () => {};
let scope: Promise<void>;

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

function init(extra: Partial<Parameters<Updater['initUpdater']>[0]> = {}): void {
  updater.initUpdater({
    getMainWindow: () => win as never,
    channelReady: scope,
    holdPushes: true,
    startupNotices: false,
    deferBackend: true,
    ...extra,
  });
}

beforeEach(async () => {
  vi.resetModules();
  h.created = 0;
  h.checks = 0;
  h.allowPrereleaseAtCheck = [];
  h.powerMonitorOn.mockClear();
  h.appOn.mockClear();
  h.config = { advanced_updates: false };
  h.fake = null;
  sent.length = 0;
  scope = new Promise<void>((r) => {
    resolveScope = r;
  });
  updater = await import('./updater');
});

describe('deferred updater backend (T614)', () => {
  it('init leaves the backend, the startup check and the triggers to startUpdaterBackend', async () => {
    init();
    resolveScope();
    await settle();
    expect(h.created).toBe(0);
    expect(h.checks).toBe(0);
    expect(h.powerMonitorOn).not.toHaveBeenCalled();
    expect(h.appOn).not.toHaveBeenCalled();

    updater.startUpdaterBackend();
    await settle();
    expect(h.created).toBe(1);
    expect(h.checks).toBe(1);
    expect(h.powerMonitorOn).toHaveBeenCalledWith('resume', expect.any(Function));
    expect(h.appOn).toHaveBeenCalledWith('browser-window-focus', expect.any(Function));

    // Runs once.
    updater.startUpdaterBackend();
    await settle();
    expect(h.created).toBe(1);
    expect(h.checks).toBe(1);
  });

  it('the startup check still waits for the channel read when the backend starts first', async () => {
    h.config = { advanced_updates: true };
    init();
    updater.startUpdaterBackend();
    await settle();
    expect(h.created).toBe(1);
    expect(h.checks).toBe(0); // the profile scope is not known yet
    resolveScope();
    await settle();
    expect(h.checks).toBe(1);
    expect(h.allowPrereleaseAtCheck).toEqual([true]);
  });

  it('a backend started after the channel read is seeded from it', async () => {
    h.config = { advanced_updates: true };
    init();
    resolveScope();
    await settle();
    updater.startUpdaterBackend();
    await settle();
    expect(h.fake?.allowPrerelease).toBe(true);
    expect(h.allowPrereleaseAtCheck).toEqual([true]);
  });

  it('a manual check before the deferred start loads the backend on demand, once', async () => {
    init();
    resolveScope();
    await settle();
    await updater.checkForUpdatesManual();
    expect(h.created).toBe(1);
    expect(h.checks).toBe(1);
    // Held until the renderer is ready, as before.
    expect(sent).toEqual([]);
    updater.flushUpdatePushes();
    const channels = sent.map((s) => s.channel);
    expect(channels[0]).toBe(IpcChannel.app.updateChecking);
    expect(channels.at(-1)).toBe(IpcChannel.app.updateNotAvailable);

    updater.startUpdaterBackend();
    await settle();
    expect(h.created).toBe(1); // same instance, not wired twice
    expect(h.fake?.listeners['update-available']).toHaveLength(1);
    expect(h.checks).toBe(2); // the startup check still runs
  });

  it('the channel toggle before the deferred start applies to the backend it loads', async () => {
    init();
    updater.setUpdateChannel(false);
    expect(h.created).toBe(1);
    expect(h.fake?.allowPrerelease).toBe(false);
    updater.startUpdaterBackend();
    expect(h.created).toBe(1);
  });

  it('does nothing before initUpdater', () => {
    updater.startUpdaterBackend();
    expect(h.created).toBe(0);
  });

  it('no automatic check once the safe-mode screen owns the updater', async () => {
    init();
    updater.enterUpdaterSafeMode();
    resolveScope();
    updater.startUpdaterBackend();
    await settle();
    expect(h.created).toBe(1);
    expect(h.checks).toBe(0);
  });

  it('without deferBackend the backend starts at init (safe mode: no automatic check)', async () => {
    init({ deferBackend: undefined, safeMode: true, channelReady: undefined });
    expect(h.created).toBe(1);
    expect(h.powerMonitorOn).toHaveBeenCalled();
    await settle();
    expect(h.checks).toBe(0);
  });

  it('without deferBackend a normal init runs the startup check after the channel read', async () => {
    init({ deferBackend: undefined });
    expect(h.created).toBe(1);
    await settle();
    expect(h.checks).toBe(0);
    resolveScope();
    await settle();
    expect(h.checks).toBe(1);
  });
});
