/** Game-adapters M2 (260908): the DST GameModule over a fake watcher + deps. */
import { describe, it, expect, vi } from 'vitest';
import { createDontStarveGameModule, effectiveDstUsername, pickRespawnHost } from './index';
import { createDstWatcher } from './watcher';
import type { UserConfig } from '../../../shared/characterSchema';
import type { DstJoinTarget } from '../../../shared/dstIpc';

function build(cfg: Partial<UserConfig> = {}, installState: unknown = { kind: 'found', installPath: '/i', modsDir: '/i/mods', modInstalled: true, modVersion: '0.1.0', enabled: true }) {
  let t = 1000;
  const watcher = createDstWatcher({ now: () => t, log: () => {}, port: 0 });
  const detect = vi.fn(async () => installState as never);
  const enable = vi.fn(async () => {});
  const install = vi.fn(async (_opts: unknown) => ({ kind: 'found', installPath: '/i', modsDir: '/i/mods', modInstalled: true, modVersion: '0.1.0', enabled: true }) as never);
  const launch = vi.fn(async () => {});
  const isCurrent = vi.fn(async (_packRoot: string, _modsDir: string) => false);
  const mod = createDontStarveGameModule({
    isCurrent,
    watcher,
    detect,
    enable,
    install,
    launch,
    loadConfig: async () => cfg as UserConfig,
    getCharacter: async (id) => (id === 'c1' ? { name: '  Marv  the\nBold ' } : null),
    getPackRoot: async () => '/pack',
    log: () => {},
  });
  return { mod, watcher, detect, enable, install, launch, isCurrent, tick: (ms: number) => { t += ms; } };
}

