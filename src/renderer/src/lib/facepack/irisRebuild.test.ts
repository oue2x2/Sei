import { describe, expect, it } from 'vitest';
import { conicDist, type RgbaImage } from './irisMatte';
import { dilate, growFill, holes, ransacEllipse, rebuildIrisLayer, steps, type RebuiltEye, type RebuiltLayer } from './irisRebuild';

/**
 * A synthetic eye like a baked iris layer with the T641b fault: eye white
 * with a dark iris disc in an almond opening, a lash line across the top in
 * front of the iris, and a baked empty eye that holds a beige wedge under the
 * iris (what showed as the triangle behind Sui's left eye once she looked
 * aside). The sprite is the base with a soft halo, the clip the opening.
 */
const W = 64;
const H = 48;
const CX = 32;
const CY = 25;
const RAD = 11;
const WHITE = [236, 233, 241];
const IRIS = [70, 60, 140];
const SKIN = [240, 200, 180];
const BEIGE = [214, 178, 150];
const LASH = [40, 30, 35];
const open = (x: number, y: number) => ((x - CX) / 27) ** 2 + ((y - CY) / 16) ** 2 <= 1;
const lash = (x: number, y: number) => y >= 10 && y <= 11 && x >= 8 && x <= 56;
/** With `low`, the lash lies over the iris's top, its lower edge a row of dark dots (every other px). */
const lowLash = (x: number, y: number) => y >= 13 && y <= 15 && x >= 4 && x <= 60;
const lowDot = (x: number, y: number) => y === 16 && x % 2 === 0 && Math.hypot(x - CX, y - CY) <= RAD - 1;
const wedge = (x: number, y: number) => x >= CX + 2 && y >= CY - 2 && x - CX - 2 <= y - CY + 2 && Math.hypot(x - CX, y - CY) <= RAD - 1;
const MOVES: [number, number][] = [
  [-5, 0],
  [0, 0],
  [5, 0],
  [0, -2],
];
const img = (): RgbaImage => ({ data: new Uint8ClampedArray(W * H * 4), width: W, height: H });
function eye(opts: { iris?: boolean; low?: boolean } = {}): { base: RgbaImage; sprite: RgbaImage; empty: RgbaImage; clip: RgbaImage } {
  const base = img();
  const sprite = img();
  const empty = img();
  const clip = img();
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const o = open(x, y);
      const r = Math.hypot(x - CX, y - CY);
      const cover = opts.iris === false || !o ? 0 : Math.min(1, Math.max(0, RAD + 0.5 - r));
      const under = o ? WHITE : SKIN;
      const front = opts.low ? lowLash(x, y) : lash(x, y);
      for (let k = 0; k < 3; k++) {
        let v = IRIS[k] * cover + under[k] * (1 - cover);
        if (opts.low && lowDot(x, y)) v = 0.6 * LASH[k] + 0.4 * v;
        base.data[i + k] = Math.round(front ? LASH[k] : v);
        // the bake's empty: the eye white, except its guess under the iris (the wedge), and the lash left alone
        empty.data[i + k] = front ? LASH[k] : wedge(x, y) ? BEIGE[k] : under[k];
        sprite.data[i + k] = base.data[i + k];
      }
      base.data[i + 3] = 255;
      empty.data[i + 3] = 255;
      sprite.data[i + 3] = opts.iris === false ? 0 : Math.round(255 * Math.min(1, Math.max(0, (RAD + 3 - r) / 3)));
      clip.data[i + 3] = o ? 255 : 0;
    }
  }
  return { base, sprite, empty, clip };
}

/** The layer as glFaceLoop draws it open: empty, then (sprite moved, overlay) kept to the clip. */
function composite(l: { sprite: Uint8ClampedArray; empty: Uint8ClampedArray; clip: Uint8ClampedArray; overlay?: Uint8ClampedArray }, dx: number, dy: number): Float32Array {
  const out = new Float32Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const sx = x - dx;
      const sy = y - dy;
      const j = sx >= 0 && sx < W && sy >= 0 && sy < H ? (sy * W + sx) * 4 : -1;
      const sa = j >= 0 ? l.sprite[j + 3] / 255 : 0;
      const oa = l.overlay ? l.overlay[i * 4 + 3] / 255 : 0;
      const ca = l.clip[i * 4 + 3] / 255;
      const ea = l.empty[i * 4 + 3] / 255;
      for (let k = 0; k < 3; k++) {
        const s = j >= 0 ? l.sprite[j + k] : 0;
        const o = l.overlay ? l.overlay[i * 4 + k] : 0;
        // premultiplied: overlay over sprite, then the clip
        const top = (o * oa + s * sa * (1 - oa)) * ca;
        const topA = (oa + sa * (1 - oa)) * ca;
        out[i * 3 + k] = top + l.empty[i * 4 + k] * ea * (1 - topA);
      }
    }
  }
  return out;
}
const px = (c: Float32Array, x: number, y: number) => [0, 1, 2].map((k) => c[(y * W + x) * 3 + k]);
const dist = (a: number[], b: number[]) => Math.max(...a.map((v, k) => Math.abs(v - b[k])));

