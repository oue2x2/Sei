/**
 * SeiLink draw plan (261104, host pass). Pure: no DOM, no Node. The room
 * renderer (RoomCanvas), the editor and the AI's look() composite all draw
 * from the same plan, so the three can never disagree about what is where.
 *
 * Rules (seilinkRoom.ts has the format):
 *  - one entry per filled slot, the avatar at AVATAR_Z, one per placed item,
 *    sorted by z; ties: slots, then the avatar, then items, each in input
 *    order (stable sort);
 *  - slot frames are full canvas at (0,0) unless the component has a box;
 *  - item sprites sit with their bottom centre on (x, y), scaled, maybe
 *    mirrored; a floor item's scale includes its depth scale and its z grows
 *    with y, a surface item takes the z of the part it rests on
 *    (seilinkPlace.ts);
 *  - a surface top with a `lip` (261105 shelf pass) that has items on it
 *    adds one more slot layer: its part's frame cut to the lip polygon
 *    (`clip`), at the top of that top's z slice, so it covers the base of
 *    the items on it and nothing else (seilinkPlace.ts has the slices). The
 *    lip is the whole visible plank below its top face, so the plank's
 *    front, end and underside all draw over an item tucked behind it; the
 *    items on it are themselves cut to above the plank's bottom edge (their
 *    `clip`), so nothing of them shows under a thin plank;
 *  - an item on a soft top (`sink`) carries how its base settles in
 *    (ItemLayer.sink): the renderers draw it a little lower, fade its base
 *    out just under the top's surface and lay a soft contact shadow under
 *    it (sinkLook, sunkRect, sinkKeep, contactShadow);
 *  - a frame for a time the component does not have falls back to day;
 *  - glows are listed separately: they are drawn with 'screen' over
 *    everything, the avatar included, in the same z order;
 *  - 261105: a patterned part's layer carries its pattern and planes
 *    (`pattern`, `quads`, frame px); a light's glow carries its colour
 *    (`tint`, glowTint frames) or `cycle`; a frame's particles are listed in
 *    `particles` with their area (a view's: its box, outside the glass).
 */
import {
  AVATAR_Z,
  ITEM_Z,
  resolveSlots,
  roomTimeAt,
  type RoomBox,
  type RoomComponent,
  type RoomFigure,
  type RoomFrame,
  type RoomGlowEffect,
  type RoomPatternChoice,
  resolvePattern,
  type RoomPolygon,
  type RoomPresetManifest,
  type RoomSeatFit,
  type RoomSlotId,
  type RoomState,
  type RoomTime,
} from './seilinkRoom';
import { contactY, depthScale, placedItemZ, placementOf, placementRegions, surfaceAt } from './seilinkPlace';
import type { PatternQuad } from './seilinkPatterns';
import type { RoomParticles } from './seilinkParticles';
import { placedSpot, seatBox, seatTransform } from './seilinkSpot';

export interface SlotLayer {
  kind: 'slot';
  z: number;
  slot: RoomSlotId;
  component: RoomComponent;
  frame: RoomFrame;
  /** Tint to apply through frame.mask (only for tintable components with a mask). */
  tint: string | null;
  /** Where to draw, canvas px. null = full canvas at (0,0). */
  box: RoomBox | null;
  /** Draw only inside these polygons, canvas px (a top's lip over the items on it). Absent = all of it. */
  clip?: RoomPolygon[];
  /** 261105: the pattern inside the mask (with tint as the base), and its planes in frame px. */
  pattern?: RoomPatternChoice;
  quads?: PatternQuad[];
  /** 261105: a light cycling through the colours (its glow is coloured per frame). */
  cycle?: boolean;
  /** 261121: drawn larger by a seat fit (`box` is already scaled); renderers tidy its enlarged edge. */
  fitted?: boolean;
}

export interface AvatarLayer {
  kind: 'avatar';
  z: number;
  /** Bottom centre and height of her body, canvas px. */
  x: number;
  y: number;
  height: number;
}

