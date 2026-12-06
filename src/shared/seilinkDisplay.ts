/**
 * WorldLink room display (261206, T631, GitHub issue #61): which monitor her
 * room lives on. Pure; main (seilink/roomDisplay.ts) feeds it Electron's
 * screen list, the renderer shows the choices before a launch from the app
 * (components/seilink/DisplayPicker.tsx).
 *
 *  - The default is "Primary display": whatever the OS calls primary, so a
 *    user who changes their primary monitor takes the room with it.
 *  - A picked monitor is remembered by its Electron display id plus its OS
 *    label, size and place (`RoomDisplayPref`). The id comes first; when it is
 *    gone (or now belongs to a monitor with another name) the label finds it
 *    again, then the size and place break a tie between twins.
 *  - A remembered monitor that is not connected falls back to the primary
 *    without forgetting the choice (`resolveRoomDisplay`, `fallback`).
 *  - The picker only shows for a launch from inside the app with more than
 *    one display (`displayPickerNeeded`); a login launch or a restore never
 *    asks.
 */

export interface DisplayRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the logic needs of an Electron Display (bounds and work area in DIP). */
export interface DisplaySnapshot {
  id: number;
  /** The OS's name for the monitor ('' when it has none). */
  label: string;
  bounds: DisplayRect;
  scaleFactor: number;
  primary: boolean;
}

export type RoomDisplayPref =
  | { kind: 'primary' }
  | {
      kind: 'display';
      id: number;
      label: string;
      /** Physical px (bounds x scale), the size the user knows the monitor by. */
      width: number;
      height: number;
      /** DIP origin when it was picked, a tie breaker between twins. */
      x: number;
      y: number;
    };

export const PRIMARY_PREF: RoomDisplayPref = { kind: 'primary' };

/** The picker's key for "Primary display". Other keys are `display:<id>`. */
export const PRIMARY_DISPLAY_KEY = 'primary';

export function displayKey(id: number): string {
  return `display:${id}`;
}

export type DisplaySide = 'left' | 'right' | 'above' | 'below';

/** One row of the picker. The renderer words it (DisplayPicker `optionLabel`). */
export interface RoomDisplayOption {
  key: string;
  /** "Primary display" (the OS primary, followed when it changes). */
  primary: boolean;
  /** 1-based, left to right then top to bottom over every display. */
  number: number;
  /** The OS label when it is set and no other display shares it, else null ("Display 2"). */
  name: string | null;
  /** Physical px. */
  width: number;
  height: number;
  /** Where it sits next to the primary display; null for the primary. */
  side: DisplaySide | null;
}

export interface RoomDisplayChoices {
  options: RoomDisplayOption[];
  /** The option to preselect: the remembered display when it is connected, else the primary. */
  selected: string;
  /** A display other than the primary is remembered (connected or not). */
  remembered: boolean;
}

/** Physical size of a display. */
export function physicalSize(d: DisplaySnapshot): { width: number; height: number } {
  const s = Number.isFinite(d.scaleFactor) && d.scaleFactor > 0 ? d.scaleFactor : 1;
  return { width: Math.round(d.bounds.width * s), height: Math.round(d.bounds.height * s) };
}

export function primaryOf(displays: readonly DisplaySnapshot[]): DisplaySnapshot | null {
  return displays.find((d) => d.primary) ?? displays[0] ?? null;
}

/** Left to right, then top to bottom (DIP origins; displays left of or above the primary are negative). */
export function orderDisplays(displays: readonly DisplaySnapshot[]): DisplaySnapshot[] {
  return [...displays].sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y || a.id - b.id);
}

/** Where `d` sits next to the primary: an edge it is past first, else the larger offset of the centres. */
export function sideOf(d: DisplaySnapshot, primary: DisplaySnapshot): DisplaySide | null {
  if (d.id === primary.id) return null;
  const a = d.bounds;
  const p = primary.bounds;
  if (a.x + a.width <= p.x) return 'left';
  if (a.x >= p.x + p.width) return 'right';
  if (a.y + a.height <= p.y) return 'above';
  if (a.y >= p.y + p.height) return 'below';
  const dx = a.x + a.width / 2 - (p.x + p.width / 2);
  const dy = a.y + a.height / 2 - (p.y + p.height / 2);
  if (dx === 0 && dy === 0) return null;
  return Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? 'left' : 'right') : dy < 0 ? 'above' : 'below';
}

/** The connected display a remembered choice means, or null (primary, or not connected). */
export function matchDisplayPref(pref: RoomDisplayPref, displays: readonly DisplaySnapshot[]): DisplaySnapshot | null {
  if (pref.kind !== 'display') return null;
  const byId = displays.find((d) => d.id === pref.id);
  // The same id with another monitor's name: Windows reuses ids per port, so trust the name.
  if (byId && (!pref.label || !byId.label || byId.label === pref.label)) return byId;
  if (!pref.label) return null;
  const named = displays.filter((d) => d.label === pref.label);
  if (named.length <= 1) return named[0] ?? null;
  // Twins (two of the same model): the one of the same size closest to where it was.
  const dist = (d: DisplaySnapshot): number => {
    const s = physicalSize(d);
    const sizeOff = s.width === pref.width && s.height === pref.height ? 0 : 1e9;
    return sizeOff + Math.hypot(d.bounds.x - pref.x, d.bounds.y - pref.y);
  };
  return [...named].sort((a, b) => dist(a) - dist(b))[0] ?? null;
}