describe('iris layer rebuild (T641b)', () => {
  it('helpers: dilate and steps measure 4-neighbour distance, growFill spreads the known colour', () => {
    const m = new Uint8Array(25);
    m[12] = 1;
    expect(Array.from(dilate(m, 5, 5, 1)).reduce((a, b) => a + b, 0)).toBe(5);
    expect(Array.from(dilate(m, 5, 5, 2)).reduce((a, b) => a + b, 0)).toBe(13);
    const d = steps(m, 5, 5);
    expect(d[12]).toBe(0);
    expect(d[13]).toBe(1);
    expect(d[0]).toBe(4);
    const rgb = new Float32Array(25 * 3);
    rgb.set([0.2, 0.4, 0.6], 12 * 3);
    const need = new Uint8Array(25).fill(1);
    const g = growFill(rgb, m, need, 5, 5);
    expect(g.ok.every((v) => v === 1)).toBe(true);
    expect(Array.from(g.rgb.subarray(0, 3)).map((v) => Math.round(v * 10) / 10)).toEqual([0.2, 0.4, 0.6]);
  });

  it('RANSAC fits the circle through its rim, not the strand touching it, and is deterministic', () => {
    const X: number[] = [];
    const Y: number[] = [];
    // (the fit works about the eye's core: the centre near the origin)
    for (let k = 0; k < 40; k++) X.push(1 + 8 * Math.cos(k / 6.4)), Y.push(-1 + 8 * Math.sin(k / 6.4));
    // a straight strand of 12 points crossing the rim
    for (let k = 0; k < 12; k++) X.push(k - 3), Y.push(k - 9);
    const p = ransacEllipse(X, Y, 40)!;
    expect(p).not.toBeNull();
    expect(ransacEllipse(X, Y, 40)).toEqual(p);
    // centre of the conic: solve the gradient = 0
    const [a, b, c, d, e] = p;
    const det = 4 * a * c - b * b;
    // (the raw 5-point fit: within half a pixel; rebuildEye refits on its inliers)
    expect((b * e - 2 * c * d) / det).toBeCloseTo(1, 0);
    expect((b * d - 2 * a * e) / det).toBeCloseTo(-1, 0);
    const inl = (j: number) => Math.abs(conicDist(p, X[j], Y[j])) <= 1;
    expect(X.slice(0, 40).filter((_, j) => inl(j)).length).toBeGreaterThanOrEqual(36);
    expect(X.slice(40).filter((_, j) => inl(40 + j)).length).toBeLessThanOrEqual(4);
  });

  it('rebuilds the empty eye under the iris: no beige wedge when she looks aside, the rest frame unchanged', () => {
    const { base, sprite, empty, clip } = eye();
    const eyes = [{ rect: [0, 0, W, H] as const, moves: MOVES }];
    const out = rebuildIrisLayer(base, sprite, sprite, empty, clip, eyes);
    expect(out.rebuilt).toBe(1);
    // deterministic, byte for byte
    const again = rebuildIrisLayer(base, sprite, sprite, empty, clip, eyes);
    for (const k of ['sprite', 'empty', 'clip', 'overlay'] as const) expect(again[k]).toEqual(out[k]);

    const baked = { sprite: sprite.data, empty: empty.data, clip: clip.data };
    // the fault, as baked: looking left uncovers the wedge
    const wx = CX + 7;
    const wy = CY + 6;
    expect(wedge(wx, wy)).toBe(true);
    expect(dist(px(composite(baked, -5, 0), wx, wy), WHITE)).toBeGreaterThan(30);
    // rebuilt: that spot shows eye white
    const left = composite(out, -5, 0);
    expect(dist(px(left, wx, wy), WHITE)).toBeLessThan(14);
    // and nothing in the opening away from the moved iris and the lash is beige or iris-dark
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (!open(x, y) || lash(x, y) || Math.hypot(x + 5 - CX, y - CY) < RAD + 2 || y < 13) continue;
        expect(dist(px(left, x, y), WHITE)).toBeLessThan(24);
      }
    }
    // the rest frame is the base
    const rest = composite(out, 0, 0);
    let worst = 0;
    for (let i = 0; i < W * H; i++) for (let k = 0; k < 3; k++) worst = Math.max(worst, Math.abs(rest[i * 3 + k] - base.data[i * 4 + k]));
    expect(worst).toBeLessThan(0.05 * 255 + 1);
    // the lash stays put in front of the iris: looking left, the lash pixels are still lash
    expect(dist(px(left, CX - 5, 10), LASH)).toBeLessThan(20);
  });

  it('keeps the given layer for an eye it cannot rebuild (no iris to fit)', () => {
    const { base, sprite, empty, clip } = eye({ iris: false });
    const out: RebuiltLayer = rebuildIrisLayer(base, sprite, sprite, empty, clip, [{ rect: [0, 0, W, H], moves: MOVES }]);
    expect(out.rebuilt).toBe(0);
    expect(out.sprite).toEqual(sprite.data);
    expect(out.empty).toEqual(empty.data);
    expect(out.clip).toEqual(clip.data);
    expect(out.overlay.every((v) => v === 0)).toBe(true);
  });

  it('rebuilds both eyes or neither: one eye it cannot rebuild keeps the whole layer', () => {
    const a = eye();
    const b = eye({ iris: false });
    const wide = (l: RgbaImage, r: RgbaImage): RgbaImage => {
      const out: RgbaImage = { data: new Uint8ClampedArray(2 * W * H * 4), width: 2 * W, height: H };
      for (let y = 0; y < H; y++) {
        out.data.set(l.data.subarray(y * W * 4, (y + 1) * W * 4), y * 2 * W * 4);
        out.data.set(r.data.subarray(y * W * 4, (y + 1) * W * 4), (y * 2 * W + W) * 4);
      }
      return out;
    };
    const [base, sprite, empty, clip] = (['base', 'sprite', 'empty', 'clip'] as const).map((k) => wide(a[k], b[k]));
    const left = { rect: [0, 0, W, H] as [number, number, number, number], moves: MOVES };
    const right = { rect: [W, 0, 2 * W, H] as [number, number, number, number], moves: MOVES };
    expect(rebuildIrisLayer(base, sprite, sprite, empty, clip, [left]).rebuilt).toBe(1);
    const out = rebuildIrisLayer(base, sprite, sprite, empty, clip, [left, right]);
    expect(out.rebuilt).toBe(0);
    expect(out.sprite).toEqual(sprite.data);
    expect(out.empty).toEqual(empty.data);
    expect(out.clip).toEqual(clip.data);
    expect(out.overlay.every((v) => v === 0)).toBe(true);
  });

  it('the lash over the iris stays clean: no dots or iris blue stay behind in the strip the iris leaves', () => {
    const { base, sprite, empty, clip } = eye({ low: true });
    const out = rebuildIrisLayer(base, sprite, sprite, empty, clip, [{ rect: [0, 0, W, H], moves: MOVES }]);
    expect(out.rebuilt).toBe(1);
    const dots = (c: Float32Array): number => {
      let k = 0;
      for (let y = 16; y <= 18; y++) {
        for (let x = CX + 1; x < CX + RAD; x++) {
          if (Math.hypot(x + 5 - CX, y - CY) < RAD + 2) continue;
          const [p, l, r] = [px(c, x, y), px(c, x - 1, y), px(c, x + 1, y)].map((v) => v[0] + v[1] + v[2]);
          // a dot: darker or lighter than both its neighbours along the row; or the iris's blue
          if ((p < l - 12 && p < r - 12) || (p > l + 12 && p > r + 12)) k++;
          else if (px(c, x, y)[2] - px(c, x, y)[0] > 30) k++;
        }
      }
      return k;
    };
    // rebuilt: the lash's dotted lower edge went with the iris, the strip it left is plain shade
    const left = composite(out, -5, 0);
    expect(dots(left)).toBe(0);
    // the lash itself stays put and stays lash
    for (let x = CX + 4; x < CX + 10; x++) expect(dist(px(left, x, 14), LASH)).toBeLessThan(20);
    // and at rest the frame is the base (the lash edge's smoothing may shift it a little)
    const rest = composite(out, 0, 0);
    let worst = 0;
    for (let i = 0; i < W * H; i++) for (let k = 0; k < 3; k++) worst = Math.max(worst, Math.abs(rest[i * 3 + k] - base.data[i * 4 + k]));
    expect(worst).toBeLessThan(0.17 * 255);
  });

  it('the hole check skips gaps between lash strands and where a kept-still pixel moved to', () => {
    const w = 12;
    const h = 12;
    const n = w * h;
    // a sprite with no iris at all over a white empty: every pixel well inside the fit is a hole
    const e: RebuiltEye = { rgb: new Float32Array(n * 3), A: new Float32Array(n), E2: new Float32Array(n * 3).fill(1), C: new Float32Array(n).fill(1), L: new Float32Array(n * 3), Os: new Float32Array(n) };
    const Afit = new Float32Array(n);
    for (let y = 3; y < 9; y++) for (let x = 3; x < 9; x++) Afit[y * w + x] = 1;
    const all = holes(e, Afit, 0.9, w, h, [[0, 0]]);
    expect(all).toBe(16);
    const skip = new Uint8Array(n);
    for (let x = 0; x < w; x++) skip[4 * w + x] = 1;
    expect(holes(e, Afit, 0.9, w, h, [[0, 0]], skip)).toBe(12);
    // a kept-still pixel at (5, 5), the iris moved 1 px right: its place plus 4 neighbours, moved
    const still = new Uint8Array(n);
    still[5 * w + 5] = 1;
    expect(holes(e, Afit, 0.9, w, h, [[1, 0]], undefined, still)).toBe(16 - 5);
  });
});