export interface ItemLayer {
  kind: 'item';
  z: number;
  /** Index into state.items (the editor selects by it). */
  index: number;
  component: RoomComponent;
  frame: RoomFrame;
  x: number;
  y: number;
  scale: number;
  flip: boolean;
  /** Fixed sprite size from the component's box (w, h); null = natural image size. */
  size: [number, number] | null;
  /** Tint through frame.mask (tintable items with a mask), like SlotLayer.tint. */
  tint: string | null;
  /**
   * On a soft top (a duvet): canvas px its base settles in (`depth`) and from
   * its anchor up to its contact (`foot`), both at its scale. null = a hard top.
   */
  sink?: { depth: number; foot: number } | null;
  /**
   * Draw only inside these polygons, canvas px: on a top with a lip, the
   * region above the plank's bottom edge (AreaSurface.keep); the lip drawn
   * over the item hides the rest of its base. Absent = all of it.
   */
  clip?: RoomPolygon[];
  /** 261105: as SlotLayer. Quads are sprite px. */
  pattern?: RoomPatternChoice;
  quads?: PatternQuad[];
}

export type RoomLayer = SlotLayer | AvatarLayer | ItemLayer;

export interface GlowLayer {
  z: number;
  src: string;
  effect: RoomGlowEffect | null;
  /** Same placement as its owner. */
  owner: SlotLayer | ItemLayer;
  /** 261105: light the glow in this colour (a glowTint frame), hex. */
  tint?: string;
  /** 261105: the light runs through the hues (colour per frame, see cycleColour). */
  cycle?: boolean;
  /**
   * 261121: parts a seat fit drew larger in front of this glow's owner. A
   * glow is painted for the room as drawn, so a lamp's light on the wall
   * and floor would show through the larger chair: it is cut by these
   * parts' pixels. Absent without a seat fit.
   */
  occluders?: SlotLayer[];
}

/** One frame's particles, placed (261105). */
export interface ParticleLayer {
  spec: RoomParticles;
  /** canvas px */
  area: RoomBox;
  /** 'outside' = behind the room's glass (see RoomParticles.where). */
  where: 'outside' | 'scene';
  owner: SlotLayer | ItemLayer;
  /** Stable per part and spec, seeds the field. */
  key: string;
}

export interface RoomDrawPlan {
  canvas: [number, number];
  time: RoomTime;
  layers: RoomLayer[];
  glows: GlowLayer[];
  /** 261105, may be empty. */
  particles: ParticleLayer[];
}

export { BLANK_FRAME } from './seilinkRoom';

/** The source crop [sx, sy, sw, sh] of a `fit: 'cover'` frame of natural size `img` filling a `box`-sized rect, around `focus`. */
export function coverCrop(img: readonly [number, number], box: readonly [number, number], focus: readonly [number, number] = [0.5, 0.5]): RoomBox {
  const [iw, ih] = img;
  const [bw, bh] = box;
  if (iw <= 0 || ih <= 0 || bw <= 0 || bh <= 0) return [0, 0, Math.max(0, iw), Math.max(0, ih)];
  const k = Math.max(bw / iw, bh / ih);
  const sw = Math.min(iw, bw / k);
  const sh = Math.min(ih, bh / k);
  const fx = Math.max(0, Math.min(1, focus[0]));
  const fy = Math.max(0, Math.min(1, focus[1]));
  // The focus point stays where it is in the frame, as far as the crop allows.
  const sx = Math.max(0, Math.min(iw - sw, fx * iw - sw / 2));
  const sy = Math.max(0, Math.min(ih - sh, fy * ih - sh / 2));
  return [sx, sy, sw, sh];
}

/** A light's colour at time `ms` while cycling: once round the hues in CYCLE_MS, full saturation, bright. */
export const CYCLE_MS = 20_000;
export function cycleColour(ms: number, offset = 0): string {
  const h = (((ms / CYCLE_MS + offset) % 1) + 1) % 1;
  const f = (n: number): number => {
    const k = (n + h * 6) % 6;
    return 1 - Math.max(0, Math.min(k, 4 - k, 1));
  };
  // HSV with s = 0.85, v = 1.
  const s = 0.85;
  const c = (n: number): number => Math.round(255 * (1 - s * (1 - f(n))));
  return '#' + [c(5), c(3), c(1)].map((v) => v.toString(16).padStart(2, '0')).join('');
}