export interface ResolvedRoomDisplay {
  display: DisplaySnapshot;
  /** The remembered display is not connected: the room opens on the primary this time. */
  fallback: 'display_missing' | null;
}

/** Where the room goes now. Null only for an empty display list. */
export function resolveRoomDisplay(pref: RoomDisplayPref, displays: readonly DisplaySnapshot[]): ResolvedRoomDisplay | null {
  const primary = primaryOf(displays);
  if (!primary) return null;
  if (pref.kind !== 'display') return { display: primary, fallback: null };
  const hit = matchDisplayPref(pref, displays);
  return hit ? { display: hit, fallback: null } : { display: primary, fallback: 'display_missing' };
}

/** The picker's rows: "Primary display" first, then every other display left to right. */
export function displayChoices(pref: RoomDisplayPref, displays: readonly DisplaySnapshot[]): RoomDisplayChoices {
  const primary = primaryOf(displays);
  if (!primary) return { options: [], selected: PRIMARY_DISPLAY_KEY, remembered: pref.kind === 'display' };
  const ordered = orderDisplays(displays);
  const labelCount = new Map<string, number>();
  for (const d of displays) if (d.label) labelCount.set(d.label, (labelCount.get(d.label) ?? 0) + 1);
  const option = (d: DisplaySnapshot, isPrimary: boolean): RoomDisplayOption => ({
    key: isPrimary ? PRIMARY_DISPLAY_KEY : displayKey(d.id),
    primary: isPrimary,
    number: ordered.indexOf(d) + 1,
    name: d.label && labelCount.get(d.label) === 1 ? d.label : null,
    ...physicalSize(d),
    side: isPrimary ? null : sideOf(d, primary),
  });
  const options = [option(primary, true), ...ordered.filter((d) => d !== primary).map((d) => option(d, false))];
  const hit = matchDisplayPref(pref, displays);
  return {
    options,
    selected: hit && hit !== primary ? displayKey(hit.id) : PRIMARY_DISPLAY_KEY,
    remembered: pref.kind === 'display',
  };
}

/** What to remember for a picked key; null for a key that is not a connected display. */
export function prefForKey(key: string, displays: readonly DisplaySnapshot[]): RoomDisplayPref | null {
  if (key === PRIMARY_DISPLAY_KEY) return PRIMARY_PREF;
  const m = /^display:(-?\d+)$/.exec(key);
  if (!m) return null;
  const d = displays.find((x) => x.id === Number(m[1]));
  if (!d) return null;
  // Picking the display that is primary right now means "Primary display".
  if (d === primaryOf(displays)) return PRIMARY_PREF;
  return { kind: 'display', id: d.id, label: d.label, ...physicalSize(d), x: d.bounds.x, y: d.bounds.y };
}

/** The picker shows only for a launch from the app, with more than one display connected. */
export function displayPickerNeeded(o: { displayCount: number; interactive: boolean }): boolean {
  return o.interactive && o.displayCount > 1;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** A stored pref, checked; anything odd is the primary. */
export function parseRoomDisplayPref(raw: unknown): RoomDisplayPref {
  if (!raw || typeof raw !== 'object') return PRIMARY_PREF;
  const o = raw as Record<string, unknown>;
  if (o.kind !== 'display') return PRIMARY_PREF;
  const id = num(o.id);
  if (id === null || !Number.isInteger(id)) return PRIMARY_PREF;
  return {
    kind: 'display',
    id,
    label: typeof o.label === 'string' ? o.label.slice(0, 200) : '',
    width: Math.max(0, Math.round(num(o.width) ?? 0)),
    height: Math.max(0, Math.round(num(o.height) ?? 0)),
    x: Math.round(num(o.x) ?? 0),
    y: Math.round(num(o.y) ?? 0),
  };
}

/**
 * Dev only: fake display lists for the picker (main's `SEI_FAKE_DISPLAYS=2|3` on an unpackaged
 * run, and the `?dashshot=screen&modal=display&displays=2|3` screenshot). A 150% primary, a
 * 100% display LEFT of it (negative x), and in the 3-display set a nameless 200% one on the right.
 */
export const DEV_FAKE_DISPLAYS: Record<'2' | '3', DisplaySnapshot[]> = {
  '2': [
    { id: 101, label: 'DELL U2720Q', bounds: { x: 0, y: 0, width: 2560, height: 1440 }, scaleFactor: 1.5, primary: true },
    { id: 102, label: 'LG ULTRAGEAR', bounds: { x: -1920, y: 120, width: 1920, height: 1080 }, scaleFactor: 1, primary: false },
  ],
  '3': [
    { id: 101, label: 'DELL U2720Q', bounds: { x: 0, y: 0, width: 2560, height: 1440 }, scaleFactor: 1.5, primary: true },
    { id: 102, label: 'LG ULTRAGEAR', bounds: { x: -1920, y: 120, width: 1920, height: 1080 }, scaleFactor: 1, primary: false },
    { id: 103, label: '', bounds: { x: 2560, y: 0, width: 1280, height: 800 }, scaleFactor: 2, primary: false },
  ],
};
