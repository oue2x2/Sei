import { describe, expect, it } from 'vitest';
import {
  DEV_FAKE_DISPLAYS,
  PRIMARY_DISPLAY_KEY,
  PRIMARY_PREF,
  displayChoices,
  displayKey,
  displayPickerNeeded,
  matchDisplayPref,
  orderDisplays,
  parseRoomDisplayPref,
  prefForKey,
  resolveRoomDisplay,
  sideOf,
  type DisplaySnapshot,
  type RoomDisplayPref,
} from './seilinkDisplay';

const d = (id: number, x: number, y: number, w: number, h: number, scale: number, label = '', primary = false): DisplaySnapshot => ({
  id,
  label,
  bounds: { x, y, width: w, height: h },
  scaleFactor: scale,
  primary,
});

// A 4K primary at 150%, a 1080p monitor LEFT of it at 100% (negative x), a laptop panel ABOVE at 200%.
const primary = d(1, 0, 0, 2560, 1440, 1.5, 'DELL U2720Q', true);
const left = d(2, -1920, 200, 1920, 1080, 1, 'LG ULTRAGEAR');
const above = d(3, 400, -900, 1440, 900, 2, '');
const three = [primary, left, above];

const prefOf = (x: DisplaySnapshot): RoomDisplayPref => prefForKey(displayKey(x.id), three)!;

describe('picker shows only for an in-app launch with more than one display', () => {
  it('skips a single display and every non-interactive launch', () => {
    expect(displayPickerNeeded({ displayCount: 1, interactive: true })).toBe(false);
    expect(displayPickerNeeded({ displayCount: 0, interactive: true })).toBe(false);
    expect(displayPickerNeeded({ displayCount: 2, interactive: true })).toBe(true);
    // A login launch / restore is not interactive.
    expect(displayPickerNeeded({ displayCount: 3, interactive: false })).toBe(false);
  });
});

describe('displayChoices', () => {
  it('lists Primary display first, then the others left to right, with sizes in physical px and sides', () => {
    const c = displayChoices(PRIMARY_PREF, three);
    expect(c.selected).toBe(PRIMARY_DISPLAY_KEY);
    expect(c.remembered).toBe(false);
    expect(c.options.map((o) => o.key)).toEqual([PRIMARY_DISPLAY_KEY, 'display:2', 'display:3']);
    expect(c.options[0]).toMatchObject({ primary: true, width: 3840, height: 2160, side: null, name: 'DELL U2720Q', number: 2 });
    expect(c.options[1]).toMatchObject({ primary: false, width: 1920, height: 1080, side: 'left', name: 'LG ULTRAGEAR', number: 1 });
    expect(c.options[2]).toMatchObject({ width: 2880, height: 1800, side: 'above', name: null, number: 3 });
  });

  it('preselects the remembered display, and the primary when it is not connected', () => {
    expect(displayChoices(prefOf(left), three)).toMatchObject({ selected: 'display:2', remembered: true });
    expect(displayChoices(prefOf(left), [primary, above])).toMatchObject({ selected: PRIMARY_DISPLAY_KEY, remembered: true });
  });

  it('gives twins (same OS name) no name, so they read as Display n', () => {
    const twinA = d(5, 2560, 0, 1920, 1080, 1, 'HP 24');
    const twinB = d(6, 4480, 0, 1920, 1080, 1, 'HP 24');
    const c = displayChoices(PRIMARY_PREF, [primary, twinA, twinB]);
    expect(c.options.slice(1).map((o) => [o.name, o.number, o.side])).toEqual([
      [null, 2, 'right'],
      [null, 3, 'right'],
    ]);
  });

  it('is empty for no displays', () => {
    expect(displayChoices(PRIMARY_PREF, []).options).toEqual([]);
  });
});

