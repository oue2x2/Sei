/**
 * 261207 (T643a): the supervisor's persona gate. A cloud summon of a character
 * whose persona is flagged is refused before fork with CLOUD_PERSONA_FLAGGED
 * and the model row goes back to idle; a clean persona passes the gate (the
 * attempt then fails at the preferred_name gate, proving it got past). Same
 * pre-fork harness as botSupervisor.keyGuard.test.ts.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const { getCharacterSpy, hasApiKeySpy, loadConfigSpy, sendStatusSpy } = vi.hoisted(() => ({
  getCharacterSpy: vi.fn(),
  hasApiKeySpy: vi.fn(),
  loadConfigSpy: vi.fn(),
  sendStatusSpy: vi.fn(),
}));

vi.mock('electron', () => ({
  utilityProcess: { fork: vi.fn() },
  MessageChannelMain: vi.fn(),
  app: { getPath: (_n: string) => '/tmp/sei-default' },
}));
vi.mock('./characterStore', () => ({
  getCharacter: getCharacterSpy,
  patchCharacter: vi.fn(async () => null),
}));
vi.mock('./apiKeyStore', () => ({
  loadApiKey: vi.fn(async () => {
    throw new Error('loadApiKey must not be called on cloud');
  }),
  hasApiKey: hasApiKeySpy,
  getAiBackendKind: vi.fn(async () => 'cloud-proxy'),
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
  createLogRouter: vi.fn(async () => ({ close: vi.fn(async () => {}) })),
}));

import { utilityProcess } from 'electron';
import { createBotSupervisor } from './botSupervisor';

const A = 'char-aaaa';

function makeSupervisor(personaAllowed?: (id: string) => Promise<boolean>): ReturnType<typeof createBotSupervisor> {
  return createBotSupervisor({
    getLanPort: () => 25565,
    sendStatus: sendStatusSpy,
    sendLog: vi.fn(),
    getSkinServerBaseUrl: () => null,
    cloudOverLimit: vi.fn(async () => false),
    emitHardStop: vi.fn(),
    ...(personaAllowed ? { personaAllowed } : {}),
  });
}

function mkChar(id: string, username: string): unknown {
  return { id, name: username, username, persona: { source: 's', expanded: 'e' }, metadata: {} };
}

beforeEach(() => {
  getCharacterSpy.mockReset();
  getCharacterSpy.mockResolvedValue(mkChar(A, 'Bot'));
  hasApiKeySpy.mockReset();
  loadConfigSpy.mockReset();
  loadConfigSpy.mockResolvedValue({});
  sendStatusSpy.mockClear();
  vi.mocked(utilityProcess.fork).mockClear();
});

describe('cloud persona gate (T643a)', () => {
  it('a flagged persona is refused before fork, row back to idle, no error status', async () => {
    const personaAllowed = vi.fn(async () => false);
    const sup = makeSupervisor(personaAllowed);
    await expect(sup.summon(A)).rejects.toThrow('CLOUD_PERSONA_FLAGGED');
    expect(personaAllowed).toHaveBeenCalledWith(A);
    expect(utilityProcess.fork).not.toHaveBeenCalled();
    expect(sendStatusSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: 'idle', characterId: A }));
    const errors = sendStatusSpy.mock.calls.map(([s]) => s as { kind: string }).filter((s) => s.kind === 'error');
    expect(errors).toEqual([]);
  });

  it('the refusal releases the username (a retry after a clean edit is not a name conflict)', async () => {
    let allowed = false;
    const sup = makeSupervisor(async () => allowed);
    await expect(sup.summon(A)).rejects.toThrow('CLOUD_PERSONA_FLAGGED');
    allowed = true;
    await expect(sup.summon(A)).rejects.toThrow('PREFERRED_NAME_MISSING');
  });

  it('a clean persona passes the gate', async () => {
    const sup = makeSupervisor(async () => true);
    await expect(sup.summon(A)).rejects.toThrow('PREFERRED_NAME_MISSING');
  });

  it('no gate wired: unchanged behaviour', async () => {
    const sup = makeSupervisor();
    await expect(sup.summon(A)).rejects.toThrow('PREFERRED_NAME_MISSING');
  });
});