const KIND_RANK: Record<RoomLayer['kind'], number> = { slot: 0, avatar: 1, item: 2 };

/** A component's frame for `time`, day when it has none. */
export function frameFor(component: RoomComponent, time: RoomTime): RoomFrame {
  return component.frames[time] ?? component.frames.day;
}

/** z of a placed item: the placement's, the component's, or the placement default. */
export function itemZ(component: RoomComponent, placementZ?: number): number {
  if (typeof placementZ === 'number' && Number.isFinite(placementZ)) return placementZ;
  if (typeof component.z === 'number') return component.z;
  return ITEM_Z[component.placement ?? 'floor'];
}

/** 261121: the pack's seat fit for this figure kind, or null (drawn as painted). */
export function seatFitFor(manifest: Pick<RoomPresetManifest, 'avatar'>, figure: RoomFigure | null | undefined): RoomSeatFit | null {
  if (!figure) return null;
  const fit = manifest.avatar.fit?.[figure];
  return fit && fit.scale > 0 && fit.slots.length ? fit : null;
}

/** A slot layer's box (null = the whole canvas) scaled by a seat fit about its origin. */
export function fitBox(box: RoomBox | null, canvas: readonly [number, number], fit: RoomSeatFit): RoomBox {
  const [x, y, w, h] = box ?? [0, 0, canvas[0], canvas[1]];
  const [ox, oy] = fit.origin;
  return [ox + (x - ox) * fit.scale, oy + (y - oy) * fit.scale, w * fit.scale, h * fit.scale];
}

export interface RoomPlanOptions {
  /** false: no avatar layer (thumbnails, look()). */
  avatar?: boolean;
  /** 261121: who sits in her slot; a pack's `avatar.fit` for it redraws her seat (seatFitFor). */
  figure?: RoomFigure | null;
}

