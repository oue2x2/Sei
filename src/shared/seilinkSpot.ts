/**
 * 261207 (T641, product call (261120): "in the room editor I need to be able
 * to move the character and zoom in/out"). Where she is in her room, when the
 * user moved or scaled her there. Pure: the draw plan, the canvas, the picker,
 * the editor and main's sanitizer all read it from here.
 *
 * `RoomState.spots[presetId] = {dx, dy, zoom}`: an offset from the pack's
 * seat (canvas px, her bottom centre) and a size multiplier, per room type,
 * on the companion's own room state (so per companion per room). Absent = on
 * the pack's seat at the pack's size. A room type switch keeps every entry, so
 * going back to a room puts her where she was in it.
 *
 * The chair: within SPOT_SNAP of the seat she snaps onto it (dx = dy = 0) and
 * stays seated: a zoom then scales her seat with her about her bottom centre,
 * composed with the pack's seat fit for her figure kind, so the fit keeps
 * working at any size. Moved off it, the seat goes back to how it is painted
 * and she stands where she was put (a seated figure reads as perched there).
 * Dragging her back near the seat snaps her into it again.
 *
 * Bounds keep her on the desktop: the stage frames the pack's seat at 70% of
 * the screen height (stageViewport), so she may go about a body height left
 * or right and sink a little, never rise: every figure is cut at the bottom
 * (a bust, a seated pose sunk under the floor line) and lifted, that cut
 * edge floats in the room. Her top never rises above SPOT_TOP_MAX heights
 * over the seat's floor line.
 */
import type { RoomAvatarSpot, RoomFigure, RoomPresetId, RoomPresetManifest, RoomSlotId, RoomState } from './seilinkRoom';

export interface RoomSpotEdit {
  /** Offset of her bottom centre from the pack's seat, canvas px. */
  dx: number;
  dy: number;
  /** Size multiplier over the pack's height for her. */
  zoom: number;
}

export const SPOT_HOME: Readonly<RoomSpotEdit> = { dx: 0, dy: 0, zoom: 1 };
export const SPOT_ZOOM_MIN = 0.6;
export const SPOT_ZOOM_MAX = 1.3;
/** The editor's -/+ and one wheel notch. */
export const SPOT_ZOOM_STEP = 0.1;
/** Within this fraction of her height from the seat she snaps onto it. */
export const SPOT_SNAP = 0.06;
/** Sideways, at most this many of her heights (less as she grows, so her side stays on screen). */
export const SPOT_SIDE_MAX = 0.8;
/** Up at most this many heights (none: her cut bottom edge would float); down at most SPOT_DOWN_MAX. */
export const SPOT_UP_MAX = 0;
export const SPOT_DOWN_MAX = 0.15;
/** Her top stays within this many (pack) heights above the seat's floor line (the stage shows about 1.43). */
export const SPOT_TOP_MAX = 1.35;

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const finite = (n: unknown, d: number): number => (typeof n === 'number' && Number.isFinite(n) ? n : d);

/** Snap and clamp an edit to sane bounds for this seat (whole canvas px, zoom to 2 places). */
export function clampSpot(avatar: Pick<RoomAvatarSpot, 'x' | 'y' | 'height'>, canvas: readonly [number, number], e: Partial<RoomSpotEdit>): RoomSpotEdit {
  const h = avatar.height > 0 ? avatar.height : 1;
  let zoom = clamp(finite(e.zoom, 1), SPOT_ZOOM_MIN, SPOT_ZOOM_MAX);
  if (Math.abs(zoom - 1) < 0.02) zoom = 1;
  zoom = Math.round(zoom * 100) / 100;
  let dx = finite(e.dx, 0);
  let dy = finite(e.dy, 0);
  if (Math.abs(dx) < SPOT_SNAP * h && Math.abs(dy) < SPOT_SNAP * h) return { dx: 0, dy: 0, zoom };
  // Sideways: a body height or so, less as she grows, and her bottom centre on the canvas.
  const side = Math.max(0, SPOT_SIDE_MAX - Math.max(0, zoom - 1) * 0.3) * h;
  dx = clamp(dx, Math.max(-side, -avatar.x), Math.min(side, canvas[0] - avatar.x));
  // Up: SPOT_UP_MAX, and her top under SPOT_TOP_MAX heights over the floor line.
  const up = Math.min(SPOT_UP_MAX * h, Math.max(0, SPOT_TOP_MAX * h - zoom * h));
  dy = clamp(dy, -up, SPOT_DOWN_MAX * h);
  // (+ 0: never a -0 in the saved state)
  dx = Math.round(dx) + 0;
  dy = Math.round(dy) + 0;
  // Clamping may have pulled her back next to the seat: snap again.
  if (Math.abs(dx) < SPOT_SNAP * h && Math.abs(dy) < SPOT_SNAP * h) return { dx: 0, dy: 0, zoom };
  return { dx, dy, zoom };
}

