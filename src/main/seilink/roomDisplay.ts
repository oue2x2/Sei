/**
 * WorldLink room display, main side (261206, T631, GitHub issue #61).
 *
 * Which monitor her room lives on. The rules are pure in
 * shared/seilinkDisplay.ts; this file reads Electron's screen, keeps the
 * choice and sends the analytics.
 *
 *  - The choice is device-global, like the login item: `<userData>/
 *    worldlink-display.json` (`{choice: RoomDisplayPref}`), since monitors
 *    belong to the computer, not the account. Default "Primary display".
 *  - `roomDisplayChoices()` feeds the picker the renderer shows before a
 *    launch from the app (only with more than one display). Login launches
 *    and restores never ask: they use the remembered display.
 *  - `roomDisplayForSpawn()` names the display for the host process
 *    (`--seilink-display=<id>`). A remembered display that is not connected
 *    opens the room on the primary and keeps the choice
 *    (`seilink_display_fallback`). Reconnecting it does not move a running
 *    room; the next launch (or host restart) places it again.
 *  - `roomDisplayBounds()` is where the desktop stage (desktopStage.ts) puts
 *    the window, so the editor and the intro line up with the wallpaper.
 *  - Dev (unpackaged only): `SEI_FAKE_DISPLAYS=2|3|<json>` fakes the display
 *    list for the picker; the host still uses the real screen (a fake id falls
 *    back to the primary).
 */
import { app, screen, type Display } from 'electron';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  DEV_FAKE_DISPLAYS,
  PRIMARY_PREF,
  displayChoices,
  parseRoomDisplayPref,
  prefForKey,
  resolveRoomDisplay,
  type DisplayRect,
  type DisplaySnapshot,
  type RoomDisplayChoices,
  type RoomDisplayPref,
} from '../../shared/seilinkDisplay';
import { loadAnalytics } from '../lazyAnalytics';

export const ROOM_DISPLAY_FILE = 'worldlink-display.json';

let cached: RoomDisplayPref | null = null;

function filePath(): string {
  return path.join(app.getPath('userData'), ROOM_DISPLAY_FILE);
}

function capture(event: string, props: Record<string, unknown>): void {
  void loadAnalytics()
    .then((a) => a.capture(event, props))
    .catch(() => {
      /* analytics is optional */
    });
}

export function readRoomDisplayPref(): RoomDisplayPref {
  if (cached) return cached;
  try {
    const raw = JSON.parse(readFileSync(filePath(), 'utf8')) as { choice?: unknown };
    cached = parseRoomDisplayPref(raw?.choice);
  } catch {
    cached = PRIMARY_PREF;
  }
  return cached;
}

function writeRoomDisplayPref(pref: RoomDisplayPref): void {
  cached = pref;
  try {
    const p = filePath();
    mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp`;
    writeFileSync(tmp, JSON.stringify({ choice: pref }));
    renameSync(tmp, p);
  } catch (err) {
    console.warn(`[seilink] could not save the room display: ${(err as Error).message}`);
  }
}

/** Tests: forget the cached choice. */
export function resetRoomDisplayCache(): void {
  cached = null;
}

function snapshot(d: Display, primaryId: number): DisplaySnapshot {
  return { id: d.id, label: typeof d.label === 'string' ? d.label : '', bounds: d.bounds, scaleFactor: d.scaleFactor, primary: d.id === primaryId };
}

/** Dev only: a fake display list (`SEI_FAKE_DISPLAYS`). */
export function fakeDisplays(spec: string | undefined): DisplaySnapshot[] | null {
  if (!spec) return null;
  if (spec === '2' || spec === '3') return DEV_FAKE_DISPLAYS[spec];
  try {
    const list = JSON.parse(spec) as DisplaySnapshot[];
    return Array.isArray(list) && list.length ? list : null;
  } catch {
    return null;
  }
}

/** Every connected display (the dev fake list when set on an unpackaged run). */
export function currentDisplays(): DisplaySnapshot[] {
  const fake = !app.isPackaged ? fakeDisplays(process.env.SEI_FAKE_DISPLAYS) : null;
  if (fake) return fake;
  try {
    const primaryId = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().map((d) => snapshot(d, primaryId));
  } catch {
    return [];
  }
}

/** The picker's rows and preselection (IPC seilink:display-choices). */
export function roomDisplayChoices(): RoomDisplayChoices {
  return displayChoices(readRoomDisplayPref(), currentDisplays());
}

/**
 * Remember a picked key (IPC seilink:display-choose). `null` = the picker was dismissed (the
 * launch does not go ahead). Returns false for a key that is not a connected display.
 */
export function chooseRoomDisplay(key: string | null): boolean {
  const displays = currentDisplays();
  const before = displayChoices(readRoomDisplayPref(), displays);
  if (key === null) {
    capture('seilink_display_picker_dismissed', { displays: displays.length });
    return true;
  }
  const pref = prefForKey(key, displays);
  if (!pref) return false;
  writeRoomDisplayPref(pref);
  capture('seilink_display_chosen', {
    displays: displays.length,
    is_primary: pref.kind === 'primary',
    // The preselected row was kept (the remembered display, or the primary by default).
    kept_selection: key === before.selected,
    remembered: before.remembered,
  });
  return true;
}

/** The picker came up (IPC, from the renderer as it shows it). */
export function notePickerShown(): void {
  const displays = currentDisplays();
  const c = displayChoices(readRoomDisplayPref(), displays);
  capture('seilink_display_picker_shown', { displays: displays.length, remembered: c.remembered, preselected_primary: c.selected === 'primary' });
}

/**
 * The display id for the host (`--seilink-display`), or null for the primary. A remembered
 * display that is not connected opens the room on the primary (null) and the choice is kept for
 * the next launch.
 */
export function roomDisplayForSpawn(opts: { restored: boolean; /** Send seilink_display_fallback (once per session). */ report: boolean }): {
  display: number | null;
  fallback: boolean;
} {
  const pref = readRoomDisplayPref();
  if (pref.kind !== 'display') return { display: null, fallback: false };
  const displays = currentDisplays();
  const r = resolveRoomDisplay(pref, displays);
  if (r?.fallback) {
    if (opts.report) capture('seilink_display_fallback', { reason: r.fallback, displays: displays.length, restored: opts.restored });
    return { display: null, fallback: true };
  }
  if (!r || r.display.primary) return { display: null, fallback: false };
  return { display: r.display.id, fallback: false };
}

/** Where her room is (DIP bounds and work area): the desktop stage covers this display. */
export function roomDisplayBounds(): { bounds: DisplayRect; workArea: DisplayRect } {
  const primary = screen.getPrimaryDisplay();
  const pref = readRoomDisplayPref();
  if (pref.kind !== 'display') return { bounds: primary.bounds, workArea: primary.workArea };
  try {
    const all = screen.getAllDisplays();
    const primaryId = primary.id;
    const r = resolveRoomDisplay(pref, all.map((d) => snapshot(d, primaryId)));
    const d = r ? all.find((x) => x.id === r.display.id) : undefined;
    if (d) return { bounds: d.bounds, workArea: d.workArea };
  } catch {
    /* the primary */
  }
  return { bounds: primary.bounds, workArea: primary.workArea };
}