export function roomDrawPlan(manifest: RoomPresetManifest, state: RoomState, time: RoomTime, opts: RoomPlanOptions = {}): RoomDrawPlan {
  const layers: RoomLayer[] = [];
  // 261207: her seat follows her (the pack's fit for her figure, then her zoom; none once moved off it).
  const fit = seatTransform(manifest, opts.figure, state);
  for (const { slot, component, tint, pattern, cycle } of resolveSlots(manifest, state)) {
    const frame = frameFor(component, time);
    const tinted = component.tintable && frame.mask && tint ? tint : null;
    const box = component.box ?? null;
    const layer: SlotLayer = {
      kind: 'slot',
      z: manifest.slots[slot]!.z,
      slot,
      component,
      frame,
      // A cycling light's part is drawn in white; its glow carries the colour.
      tint: tinted && cycle ? '#ffffff' : tinted,
      box: fit?.slots.includes(slot) ? seatBox(box, manifest.canvas, fit) : box,
    };
    if (fit?.slots.includes(slot)) layer.fitted = true;
    if (tinted && pattern && !cycle) {
      layer.pattern = pattern;
      const quads = frame.patternQuads ?? component.patternQuads;
      if (quads) layer.quads = quads;
    }
    if (cycle) layer.cycle = true;
    layers.push(layer);
  }
  if (opts.avatar !== false) {
    const her = placedSpot(manifest, state);
    layers.push({ kind: 'avatar', z: AVATAR_Z, x: her.x, y: her.y, height: her.height });
  }
  const byId = new Map(manifest.components.map((c) => [c.id, c]));
  const regions = state.items.length ? placementRegions(manifest, state) : null;
  /** Tops with a lip that hold an item (index into regions.surfaces). */
  const lipped = new Set<number>();
  state.items.forEach((it, index) => {
    const component = byId.get(it.id);
    if (!component || component.slot !== 'item' || !regions) return;
    const frame = frameFor(component, time);
    const tint = it.tint ?? component.defaultTint;
    const manual = typeof it.scale === 'number' && it.scale > 0 ? it.scale : 1;
    const scale = manual * depthScale(regions, component, it.y);
    let sink: ItemLayer['sink'] = null;
    let clip: RoomPolygon[] | undefined;
    if (placementOf(component) === 'surface') {
      const on = surfaceAt(regions, it.x, contactY(regions, component, it));
      const top = on >= 0 ? regions.surfaces[on] : null;
      if (top?.kind === 'area') {
        if (top.lip) lipped.add(on);
        if (top.keep) clip = [top.keep];
        if (top.sink > 0) sink = { depth: top.sink * scale, foot: Math.max(0, component.foot ?? 0) * scale };
      }
    }
    const pattern = component.tintable && frame.mask && tint ? resolvePattern(manifest, component, tint, it.pattern, it.accent) : null;
    const quads = pattern ? (frame.patternQuads ?? component.patternQuads) : undefined;
    layers.push({
      kind: 'item',
      z: placedItemZ(regions, component, it),
      index,
      component,
      frame,
      x: it.x,
      y: it.y,
      scale,
      flip: it.flip === true,
      size: component.box ? [component.box[2], component.box[3]] : null,
      tint: component.tintable && frame.mask && tint ? tint : null,
      sink,
      ...(clip ? { clip } : {}),
      ...(pattern ? { pattern } : {}),
      ...(quads ? { quads } : {}),
    });
  });
  // Each used lip: its part's frame again, cut to the lip, just over the items on that top.
  for (const i of lipped) {
    const top = regions!.surfaces[i];
    if (top.kind !== 'area' || !top.lip) continue;
    const part = layers.find((l): l is SlotLayer => l.kind === 'slot' && l.slot === top.slot && !l.clip);
    if (part) layers.push({ ...part, z: top.band[1], clip: [top.lip] });
  }
  const order = layers.map((l, i) => ({ l, i }));
  order.sort((a, b) => a.l.z - b.l.z || KIND_RANK[a.l.kind] - KIND_RANK[b.l.kind] || a.i - b.i);
  const sorted = order.map((o) => o.l);
  const glows: GlowLayer[] = [];
  const particles: ParticleLayer[] = [];
  const fitted = fit ? sorted.filter((l): l is SlotLayer => l.kind === 'slot' && !l.clip && fit.slots.includes(l.slot)) : [];
  for (const l of sorted) {
    // A lip is its part drawn again in part: the part's own layer carries the glow.
    if (l.kind === 'avatar' || (l.kind === 'slot' && l.clip)) continue;
    if (l.frame.glow) {
      const g: GlowLayer = { z: l.z, src: l.frame.glow, effect: l.frame.effect ?? null, owner: l };
      if (l.frame.glowTint && l.kind === 'slot' && l.cycle) g.cycle = true;
      else if (l.frame.glowTint && l.tint) g.tint = l.tint;
      const over = fitted.filter((f) => f !== l && f.z > l.z);
      if (over.length) g.occluders = over;
      glows.push(g);
    }
    if (l.frame.particles && l.kind === 'slot') {
      l.frame.particles.forEach((spec, i) => {
        const where = spec.where ?? (l.slot === 'view' ? 'outside' : 'scene');
        const area: RoomBox = spec.area ?? (l.slot === 'view' && l.box ? l.box : [0, 0, manifest.canvas[0], manifest.canvas[1]]);
        particles.push({ spec, area, where, owner: l, key: `${l.slot}:${l.component.id}:${i}:${spec.kind}` });
      });
    }
  }
  return { canvas: manifest.canvas, time, layers: sorted, glows, particles };
}

/** Split a plan at the avatar: what is behind her and what is in front. */
export function splitAtAvatar(plan: RoomDrawPlan): { back: Array<SlotLayer | ItemLayer>; front: Array<SlotLayer | ItemLayer> } {
  const back: Array<SlotLayer | ItemLayer> = [];
  const front: Array<SlotLayer | ItemLayer> = [];
  let seen = false;
  for (const l of plan.layers) {
    if (l.kind === 'avatar') {
      seen = true;
      continue;
    }
    (seen ? front : back).push(l);
  }
  return { back, front };
}

/** Every pack file a plan draws (frames, masks, glows), deduped, for preloading. */
export function planFiles(plan: RoomDrawPlan): string[] {
  const out = new Set<string>();
  for (const l of plan.layers) {
    if (l.kind === 'avatar') continue;
    out.add(l.frame.src);
    if (l.tint && l.frame.mask) out.add(l.frame.mask);
    if (l.frame.glow) out.add(l.frame.glow);
  }
  return [...out];
}