/** The snap distance for this seat, canvas px (an arrow key steps her off the seat by this much). */
export function spotSnapPx(avatar: Pick<RoomAvatarSpot, 'height'>): number {
  return Math.ceil(SPOT_SNAP * (avatar.height > 0 ? avatar.height : 1));
}

/** True when the edit is the pack's own seat and size. */
export function isHomeSpot(e: RoomSpotEdit | null | undefined): boolean {
  return !e || (e.dx === 0 && e.dy === 0 && e.zoom === 1);
}

/** Her edit in this room type (the pack's seat when there is none). */
export function spotEditOf(state: Pick<RoomState, 'spots'>, preset: RoomPresetId): RoomSpotEdit {
  const e = state.spots?.[preset];
  return e ? { dx: e.dx, dy: e.dy, zoom: e.zoom } : { ...SPOT_HOME };
}

/** The state with her edit in this room type (home removes the entry; no entries removes the map). */
export function withSpot(state: RoomState, preset: RoomPresetId, e: RoomSpotEdit | null): RoomState {
  const { [preset]: _old, ...rest } = state.spots ?? {};
  const spots: NonNullable<RoomState['spots']> = rest;
  if (e && !isHomeSpot(e)) spots[preset] = { dx: e.dx, dy: e.dy, zoom: e.zoom };
  const { spots: _s, ...out } = state;
  return Object.keys(spots).length ? { ...out, spots } : out;
}

export interface PlacedSpot {
  x: number;
  y: number;
  height: number;
  zoom: number;
  /** On the pack's seat (moved or not only by zoom): her seat follows her size. */
  seated: boolean;
}

/** Where she is drawn in this room (canvas px): the pack's seat with her edit applied. */
export function placedSpot(manifest: Pick<RoomPresetManifest, 'id' | 'avatar'>, state: Pick<RoomState, 'spots'> | null | undefined): PlacedSpot {
  const a = manifest.avatar;
  const e = state ? spotEditOf(state, manifest.id) : SPOT_HOME;
  return { x: a.x + e.dx, y: a.y + e.dy, height: a.height * e.zoom, zoom: e.zoom, seated: e.dx === 0 && e.dy === 0 };
}

/**
 * How her seat is drawn for the listed slots, or null (as painted): the
 * pack's fit for her figure (scale about origin; scale 1 = none) and then her
 * zoom about her bottom centre (`anchor`). On the seat only; a zoomed figure
 * with no fit of its own scales the slots any fit of the pack names (her
 * chair). Off the seat: null.
 */
export interface SeatTransform {
  slots: RoomSlotId[];
  scale: number;
  origin: readonly [number, number];
  zoom: number;
  anchor: readonly [number, number];
}

export function seatTransform(
  manifest: Pick<RoomPresetManifest, 'id' | 'avatar'>,
  figure: RoomFigure | null | undefined,
  state: Pick<RoomState, 'spots'> | null | undefined,
): SeatTransform | null {
  const placed = placedSpot(manifest, state);
  if (!placed.seated) return null;
  const a = manifest.avatar;
  const own = figure ? a.fit?.[figure] : undefined;
  const fit = own && own.scale > 0 && own.slots.length ? own : null;
  if (!fit && placed.zoom === 1) return null;
  const slots = fit?.slots ?? Object.values(a.fit ?? {}).find((f) => f && f.slots.length)?.slots ?? [];
  if (!slots.length) return null;
  return { slots, scale: fit?.scale ?? 1, origin: fit?.origin ?? [a.x, a.y], zoom: placed.zoom, anchor: [a.x, a.y] };
}

/** A slot layer's box (null = the whole canvas) under a seat transform (the fit first, then her zoom). */
export function seatBox(box: readonly [number, number, number, number] | null, canvas: readonly [number, number], t: SeatTransform): [number, number, number, number] {
  const [x, y, w, h] = box ?? [0, 0, canvas[0], canvas[1]];
  const [ox, oy] = t.origin;
  const f: [number, number, number, number] = [ox + (x - ox) * t.scale, oy + (y - oy) * t.scale, w * t.scale, h * t.scale];
  if (t.zoom === 1) return f;
  const [ax, ay] = t.anchor;
  return [ax + (f[0] - ax) * t.zoom, ay + (f[1] - ay) * t.zoom, f[2] * t.zoom, f[3] * t.zoom];
}