describe('dontstarve GameModule', () => {
  it('names the body like the bot does and collides case-insensitively', () => {
    expect(effectiveDstUsername({ name: '  Marv  the\nBold ' })).toBe('Marv the Bold');
    const { mod } = build();
    expect(mod.id).toBe('dontstarve');
    expect(mod.displayName).toBe("Don't Starve Together");
    expect(mod.collides('Sui', 'sui')).toBe(true);
    expect(mod.joinTargetMissingError.error).toBe('GAME_WORLD_NOT_OPEN');
  });

  it('builds the join target from the heartbeat with every stored survivor pick, else null', async () => {
    const cfg = { dst_survivor: { c1: { prefab: 'wigfrid', source: 'user' }, c2: { prefab: 'woodie', source: 'auto' } } } as unknown as UserConfig;
    const { mod, watcher } = build(cfg);
    expect(mod.getJoinTarget({ userConfig: cfg, skinServerBaseUrl: null })).toBeNull();
    watcher.handleHello({ session: 'SESS', world: 'Sunny', day: 9, season: 'spring', phase: 'day', caves: true, players: [{ userid: 'KU_1', name: 'Steve' }] });
    const jt = mod.getJoinTarget({ userConfig: cfg, skinServerBaseUrl: null }) as DstJoinTarget | null;
    expect(jt).toMatchObject({ session: 'SESS', label: 'Sunny', day: 9, season: 'spring', caves: true, nearUserid: 'KU_1', nearName: 'Steve', defaultPrefab: 'wilson' });
    // Ineligible stored prefabs are dropped; the eligible one carries its brief.
    expect(Object.keys(jt!.survivors)).toEqual(['c1']);
    expect(jt!.survivors.c1.brief).toMatch(/You are playing as Wigfrid/);
    expect(jt!.defaultBrief).toMatch(/You are playing as Wilson/);
    expect(mod.getWorldState()).toMatchObject({ kind: 'open', worldName: 'Sunny' });
  });

  it('turns a dst-listen report into a summon offer on the next heartbeat, using the stored pick', async () => {
    const cfg = { dst_survivor: { c1: { prefab: 'wortox', source: 'auto', reason: 'souls' } } } as unknown as UserConfig;
    const { mod, watcher } = build(cfg);
    watcher.handleHello({ session: 'SESS', players: [{ userid: 'KU_1', name: 'Steve' }] });
    await mod.setSummonOffer('c1', { port: 5000, token: 'tok-12345678' });
    const r = watcher.handleHello({ session: 'SESS', players: [{ userid: 'KU_1', name: 'Steve' }] });
    expect(r.summon).toEqual({ token: 'tok-12345678', botPort: 5000, name: 'Marv the Bold', prefab: 'wortox', nearUserid: 'KU_1', announce: true, shardFollow: true });
    // Unknown character / no pick: Wilson under the fallback name.
    await mod.setSummonOffer('zz', { port: 5001, token: 'tok-abcdefgh' });
    expect(watcher.handleHello({ session: 'SESS' }).summon).toMatchObject({ name: 'Sei', prefab: 'wilson', botPort: 5001 });
    await mod.setSummonOffer('zz', { port: 5002, token: 'tok-abcdefgh' });
    await mod.setSummonOffer('zz', null);
    expect(watcher.handleHello({ session: 'SESS' }).summon).toBeUndefined();
  });

  it('a respawn offer goes beside the original host when they are still there, else whoever is', async () => {
    const { mod, watcher } = build();
    watcher.handleHello({ session: 'SESS', players: [{ userid: 'KU_2', name: 'Alex' }, { userid: 'KU_1', name: 'Steve' }] });
    const res = await mod.setSummonOffer('c1', { port: 5000, token: 'tok-12345678', respawn: true, nearUserid: 'KU_1' });
    expect(res).toEqual({ ok: true, nearUserid: 'KU_1', nearName: 'Steve' });
    expect(watcher.handleHello({ session: 'SESS', players: [{ userid: 'KU_1', name: 'Steve' }] }).summon).toMatchObject({ nearUserid: 'KU_1', token: 'tok-12345678' });
    // The original host left: the other player.
    const res2 = await mod.setSummonOffer('c1', { port: 5000, token: 'tok-22345678', respawn: true, nearUserid: 'KU_9' });
    expect(res2).toEqual({ ok: true, nearUserid: 'KU_1', nearName: 'Steve' });
  });

  it('a respawn with nobody in the world, or no world, is refused and queues nothing', async () => {
    const { mod, watcher } = build();
    expect(await mod.setSummonOffer('c1', { port: 5000, token: 'tok-12345678', respawn: true, nearUserid: 'KU_1' })).toEqual({ ok: false, reason: 'no_world' });
    watcher.handleHello({ session: 'SESS', players: [] });
    expect(await mod.setSummonOffer('c1', { port: 5000, token: 'tok-12345678', respawn: true })).toEqual({ ok: false, reason: 'no_host' });
    expect(watcher.handleHello({ session: 'SESS', players: [] }).summon).toBeUndefined();
    // A first summon keeps the old rule (no player = the portal).
    expect((await mod.setSummonOffer('c1', { port: 5000, token: 'tok-32345678' })).ok).toBe(true);
    expect(watcher.handleHello({ session: 'SESS', players: [] }).summon).toMatchObject({ nearUserid: '' });
  });

  it('a follow to the other shard waits for the host there (strict), carries the inventory, and never falls back to the master', async () => {
    const { mod, watcher, tick } = build();
    const master = { session: 'SESS', shard: '1', mastershard: true, caves: false };
    const caves = { session: 'SESS', shard: '1337', mastershard: false, caves: true };
    watcher.handleHello({ ...master, players: [{ userid: 'KU_1', name: 'Steve' }] });
    watcher.handleHello({ ...caves, players: [] });
    const carry = [{ v: { h: 1 } }, { e: 'hands', r: { prefab: 'torch' } }];
    const res = await mod.setSummonOffer('c1', { port: 5000, token: 'tok-12345678', migrate: true, nearUserid: 'KU_1', fromShard: '1', carry });
    // Still listed on the master when the body left (the host's entity goes right after).
    expect(res).toEqual({ ok: true, nearUserid: 'KU_1', nearName: 'Steve' });
    // A master beat during the host's fade-out still lists them: never back there.
    expect(watcher.handleHello({ ...master, players: [{ userid: 'KU_1', name: 'Steve' }] }).summon).toBeUndefined();
    // The host is between shards: on nobody's list. No shard gets the offer.
    expect(watcher.handleHello({ ...master, players: [] }).summon).toBeUndefined();
    expect(watcher.handleHello({ ...caves, players: [] }).summon).toBeUndefined();
    // Still waiting after the normal 30 s offer life.
    tick(45_000);
    expect(watcher.handleHello({ ...master, players: [] }).summon).toBeUndefined();
    // The host arrives in the caves: that shard gets it, with the carry.
    const r = watcher.handleHello({ ...caves, players: [{ userid: 'KU_1', name: 'Steve' }] });
    expect(r.summon).toMatchObject({ nearUserid: 'KU_1', token: 'tok-12345678', carry, shardFollow: true });
    expect(r.summon).not.toHaveProperty('strict');
    // A respawn while the host is between shards (on nobody's list) waits
    // for them, strictly, and says so (the runtime's longer deadline).
    const { mod: mod3, watcher: w3 } = build();
    w3.handleHello({ ...master, players: [] });
    expect(await mod3.setSummonOffer('c1', { port: 5000, token: 'tok-42345678', respawn: true, nearUserid: 'KU_1' })).toEqual({ ok: true, nearUserid: 'KU_1', nearName: '', waiting: true });
    expect(w3.handleHello({ ...master, players: [] }).summon).toBeUndefined();
    expect(w3.handleHello({ ...caves, players: [{ userid: 'KU_1', name: 'Steve' }] }).summon).toMatchObject({ nearUserid: 'KU_1', token: 'tok-42345678' });
    // No world at all: refused.
    const { mod: mod2 } = build();
    expect(await mod2.setSummonOffer('c1', { port: 5000, token: 'tok-22345678', migrate: true, nearUserid: 'KU_1' })).toEqual({ ok: false, reason: 'no_world' });
  });

  it('261212 ghost mode: the join target carries the death mode; a ghost follow asks for a ghost body, a living one never does', async () => {
    const hello = { session: 'SESS', world: 'Sunny', day: 9, season: 'spring', phase: 'day', caves: false, players: [{ userid: 'KU_1', name: 'Steve' }] };
    const ghostCfg = { dst_death_mode: 'ghost' } as unknown as UserConfig;
    const { mod, watcher } = build(ghostCfg);
    watcher.handleHello(hello);
    expect((mod.getJoinTarget({ userConfig: ghostCfg, skinServerBaseUrl: null }) as DstJoinTarget).deathMode).toBe('ghost');
    expect((mod.getJoinTarget({ userConfig: {} as UserConfig, skinServerBaseUrl: null }) as DstJoinTarget).deathMode).toBe('respawn');

    const master = { session: 'SESS', shard: '1', mastershard: true, caves: false };
    const caves = { session: 'SESS', shard: '1337', mastershard: false, caves: true };
    const follow = async (ghost: boolean | undefined) => {
      const b = build(ghostCfg);
      b.watcher.handleHello({ ...master, players: [] });
      await b.mod.setSummonOffer('c1', { port: 5000, token: 'tok-12345678', migrate: true, nearUserid: 'KU_1', fromShard: '1', ...(ghost !== undefined ? { ghost } : {}) });
      return b.watcher.handleHello({ ...caves, players: [{ userid: 'KU_1', name: 'Steve' }] }).summon;
    };
    expect(await follow(true)).toMatchObject({ shardFollow: true, ghost: true });
    expect(await follow(undefined)).not.toHaveProperty('ghost');
    // A respawn is a fresh living body, whatever the listen says.
    const b = build(ghostCfg);
    b.watcher.handleHello(hello);
    await b.mod.setSummonOffer('c1', { port: 5000, token: 'tok-32345678', respawn: true, nearUserid: 'KU_1', ghost: true });
    expect(b.watcher.handleHello(hello).summon).not.toHaveProperty('ghost');
  });

  it('pickRespawnHost prefers the original player', () => {
    const players = [{ userid: 'A', name: 'a' }, { userid: 'B', name: 'b' }];
    expect(pickRespawnHost(players, 'B')).toEqual({ userid: 'B', name: 'b' });
    expect(pickRespawnHost(players, 'Z')).toEqual({ userid: 'A', name: 'a' });
    expect(pickRespawnHost(players, '')).toEqual({ userid: 'A', name: 'a' });
    expect(pickRespawnHost([], 'A')).toBeNull();
  });

  it('reports not_installed when detection finds nothing and no heartbeat is live; install goes through the pack', async () => {
    const { mod, install, detect } = build({}, { kind: 'not_found', searched: ['/a', '/b'] });
    const onUpdate = vi.fn();
    mod.watcher.start({ onUpdate });
    await new Promise((r) => setTimeout(r, 20));
    expect(detect).toHaveBeenCalled();
    expect(mod.getWorldState()).toEqual({ game: 'dontstarve', kind: 'not_installed' });
    const progress = vi.fn();
    const s = await mod.runInstall(progress);
    expect(install).toHaveBeenCalledWith(expect.objectContaining({ packRoot: '/pack' }));
    expect(s.kind).toBe('found');
    expect(progress.mock.calls[0][0]).toEqual({ kind: 'installing', step: 'copying' });
    expect(mod.getWorldState().kind).toBe('closed');
    mod.watcher.stop();
  });

  it('re-applies modsettings.lua when detection finds the mod disabled', async () => {
    const { mod, enable } = build({}, { kind: 'found', installPath: '/i', modsDir: '/i/mods', modInstalled: true, modVersion: '0.1.0', enabled: false });
    const s = await mod.getInstallState();
    expect(enable).toHaveBeenCalledWith('/i/mods');
    expect(s).toMatchObject({ kind: 'found', enabled: true });
  });

  it('macOS (260925): a launch never passes a grant; a refused needed write flags grantNeeded until a clicked install lands', async () => {
    const { mod, install, launch, detect } = build();
    const refused = { kind: 'error', error: 'GAME_INSTALL_FAILED', message: 'EPERM', permission: true };
    install.mockResolvedValueOnce(refused as never);
    await mod.install!.launch();
    expect(install.mock.calls[0][0]).toMatchObject({ packRoot: '/pack', grant: undefined });
    // The game still launches, with whatever helper is there.
    expect(launch).toHaveBeenCalledTimes(1);
    expect(detect).toHaveBeenCalled();
    expect(mod.lastInstall).toMatchObject({ kind: 'found', grantNeeded: true });
    expect(await mod.getInstallState()).toMatchObject({ grantNeeded: true });

    // The click carries the grant through to installMod and clears the flag.
    const grant = { pickFolder: vi.fn() } as never;
    const s = await mod.runInstall(undefined, { grant });
    expect(install.mock.calls[1][0]).toMatchObject({ grant });
    expect(s).not.toHaveProperty('grantNeeded');
    expect(await mod.getInstallState()).not.toHaveProperty('grantNeeded');
  });

  it('grantNeeded clears when detection sees the helper current and enabled (fixed some other way)', async () => {
    const { mod, install, isCurrent } = build();
    install.mockResolvedValueOnce({ kind: 'error', error: 'GAME_INSTALL_FAILED', message: 'EPERM', permission: true } as never);
    await mod.install!.launch();
    expect(await mod.getInstallState()).toMatchObject({ grantNeeded: true });
    expect(isCurrent).toHaveBeenLastCalledWith('/pack', '/i/mods');
    isCurrent.mockResolvedValue(true);
    expect(await mod.getInstallState()).not.toHaveProperty('grantNeeded');
    // And it stays cleared: a later poll that could not check does not bring it back.
    isCurrent.mockResolvedValue(false);
    expect(await mod.getInstallState()).not.toHaveProperty('grantNeeded');
  });

  it('a clicked install that macOS still refuses returns the error as is (no flag, the step shows it)', async () => {
    const { mod, install } = build();
    const refused = { kind: 'error', error: 'GAME_INSTALL_FAILED', message: 'EPERM', permission: true };
    install.mockResolvedValueOnce(refused as never);
    const s = await mod.runInstall(undefined, { grant: {} as never });
    expect(s).toEqual(refused);
    expect(await mod.getInstallState()).not.toHaveProperty('grantNeeded');
  });
});
