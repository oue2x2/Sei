/**
 * 261207 (T641): moving and scaling her in the room editor. Bounds, the seat
 * snap, the chair following her size, persistence per room type, the
 * sanitizer and the save event.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { bareRoomState, defaultRoomState, type RoomPresetManifest, type RoomState } from './seilinkRoom';
import { fitBox, roomDrawPlan, type AvatarLayer, type SlotLayer } from './seilinkDraw';
import { parseRoomManifest, sanitizeRoomState } from './seilinkValidate';
import { commitEdit, createHistory, moveAvatarSpot, resetAvatarSpot, switchPreset, undo, zoomAvatarSpot } from './seilinkEdit';
import {
  SPOT_DOWN_MAX,
  SPOT_SIDE_MAX,
  SPOT_TOP_MAX,
  SPOT_ZOOM_MAX,
  SPOT_ZOOM_MIN,
  clampSpot,
  isHomeSpot,
  placedSpot,
  seatBox,
  seatTransform,
  spotEditOf,
  spotSnapPx,
  withSpot,
} from './seilinkSpot';
import { SEILINK_AVATAR_SPOT_EVENT, classifyEdit, desktopSaveEvents, isSeilinkRendererEvent, sanitizeSeilinkTrack } from './seilinkTelemetry';

const bundled = (id: string): RoomPresetManifest =>
  parseRoomManifest(JSON.parse(fs.readFileSync(path.resolve(__dirname, `../../resources/seilink-packs/${id}/manifest.json`), 'utf8')))!;
const cozy = bundled('cozy');
const forest = bundled('forest');
const H = cozy.avatar.height;
const chairOf = (m: RoomPresetManifest, s: RoomState, figure: 'seated' | 'bust' | null): SlotLayer =>
  roomDrawPlan(m, s, 'day', { figure }).layers.find((l): l is SlotLayer => l.kind === 'slot' && l.slot === 'chair')!;
const herOf = (m: RoomPresetManifest, s: RoomState): AvatarLayer => roomDrawPlan(m, s, 'day').layers.find((l): l is AvatarLayer => l.kind === 'avatar')!;

describe('her spot: bounds and the seat snap', () => {
  it('near the seat she snaps onto it; zoom near 1 is 1', () => {
    expect(clampSpot(cozy.avatar, cozy.canvas, { dx: 20, dy: -30, zoom: 1.01 })).toEqual({ dx: 0, dy: 0, zoom: 1 });
    expect(clampSpot(cozy.avatar, cozy.canvas, { dx: 200, dy: 0, zoom: 1 })).toEqual({ dx: 200, dy: 0, zoom: 1 });
    const snap = spotSnapPx(cozy.avatar);
    expect(clampSpot(cozy.avatar, cozy.canvas, { dx: snap, dy: 0, zoom: 1 }).dx).toBe(snap);
  });

  it('clamps how far, how high and how big', () => {
    expect(clampSpot(cozy.avatar, cozy.canvas, { dx: 99999, dy: 0, zoom: 1 }).dx).toBe(Math.round(SPOT_SIDE_MAX * H));
    expect(clampSpot(cozy.avatar, cozy.canvas, { dx: -99999, dy: 0, zoom: 1 }).dx).toBe(-Math.round(SPOT_SIDE_MAX * H));
    // She never rises off the floor line (her cut bottom edge would float), only sinks a little.
    expect(clampSpot(cozy.avatar, cozy.canvas, { dx: 300, dy: -99999, zoom: 1 }).dy).toBe(0);
    expect(clampSpot(cozy.avatar, cozy.canvas, { dx: 300, dy: 99999, zoom: 1 }).dy).toBe(Math.round(SPOT_DOWN_MAX * H));
    expect(clampSpot(cozy.avatar, cozy.canvas, { dx: 0, dy: 0, zoom: 9 }).zoom).toBe(SPOT_ZOOM_MAX);
    expect(clampSpot(cozy.avatar, cozy.canvas, { dx: 0, dy: 0, zoom: 0.01 }).zoom).toBe(SPOT_ZOOM_MIN);
    // Garbage reads as home.
    expect(clampSpot(cozy.avatar, cozy.canvas, { dx: Number.NaN, dy: Infinity, zoom: Number.NaN })).toEqual({ dx: 0, dy: 0, zoom: 1 });
  });

  it('grown, she may go less far sideways and her top stays on the stage', () => {
    const big = clampSpot(cozy.avatar, cozy.canvas, { dx: 99999, dy: -99999, zoom: SPOT_ZOOM_MAX });
    expect(big.dx).toBeLessThan(Math.round(SPOT_SIDE_MAX * H));
    // Her top (floor line + dy - height) never rises above SPOT_TOP_MAX heights over the seat's floor line.
    expect(-big.dy + big.zoom * H).toBeLessThanOrEqual(SPOT_TOP_MAX * H + 1);
    // Her bottom centre stays on the canvas for a seat near an edge.
    const edge = { ...cozy.avatar, x: 100 };
    expect(clampSpot(edge, cozy.canvas, { dx: -500, dy: 0, zoom: 1 }).dx).toBe(-100);
  });
});

describe('her spot: drawn where she was put, the chair follows her size', () => {
  it('the avatar layer and placedSpot agree', () => {
    const s = moveAvatarSpot(cozy, defaultRoomState('cozy'), 300, 60);
    const placed = placedSpot(cozy, s);
    expect(placed).toMatchObject({ x: cozy.avatar.x + 300, y: cozy.avatar.y + 60, height: H, seated: false });
    expect(herOf(cozy, s)).toMatchObject({ x: placed.x, y: placed.y, height: placed.height });
    const z = zoomAvatarSpot(cozy, s, 1.2);
    expect(herOf(cozy, z).height).toBeCloseTo(H * 1.2, 6);
  });

  it('on the seat, zoom scales her chair about her bottom centre, composed with the bust fit', () => {
    const home = defaultRoomState('cozy');
    // Unzoomed: exactly the pack's fit.
    expect(chairOf(cozy, home, 'bust').box).toEqual(fitBox(null, cozy.canvas, cozy.avatar.fit!.bust!));
    const z = zoomAvatarSpot(cozy, home, 1.2);
    const fitted = fitBox(null, cozy.canvas, cozy.avatar.fit!.bust!);
    const [x, y, w, h] = chairOf(cozy, z, 'bust').box!;
    // = the fitted box zoomed 1.2 about her anchor.
    const ax = cozy.avatar.x;
    const ay = cozy.avatar.y;
    expect(x).toBeCloseTo(ax + (fitted[0] - ax) * 1.2, 6);
    expect(y).toBeCloseTo(ay + (fitted[1] - ay) * 1.2, 6);
    expect(w).toBeCloseTo(fitted[2] * 1.2, 6);
    expect(h).toBeCloseTo(fitted[3] * 1.2, 6);
    // The seated chibi (no fit of its own) gets the chair the pack fits, scaled with her.
    const seated = chairOf(cozy, zoomAvatarSpot(cozy, home, 0.8), 'seated');
    expect(seated.fitted).toBe(true);
    expect(seated.box![2]).toBeCloseTo(cozy.canvas[0] * 0.8, 6);
    expect(seated.box![1] + seated.box![3]).toBeCloseTo(ay + (cozy.canvas[1] - ay) * 0.8, 6);
  });

  it('off the seat the chair is drawn as painted; a pack with no fit never moves its seat', () => {
    const moved = moveAvatarSpot(cozy, zoomAvatarSpot(cozy, defaultRoomState('cozy'), 1.2), 400, 0);
    expect(seatTransform(cozy, 'bust', moved)).toBeNull();
    expect(chairOf(cozy, moved, 'bust').box).toBeNull();
    expect(chairOf(cozy, moved, 'bust').fitted).toBeUndefined();
    const fz = zoomAvatarSpot(forest, defaultRoomState('forest'), 1.2);
    expect(seatTransform(forest, 'seated', fz)).toBeNull();
    expect(seatTransform(forest, 'bust', fz)).toBeNull();
  });

  it('seatBox with the identity transform keeps the box', () => {
    expect(seatBox([1, 2, 3, 4], [10, 10], { slots: ['chair'], scale: 1, origin: [5, 5], zoom: 1, anchor: [5, 10] })).toEqual([1, 2, 3, 4]);
  });
});

describe('her spot: per companion per room, undo, reset', () => {
  it('each room type keeps its own spot; a switch keeps them all', () => {
    let s = moveAvatarSpot(cozy, defaultRoomState('cozy'), 300, 0);
    s = switchPreset(s, 'forest');
    expect(spotEditOf(s, 'forest')).toEqual({ dx: 0, dy: 0, zoom: 1 });
    expect(spotEditOf(s, 'cozy')).toEqual({ dx: 300, dy: 0, zoom: 1 });
    s = zoomAvatarSpot(forest, s, 0.8);
    s = switchPreset(s, 'cozy');
    expect(spotEditOf(s, 'cozy').dx).toBe(300);
    expect(spotEditOf(s, 'forest').zoom).toBe(0.8);
    // The guided setup's bare room keeps them too.
    expect(bareRoomState(cozy, s).spots).toEqual(s.spots);
  });

  it('reset puts her back on the seat in this room only; home drops the entry', () => {
    let s = moveAvatarSpot(cozy, defaultRoomState('cozy'), 300, 0);
    s = { ...s, spots: { ...s.spots, gamer: { dx: 0, dy: 0, zoom: 1.2 } } };
    s = resetAvatarSpot(cozy, s);
    expect(s.spots).toEqual({ gamer: { dx: 0, dy: 0, zoom: 1.2 } });
    expect(withSpot(s, 'gamer', null).spots).toBeUndefined();
    expect(isHomeSpot(spotEditOf(s, 'cozy'))).toBe(true);
    // A no-op edit returns the same state (no history step).
    expect(resetAvatarSpot(cozy, s)).toBe(s);
    expect(zoomAvatarSpot(cozy, s, 1)).toBe(s);
  });

  it('undo steps back through moves and zooms', () => {
    let h = createHistory(defaultRoomState('cozy'));
    h = commitEdit(h, moveAvatarSpot(cozy, h.present, 300, 0));
    h = commitEdit(h, zoomAvatarSpot(cozy, h.present, 1.2), 'spot:wheel');
    h = commitEdit(h, zoomAvatarSpot(cozy, h.present, 1.3), 'spot:wheel');
    expect(spotEditOf(h.present, 'cozy')).toEqual({ dx: 300, dy: 0, zoom: 1.3 });
    h = undo(h);
    // One wheel burst = one step.
    expect(spotEditOf(h.present, 'cozy')).toEqual({ dx: 300, dy: 0, zoom: 1 });
    h = undo(h);
    expect(h.present.spots).toBeUndefined();
  });

  it('main sanitizes saved spots (clamped, snapped, unknown rooms and junk dropped)', () => {
    const raw = {
      ...defaultRoomState('cozy'),
      spots: { cozy: { dx: 99999, dy: 10, zoom: 7 }, gamer: { dx: 10, dy: 10, zoom: 1 }, forest: { dx: 'x' }, attic: { dx: 300, dy: 0, zoom: 1 } },
    };
    const out = sanitizeRoomState(cozy, raw);
    expect(out.spots).toEqual({ cozy: { dx: Math.round((SPOT_SIDE_MAX - 0.3 * 0.3) * H), dy: 10, zoom: SPOT_ZOOM_MAX } });
    expect(sanitizeRoomState(cozy, { ...defaultRoomState('cozy'), spots: 'nope' }).spots).toBeUndefined();
    // A saved spot round-trips.
    const s = moveAvatarSpot(cozy, defaultRoomState('cozy'), -250, 70);
    expect(sanitizeRoomState(cozy, JSON.parse(JSON.stringify(s))).spots).toEqual(s.spots);
  });
});

describe('her spot: the save event (shape only)', () => {
  const ctx = { characterId: '0b9e7a62-3c1f-4d7e-9a55-2f4c8d1e6b10', surface: 'desktop' as const };

  it('one event when a save moved, scaled or reset her; none otherwise', () => {
    const home = defaultRoomState('cozy');
    expect(desktopSaveEvents(home, home, ctx).filter((e) => e.event === SEILINK_AVATAR_SPOT_EVENT)).toHaveLength(0);
    const moved = zoomAvatarSpot(cozy, moveAvatarSpot(cozy, home, -300, 60), 1.2);
    const [e] = desktopSaveEvents(home, moved, ctx).filter((x) => x.event === SEILINK_AVATAR_SPOT_EVENT);
    expect(e.props).toEqual({ character_id: ctx.characterId, surface: 'desktop', preset: 'cozy', action: 'moved_zoomed', seated: false, zoom: 1.2, side: 'left' });
    const zoomed = zoomAvatarSpot(cozy, home, 0.8);
    expect(desktopSaveEvents(home, zoomed, ctx).find((x) => x.event === SEILINK_AVATAR_SPOT_EVENT)?.props).toMatchObject({ action: 'zoomed', seated: true, side: 'center' });
    expect(desktopSaveEvents(moved, home, ctx).find((x) => x.event === SEILINK_AVATAR_SPOT_EVENT)?.props).toMatchObject({ action: 'reset', seated: true, zoom: 1 });
    // No offsets leave the device.
    expect(JSON.stringify(e.props)).not.toMatch(/-300|60/);
  });

  it('the editor session counts her moves and zooms as edit types', () => {
    const home = defaultRoomState('cozy');
    expect(classifyEdit(home, moveAvatarSpot(cozy, home, 300, 0))).toEqual(['her_move']);
    expect(classifyEdit(home, zoomAvatarSpot(cozy, home, 1.2))).toEqual(['her_zoom']);
    const both = zoomAvatarSpot(cozy, moveAvatarSpot(cozy, home, 300, 0), 1.2);
    expect(classifyEdit(both, resetAvatarSpot(cozy, both)).sort()).toEqual(['her_move', 'her_zoom']);
  });

  it('main rebuilds the event from the closed shape', () => {
    expect(isSeilinkRendererEvent(SEILINK_AVATAR_SPOT_EVENT)).toBe(true);
    expect(sanitizeSeilinkTrack(SEILINK_AVATAR_SPOT_EVENT, { action: 'teleported', zoom: 40, side: 'up', preset: 'attic', dx: 300, seated: 'yes' })).toEqual({
      character_id: null,
      surface: 'app',
      preset: 'cozy',
      action: 'moved',
      seated: false,
      zoom: SPOT_ZOOM_MAX,
      side: 'center',
    });
  });
});