describe('remembering and matching', () => {
  it('stores the id, OS name, physical size and DIP origin; the current primary means Primary display', () => {
    expect(prefOf(left)).toEqual({ kind: 'display', id: 2, label: 'LG ULTRAGEAR', width: 1920, height: 1080, x: -1920, y: 200 });
    expect(prefForKey(displayKey(primary.id), three)).toEqual(PRIMARY_PREF);
    expect(prefForKey(PRIMARY_DISPLAY_KEY, three)).toEqual(PRIMARY_PREF);
    expect(prefForKey('display:99', three)).toBeNull();
    expect(prefForKey('nonsense', three)).toBeNull();
  });

  it('finds it by id, by name when the id changed, and not when the id now belongs to another monitor', () => {
    const pref = prefOf(left);
    expect(matchDisplayPref(pref, three)?.id).toBe(2);
    const renumbered = { ...left, id: 77 };
    expect(matchDisplayPref(pref, [primary, renumbered])?.id).toBe(77);
    const otherOnSameId = d(2, -1920, 0, 1280, 1024, 1, 'Some Other Monitor');
    expect(matchDisplayPref(pref, [primary, otherOnSameId])).toBeNull();
  });

  it('breaks a tie between twins by size, then by where it was', () => {
    const pref: RoomDisplayPref = { kind: 'display', id: 9, label: 'HP 24', width: 1920, height: 1080, x: 4480, y: 0 };
    const a = d(20, 2560, 0, 1920, 1080, 1, 'HP 24');
    const b = d(21, 4480, 0, 1920, 1080, 1, 'HP 24');
    expect(matchDisplayPref(pref, [primary, a, b])?.id).toBe(21);
  });
});

describe('resolveRoomDisplay (fallback)', () => {
  it('uses the primary by default', () => {
    expect(resolveRoomDisplay(PRIMARY_PREF, three)).toEqual({ display: primary, fallback: null });
  });

  it('uses the remembered display, negative coordinates included', () => {
    expect(resolveRoomDisplay(prefOf(left), three)).toEqual({ display: left, fallback: null });
    expect(resolveRoomDisplay(prefOf(above), three)).toEqual({ display: above, fallback: null });
  });

  it('falls back to the primary when it is disconnected, without changing the choice', () => {
    const pref = prefOf(left);
    expect(resolveRoomDisplay(pref, [primary, above])).toEqual({ display: primary, fallback: 'display_missing' });
    // Back again: the same pref finds it.
    expect(resolveRoomDisplay(pref, three)?.display.id).toBe(2);
  });

  it('takes the first display when none is marked primary, null for none', () => {
    expect(resolveRoomDisplay(PRIMARY_PREF, [left, above])?.display.id).toBe(2);
    expect(resolveRoomDisplay(PRIMARY_PREF, [])).toBeNull();
  });
});

describe('sideOf and ordering', () => {
  it('reads left, right, above and below, overlaps by the larger offset', () => {
    expect(sideOf(left, primary)).toBe('left');
    expect(sideOf(above, primary)).toBe('above');
    expect(sideOf(d(4, 2560, 0, 1920, 1080, 1), primary)).toBe('right');
    expect(sideOf(d(4, 0, 1440, 1920, 1080, 1), primary)).toBe('below');
    expect(sideOf(d(4, 2000, 100, 1920, 1080, 1), primary)).toBe('right');
    expect(sideOf(primary, primary)).toBeNull();
  });

  it('orders left to right then top to bottom', () => {
    expect(orderDisplays(three).map((x) => x.id)).toEqual([2, 1, 3]);
  });
});

describe('parseRoomDisplayPref', () => {
  it('keeps a good pref and turns anything odd into the primary', () => {
    const good = prefOf(left);
    expect(parseRoomDisplayPref(JSON.parse(JSON.stringify(good)))).toEqual(good);
    expect(parseRoomDisplayPref(null)).toEqual(PRIMARY_PREF);
    expect(parseRoomDisplayPref({ kind: 'primary' })).toEqual(PRIMARY_PREF);
    expect(parseRoomDisplayPref({ kind: 'display', id: 'x' })).toEqual(PRIMARY_PREF);
    expect(parseRoomDisplayPref({ kind: 'display', id: 1.5 })).toEqual(PRIMARY_PREF);
    expect(parseRoomDisplayPref({ kind: 'display', id: 7 })).toEqual({ kind: 'display', id: 7, label: '', width: 0, height: 0, x: 0, y: 0 });
  });
});

describe('dev fake displays', () => {
  it('have one primary each and a display left of it', () => {
    for (const list of Object.values(DEV_FAKE_DISPLAYS)) {
      expect(list.filter((x) => x.primary)).toHaveLength(1);
      expect(list.some((x) => x.bounds.x < 0)).toBe(true);
    }
  });
});
