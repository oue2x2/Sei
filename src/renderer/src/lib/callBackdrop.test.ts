/**
 * Vertical pan maths for the character-art call backdrop.
 *
 * The two cases that matter are the two pane shapes the feature actually
 * produces: a wide window holding a portrait (pan available, the point of the
 * feature) and a narrow split-screen column (art fills it, nothing to pan).
 */

import { describe, it, expect } from 'vitest';
import { clampPosition, coverOverflowPx, dragToPositionDelta, initialBackdropPosition, DEFAULT_BACKDROP_POS, MAX_TOP_CROP_FRACTION } from './callBackdrop';

/** A 600x900 portrait, the shape PortraitCropModal's card crop produces. */
const PORTRAIT = { w: 600, h: 900 };

describe('coverOverflowPx', () => {
  it('overflows vertically when a portrait covers a wide window', () => {
    // Width-driven: scale 1600/600 = 2.667, so the art stands 2400 tall in a
    // 900-tall window. This is the "fit to width, drag up and down" case.
    expect(coverOverflowPx(PORTRAIT, { w: 1600, h: 900 })).toBeCloseTo(1500, 6);
  });

  it('has nothing to pan when the art is proportionally taller than the pane', () => {
    // A narrow split column: cover goes height-driven instead, so the art
    // fills it exactly and gets cropped left/right, not top/bottom.
    expect(coverOverflowPx(PORTRAIT, { w: 400, h: 900 })).toBe(0);
  });

  it('is zero rather than NaN before the image has decoded', () => {
    expect(coverOverflowPx({ w: 0, h: 0 }, { w: 800, h: 600 })).toBe(0);
    expect(coverOverflowPx(PORTRAIT, { w: 0, h: 0 })).toBe(0);
  });
});

describe('dragToPositionDelta', () => {
  it('tracks the cursor: a drag of the whole overflow spans the whole range', () => {
    expect(dragToPositionDelta(-1500, 1500)).toBeCloseTo(100, 6);
  });

  it('reveals what is above when dragged down', () => {
    expect(dragToPositionDelta(50, 1000)).toBeLessThan(0);
  });

  it('does nothing when there is no overflow', () => {
    expect(dragToPositionDelta(200, 0)).toBe(0);
  });
});

describe('clampPosition', () => {
  it('keeps the art inside the pane', () => {
    expect(clampPosition(-20)).toBe(0);
    expect(clampPosition(140)).toBe(100);
    expect(clampPosition(50)).toBe(50);
  });
});

describe('initialBackdropPosition (261130 T595)', () => {
  /** Pixels of the drawn art cropped off the top at a position. */
  const topCropFraction = (natural: { w: number; h: number }, pane: { w: number; h: number }, pos: number): number => {
    const drawnH = natural.h * Math.max(pane.w / natural.w, pane.h / natural.h);
    return ((pos / 100) * coverOverflowPx(natural, pane)) / drawnH;
  };
  const TALL = { w: 585, h: 1024 };

  it('the beta.8 case: a tall portrait in the default 1180x720 window keeps the head', () => {
    // The backdrop pane measured ~1105x635. At 18% it cropped ~12% of the
    // art off the top, through the forehead.
    const pane = { w: 1105, h: 635 };
    expect(topCropFraction(TALL, pane, 18)).toBeGreaterThan(0.11);
    const pos = initialBackdropPosition(TALL, pane);
    expect(pos).toBeLessThan(5);
    expect(topCropFraction(TALL, pane, pos)).toBeLessThanOrEqual(MAX_TOP_CROP_FRACTION + 1e-9);
  });

  it('never crops more than the cap off the top, whatever the pane shape', () => {
    for (const pane of [{ w: 1920, h: 1000 }, { w: 1105, h: 635 }, { w: 800, h: 700 }, { w: 550, h: 635 }, { w: 2560, h: 900 }]) {
      const pos = initialBackdropPosition(TALL, pane);
      expect(topCropFraction(TALL, pane, pos)).toBeLessThanOrEqual(MAX_TOP_CROP_FRACTION + 1e-9);
    }
  });

  it('keeps the 18% framing where it crops little, and with nothing to pan', () => {
    // A near-portrait pane: 18% of a small overflow is under the cap.
    expect(initialBackdropPosition(TALL, { w: 560, h: 900 })).toBe(DEFAULT_BACKDROP_POS);
    // Narrow split column: height-driven, no vertical overflow.
    expect(initialBackdropPosition(PORTRAIT, { w: 400, h: 900 })).toBe(DEFAULT_BACKDROP_POS);
  });

  it('is a usable number before the image decodes', () => {
    expect(initialBackdropPosition({ w: 0, h: 0 }, { w: 1105, h: 635 })).toBe(DEFAULT_BACKDROP_POS);
  });
});
