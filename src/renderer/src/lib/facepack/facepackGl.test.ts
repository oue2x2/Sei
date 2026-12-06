import { describe, expect, it } from 'vitest';
import { sharpenFor } from './facepackGl';

describe('line sharpening (T641b)', () => {
  it('is off when the pack is drawn smaller than baked, and grows a little with enlargement', () => {
    expect(sharpenFor(0.5)).toBe(0);
    expect(sharpenFor(0.9)).toBe(0);
    expect(sharpenFor(Number.NaN)).toBe(0);
    expect(sharpenFor(1)).toBeCloseTo(0.3);
    expect(sharpenFor(1.25)).toBeCloseTo(0.4);
    expect(sharpenFor(1.5)).toBeCloseTo(0.5);
    expect(sharpenFor(3)).toBeCloseTo(0.5);
  });
});
