/**
 * Backseat HUD signal (261213) — the third local wake, for events that happen
 * in ONE PART of the screen: a kill banner, a loot or achievement toast, a
 * level-up line, a boss health bar sliding in, an alert box.
 *
 * Why the existing arms cannot see these. The colour arm asks "did the picture
 * change a lot", over a 32x18 thumbnail split into 4x3 blocks, against a bar
 * of at least JOLT_COLOR_FLOOR (0.15). Measured on the 261213 QA scenes a kill
 * banner moves that number 0.079, a loot toast 0.058, a level-up 0.069, a city
 * alert 0.072: a banner covers a sliver of one big block, and the block mean
 * divides it down into ordinary camera sway. The gain arm hears the shot, not
 * the banner, and fires before it is drawn. So 0/15 kill banners got a look of
 * their own in that pass.
 *
 * What this arm looks for is the SHAPE of a HUD event rather than its size: a
 * small region that changed against a second ago and has held still since.
 *
 *   - a finer thumbnail (HUD_THUMB_W x HUD_THUMB_H, 64x36) split into 8x6
 *     blocks, so a banner fills a real fraction of a block;
 *   - per block, the change against HUD_LOOKBACK_MS ago ("it is new") MINUS
 *     the change against HUD_SETTLE_MS ago ("it is moving") MINUS the median
 *     change across all blocks ("the camera moved"). A banner that popped in
 *     and stays scores its full change; a pan scores about zero everywhere,
 *     and so does an enemy running across one block, a muzzle flash, or a
 *     video playing, because those are still moving at the short lookback;
 *   - the bar is relative (median + HUD_MAD * MAD of this score over the last
 *     HUD_BASELINE_MS, never below HUD_FLOOR), the colour arm's lesson: no
 *     absolute number is right for a calm and a busy game at once;
 *   - it must be LOCAL: when more than HUD_MAX_FRACTION of the blocks clear
 *     the bar, the whole screen changed, and that is the colour arm's switch;
 *   - a banner that goes away is a change of the same shape as one that
 *     appears. A fire whose block now looks like it did just before the last
 *     fire, within HUD_REVERT_MS, is that banner leaving and is swallowed, so
 *     one event is one look, not two.
 *
 * Pure over explicit state like signals.ts, so the worker, the tests and the
 * offline harnesses run this exact code.
 */

export const HUD_THUMB_W = 64;
export const HUD_THUMB_H = 36;
export const HUD_BLOCK_COLS = 8;
export const HUD_BLOCK_ROWS = 6;
/** "It is new": how far back the before picture is taken. A banner that fades
 *  in over half a second is fully drawn inside this. */
export const HUD_LOOKBACK_MS = 1_200;
/** "It has held": a region still changing against this recent a frame is
 *  motion, not a HUD element. */
export const HUD_SETTLE_MS = 300;
/** Motion is discounted at the ratio of the two lookbacks: a region moving
 *  steadily changes about this many times more over HUD_LOOKBACK_MS than over
 *  HUD_SETTLE_MS, so a slow pan or drift scores near zero, while a step (an
 *  element that appeared and holds) changes once and keeps its full score. */
export const HUD_MOTION_K = 4;
/** How much score history the bar is drawn from. */
export const HUD_BASELINE_MS = 15_000;
/** Bar = median + HUD_MAD * MAD of the trailing score, floored. */
export const HUD_MAD = 6;
/** The absolute floor of the bar (0..1, per-block mean channel distance). */
export const HUD_FLOOR = 0.05;
/** More than this share of blocks over the bar = a whole-screen change. */
export const HUD_MAX_FRACTION = 0.34;
/** No HUD fire while the screen as a whole is changing this much (median
 *  block change over the lookback): that is a cut or a camera swing, the
 *  colour arm's business, and a HUD look on top of its switch look would be
 *  two lines about one moment. */
export const HUD_GLOBAL_MAX = 0.1;
/** Minimum gap between two HUD fires. Short: two different toasts a few
 *  seconds apart are two events. Chatter is capped in main, not here. */
export const HUD_REFRACTORY_MS = 3_000;
/** A fire that restores the pre-change look of the last fire's block within
 *  this long is that element going away, not a new event. */
export const HUD_REVERT_MS = 30_000;
/** How many recent fires the revert check remembers. */
const HUD_FIRES_KEPT = 4;
/** Thumbnails kept: the lookback plus slack. */
const HUD_TRACE_MS = HUD_LOOKBACK_MS + 600;

