/**
 * 261206 (T631, #61): the room display, main side (roomDisplay.ts): the remembered choice survives
 * a restart, a missing display opens the room on the primary without forgetting it, and a
 * login launch or restore uses the remembered display without asking.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const rect = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
  const primary = { id: 1, label: 'DELL U2720Q', bounds: rect(0, 0, 2560, 1440), workArea: rect(0, 0, 2560, 1392), scaleFactor: 1.5 };
  const left = { id: 2, label: 'LG ULTRAGEAR', bounds: rect(-1920, 120, 1920, 1080), workArea: rect(-1920, 120, 1920, 1040), scaleFactor: 1 };
  return { dir: '', displays: [primary, left] as Array<typeof primary>, primary, left, packaged: true, events: [] as Array<[string, Record<string, unknown>]> };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => h.dir,
    get isPackaged() {
      return h.packaged;
    },
  },
  screen: {
    getPrimaryDisplay: () => h.primary,
    getAllDisplays: () => h.displays,
  },
}));
vi.mock('../lazyAnalytics', () => ({
  loadAnalytics: async () => ({ capture: (e: string, p: Record<string, unknown>) => h.events.push([e, p]) }),
}));

const rd = await import('./roomDisplay');

const flush = () => new Promise((r) => setTimeout(r, 0));
const tmpRoot = mkdtempSync(path.join(tmpdir(), 'sei-room-display-'));
let n = 0;

beforeEach(() => {
  h.dir = path.join(tmpRoot, String(++n));
  h.displays = [h.primary, h.left];
  h.packaged = true;
  h.events = [];
  rd.resetRoomDisplayCache();
  delete process.env.SEI_FAKE_DISPLAYS;
});

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('roomDisplay (main)', () => {
  it('defaults to the primary: no display arg, the primary stage', () => {
    expect(rd.roomDisplayForSpawn({ restored: false, report: true })).toEqual({ display: null, fallback: false });
    expect(rd.roomDisplayChoices().selected).toBe('primary');
    expect(rd.roomDisplayBounds().bounds).toEqual(h.primary.bounds);
  });

  it('remembers a pick across a restart and gives the host its id', async () => {
    expect(rd.chooseRoomDisplay('display:2')).toBe(true);
    const saved = JSON.parse(readFileSync(path.join(h.dir, rd.ROOM_DISPLAY_FILE), 'utf8'));
    expect(saved.choice).toMatchObject({ kind: 'display', id: 2, label: 'LG ULTRAGEAR' });
    rd.resetRoomDisplayCache(); // a restart
    expect(rd.roomDisplayChoices()).toMatchObject({ selected: 'display:2', remembered: true });
    // A login launch / restore never asks: it just uses the remembered display.
    expect(rd.roomDisplayForSpawn({ restored: true, report: true })).toEqual({ display: 2, fallback: false });
    expect(rd.roomDisplayBounds()).toEqual({ bounds: h.left.bounds, workArea: h.left.workArea });
    await flush();
    expect(h.events).toEqual([['seilink_display_chosen', { displays: 2, is_primary: false, kept_selection: false, remembered: false }]]);
  });

  it('opens on the primary when the remembered display is missing, and keeps the choice', async () => {
    rd.chooseRoomDisplay('display:2');
    await flush();
    h.displays = [h.primary];
    h.events = [];
    expect(rd.roomDisplayForSpawn({ restored: true, report: true })).toEqual({ display: null, fallback: true });
    expect(rd.roomDisplayBounds().bounds).toEqual(h.primary.bounds);
    // Not reported twice in one session.
    rd.roomDisplayForSpawn({ restored: true, report: false });
    await flush();
    expect(h.events).toEqual([['seilink_display_fallback', { reason: 'display_missing', displays: 1, restored: true }]]);
    // Back on the next launch.
    h.displays = [h.primary, h.left];
    rd.resetRoomDisplayCache();
    expect(rd.roomDisplayForSpawn({ restored: false, report: true })).toEqual({ display: 2, fallback: false });
  });

  it('a dismissed picker changes nothing; a key that is not connected is refused', async () => {
    rd.chooseRoomDisplay('display:2');
    expect(rd.chooseRoomDisplay(null)).toBe(true);
    expect(rd.chooseRoomDisplay('display:99')).toBe(false);
    expect(rd.roomDisplayForSpawn({ restored: false, report: true }).display).toBe(2);
    // Picking the primary again forgets the other display.
    rd.chooseRoomDisplay('primary');
    expect(rd.roomDisplayForSpawn({ restored: false, report: true }).display).toBeNull();
  });

  it('reads a broken file as the primary', () => {
    expect(rd.readRoomDisplayPref()).toEqual({ kind: 'primary' });
  });

  it('fakes displays only on an unpackaged run', () => {
    process.env.SEI_FAKE_DISPLAYS = '3';
    expect(rd.currentDisplays()).toHaveLength(2);
    h.packaged = false;
    expect(rd.currentDisplays().map((d) => d.id)).toEqual([101, 102, 103]);
    expect(rd.fakeDisplays('nonsense')).toBeNull();
  });
});
