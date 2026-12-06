import { describe, expect, it } from 'vitest';
import { UserConfigSchema } from './characterSchema';
import { OVERLAY_DEFAULT_PLACE, OVERLAY_PLACES_MAX, overlayPlaceFor, withOverlayPlace } from './overlayPlaces';

const SUI = '0b9e7a62-3c1f-4d7e-9a55-2f4c8d1e6b10';
const LYRA = '1c8f6b73-4d2e-4e8f-8b66-3e5d9f2a7c21';

describe('overlay geometry per companion (261207)', () => {
  it('a companion with no place opens at the default figure box, default corner', () => {
    expect(overlayPlaceFor(undefined, SUI)).toEqual({ ...OVERLAY_DEFAULT_PLACE, pos: null });
    // The legacy top-level geometry (a 76 px portrait tile) is not hers.
    expect(overlayPlaceFor({ size: 76, x: 5, y: 5 } as never, SUI)).toEqual({ ...OVERLAY_DEFAULT_PLACE, pos: null });
  });

  it('keeps each companion at her own place and size', () => {
    let o: { size: number; places?: Record<string, { size: number; width?: number; x?: number; y?: number }> } = { size: 76 };
    o = withOverlayPlace(o, SUI, { size: 300, width: 180, pos: { x: 100.4, y: 40 } });
    o = withOverlayPlace(o, LYRA, { size: 260, width: 260, pos: null });
    expect(o.size).toBe(76);
    expect(o.places?.[SUI]).toEqual({ size: 300, width: 180, x: 100, y: 40 });
    expect(o.places?.[LYRA]).toEqual({ size: 260 });
    expect(overlayPlaceFor(o, SUI)).toEqual({ size: 300, width: 180, pos: { x: 100, y: 40 } });
    expect(overlayPlaceFor(o, LYRA)).toEqual({ size: 260, width: 260, pos: null });
    // Moving her again replaces only her entry.
    o = withOverlayPlace(o, SUI, { size: 300, width: 180, pos: { x: 0, y: 0 } });
    expect(o.places?.[LYRA]).toEqual({ size: 260 });
    expect(o.places?.[SUI]).toEqual({ size: 300, width: 180, x: 0, y: 0 });
  });

  it('clamps sizes and drops broken positions', () => {
    const o = withOverlayPlace({} as { places?: Record<string, { size: number }> }, SUI, { size: 5000, width: 3, pos: null });
    expect(o.places?.[SUI]).toEqual({ size: 1024, width: 48 });
    expect(overlayPlaceFor({ places: { [SUI]: { size: 10, x: Number.NaN, y: 4 } } }, SUI)).toEqual({ size: 48, width: 48, pos: null });
  });

  it('keeps the newest entries only', () => {
    let o: { places?: Record<string, { size: number }> } = {};
    for (let i = 0; i < OVERLAY_PLACES_MAX + 5; i++) o = withOverlayPlace(o, `id-${i}`, { size: 200, width: 200, pos: null });
    const keys = Object.keys(o.places ?? {});
    expect(keys).toHaveLength(OVERLAY_PLACES_MAX);
    expect(keys[keys.length - 1]).toBe(`id-${OVERLAY_PLACES_MAX + 4}`);
    expect(keys).not.toContain('id-0');
  });

  it('the schema keeps places', () => {
    const cfg = UserConfigSchema.parse({ avatar_overlay: { size: 76, places: { [SUI]: { size: 300, width: 180, x: 1, y: 2 } } } });
    expect(overlayPlaceFor(cfg.avatar_overlay, SUI)).toEqual({ size: 300, width: 180, pos: { x: 1, y: 2 } });
  });
});
