import { describe, expect, it } from 'vitest';
import { THUMB_H, THUMB_W } from './signals';
import { pickGridSamples, userGridAnchor, USER_ANCHOR_MAX_AGE_MS } from './gridPick';
import { BUFFER_MS } from '../../../../shared/backseatIpc';

const thumb = (v: number): Uint8ClampedArray => {
  const t = new Uint8ClampedArray(THUMB_W * THUMB_H * 4);
  for (let i = 0; i < t.length; i += 4) {
    t[i] = v;
    t[i + 1] = v;
    t[i + 2] = v;
    t[i + 3] = 255;
  }
  return t;
};

/** A 10 Hz ring ending at `now`, the picture given by `scene(at)`. */
function ring(now: number, scene: (at: number) => number): Array<{ at: number; thumb: Uint8ClampedArray }> {
  const out = [];
  for (let at = now - BUFFER_MS; at <= now; at += 100) out.push({ at, thumb: thumb(scene(at)) });
  return out;
}

describe('pickGridSamples (261213, QA R2)', () => {
  const now = 100_000;

  it('shows a still screen by its NEWEST frame, so the grid is never older than the screen', () => {
    const picked = pickGridSamples(ring(now, () => 80), now);
    expect(picked).toHaveLength(1);
    // The 0.1875 s offset is the newest cell; it used to be the 6 s one.
    expect(now - picked[0].at).toBeLessThan(300);
  });

  it('keeps the newest of each run and a cell per real change', () => {
    // trench until 3.5 s ago, field after
    const picked = pickGridSamples(ring(now, (at) => (at < now - 3_500 ? 40 : 200)), now);
    expect(picked).toHaveLength(2);
    expect(now - picked[0].at).toBeGreaterThan(3_500); // the trench, history
    expect(now - picked[1].at).toBeLessThan(300); // the field, now
  });

  it('opens on the anchor when the player started talking before the oldest offset', () => {
    const anchor = now - 8_000;
    const picked = pickGridSamples(ring(now, (at) => (at < now - 7_000 ? 40 : 200)), now, { anchorAt: anchor });
    expect(Math.abs(picked[0].at - anchor)).toBeLessThanOrEqual(100);
    expect(now - picked[picked.length - 1].at).toBeLessThan(300);
  });

  it('uses the pinned onset frame when the ring no longer reaches the anchor', () => {
    const anchor = now - 15_000;
    const pinned = { at: anchor + 50, thumb: thumb(10) };
    const picked = pickGridSamples(ring(now, () => 200), now, { anchorAt: anchor, pinned });
    expect(picked[0]).toBe(pinned);
    expect(now - picked[picked.length - 1].at).toBeLessThan(300);
  });

  it('ignores a pinned frame from some other moment', () => {
    const pinned = { at: now - 25_000, thumb: thumb(10) };
    const picked = pickGridSamples(ring(now, () => 200), now, { anchorAt: now - 15_000, pinned });
    expect(picked).not.toContain(pinned);
  });
});

describe('userGridAnchor (261213, QA R1 latch)', () => {
  const now = 50_000;
  it('a spoken line opens on its own start, never an earlier arm', () => {
    // A junk blip armed at 24 s; the real question started at 40 s.
    expect(userGridAnchor({ t0: 40_000 }, 24_000, now)).toBe(40_000);
  });
  it('a typed line opens on the first keystroke while it is recent', () => {
    expect(userGridAnchor(undefined, now - 5_000, now)).toBe(now - 5_000);
  });
  it('drops a start that is too old to be about the same moment', () => {
    expect(userGridAnchor(undefined, now - USER_ANCHOR_MAX_AGE_MS - 1, now)).toBeNull();
    expect(userGridAnchor(undefined, null, now)).toBeNull();
  });
});
