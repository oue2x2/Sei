/**
 * 261207 (T641, product call (261120): "the floating overlay keeps its own
 * position and size, remembered per companion"). The avatar overlay window's
 * geometry per companion, pure (main/callOverlay.ts reads and writes it).
 *
 * `UserConfig.avatar_overlay.places[characterId] = {size, width?, x?, y?}`:
 * the tile height, the tile width (absent = square), and the window origin the
 * user dragged it to (absent = the default corner). A companion with no entry
 * opens at the default figure box in the default corner. The old top-level
 * `size` / `width` / `x` / `y` (one geometry for every tile, from before the
 * overlay was WorldLink's) is never read for a figure: its 76 px portrait
 * tile would draw her as a thumbnail.
 */

export interface OverlayPlace {
  size: number;
  width?: number;
  x?: number;
  y?: number;
}

/** A floating figure's default box (a standing figure: taller than wide). */
export const OVERLAY_DEFAULT_PLACE: Readonly<{ size: number; width: number }> = { size: 220, width: 150 };
export const OVERLAY_TILE_MIN = 48;
export const OVERLAY_TILE_MAX = 1024;
/** At most this many companions keep a place (oldest dropped first: insertion order). */
export const OVERLAY_PLACES_MAX = 32;

function clampTile(n: number): number {
  return Math.min(OVERLAY_TILE_MAX, Math.max(OVERLAY_TILE_MIN, Math.round(n)));
}

/** Her saved geometry, clamped, or the default box with no position. */
export function overlayPlaceFor(
  overlay: { places?: Record<string, OverlayPlace> } | null | undefined,
  characterId: string,
): { size: number; width: number; pos: { x: number; y: number } | null } {
  const p = overlay?.places?.[characterId];
  if (!p || !Number.isFinite(p.size)) return { size: OVERLAY_DEFAULT_PLACE.size, width: OVERLAY_DEFAULT_PLACE.width, pos: null };
  const size = clampTile(p.size);
  const width = clampTile(typeof p.width === 'number' && Number.isFinite(p.width) ? p.width : p.size);
  const pos = typeof p.x === 'number' && typeof p.y === 'number' && Number.isFinite(p.x) && Number.isFinite(p.y) ? { x: Math.round(p.x), y: Math.round(p.y) } : null;
  return { size, width, pos };
}

/**
 * The overlay config with her geometry written (the rest kept). Width equal
 * to size is dropped (square); no position = default corner. The map keeps
 * its newest OVERLAY_PLACES_MAX entries.
 */
export function withOverlayPlace<O extends { places?: Record<string, OverlayPlace> }>(
  overlay: O,
  characterId: string,
  g: { size: number; width: number; pos: { x: number; y: number } | null },
): O {
  const size = clampTile(g.size);
  const width = clampTile(g.width);
  const place: OverlayPlace = {
    size,
    ...(width !== size ? { width } : {}),
    ...(g.pos ? { x: Math.round(g.pos.x), y: Math.round(g.pos.y) } : {}),
  };
  const { [characterId]: _old, ...others } = overlay.places ?? {};
  const keys = Object.keys(others);
  const keep = keys.slice(Math.max(0, keys.length - (OVERLAY_PLACES_MAX - 1)));
  const places: Record<string, OverlayPlace> = {};
  for (const k of keep) places[k] = others[k]!;
  places[characterId] = place;
  return { ...overlay, places };
}
