/**
 * Pure geometry for the call's character-art backdrop.
 *
 * The art is painted with `background-size: cover`, which is what makes the
 * behaviour the same in both places it is used. On a full-window pane a
 * portrait image is WIDER-limited: cover scales it to the pane's width and it
 * overflows vertically, which is the "fit to width, drag up and down" case. In
 * a narrow split-screen pane the same rule flips to height-driven and the art
 * simply fills the column instead of letterboxing. One rule, no special cases,
 * and vertical drag is available exactly when there is something to scroll to.
 */

/** A width/height pair in pixels. */
export interface Size {
  w: number;
  h: number;
}

/**
 * Vertical overflow, in pixels, of an image painted `cover` into a pane.
 *
 * 0 means the art exactly fits (or is width-cropped instead), so there is
 * nothing to drag. Degenerate sizes return 0 rather than NaN — natural
 * dimensions are 0 until the image decodes.
 */
export function coverOverflowPx(natural: Size, pane: Size): number {
  if (natural.w <= 0 || natural.h <= 0 || pane.w <= 0 || pane.h <= 0) return 0;
  const scale = Math.max(pane.w / natural.w, pane.h / natural.h);
  return Math.max(0, natural.h * scale - pane.h);
}

/**
 * Turn a drag in pixels into a change in `background-position-y` percent.
 *
 * CSS positions the overflow across 0..100%, so one percent is `overflow/100`
 * pixels. Converting back this way makes the art track the cursor 1:1 whatever
 * the image size, instead of a fixed sensitivity that feels wrong at both
 * extremes. Dragging DOWN reveals what is above, hence the negation.
 */
export function dragToPositionDelta(dyPx: number, overflowPx: number): number {
  if (overflowPx <= 0) return 0;
  return (-dyPx / overflowPx) * 100;
}

/** Keep a background-position percentage inside the pane. */
export function clampPosition(pct: number): number {
  return Math.min(100, Math.max(0, pct));
}

/**
 * The framing call tiles use (`object-position: 50% 18%`): the face sits
 * high in a tall portrait, so a slightly-above-centre crop keeps it in a
 * tile or a split column.
 */
export const DEFAULT_BACKDROP_POS = 18;

/**
 * The most of the art's drawn height the default framing may crop off the
 * top: about the headroom a portrait has above the hair.
 */
export const MAX_TOP_CROP_FRACTION = 0.01;

/**
 * 261130 (T595): the starting `background-position-y` for the backdrop.
 *
 * A percentage position crops `pos% x overflow` pixels off the top, so the
 * same 18% that frames a face in a tile cuts far deeper into a wide window,
 * where the overflow is most of the image. A 585x1024 portrait in a
 * 1105x635 call window lost 12% of its height off the top, straight through
 * the forehead. Keep 18% where it crops little, and cap the top crop at
 * MAX_TOP_CROP_FRACTION of the drawn art everywhere else, so the head is
 * never cut in any pane shape. The player can still drag from there.
 */
export function initialBackdropPosition(natural: Size, pane: Size): number {
  const overflow = coverOverflowPx(natural, pane);
  if (overflow <= 0) return DEFAULT_BACKDROP_POS; // no vertical crop at all
  const drawnH = natural.h * Math.max(pane.w / natural.w, pane.h / natural.h);
  const capPct = ((MAX_TOP_CROP_FRACTION * drawnH) / overflow) * 100;
  return clampPosition(Math.min(DEFAULT_BACKDROP_POS, capPct));
}