/**
 * Destination rect of an item sprite in canvas px, given the sprite's natural
 * size (used when the component has no box).
 */
export function itemRect(layer: ItemLayer, natural: [number, number]): RoomBox {
  const [w0, h0] = layer.size ?? natural;
  const w = w0 * layer.scale;
  const h = h0 * layer.scale;
  return [layer.x - w / 2, layer.y - h, w, h];
}

// ── Soft tops ───────────────────────────────────────────────────────────────

/**
 * How a sunk item meets a soft top, canvas px. The sprite is drawn `shift`
 * px lower than its anchor says, so its base goes below the top's surface at
 * `contact` (where the object would touch it), and its pixels fade out from
 * `fadeTop` (as is) to `fadeEnd` (gone): the base disappears into the duvet
 * just under the surface line instead of perching on it.
 */
export interface SinkLook {
  shift: number;
  fadeTop: number;
  contact: number;
  fadeEnd: number;
}

export function sinkLook(layer: ItemLayer): SinkLook | null {
  const s = layer.sink;
  if (!s || !(s.depth > 0)) return null;
  const contact = layer.y - s.foot;
  return { shift: s.depth, fadeTop: contact - s.depth * 0.35, contact, fadeEnd: contact + Math.max(1, s.depth * 0.2) };
}

/** Opacity multiplier of a sunk sprite at canvas y: 1 above fadeTop, 0 from fadeEnd, linear between. */
export function sinkKeep(look: SinkLook, y: number): number {
  if (y <= look.fadeTop) return 1;
  if (y >= look.fadeEnd) return 0;
  return (look.fadeEnd - y) / Math.max(1e-6, look.fadeEnd - look.fadeTop);
}

/** Where a sunk item's sprite is drawn: its rect moved down by the sink. */
export function sunkRect(rect: RoomBox, look: SinkLook): RoomBox {
  return [rect[0], rect[1] + look.shift, rect[2], rect[3]];
}

/**
 * The soft contact shadow under a sunk item: an ellipse at its contact as wide
 * as its base (`base`: canvas x span of the sprite's opaque pixels just above
 * the contact; null = a guess from the sprite width), darkest in the middle.
 */
export function contactShadow(layer: ItemLayer, look: SinkLook, base: [number, number] | null, spriteW: number): { cx: number; cy: number; rx: number; ry: number; alpha: number } {
  const [x0, x1] = base ?? [layer.x - spriteW * 0.3, layer.x + spriteW * 0.3];
  const rx = Math.max(4, (x1 - x0) / 2 + 3);
  return { cx: (x0 + x1) / 2, cy: look.contact, rx, ry: Math.max(3, rx * 0.12 + look.shift * 0.3), alpha: 0.32 };
}

/**
 * Canvas x span of an item's base: the opaque run of its sprite on the first
 * row (going up from where it fades out) that has one. `alphaAt(u, v)` reads
 * the sprite's alpha at sprite px; `size` is the sprite's px size, `rect`
 * where it is drawn (sunkRect). null when no row near the base is opaque.
 */
export function baseSpan(
  layer: ItemLayer,
  look: SinkLook,
  size: [number, number],
  rect: RoomBox,
  alphaAt: (u: number, v: number) => number,
): [number, number] | null {
  const [sw, sh] = size;
  const [rx, ry, rw, rh] = rect;
  if (!(sw > 0 && sh > 0 && rw > 0 && rh > 0)) return null;
  const toV = (y: number): number => Math.floor(((y - ry) / rh) * sh);
  const vContact = Math.min(sh - 1, toV(look.fadeEnd));
  const vStop = Math.max(0, toV(look.fadeTop - look.shift * 2));
  for (let v = vContact; v >= vStop; v--) {
    let u0 = -1;
    let u1 = -1;
    for (let u = 0; u < sw; u++) {
      if (alphaAt(u, v) > 140) {
        if (u0 < 0) u0 = u;
        u1 = u;
      }
    }
    if (u0 >= 0) {
      let a = rx + (u0 / sw) * rw;
      let b = rx + ((u1 + 1) / sw) * rw;
      if (layer.flip) [a, b] = [rx + rw - (b - rx), rx + rw - (a - rx)];
      return [a, b];
    }
  }
  return null;
}