export interface HudState {
  trace: Array<[number, Uint8ClampedArray]>;
  /** Per-block scores over HUD_BASELINE_MS: [t, one score per block]. */
  scoreTrace: Array<[number, number[]]>;
  lastFireAt: number;
  /** Recent fires, newest last: the picture before and at each, so the same
   *  element going away can be recognised (HUD_REVERT_MS). */
  fires: Array<{ at: number; before: Uint8ClampedArray; after: Uint8ClampedArray }>;
}

export function createHudState(): HudState {
  return { trace: [], scoreTrace: [], lastFireAt: -Infinity, fires: [] };
}

/** Per-block mean channel distance between two RGBA images of w x h, in a
 *  cols x rows split, row-major. The last block in each direction absorbs the
 *  remainder. 0..1. */
export function gridBlockDeltas(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  w: number,
  h: number,
  cols: number,
  rows: number,
): number[] {
  const out: number[] = [];
  const bw = Math.floor(w / cols);
  const bh = Math.floor(h / rows);
  for (let br = 0; br < rows; br++) {
    for (let bc = 0; bc < cols; bc++) {
      let sum = 0;
      let n = 0;
      const x1 = bc === cols - 1 ? w : (bc + 1) * bw;
      const y1 = br === rows - 1 ? h : (br + 1) * bh;
      for (let y = br * bh; y < y1; y++) {
        for (let x = bc * bw; x < x1; x++) {
          const i = (y * w + x) * 4;
          sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
          n++;
        }
      }
      out.push(n ? sum / (n * 3 * 255) : 0);
    }
  }
  return out;
}

function hudBlockDeltas(a: Uint8ClampedArray, b: Uint8ClampedArray): number[] {
  return gridBlockDeltas(a, b, HUD_THUMB_W, HUD_THUMB_H, HUD_BLOCK_COLS, HUD_BLOCK_ROWS);
}

/** One block's mean distance between two HUD thumbnails. */
function blockDistance(a: Uint8ClampedArray, b: Uint8ClampedArray, block: number): number {
  const bw = Math.floor(HUD_THUMB_W / HUD_BLOCK_COLS);
  const bh = Math.floor(HUD_THUMB_H / HUD_BLOCK_ROWS);
  const bc = block % HUD_BLOCK_COLS;
  const br = Math.floor(block / HUD_BLOCK_COLS);
  const x1 = bc === HUD_BLOCK_COLS - 1 ? HUD_THUMB_W : (bc + 1) * bw;
  const y1 = br === HUD_BLOCK_ROWS - 1 ? HUD_THUMB_H : (br + 1) * bh;
  let sum = 0;
  let n = 0;
  for (let y = br * bh; y < y1; y++) {
    for (let x = bc * bw; x < x1; x++) {
      const i = (y * HUD_THUMB_W + x) * 4;
      sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
      n++;
    }
  }
  return n ? sum / (n * 3 * 255) : 0;
}

function med(xs: number[]): number {
  if (!xs.length) return NaN;
  const v = [...xs].sort((p, q) => p - q);
  return v[Math.floor(v.length / 2)];
}

/** Nearest retained thumbnail to `now - ageMs`, only once the trace reaches
 *  back that far (signals.thumbAt's rule). */
function hudThumbAt(st: HudState, now: number, ageMs: number): Uint8ClampedArray | null {
  const target = now - ageMs;
  let best: Uint8ClampedArray | null = null;
  let bestGap = Infinity;
  let reaches = false;
  for (const [t, th] of st.trace) {
    if (t <= target) reaches = true;
    const gap = Math.abs(t - target);
    if (gap < bestGap) {
      bestGap = gap;
      best = th;
    }
  }
  return reaches ? best : null;
}

export interface HudReading {
  /** The firing block's score: new-and-holding change above the screen's own motion. */
  score: number;
  /** Which block (row-major over HUD_BLOCK_COLS x HUD_BLOCK_ROWS). */
  block: number;
  /** Share of blocks whose score cleared their own bar. */
  fraction: number;
  /** The firing block's bar. */
  bar: number;
}

/**
 * Each block's bar: median + HUD_MAD * MAD of THAT block's trailing score,
 * floored. Per block, because motion is not spread evenly: a barn edge
 * swaying in the sky, a minimap, a weapon bobbing at the bottom all score
 * steadily in their own blocks, and one bar for the whole screen would be set
 * by the busiest of them and hide a banner over calm ground.
 */
