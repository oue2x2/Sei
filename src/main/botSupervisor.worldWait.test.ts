/**
 * 261130 world wait: a summon with no open world waits for it ("waiting_world")
 * and joins once it opens; a stop cancels the wait at once; the cap gives up
 * with the old error. A live session whose world closed goes back to waiting
 * and summons again instead of ending with LAN_NOT_OPEN. Fake child rig from
 * botSupervisor.sessionEnd.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { getCharacterSpy, getAiBackendKindSpy, loadConfigSpy, forkSpy, channelSpy } = vi.hoisted(() => ({
  getCharacterSpy: vi.fn(),
  getAiBackendKindSpy: vi.fn(),
  loadConfigSpy: vi.fn(),
  forkSpy: vi.fn(),
  channelSpy: vi.fn(),
}));

vi.mock('electron', () => ({
  utilityProcess: { fork: forkSpy },
  MessageChannelMain: channelSpy,
  app: { getPath: (_n: string) => '/tmp/sei-default' },
}));
vi.mock('./characterStore', () => ({
  getCharacter: getCharacterSpy,
  patchCharacter: vi.fn(async () => null),
}));
vi.mock('./apiKeyStore', () => ({
  loadApiKey: vi.fn(async () => 'k'),
  hasApiKey: vi.fn(async () => true),
  getAiBackendKind: getAiBackendKindSpy,
}));
vi.mock('./chat/continuity', () => ({
  buildLaunchContinuity: vi.fn(async () => null),
}));
vi.mock('./configStore', () => ({
  loadConfig: loadConfigSpy,
  saveConfig: vi.fn(async () => {}),
  addPlaytimeMs: vi.fn(async () => {}),
}));
vi.mock('./logRouter', () => ({
  createLogRouter: vi.fn(async () => ({ append: vi.fn(), close: vi.fn(async () => {}) })),
}));

import { createBotSupervisor, type WorldWaitEvent } from './botSupervisor';

const A = 'char-aaaa';

type Status = { kind: string; stage?: string; error?: string; endReason?: string };

/**
 * Fake UtilityProcess child + MessageChannelMain port pair, wired into the
 * hoisted fork/channel spies. Lets a test drive the full lifecycle: feed
 * stderr/stdout, deliver port messages (summon-ready), and end the child
 * with an arbitrary exit code.
 */
function armFakeChild(): {
  emitSpawn: () => void;
  emitExit: (code: number) => void;
  writeStderr: (t: string) => void;
  writeStdout: (t: string) => void;
  emitPortMessage: (data: unknown) => void;
  childPostMessage: ReturnType<typeof vi.fn>;
  forkAt: () => number;
} {
  const handlers: Record<string, Array<(...a: never[]) => void>> = {};
  const add = (ev: string, cb: (...a: never[]) => void): void => {
    (handlers[ev] ??= []).push(cb);
  };
  const dataSinks: Record<'stdout' | 'stderr', Array<(c: Buffer) => void>> = {
    stdout: [],
    stderr: [],
  };
  const child = {
    stdout: { on: (_e: string, cb: (c: Buffer) => void) => dataSinks.stdout.push(cb) },
    stderr: { on: (_e: string, cb: (c: Buffer) => void) => dataSinks.stderr.push(cb) },
    once: add,
    on: add,
    postMessage: vi.fn(),
    kill: vi.fn(),
  };
  const msgHandlers: Array<(e: { data: unknown }) => void> = [];
  const port1 = {
    on: (ev: string, cb: (e: { data: unknown }) => void) => {
      if (ev === 'message') msgHandlers.push(cb);
    },
    start: vi.fn(),
    postMessage: vi.fn(),
    close: vi.fn(),
  };
  let forkAt = NaN;
  forkSpy.mockImplementationOnce(() => {
    forkAt = Date.now();
    return child;
  });
  channelSpy.mockImplementationOnce(function (this: Record<string, unknown>) {
    this.port1 = port1;
    this.port2 = {};
  });
  return {
    emitSpawn: () => handlers['spawn']?.forEach((f) => (f as () => void)()),
    emitExit: (code: number) => handlers['exit']?.forEach((f) => (f as (c: number) => void)(code)),
    writeStderr: (t: string) => dataSinks.stderr.forEach((f) => f(Buffer.from(t))),
    writeStdout: (t: string) => dataSinks.stdout.forEach((f) => f(Buffer.from(t))),
    emitPortMessage: (data: unknown) => msgHandlers.forEach((f) => f({ data })),
    childPostMessage: child.postMessage,
    forkAt: () => forkAt,
  };
}

