/**
 * The room display's geometry for the host (261206, T631, GitHub issue #61).
 * Pure, so the mixed-DPI and negative-origin cases are tested without a
 * second monitor.
 *
 * Three spaces meet here:
 *  - DIP: Electron's screen coordinates (display bounds, the cursor). Windows
 *    lays the DIP rects out so they touch; a monitor's DIP origin is NOT its
 *    physical origin divided by its scale once scales differ.
 *  - physical: Windows raw input, the hit rect, attach(). The room display's
 *    physical rect comes from `screen.dipToScreenRect` (Windows); bounds x
 *    scale is only right for a display at the origin (the primary).
 *  - page CSS px: what the room page measures (her box, the dock). On
 *    Windows the page's device pixel ratio is read from the page itself
 *    (`dpr`): the room is a child of the desktop window, which spans every
 *    monitor, so Chromium may scale it by another monitor's factor. macOS
 *    CSS px are points, the same as DIP.
 *
 * Until 261206 all of it assumed the primary display at (0,0), where every
 * one of these conversions reduces to the old `x * scale` and `x / scale`.
 */

export interface GeomRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RoomGeometry {
  /** DIP. */
  bounds: GeomRect;
  workArea: GeomRect;
  /** The display's scale factor (DIP to physical). */
  scale: number;
  /** Physical px of the display (Windows); bounds x scale elsewhere. */
  physical: { x: number; y: number; w: number; h: number };
  /** Physical px per page CSS px (Windows: the page's devicePixelRatio). */
  dpr: number;
}

const pos = (v: number, dflt = 1): number => (Number.isFinite(v) && v > 0 ? v : dflt);

/**
 * Build it. `physical` is dipToScreenRect's answer on Windows (null elsewhere or when it threw),
 * `dpr` the page's devicePixelRatio when known.
 */
export function roomGeometry(d: { bounds: GeomRect; workArea: GeomRect; scaleFactor: number }, physical: GeomRect | null, dpr: number | null): RoomGeometry {
  const scale = pos(d.scaleFactor);
  const b = d.bounds;
  const phys = physical
    ? { x: Math.round(physical.x), y: Math.round(physical.y), w: Math.round(physical.width), h: Math.round(physical.height) }
    : { x: Math.round(b.x * scale), y: Math.round(b.y * scale), w: Math.round(b.width * scale), h: Math.round(b.height * scale) };
  return { bounds: b, workArea: d.workArea, scale, physical: phys, dpr: pos(dpr ?? scale, scale) };
}

/** Page CSS px per DIP on this display (1 when the page scales as the display does). */
export function cssPerDip(g: RoomGeometry, units: 'physical' | 'points'): number {
  return units === 'physical' ? g.scale / g.dpr : 1;
}

/** A native press point (Windows physical screen px, macOS global points) in page CSS px. */
export function nativeToPage(p: { x: number; y: number }, g: RoomGeometry, units: 'physical' | 'points'): { x: number; y: number } {
  if (units === 'points') return { x: p.x - g.bounds.x, y: p.y - g.bounds.y };
  return { x: (p.x - g.physical.x) / g.dpr, y: (p.y - g.physical.y) / g.dpr };
}

/** A DIP screen point (Electron's cursor) in page CSS px. */
export function dipToPage(p: { x: number; y: number }, g: RoomGeometry, units: 'physical' | 'points'): { x: number; y: number } {
  const k = cssPerDip(g, units);
  return { x: (p.x - g.bounds.x) * k, y: (p.y - g.bounds.y) * k };
}

/** A page CSS px box as a Windows physical screen rect (the hit rect). */
export function pageToPhysical(r: { x: number; y: number; w: number; h: number }, g: RoomGeometry): { x: number; y: number; w: number; h: number } {
  return {
    x: Math.round(g.physical.x + r.x * g.dpr),
    y: Math.round(g.physical.y + r.y * g.dpr),
    w: Math.round(r.w * g.dpr),
    h: Math.round(r.h * g.dpr),
  };
}

/** The work area in page CSS px, relative to the room (the dock's corner). */
export function workAreaInPage(g: RoomGeometry, units: 'physical' | 'points'): { x: number; y: number; w: number; h: number } {
  const k = cssPerDip(g, units);
  const wa = g.workArea;
  return { x: (wa.x - g.bounds.x) * k, y: (wa.y - g.bounds.y) * k, w: wa.width * k, h: wa.height * k };
}

/** The page's size in CSS px. */
export function pageSize(g: RoomGeometry, units: 'physical' | 'points'): { w: number; h: number } {
  return units === 'physical' ? { w: g.physical.w / g.dpr, h: g.physical.h / g.dpr } : { w: g.bounds.width, h: g.bounds.height };
}

/** A Windows window rect (physical screen px, validate()'s `rect`) sits where the room should be. */
export function physicalPlaced(rect: { x: number; y: number } | null | undefined, g: RoomGeometry, tol = 1): boolean {
  if (!rect || !Number.isFinite(rect.x) || !Number.isFinite(rect.y)) return true;
  return Math.abs(rect.x - g.physical.x) <= tol && Math.abs(rect.y - g.physical.y) <= tol;
}

/** The target display: the one with `id` when it is connected, else the primary. */
export function pickRoomDisplay<D extends { id: number }>(all: readonly D[], primary: D, id: number | null): { display: D; onTarget: boolean } {
  if (id === null) return { display: primary, onTarget: true };
  const hit = all.find((d) => d.id === id);
  return hit ? { display: hit, onTarget: true } : { display: primary, onTarget: false };
}