export function hudBars(st: HudState): number[] {
  const n = HUD_BLOCK_COLS * HUD_BLOCK_ROWS;
  if (st.scoreTrace.length < 8) return new Array<number>(n).fill(HUD_FLOOR);
  const out: number[] = [];
  for (let b = 0; b < n; b++) {
    const xs = st.scoreTrace.map((s) => s[1][b]);
    const m = med(xs);
    const spread = med(xs.map((x) => Math.abs(x - m)));
    out.push(Math.max(HUD_FLOOR, m + HUD_MAD * spread));
  }
  return out;
}

/** Per-block scores for the current thumbnail, or null while the trace is short. */
export function hudScores(
  st: HudState,
  now: number,
  thumb: Uint8ClampedArray,
): { scores: number[]; before: Uint8ClampedArray; global: number } | null {
  const before = hudThumbAt(st, now, HUD_LOOKBACK_MS);
  const recent = hudThumbAt(st, now, HUD_SETTLE_MS);
  const earlier = hudThumbAt(st, now, HUD_LOOKBACK_MS + HUD_SETTLE_MS);
  if (!before || !recent || !earlier) return null;
  const long = hudBlockDeltas(thumb, before);
  const short = hudBlockDeltas(thumb, recent);
  // The region was ALSO still just before the change: an element appearing
  // is a step between two steady pictures. A camera that pans and then stops
  // has the same "changed, now still" shape at the end, but was moving at
  // the start.
  const pre = hudBlockDeltas(before, earlier);
  const global = med(long);
  return {
    scores: long.map((d, i) => d - HUD_MOTION_K * Math.max(short[i], pre[i]) - global),
    before,
    global,
  };
}

/** The reading for the current thumbnail against the current bars (no state change). */
export function hudReading(
  st: HudState,
  now: number,
  thumb: Uint8ClampedArray,
): (HudReading & { before: Uint8ClampedArray; scores: number[]; global: number }) | null {
  const sc = hudScores(st, now, thumb);
  if (!sc) return null;
  const bars = hudBars(st);
  let block = 0;
  let over = 0;
  for (let i = 0; i < sc.scores.length; i++) {
    if (sc.scores[i] >= bars[i]) over++;
    if (sc.scores[i] - bars[i] > sc.scores[block] - bars[block]) block = i;
  }
  return {
    score: sc.scores[block],
    block,
    fraction: over / sc.scores.length,
    bar: bars[block],
    before: sc.before,
    scores: sc.scores,
    global: sc.global,
  };
}

/**
 * Feed one HUD thumbnail (callers throttle to ~10 Hz, like pushThumb) and
 * decide whether a HUD event just landed. Returns the reading when it fires.
 * The bars are read before the current scores join the trace, and the trace
 * is updated before any early return, the same ordering decideJolt relies on.
 */
export function decideHud(st: HudState, now: number, thumb: Uint8ClampedArray): HudReading | null {
  const r = hudReading(st, now, thumb);
  st.trace.push([now, thumb]);
  while (st.trace.length && now - st.trace[0][0] > HUD_TRACE_MS) st.trace.shift();
  if (!r) return null;
  st.scoreTrace.push([now, r.scores]);
  while (st.scoreTrace.length && now - st.scoreTrace[0][0] > HUD_BASELINE_MS) st.scoreTrace.shift();
  // Not enough history for a bar that means anything yet.
  if (st.scoreTrace.length < 20) return null;
  if (r.score < r.bar) return null;
  if (r.fraction > HUD_MAX_FRACTION) return null;
  if (r.global > HUD_GLOBAL_MAX) return null;
  if (now - st.lastFireAt < HUD_REFRACTORY_MS) return null;
  // The element of an earlier fire going away: the firing block had changed
  // at that fire and now looks like it did just before it again.
  for (const f of st.fires) {
    if (now - f.at > HUD_REVERT_MS) continue;
    const changed = blockDistance(f.after, f.before, r.block);
    if (changed >= r.bar && blockDistance(thumb, f.before, r.block) < changed / 3) return null;
  }
  st.lastFireAt = now;
  st.fires.push({ at: now, before: r.before, after: thumb });
  while (st.fires.length > HUD_FIRES_KEPT) st.fires.shift();
  return { score: r.score, block: r.block, fraction: r.fraction, bar: r.bar };
}
