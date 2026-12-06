import { describe, expect, it } from 'vitest';
import { conicDist, fillHoles, fitConic, flood8, percentile, refineIrisSprite, type RgbaImage } from './irisMatte';

/**
 * A synthetic eye like a baked iris layer: eye white with a dark iris disc in
 * an almond opening; the sprite's alpha is the iris widened by a soft 4 px
 * band coloured like the eye white (the bake's halo), the empty eye is all
 * eye white, the clip is the opening.
 */
const W = 48;
const H = 36;
const CX = 24;
const CY = 18;
const RAD = 9;
const WHITE = [235, 232, 240];
const IRIS = [70, 60, 140];
function eye(opts: { iris?: number[] } = {}): { base: RgbaImage; sprite: RgbaImage; empty: RgbaImage; clip: RgbaImage } {
  const iris = opts.iris ?? IRIS;
  const img = () => ({ data: new Uint8ClampedArray(W * H * 4), width: W, height: H });
  const base = img();
  const sprite = img();
  const empty = img();
  const clip = img();
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const open = ((x - CX) / 20) ** 2 + ((y - CY) / 13) ** 2 <= 1;
      const r = Math.hypot(x - CX, y - CY);
      const cover = Math.min(1, Math.max(0, RAD + 0.5 - r)); // the iris, anti-aliased
      const skin = [240, 200, 180];
      const under = open ? WHITE : skin;
      const shown = open ? cover : 0;
      for (let k = 0; k < 3; k++) {
        base.data[i + k] = Math.round(iris[k] * shown + under[k] * (1 - shown));
        empty.data[i + k] = under[k];
        // the halo: the sprite carries the base's colours out to RAD + 4, fading
        sprite.data[i + k] = base.data[i + k];
      }
      base.data[i + 3] = 255;
      empty.data[i + 3] = 255;
      sprite.data[i + 3] = Math.round(255 * Math.min(1, Math.max(0, (RAD + 4 - r) / 4)));
      clip.data[i + 3] = open ? 255 : 0;
    }
  }
  return { base, sprite, empty, clip };
}
const alphaAt = (img: { data: Uint8ClampedArray }, x: number, y: number) => img.data[(y * W + x) * 4 + 3];

describe('iris matte (T641b)', () => {
  it('helpers: percentile is numpy-linear, flood is 8-connected, holes fill, a circle fits as a conic', () => {
    expect(percentile([4, 1, 3, 2], 50)).toBe(2.5);
    expect(percentile([0, 10], 75)).toBe(7.5);
    const m = new Uint8Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    const s = new Uint8Array([1, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(Array.from(flood8(m, s, 3, 3))).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    const ring = new Uint8Array([1, 1, 1, 1, 0, 1, 1, 1, 1]);
    expect(Array.from(fillHoles(ring, 3, 3))).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1]);
    const xs: number[] = [];
    const ys: number[] = [];
    for (let k = 0; k < 24; k++) xs.push(5 * Math.cos(k / 3.8)), ys.push(5 * Math.sin(k / 3.8));
    const p = fitConic(xs, ys)!;
    expect(conicDist(p, 5, 0)).toBeCloseTo(0, 6);
    // first order: about right near the curve
    expect(conicDist(p, 7, 0)).toBeGreaterThan(1.5);
    expect(conicDist(p, 7, 0)).toBeLessThan(2.1);
    expect(conicDist(p, 0, 0)).toBeLessThan(0);
  });

  it('cuts the eye-white halo off the sprite: alpha hugs the iris, the rest frame still matches the base', () => {
    const { base, sprite, empty, clip } = eye();
    const { data, refined } = refineIrisSprite(base, sprite, empty, clip, [[0, 0, W, H]]);
    expect(refined).toBe(1);
    const out = { data };
    // the baked halo reached 3 px past the iris; the new edge is within ~1.5 px
    expect(alphaAt(sprite, CX + RAD + 2, CY)).toBeGreaterThan(80);
    expect(alphaAt(out, CX + RAD + 2, CY)).toBe(0);
    expect(alphaAt(out, CX - RAD - 2, CY)).toBe(0);
    expect(alphaAt(out, CX, CY + RAD + 2)).toBe(0);
    expect(alphaAt(out, CX + RAD - 2, CY)).toBe(255);
    expect(alphaAt(out, CX, CY)).toBe(255);
    // the iris over the empty eye at rest is the base, to rounding
    let worst = 0;
    for (let i = 0; i < W * H; i++) {
      const a = data[i * 4 + 3] / 255;
      for (let k = 0; k < 3; k++) {
        const v = data[i * 4 + k] * a + empty.data[i * 4 + k] * (1 - a);
        if (clip.data[i * 4 + 3] === 255) worst = Math.max(worst, Math.abs(v - base.data[i * 4 + k]));
      }
    }
    expect(worst).toBeLessThan(6);
  });

  it('keeps the baked sprite when it cannot tell iris from eye white', () => {
    const { base, sprite, empty, clip } = eye({ iris: [225, 222, 230] });
    const { data, refined } = refineIrisSprite(base, sprite, empty, clip, [[0, 0, W, H]]);
    expect(refined).toBe(0);
    expect(data).toEqual(sprite.data);
  });

  it('only touches the eye rects, clamped to the image', () => {
    const { base, sprite, empty, clip } = eye();
    const { data, refined } = refineIrisSprite(base, sprite, empty, clip, [[-10, -10, W + 10, H + 10], [0, 0, 2, 2]]);
    expect(refined).toBe(1);
    expect(data.length).toBe(sprite.data.length);
  });
});