beforeEach(() => {
  getCharacterSpy.mockReset();
  getCharacterSpy.mockResolvedValue({ id: A, name: 'Sui', username: 'Sui', persona: { source: 's', expanded: 'e' }, metadata: {} });
  getAiBackendKindSpy.mockReset();
  getAiBackendKindSpy.mockResolvedValue('local');
  loadConfigSpy.mockReset();
  loadConfigSpy.mockResolvedValue({ preferred_name: 'Player' });
  forkSpy.mockReset();
  channelSpy.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

function rig(worldWaitMs?: number) {
  let port: number | null = null;
  const statuses: Status[] = [];
  const events: WorldWaitEvent[] = [];
  const onSummonFailure = vi.fn();
  const sup = createBotSupervisor({
    getLanPort: () => port,
    sendStatus: (s) => statuses.push(s as Status),
    sendLog: vi.fn(),
    getSkinServerBaseUrl: () => null,
    cloudOverLimit: vi.fn(async () => false),
    emitHardStop: vi.fn(),
    onSummonFailure,
    onWorldWait: (ev) => events.push(ev),
    ...(worldWaitMs != null ? { worldWaitMs } : {}),
  });
  return {
    sup,
    statuses,
    events,
    onSummonFailure,
    openWorld: () => { port = 25565; },
    closeWorld: () => { port = null; },
  };
}

const waiting = (s: Status[]): Status[] => s.filter((x) => x.kind === 'connecting' && x.stage === 'waiting_world');
const ended = (e: WorldWaitEvent[]) => e.filter((x) => x.phase === 'ended') as Extract<WorldWaitEvent, { phase: 'ended' }>[];

describe('summon with no open world (261130)', () => {
  it('waits, then joins as soon as the world opens', async () => {
    const r = rig();
    const fake = armFakeChild();
    const p = r.sup.summon(A);
    await vi.waitFor(() => expect(waiting(r.statuses)).toHaveLength(1));
    expect(r.sup.isWaitingForWorld(A)).toBe(true);
    expect(r.sup.isActive(A)).toBe(true);
    expect(forkSpy).not.toHaveBeenCalled();
    expect(r.events[0]).toMatchObject({ phase: 'started', trigger: 'summon', game: 'minecraft' });

    r.openWorld();
    await vi.waitFor(() => expect(forkSpy).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    expect(r.sup.isWaitingForWorld(A)).toBe(false);
    fake.emitPortMessage({ type: 'summon-ready' });
    await p;
    expect(r.statuses.some((s) => s.kind === 'error')).toBe(false);
    expect(ended(r.events)).toEqual([
      expect.objectContaining({ outcome: 'joined', trigger: 'summon', worldOpened: true }),
    ]);
    expect(r.onSummonFailure).not.toHaveBeenCalled();
  });

  it('does not wait (or announce) when the world is already open', async () => {
    const r = rig();
    r.openWorld();
    const fake = armFakeChild();
    const p = r.sup.summon(A);
    await vi.waitFor(() => expect(forkSpy).toHaveBeenCalledTimes(1));
    fake.emitPortMessage({ type: 'summon-ready' });
    await p;
    expect(waiting(r.statuses)).toHaveLength(0);
    expect(r.events).toHaveLength(0);
  });

  it('a stop cancels the wait at once and goes idle', async () => {
    const r = rig();
    const p = r.sup.summon(A);
    p.catch(() => {});
    await vi.waitFor(() => expect(waiting(r.statuses)).toHaveLength(1));
    const t0 = Date.now();
    await r.sup.stop(A);
    expect(Date.now() - t0).toBeLessThan(1_000);
    await expect(p).rejects.toThrow('SUMMON_CANCELLED');
    expect(r.statuses.at(-1)).toMatchObject({ kind: 'idle', endReason: 'user_stop' });
    expect(r.sup.isActive(A)).toBe(false);
    r.openWorld();
    await new Promise((res) => setTimeout(res, 50));
    expect(forkSpy).not.toHaveBeenCalled();
    expect(ended(r.events)).toEqual([expect.objectContaining({ outcome: 'cancelled', worldOpened: false })]);
    expect(r.onSummonFailure).not.toHaveBeenCalled();
  });

  it('gives up at the cap with the old error and one diagnostic', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const r = rig(60_000);
    const p = r.sup.summon(A);
    p.catch(() => {});
    await vi.waitFor(() => expect(waiting(r.statuses)).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(65_000);
    await expect(p).rejects.toThrow('LAN_NOT_OPEN');
    expect(r.statuses.at(-1)).toMatchObject({ kind: 'error', error: 'LAN_NOT_OPEN' });
    expect(r.onSummonFailure).toHaveBeenCalledTimes(1);
    expect(r.onSummonFailure.mock.calls[0][0]).toMatchObject({ phase: 'pre_gate', errorClass: 'LAN_NOT_OPEN' });
    expect(ended(r.events)).toEqual([expect.objectContaining({ outcome: 'gave_up', worldOpened: false })]);
    expect(forkSpy).not.toHaveBeenCalled();
  });
});

describe('live world closes (261130)', () => {
  async function live(r: ReturnType<typeof rig>) {
    r.openWorld();
    const fake = armFakeChild();
    const p = r.sup.summon(A);
    await vi.waitFor(() => expect(forkSpy).toHaveBeenCalledTimes(1));
    fake.emitPortMessage({ type: 'summon-ready' });
    await p;
    return fake;
  }
  const worldClosed = { type: 'error', error: 'LAN_NOT_OPEN', message: 'Lost connection to the LAN world', endReason: 'world_closed' };

  it('goes back to waiting and rejoins when the world opens again', async () => {
    const r = rig();
    const fake = await live(r);
    r.closeWorld();
    fake.emitPortMessage(worldClosed);
    expect(r.statuses.at(-1)).toMatchObject({ kind: 'connecting', stage: 'waiting_world' });
    const second = armFakeChild();
    fake.emitPortMessage({ type: 'summon-stopped', reason: 'error' });
    fake.emitExit(0);
    await vi.waitFor(() => expect(r.events.some((e) => e.phase === 'started')).toBe(true));
    expect(r.events[0]).toMatchObject({ phase: 'started', trigger: 'world_closed' });
    expect(r.sup.isActive(A)).toBe(true);
    // No terminal push in between: the player only ever sees "waiting".
    expect(r.statuses.some((s) => s.kind === 'error' || s.kind === 'idle')).toBe(false);

    r.openWorld();
    await vi.waitFor(() => expect(forkSpy).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    second.emitPortMessage({ type: 'summon-ready' });
    await vi.waitFor(() =>
      expect(ended(r.events)).toEqual([expect.objectContaining({ outcome: 'joined', trigger: 'world_closed' })]),
    );
    expect(r.onSummonFailure).not.toHaveBeenCalled();
  });

  it('the rejoin tells the bot it is a rejoin, so it does not greet again (T595)', async () => {
    const r = rig();
    const fake = await live(r);
    fake.emitSpawn();
    await vi.waitFor(() => expect(fake.childPostMessage).toHaveBeenCalled());
    expect(fake.childPostMessage.mock.calls[0][0]).not.toHaveProperty('rejoin');
    r.closeWorld();
    fake.emitPortMessage(worldClosed);
    const second = armFakeChild();
    fake.emitPortMessage({ type: 'summon-stopped', reason: 'error' });
    fake.emitExit(0);
    await vi.waitFor(() => expect(r.events.some((e) => e.phase === 'started')).toBe(true));
    r.openWorld();
    await vi.waitFor(() => expect(forkSpy).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    second.emitSpawn();
    await vi.waitFor(() => expect(second.childPostMessage).toHaveBeenCalled());
    expect(second.childPostMessage.mock.calls[0][0]).toMatchObject({ rejoin: 'world_reopened' });
    second.emitPortMessage({ type: 'summon-ready' });
  });

  it('a stop before the old bot exits ends the session, no rejoin', async () => {
    const r = rig();
    const fake = await live(r);
    r.closeWorld();
    fake.emitPortMessage(worldClosed);
    const stopping = r.sup.stop(A);
    fake.emitExit(0);
    await stopping;
    await new Promise((res) => setTimeout(res, 50));
    expect(r.statuses.at(-1)).toMatchObject({ kind: 'idle' });
    expect(r.events).toHaveLength(0);
    expect(r.sup.isActive(A)).toBe(false);
  });

  it('a stop during the rejoin wait cancels it', async () => {
    const r = rig();
    const fake = await live(r);
    r.closeWorld();
    fake.emitPortMessage(worldClosed);
    fake.emitExit(0);
    await vi.waitFor(() => expect(r.sup.isWaitingForWorld(A)).toBe(true));
    await r.sup.stop(A);
    expect(r.statuses.at(-1)).toMatchObject({ kind: 'idle', endReason: 'user_stop' });
    expect(ended(r.events)).toEqual([expect.objectContaining({ outcome: 'cancelled', trigger: 'world_closed' })]);
    expect(forkSpy).toHaveBeenCalledTimes(1);
  });

  it('a kick (not a closed world) still ends with the error', async () => {
    const r = rig();
    const fake = await live(r);
    fake.emitPortMessage({ type: 'error', error: 'LAN_NOT_OPEN', message: 'kicked', endReason: 'kicked' });
    fake.emitExit(0);
    await new Promise((res) => setTimeout(res, 50));
    expect(r.statuses.some((s) => s.kind === 'error' && s.error === 'LAN_NOT_OPEN')).toBe(true);
    expect(r.events).toHaveLength(0);
    expect(forkSpy).toHaveBeenCalledTimes(1);
  });

  it('quitting the app never rejoins', async () => {
    const r = rig();
    const fake = await live(r);
    r.closeWorld();
    const down = r.sup.shutdown();
    fake.emitPortMessage(worldClosed);
    fake.emitExit(0);
    await down;
    await new Promise((res) => setTimeout(res, 50));
    expect(r.events).toHaveLength(0);
    expect(forkSpy).toHaveBeenCalledTimes(1);
  });
});