// ── Time of day ─────────────────────────────────────────────────────────────

/** Minutes a clock change of room time takes to crossfade. */
export const ROOM_TIME_FADE_MIN = 30;

/** Clock boundaries (hours) where roomTimeAt changes, with the time it changes to. */
const BOUNDARIES: Array<[number, RoomTime]> = [
  [5, 'dusk'],
  [7, 'day'],
  [17, 'dusk'],
  [19.5, 'night'],
];

export interface RoomTimeMix {
  /** Fading out. Equal to `to` when no fade is running. */
  from: RoomTime;
  to: RoomTime;
  /** 0 = all `from`, 1 = all `to`. */
  t: number;
}

/**
 * The clock's room time as a crossfade: for ROOM_TIME_FADE_MIN minutes after
 * each boundary the previous time fades into the new one. roomTimeAt (what
 * the AI is told) switches at the boundary itself.
 */
export function roomTimeMixAt(date: Date, fadeMin: number = ROOM_TIME_FADE_MIN): RoomTimeMix {
  const to = roomTimeAt(date);
  const h = date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600;
  for (let i = 0; i < BOUNDARIES.length; i++) {
    const [at, time] = BOUNDARIES[i];
    if (time !== to) continue;
    const since = (h - at) * 60;
    if (since >= 0 && since < fadeMin) {
      const from = BOUNDARIES[(i + BOUNDARIES.length - 1) % BOUNDARIES.length][1];
      return { from, to, t: since / fadeMin };
    }
  }
  return { from: to, to, t: 1 };
}

/** The mix for a room state: a fixed time never fades with the clock. */
export function roomTimeMix(state: Pick<RoomState, 'time'>, now: Date = new Date()): RoomTimeMix {
  if (state.time !== 'auto') return { from: state.time, to: state.time, t: 1 };
  return roomTimeMixAt(now);
}

// ── Overlay tint ────────────────────────────────────────────────────────────

const FALLBACK_OVERLAY: Record<RoomTime, string> = { day: '#efe6da', dusk: '#6b4a5a', night: '#1c2033' };

