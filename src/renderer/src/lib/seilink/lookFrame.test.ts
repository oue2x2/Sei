/**
 * 261207 v2: every WorldLink avatar menu preview is framed the same way
 * (head and shoulders, centred on her head), and a picture with no
 * transparency is left alone (the last-resort picture tile).
 */
import { describe, expect, it } from 'vitest';
import { figureCrop } from './lookFrame';

/** An RGBA image, clear except where `solid(x, y)` says. */
function image(w: number, h: number, solid: (x: number, y: number) => boolean): Uint8ClampedArray {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (solid(x, y)) d[(y * w + x) * 4 + 3] = 255;
  return d;
}

/** A bust: a head circle on top of a wider shoulder block, inside a w x h canvas. */
function bust(w: number, h: number, o: { cx: number; top: number; head: number; shoulders: number; bottom: number }) {
  const r = o.head / 2;
  const hy = o.top + r;
  return image(w, h, (x, y) => {
    if ((x - o.cx) ** 2 + (y - hy) ** 2 <= r * r) return true;
    return y >= o.top + o.head * 0.9 && y < o.bottom && Math.abs(x - o.cx) <= o.shoulders / 2;
  });
}

describe('figureCrop', () => {
  it('frames a bust from just above her head, as wide as her shoulders', () => {
    const c = figureCrop(bust(400, 500, { cx: 200, top: 40, head: 120, shoulders: 300, bottom: 500 }), 400, 500);
    expect(c).not.toBeNull();
    // Shoulders are 301 px wide: the square is that plus 6% headroom.
    expect(c!.size).toBe(Math.round(301 / 0.94));
    expect(c!.y).toBe(Math.round(40 - c!.size * 0.06));
    // Centred on the head.
    expect(Math.abs(c!.x + c!.size / 2 - 200)).toBeLessThanOrEqual(1);
  });

  it('gives the same framing to the same figure at any canvas size or position', () => {
    const a = figureCrop(bust(400, 500, { cx: 200, top: 40, head: 120, shoulders: 300, bottom: 500 }), 400, 500)!;
    // Twice the size, shifted right and down, with more clear margin.
    const b = figureCrop(bust(1000, 1200, { cx: 600, top: 200, head: 240, shoulders: 600, bottom: 1200 }), 1000, 1200)!;
    // Head top sits at the same share of the frame, head width at the same share.
    expect((40 - a.y) / a.size).toBeCloseTo((200 - b.y) / b.size, 2);
    expect(120 / a.size).toBeCloseTo(240 / b.size, 2);
  });

  it('centres on the head, not on an arm or hair reaching out to one side', () => {
    const w = 600;
    const h = 600;
    const d = image(w, h, (x, y) => {
      const head = (x - 250) ** 2 + (y - 110) ** 2 <= 60 * 60;
      const body = y >= 160 && Math.abs(x - 250) <= 120;
      const arm = y >= 300 && y < 340 && x >= 370 && x < 580;
      return head || body || arm;
    });
    const c = figureCrop(d, w, h)!;
    expect(Math.abs(c.x + c.size / 2 - 250)).toBeLessThanOrEqual(1);
  });

  it('caps the square at her height for a short wide figure', () => {
    const c = figureCrop(image(500, 300, (x, y) => y >= 100 && y < 200 && x >= 50 && x < 450), 500, 300)!;
    expect(c.size).toBe(Math.round(100 / 0.94));
  });

  it('answers null for a picture with no transparency, or nothing in it', () => {
    expect(figureCrop(image(100, 100, () => true), 100, 100)).toBeNull();
    // A thin clear border (under 2% of the pixels) is still a picture.
    expect(figureCrop(image(100, 100, (x) => x > 0), 100, 100)).toBeNull();
    expect(figureCrop(image(100, 100, () => false), 100, 100)).toBeNull();
    expect(figureCrop(new Uint8ClampedArray(4), 10, 10)).toBeNull();
  });
});
