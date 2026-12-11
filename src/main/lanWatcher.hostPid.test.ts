/**
 * 261205 (user feedback 5014439d): the host pid of the latest world is kept
 * so main can say whether Minecraft is still running when a world closes
 * under a companion (host_process) and whether it came back in a new process.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('./hostClient', () => ({
  cmdlineForPid: vi.fn(async () => ''),
  classifyCmdline: vi.fn(() => 'vanilla'),
  hasForgeLaunchTarget: vi.fn(() => false),
}));
vi.mock('./hostSetup', () => ({ inspectHostMods: vi.fn(async () => ({ seiSkinMod: false, otherModCount: null })) }));

import { _setLastLanWorldPid, hostProcessState, lastLanWorldPid, watchLan } from './lanWatcher';
import type { McStatus } from './mcPing';

const WORLD = 51234;
const status = (port: number): McStatus => ({ port, motd: 'World', versionName: '26.3', protocol: 777, forgeModCount: null });

describe('lastLanWorldPid', () => {
  it('is the pid of the latest world found, and survives the world closing', async () => {
    _setLastLanWorldPid(null);
    let open = true;
    const w = watchLan({
      onUpdate: () => {},
      onFound: () => {},
      platform: 'darwin',
      fallback: null,
      listPorts: async () => (open ? [{ port: WORLD, pid: 4242, command: 'java' }] : []),
      ping: async (port) => (open && port === WORLD ? status(port) : Promise.reject(new Error('ECONNREFUSED'))),
    });
    await w.checkNow();
    expect(lastLanWorldPid()).toBe(4242);
    open = false;
    expect(await w.checkNow()).toMatchObject({ kind: 'closed' });
    expect(lastLanWorldPid()).toBe(4242);
    w.stop();
  });
});

describe('hostProcessState', () => {
  it('reads alive / gone from the probe, unknown without a pid or when the probe throws', () => {
    expect(hostProcessState(10, () => true)).toBe('alive');
    expect(hostProcessState(10, () => false)).toBe('gone');
    expect(hostProcessState(null, () => true)).toBe('unknown');
    expect(hostProcessState(0, () => true)).toBe('unknown');
    expect(hostProcessState(10, () => { throw new Error('x'); })).toBe('unknown');
  });

  it('uses process.kill(pid, 0) by default: this process is alive', () => {
    expect(hostProcessState(process.pid)).toBe('alive');
  });
});