function hexRgb(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbHex([r, g, b]: [number, number, number]): string {
  return '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}

/** WCAG relative luminance, 0..1. */
export function luminance(hex: string): number {
  const rgb = hexRgb(hex);
  if (!rgb) return 0;
  const lin = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

export interface RoomOverlay {
  /** Background colour of translucent UI over the room (dock, editor). */
  color: string;
  /** Light room: light overlay, dark ink. */
  light: boolean;
  /** Ink colour that reads on `color`. */
  ink: string;
}

/**
 * The overlay tint for UI drawn over the room (product feedback: light room, light
 * overlay; dark room, darker overlay), blended across a time crossfade.
 * `sampled` is the renderer's measured average of the room, used when the
 * manifest names no overlay for a time.
 */
export function roomOverlay(
  manifest: Pick<RoomPresetManifest, 'overlay'>,
  mix: RoomTimeMix,
  sampled?: Partial<Record<RoomTime, string>>,
): RoomOverlay {
  const pick = (t: RoomTime): [number, number, number] =>
    hexRgb(manifest.overlay?.[t] ?? sampled?.[t] ?? FALLBACK_OVERLAY[t]) ?? hexRgb(FALLBACK_OVERLAY[t])!;
  const a = pick(mix.from);
  const b = pick(mix.to);
  const t = Math.max(0, Math.min(1, mix.t));
  const color = rgbHex([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
  const light = luminance(color) > 0.4;
  return { color, light, ink: light ? '#1d1b22' : '#f4f1ee' };
}

// ── Viewport ────────────────────────────────────────────────────────────────

export type RoomFit = 'cover' | 'contain';

/**
 * Where the room canvas lands in a box of `w` x `h` CSS px. `cover` fills the
 * box and crops (a wallpaper), `contain` letterboxes (a preview). Canvas px
 * to box px is `x * scale + left`.
 */
export interface RoomViewport {
  scale: number;
  left: number;
  top: number;
  /** Drawn size of the whole room canvas, CSS px. */
  width: number;
  height: number;
}

export function roomViewport(canvas: readonly [number, number], w: number, h: number, fit: RoomFit = 'cover'): RoomViewport {
  const [cw, ch] = canvas;
  if (!(w > 0 && h > 0 && cw > 0 && ch > 0)) return { scale: 0, left: 0, top: 0, width: 0, height: 0 };
  const scale = fit === 'cover' ? Math.max(w / cw, h / ch) : Math.min(w / cw, h / ch);
  const width = cw * scale;
  const height = ch * scale;
  return { scale, left: (w - width) / 2, top: (h - height) / 2, width, height };
}

/**
 * 261116 (product call 261116: "she is too small"): the desktop stage. The
 * wallpaper is not a picture of the whole room any more; it is framed on HER.
 * The room is scaled so her slot is `height` of the screen tall (her figure
 * then fills about two thirds of it), with the room's floor line on the
 * bottom edge and the room centred on her seat, clamped so the room still
 * covers the screen. Furniture, floor and wall areas are all canvas px, so a
 * uniform scale keeps every placement where the editor put it; only the crop
 * changes (the room's far left and right edges and its ceiling fall outside).
 *
 *  - The scale is never below `cover` (no bars on a common screen).
 *  - A very wide screen (wider than about 2.1:1 at the defaults) needs a
 *    bigger scale to cover; she grows with it up to `maxHeight` of the
 *    screen, so her head never reaches the menu bar. Wider still, the room
 *    stops covering and the sides show the page background.
 */
export interface StageOptions {
  /** Her slot height as a fraction of the screen height (her figure is about this tall). */
  height: number;
  /** Never taller than this fraction, whatever it takes to cover. */
  maxHeight: number;
}

export const DESKTOP_STAGE: StageOptions = { height: 0.7, maxHeight: 0.8 };

export function stageViewport(
  canvas: readonly [number, number],
  avatar: { x: number; y: number; height: number },
  w: number,
  h: number,
  opts: StageOptions = DESKTOP_STAGE,
): RoomViewport {
  const [cw, ch] = canvas;
  if (!(w > 0 && h > 0 && cw > 0 && ch > 0 && avatar.height > 0)) return roomViewport(canvas, w, h, 'cover');
  const cover = Math.max(w / cw, h / ch);
  const want = (opts.height * h) / avatar.height;
  const cap = (Math.max(opts.height, opts.maxHeight) * h) / avatar.height;
  const scale = Math.min(Math.max(want, cover), Math.max(cap, want));
  const width = cw * scale;
  const height = ch * scale;
  // Her floor line on the bottom edge; the room's own bottom below it is cropped.
  const top = Math.min(0, h - avatar.y * scale);
  let left: number;
  if (width <= w) left = (w - width) / 2;
  else left = Math.min(0, Math.max(w - width, w / 2 - avatar.x * scale));
  return { scale, left, top, width, height };
}

/** A box point (CSS px, e.g. a pointer) to canvas px. */
export function viewportToCanvas(vp: RoomViewport, x: number, y: number): [number, number] {
  return vp.scale > 0 ? [(x - vp.left) / vp.scale, (y - vp.top) / vp.scale] : [0, 0];
}

// ── Glow effects ────────────────────────────────────────────────────────────

/**
 * Opacity of an animated glow at `ms` (any monotonic clock). 'pulse' breathes
 * slowly (monitor, lamp); 'flicker' is a campfire: a sum of incommensurate
 * sines so it never visibly loops. `seed` desyncs two glows of one kind.
 */
export function glowAlpha(effect: RoomGlowEffect | null, ms: number, seed = 0): number {
  if (effect === 'pulse') return 0.86 + 0.14 * Math.sin((ms / 1000) * 1.6 + seed);
  if (effect === 'flicker') {
    const s = ms / 1000 + seed * 7.13;
    const n = Math.sin(s * 9.1) * 0.5 + Math.sin(s * 14.7 + 1.3) * 0.3 + Math.sin(s * 23.3 + 2.1) * 0.2;
    return 0.8 + 0.2 * n;
  }
  return 1;
}
