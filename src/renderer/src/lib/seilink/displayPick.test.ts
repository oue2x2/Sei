/**
 * 261206 (T631, #61): the room display picker's flow (displayPick.ts). It asks only with more than
 * one display, before the start goes on; Cancel stops the start; the pick goes to main.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEV_FAKE_DISPLAYS, PRIMARY_PREF, displayChoices, type RoomDisplayChoices } from '@shared/seilinkDisplay';

const h = vi.hoisted(() => ({ sei: {} as Record<string, unknown> }));
vi.mock('../ipcClient', () => ({ sei: h.sei }));

const { askRoomDisplay, answerDisplayPick, useDisplayPickStore } = await import('./displayPick');

const two = displayChoices(PRIMARY_PREF, DEV_FAKE_DISPLAYS['2']);
const one = displayChoices(PRIMARY_PREF, DEV_FAKE_DISPLAYS['2'].filter((d) => d.primary));

function bridge(choices: RoomDisplayChoices | Error) {
  const api = {
    seilinkDisplayChoices: vi.fn(async () => {
      if (choices instanceof Error) throw choices;
      return choices;
    }),
    seilinkDisplayChoose: vi.fn(async () => true),
    seilinkDisplayPickerShown: vi.fn(),
  };
  for (const k of Object.keys(h.sei)) delete h.sei[k];
  Object.assign(h.sei, api);
  return api;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  useDisplayPickStore.setState({ request: null });
});

describe('askRoomDisplay', () => {
  it('goes straight on with one display: no picker, nothing remembered', async () => {
    const api = bridge(one);
    await expect(askRoomDisplay('sui')).resolves.toBe('go');
    expect(useDisplayPickStore.getState().request).toBeNull();
    expect(api.seilinkDisplayPickerShown).not.toHaveBeenCalled();
    expect(api.seilinkDisplayChoose).not.toHaveBeenCalled();
  });

  it('goes on when the bridge is missing or the read fails', async () => {
    for (const k of Object.keys(h.sei)) delete h.sei[k];
    await expect(askRoomDisplay('sui')).resolves.toBe('go');
    bridge(new Error('ipc'));
    await expect(askRoomDisplay('sui')).resolves.toBe('go');
    expect(useDisplayPickStore.getState().request).toBeNull();
  });

  it('with two displays waits for the pick, then tells main and goes on', async () => {
    const api = bridge(two);
    const p = askRoomDisplay('sui');
    await tick();
    const req = useDisplayPickStore.getState().request;
    expect(req).toMatchObject({ characterId: 'sui', choices: two });
    expect(api.seilinkDisplayPickerShown).toHaveBeenCalledTimes(1);
    answerDisplayPick(req!.seq, 'display:102');
    await expect(p).resolves.toBe('go');
    expect(api.seilinkDisplayChoose).toHaveBeenCalledWith('display:102');
    expect(useDisplayPickStore.getState().request).toBeNull();
  });

  it('Cancel stops the start and keeps the remembered display (null to main)', async () => {
    const api = bridge(two);
    const p = askRoomDisplay('sui');
    await tick();
    answerDisplayPick(useDisplayPickStore.getState().request!.seq, null);
    await expect(p).resolves.toBe('cancel');
    expect(api.seilinkDisplayChoose).toHaveBeenCalledWith(null);
  });

  it('a second start dismisses the first picker; a stale answer is ignored', async () => {
    bridge(two);
    const first = askRoomDisplay('sui');
    await tick();
    const firstSeq = useDisplayPickStore.getState().request!.seq;
    const second = askRoomDisplay('lyra');
    await expect(first).resolves.toBe('cancel');
    await tick();
    const req = useDisplayPickStore.getState().request!;
    expect(req.characterId).toBe('lyra');
    answerDisplayPick(firstSeq, 'display:102');
    expect(useDisplayPickStore.getState().request).not.toBeNull();
    answerDisplayPick(req.seq, 'primary');
    await expect(second).resolves.toBe('go');
  });
});
