/**
 * The iris layer rebuilt per eye at load (T641b, 261207): sprite, empty eye,
 * clip and a line overlay, from the base and the baked layer.
 *
 * Why: the baked empty eye is not clean. Where the base shows eye white it
 * often holds the bake's guess at what lies under the iris, and that guess
 * can be beige skin or a smeared lid line (Sui's left eye: a beige triangle
 * between the iris and the hair strand, outlined in white, which shows as
 * soon as the iris looks aside). Tightening the sprite's matte alone
 * (irisMatte.ts) cannot hide it, because it is the layer under the sprite.
 *
 * Per eye this:
 * - finds the lines in front of the eye (lash, lid line, hair strands): dark
 *   base pixels the bake left alone, joined to the outside of the opening;
 * - fits the iris as an ellipse through its rim (a deterministic RANSAC, so
 *   a strand or lash touching the rim does not pull the fit);
 * - rebuilds the empty eye under the iris as a smooth fit of the visible eye
 *   white, shaded under the upper lash;
 * - cuts the sprite to the ellipse (plus the rim's anti-aliasing, its light
 *   halo a few px wide, flecks of its edge, and iris running on under a
 *   crossing line), un-mixed from the new empty on its soft edge, where the
 *   empty shows the lid just outside the opening rather than iris;
 * - moves the lines' darkness over the iris to a static overlay in the line's
 *   own colour, drawn above the moving iris, so the lines stay put and no
 *   iris (or iris-blue fringe) stays behind them; the lash's lower edge on
 *   the opening's soft edge, a mix of lash and iris, counts as line over
 *   iris too.
 *
 * Two checks keep the baked layer (or the tight matte, irisMatte.ts) when an
 * eye cannot be rebuilt cleanly (then for both eyes): the rest frame must come out as the base
 * (REST_MAX), and moved to the ends of its range the iris may show almost no
 * eye white through itself (HOLE_MAX: a line the fit took for a hole, a dark
 * band it took for iris). Deterministic; RGBA bytes in, RGBA bytes out
 * (vitest, no DOM). Prototype and pack sweeps: the T641b notes.
 */
import { erode, fillHoles, fitConic, conicDist, flood8, percentile, type Rect, type RgbaImage } from './irisMatte';

/** The empty equal to the base within this (0..1): the bake left the pixel alone, it is not iris. */
const U_TOL = 0.1;
/** Worst pixel (0..1, any channel) of the rebuilt rest frame against the base. */
const REST_MAX = 0.05;
/** Eye-white pixels that may show through the moved iris at any end of its range. */
const HOLE_MAX = 2;
/** Eye white right under the upper lash: this much of the way to its shadow colour, fading over 4 px. */
const SHADE = 0.85;
/** How far (px) the iris alpha's half line sits outside the fitted rim. */
const GROW = 0.75;
/** Line coverage below this stays with the iris (no overlay). */
const OS_MIN = 0.1;
/** 3x3 mean passes over the shade under the lash. */
const SHADE_BLUR = 2;
/** The soft edge shows the lid only where the base is this much darker than the eye white. */
const SOFT_DARK = 0.1;
/** A lash-edge pixel counts as line over iris when the two colours mix to it within this. */
const LINE_IRIS_TOL = 0.06;

type Mask = Uint8Array;
const lum3 = (r: number, g: number, b: number): number => 0.299 * r + 0.587 * g + 0.114 * b;
const ramp = (x: number, lo: number, hi: number): number => Math.min(1, Math.max(0, (x - lo) / Math.max(hi - lo, 1e-6)));
const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/** 4-neighbour dilation, `r` times. */
export function dilate(m: Mask, w: number, h: number, r = 1): Mask {
  let cur = m;
  for (let k = 0; k < r; k++) {
    const g = new Uint8Array(cur);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (g[i]) continue;
        if ((x > 0 && cur[i - 1]) || (x < w - 1 && cur[i + 1]) || (y > 0 && cur[i - w]) || (y < h - 1 && cur[i + w])) g[i] = 1;
      }
    }
    cur = g;
  }
  return cur;
}

/** Onion-peel distance (4-neighbour steps) from `known`, `cap` where never reached. */
export function steps(known: Mask, w: number, h: number, cap = 12): Float32Array {
  const d = new Float32Array(w * h);
  let cur: Mask = new Uint8Array(known);
  for (let i = 0; i < w * h; i++) d[i] = known[i] ? 0 : cap;
  for (let s = 1; s < cap; s++) {
    const nxt = dilate(cur, w, h, 1);
    let any = false;
    for (let i = 0; i < w * h; i++) {
      if (nxt[i] && !cur[i]) (d[i] = s), (any = true);
    }
    if (!any) break;
    cur = nxt;
  }
  return d;
}

/**
 * `need` pixels filled from `known` ones (RGB, 3 floats a pixel): onion peel,
 * each new pixel the mean of its known 8-neighbours (the edge repeats).
 * Returns the filled image and which pixels it reached.
 */
export function growFill(rgb: Float32Array, known: Mask, need: Mask, w: number, h: number, iters = 80): { rgb: Float32Array; ok: Mask } {
  const out = new Float32Array(rgb);
  const ok = new Uint8Array(known);
  for (let it = 0; it < iters; it++) {
    const add: number[] = [];
    const val: number[] = [];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (!need[i] || ok[i]) continue;
        let c = 0;
        let r = 0;
        let g = 0;
        let b = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const j = Math.min(h - 1, Math.max(0, y + dy)) * w + Math.min(w - 1, Math.max(0, x + dx));
            if (!ok[j]) continue;
            c++;
            r += out[j * 3];
            g += out[j * 3 + 1];
            b += out[j * 3 + 2];
          }
        }
        if (c) add.push(i), val.push(r / c, g / c, b / c);
      }
    }
    if (!add.length) break;
    for (let k = 0; k < add.length; k++) {
      const i = add[k];
      out[i * 3] = val[k * 3];
      out[i * 3 + 1] = val[k * 3 + 1];
      out[i * 3 + 2] = val[k * 3 + 2];
      ok[i] = 1;
    }
  }
  return { rgb: out, ok };
}

/** Solve the small dense system M x = v (Gauss-Jordan, partial pivot); null when singular. */
function solve(M: number[][], v: number[]): number[] | null {
  const n = v.length;
  const A = M.map((row, i) => [...row, v[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    if (Math.abs(A[piv][col]) < 1e-12) return null;
    [A[col], A[piv]] = [A[piv], A[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = A[r][col] / A[col][col];
      for (let j = col; j <= n; j++) A[r][j] -= f * A[col][j];
    }
  }
  return A.map((row, i) => row[n] / row[i]);
}

/**
 * The eye white under the iris: a smooth fit (plane plus a vertical curve) of
 * the visible eye white (`white`), plus those pixels' own detail fading out
 * within a few px of them; the visible pixels keep their colour.
 */
export function whiteFill(B: Float32Array, white: Mask, need: Mask, w: number, h: number): Float32Array | null {
  const n = w * h;
  const s = Math.max(w, h);
  const basis = (i: number): number[] => {
    const x = (i % w) / s;
    const y = Math.floor(i / w) / s;
    return [1, x, y, y * y];
  };
  let k: Mask = new Uint8Array(white);
  const P = new Float32Array(n * 3);
  for (let round = 0; round < 3; round++) {
    const M = [0, 1, 2, 3].map(() => [0, 0, 0, 0]);
    const v = [0, 1, 2].map(() => [0, 0, 0, 0]);
    let cnt = 0;
    for (let i = 0; i < n; i++) {
      if (!k[i]) continue;
      cnt++;
      const r = basis(i);
      for (let a = 0; a < 4; a++) {
        for (let b = 0; b < 4; b++) M[a][b] += r[a] * r[b];
        for (let ch = 0; ch < 3; ch++) v[ch][a] += r[a] * B[i * 3 + ch];
      }
    }
    if (cnt < 8) return null;
    const coef = v.map((vc) => solve(M, vc));
    if (coef.some((c) => !c)) return null;
    for (let i = 0; i < n; i++) {
      const r = basis(i);
      for (let ch = 0; ch < 3; ch++) {
        const c = coef[ch]!;
        P[i * 3 + ch] = c[0] * r[0] + c[1] * r[1] + c[2] * r[2] + c[3] * r[3];
      }
    }
    const res = new Float32Array(n);
    const rw: number[] = [];
    for (let i = 0; i < n; i++) {
      res[i] = Math.max(Math.abs(P[i * 3] - B[i * 3]), Math.abs(P[i * 3 + 1] - B[i * 3 + 1]), Math.abs(P[i * 3 + 2] - B[i * 3 + 2]));
      if (white[i]) rw.push(res[i]);
    }
    const cut = Math.max(0.02, percentile(rw, 80));
    k = new Uint8Array(n);
    for (let i = 0; i < n; i++) k[i] = white[i] && res[i] <= cut ? 1 : 0;
  }
  const lo = [0, 0, 0];
  const hi = [0, 0, 0];
  for (let ch = 0; ch < 3; ch++) {
    const vals: number[] = [];
    for (let i = 0; i < n; i++) if (white[i]) vals.push(B[i * 3 + ch]);
    lo[ch] = percentile(vals, 5);
    hi[ch] = percentile(vals, 95);
  }
  for (let i = 0; i < n; i++) for (let ch = 0; ch < 3; ch++) P[i * 3 + ch] = Math.min(hi[ch], Math.max(lo[ch], P[i * 3 + ch]));
  let wi = erode(white, w, h, 1);
  let wiN = 0;
  for (let i = 0; i < n; i++) wiN += wi[i];
  if (wiN < 8) wi = white;
  const resid = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    if (!wi[i]) continue;
    for (let ch = 0; ch < 3; ch++) resid[i * 3 + ch] = Math.min(0.08, Math.max(-0.08, B[i * 3 + ch] - P[i * 3 + ch]));
  }
  const g = growFill(resid, wi, need, w, h);
  const d = steps(wi, w, h);
  const F = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const f = Math.exp(-d[i] / 1.5);
    for (let ch = 0; ch < 3; ch++) F[i * 3 + ch] = white[i] ? B[i * 3 + ch] : P[i * 3 + ch] + (g.ok[i] ? g.rgb[i * 3 + ch] : 0) * f;
  }
  return F;
}

/** Centre near the origin (the core's centre) and semi-axes 2..size px. */
function ellipseSane(q: number[], size: number): boolean {
  const [a, b, c, d, e] = q;
  const det = a * c - (b * b) / 4;
  if (Math.abs(det) < 1e-12) return false;
  // [[a, b/2], [b/2, c]] [cx, cy] = [-d/2, -e/2]
  const cx = ((-d / 2) * c - (b / 2) * (-e / 2)) / det;
  const cy = (a * (-e / 2) - (b / 2) * (-d / 2)) / det;
  const k = 1 + a * cx * cx + b * cx * cy + c * cy * cy + d * cx + e * cy;
  if (k <= 0) return false;
  const tr = a + c;
  const disc = Math.sqrt(Math.max(0, ((a - c) / 2) ** 2 + (b / 2) ** 2));
  const e1 = tr / 2 - disc;
  const e2 = tr / 2 + disc;
  if (e1 <= 0 || e2 <= 0) return false;
  const axMin = Math.sqrt(k / e2);
  const axMax = Math.sqrt(k / e1);
  return Math.hypot(cx, cy) < size / 4 && axMin >= 2 && axMax <= size;
}

const isEllipse = (p: number[] | null): p is number[] => !!p && p[1] * p[1] - 4 * p[0] * p[2] < 0 && p[0] > 0;

/**
 * The ellipse through the most rim points: 5-point fits drawn from a fixed
 * sequence (deterministic), so a hair strand or lid line touching the iris
 * does not pull the fit.
 */
export function ransacEllipse(X: number[], Y: number[], size: number, iters = 300, tol = 1): number[] | null {
  const n = X.length;
  if (n < 5) return null;
  let st = 12345;
  let best: number[] | null = null;
  let bn = 0;
  for (let it = 0; it < iters; it++) {
    const idx: number[] = [];
    while (idx.length < 5) {
      st = (Math.imul(st, 1103515245) + 12345) & 0x7fffffff;
      const k = st % n;
      if (!idx.includes(k)) idx.push(k);
    }
    const q = fitConic(
      idx.map((j) => X[j]),
      idx.map((j) => Y[j]),
    );
    if (!isEllipse(q) || !ellipseSane(q, size)) continue;
    let m = 0;
    for (let j = 0; j < n; j++) if (Math.abs(conicDist(q, X[j], Y[j])) <= tol) m++;
    if (m > bn) (bn = m), (best = q);
  }
  return bn >= 8 ? best : null;
}

/** `a` (k values a pixel) moved by (dx, dy) whole px, zeros shifted in. */
function shift(a: Float32Array, k: number, w: number, h: number, dx: number, dy: number): Float32Array {
  const out = new Float32Array(a.length);
  for (let y = 0; y < h; y++) {
    const sy = y - dy;
    if (sy < 0 || sy >= h) continue;
    for (let x = 0; x < w; x++) {
      const sx = x - dx;
      if (sx < 0 || sx >= w) continue;
      for (let c = 0; c < k; c++) out[(y * w + x) * k + c] = a[(sy * w + sx) * k + c];
    }
  }
  return out;
}

/** One eye rebuilt: all 0..1 floats over the eye's window. */
export interface RebuiltEye {
  /** The sprite's colour (3 a pixel) and alpha. */
  rgb: Float32Array;
  A: Float32Array;
  /** The empty eye (3 a pixel, opaque). */
  E2: Float32Array;
  /** The clip's alpha. */
  C: Float32Array;
  /** The line overlay's colour (3 a pixel) and alpha. */
  L: Float32Array;
  Os: Float32Array;
}

/**
 * One eye: `B` the base, `S` the sprite, `E` the empty eye (as drawn: RGBA,
 * its alpha over the base), `C` the clip's alpha, all the eye's window (w x h,
 * RGBA bytes; C one byte a pixel). `moves` are the sprite's whole-px offsets
 * at the ends of its range, for the hole check. Null keeps the baked layer.
 */
export function rebuildEye(Bb: Uint8ClampedArray, S: Uint8ClampedArray, Eb: Uint8ClampedArray, Cb: Uint8Array, w: number, h: number, moves: readonly (readonly [number, number])[]): RebuiltEye | null {
  const n = w * h;
  const B = new Float32Array(n * 3);
  const E = new Float32Array(n * 3);
  const a0 = new Float32Array(n);
  let C = new Float32Array(n);
  const Yb = new Float32Array(n);
  const Ye = new Float32Array(n);
  const open = new Uint8Array(n);
  let core = new Uint8Array(n);
  let coreN = 0;
  for (let i = 0; i < n; i++) {
    const ea = Eb[i * 4 + 3] / 255;
    for (let k = 0; k < 3; k++) {
      B[i * 3 + k] = Bb[i * 4 + k] / 255;
      E[i * 3 + k] = (Eb[i * 4 + k] / 255) * ea + B[i * 3 + k] * (1 - ea);
    }
    a0[i] = S[i * 4 + 3] / 255;
    C[i] = Cb[i] / 255;
    Yb[i] = lum3(B[i * 3], B[i * 3 + 1], B[i * 3 + 2]);
    Ye[i] = lum3(E[i * 3], E[i * 3 + 1], E[i * 3 + 2]);
    open[i] = C[i] >= 0.5 ? 1 : 0;
    if (a0[i] >= 0.98 && open[i]) (core[i] = 1), coreN++;
  }
  if (coreN < 12) return null;
  const irisL: number[] = [];
  const ringL: number[] = [];
  for (let i = 0; i < n; i++) {
    if (core[i]) irisL.push(Yb[i]);
    if (open[i] && a0[i] < 0.02) ringL.push(Ye[i]);
  }
  if (ringL.length < 8) return null;
  const Lir = percentile(irisL, 50);
  const Lsc = percentile(ringL, 75);
  if (Lsc - Lir < 0.12) return null;
  const thr = Lir + 0.5 * (Lsc - Lir);
  // the lines in front of the eye (lash, lid line, hair strands): pixels clearly darker than the eye
  // white that the bake left alone (empty == base), joined to the outside of the opening
  const Lline = percentile(Array.from(Yb), 2);
  const tl = Lline + 0.6 * (Lsc - Lline);
  const free = new Uint8Array(n);
  const cand = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    free[i] = Math.max(Math.abs(E[i * 3] - B[i * 3]), Math.abs(E[i * 3 + 1] - B[i * 3 + 1]), Math.abs(E[i * 3 + 2] - B[i * 3 + 2])) < U_TOL ? 1 : 0;
    cand[i] = Yb[i] < tl && free[i] ? 1 : 0;
  }
  const openD = dilate(open, w, h, 1);
  const seeds = new Uint8Array(n);
  for (let i = 0; i < n; i++) seeds[i] = cand[i] && !openD[i] ? 1 : 0;
  const O = flood8(cand, seeds, w, h);
  const near = dilate(O, w, h, 1);
  coreN = 0;
  for (let i = 0; i < n; i++) (core[i] = core[i] && !near[i] ? 1 : 0), (coreN += core[i]);
  if (coreN < 12) return null;
  // the iris region and its rim, 2 px in from the opening's edge and clear of the lines
  const dark = new Uint8Array(n);
  for (let i = 0; i < n; i++) dark[i] = Yb[i] < thr && a0[i] > 0.02 && open[i] && !near[i] ? 1 : 0;
  const reach = flood8(dark, core, w, h);
  for (let i = 0; i < n; i++) reach[i] |= core[i];
  const R = fillHoles(reach, w, h);
  const Rin = erode(R, w, h, 1);
  const inner = erode(open, w, h, 2);
  const O2 = dilate(O, w, h, 2);
  const ex: number[] = [];
  const ey: number[] = [];
  let ox = 0;
  let oy = 0;
  let rN = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (core[i]) (ox += x), (oy += y);
      if (R[i]) rN++;
      if (R[i] && !Rin[i] && inner[i] && !O2[i]) ex.push(x), ey.push(y);
    }
  }
  if (ex.length < 12) return null;
  ox /= coreN;
  oy /= coreN;
  const X = ex.map((v) => v - ox);
  const Y = ey.map((v) => v - oy);
  let p = ransacEllipse(X, Y, Math.max(w, h));
  if (!p) return null;
  let keep = X.map((x, j) => Math.abs(conicDist(p!, x, Y[j])) <= 1);
  for (let round = 0; round < 4; round++) {
    const kx: number[] = [];
    const ky: number[] = [];
    for (let j = 0; j < X.length; j++) if (keep[j]) kx.push(X[j]), ky.push(Y[j]);
    if (kx.length < 8) return null;
    const q = fitConic(kx, ky);
    if (!isEllipse(q)) return null;
    p = q;
    const r = X.map((x, j) => Math.abs(conicDist(q, x, Y[j])));
    const cut = Math.max(1, percentile(r.filter((_, j) => keep[j]), 80));
    keep = r.map((v) => v <= cut);
  }
  let A = new Float32Array(n);
  let insideN = 0;
  let coreIn = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      A[i] = clamp01(0.5 - (conicDist(p, x - ox, y - oy) - GROW));
      if (A[i] > 0) insideN++;
      if (core[i] && A[i] >= 0.5) coreIn++;
    }
  }
  if (coreIn < 0.8 * coreN || insideN > 3 * Math.max(1, rN)) return null;
  const Afit = new Float32Array(A);
  const ins = (): Mask => {
    const m = new Uint8Array(n);
    for (let i = 0; i < n; i++) m[i] = A[i] > 0 ? 1 : 0;
    return m;
  };
  const atLeast = (v: number): Mask => {
    const m = new Uint8Array(n);
    for (let i = 0; i < n; i++) m[i] = A[i] >= v ? 1 : 0;
    return m;
  };
  let inside = ins();
  // the visible eye white (away from the iris and the lines), filled in under the iris
  const insideD1 = dilate(inside, w, h, 1);
  const white = new Uint8Array(n);
  let whiteN = 0;
  const bright = thr + 0.5 * (Lsc - thr);
  for (let i = 0; i < n; i++) (white[i] = open[i] && !insideD1[i] && !near[i] && Yb[i] >= bright ? 1 : 0), (whiteN += white[i]);
  if (whiteN < 8) return null;
  const need = dilate(inside, w, h, 4);
  let F = whiteFill(B, white, need, w, h);
  if (!F) return null;
  // the ellipse runs on under the lids: keep the part reachable from the iris without crossing a line;
  // a line crossing the iris (a strand, the lash's shadow) hides iris, so the iris runs on under it
  const visM = new Uint8Array(n);
  for (let i = 0; i < n; i++) visM[i] = inside[i] && !near[i] && C[i] > 0.02 ? 1 : 0;
  const vis = flood8(visM, core, w, h);
  const fitM = new Uint8Array(n);
  for (let i = 0; i < n; i++) fitM[i] = Afit[i] >= 0.5 ? 1 : 0;
  const fitIn = erode(fitM, w, h, 2);
  const visD = dilate(vis, w, h, 1);
  const cross = new Uint8Array(n);
  const crossOrVis = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    cross[i] = near[i] && fitIn[i] && C[i] >= 0.98 && visD[i] ? 1 : 0;
    crossOrVis[i] = cross[i] | vis[i];
  }
  const crossReach = flood8(crossOrVis, vis, w, h);
  for (let i = 0; i < n; i++) if (!vis[i] && !(crossReach[i] && cross[i])) A[i] = 0;
  inside = ins();
  // pixels round the ellipse that are a mix of the iris next to them and the eye white (the rim drawn
  // a little past the fit, anti-aliasing) move with the iris; a pixel the mix can't explain stays put
  const solid0 = new Uint8Array(n);
  for (let i = 0; i < n; i++) solid0[i] = A[i] >= 0.999 && !near[i] && open[i] ? 1 : 0;
  const KG = growFill(B, solid0, dilate(inside, w, h, 3), w, h);
  const K = KG.rgb;
  const okK = KG.ok;
  const aMix = new Float32Array(n);
  const mix = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    let num = 0;
    let den = 0;
    for (let k = 0; k < 3; k++) {
      const d = K[i * 3 + k] - F[i * 3 + k];
      num += (B[i * 3 + k] - F[i * 3 + k]) * d;
      den += d * d;
    }
    const a = clamp01(num / Math.max(den, 1e-4));
    aMix[i] = a;
    let res = 0;
    for (let k = 0; k < 3; k++) res = Math.max(res, Math.abs(B[i * 3 + k] - (F[i * 3 + k] + a * (K[i * 3 + k] - F[i * 3 + k]))));
    mix[i] = okK[i] && res < 0.06 ? 1 : 0;
  }
  const insideD2 = dilate(inside, w, h, 2);
  for (let i = 0; i < n; i++) {
    const soft = ((insideD2[i] && !inside[i] && openD[i]) || (inside[i] && A[i] < 0.999)) && !near[i] && mix[i];
    if (soft) A[i] = Math.max(A[i], aMix[i] < 0.08 ? 0 : aMix[i]);
  }
  const half = atLeast(0.5);
  const halfD1 = dilate(half, w, h, 1);
  const halfD2 = dilate(half, w, h, 2);
  for (let i = 0; i < n; i++) {
    const ring = (halfD1[i] || (halfD2[i] && Yb[i] >= thr)) && !half[i] && mix[i];
    if ((half[i] || ring) && !near[i] && C[i] >= 0.5) A[i] = 1;
  }
  // the light halo just outside the rim (brighter than the eye white) belongs to the iris's edge
  const half2 = atLeast(0.5);
  const half2D = dilate(half2, w, h, 2);
  for (let i = 0; i < n; i++) {
    if (half2D[i] && !(A[i] > 0) && !near[i] && open[i] && Yb[i] > lum3(F[i * 3], F[i * 3 + 1], F[i * 3 + 2]) + 0.03) A[i] = 1;
  }
  // the halo runs a few px wide: anything round the rim (in the opening, clear of the lines) brighter
  // than the eye white further out, joined to the iris, is halo too and no eye-white sample
  const insideD4 = dilate(inside, w, h, 4);
  const farWhite = new Uint8Array(n);
  for (let i = 0; i < n; i++) farWhite[i] = white[i] && !insideD4[i] ? 1 : 0;
  const F0 = whiteFill(B, farWhite, need, w, h);
  const fitD2 = dilate(fitM, w, h, 2);
  const O2b = dilate(O, w, h, 2);
  if (F0) {
    const fitD4 = dilate(fitM, w, h, 4);
    const O3 = dilate(O, w, h, 3);
    const hc = new Uint8Array(n);
    const hcOrHalf = new Uint8Array(n);
    const halfNow = atLeast(0.5);
    for (let i = 0; i < n; i++) {
      hc[i] = fitD4[i] && !(A[i] > 0) && !O3[i] && C[i] >= 0.98 && Yb[i] > lum3(F0[i * 3], F0[i * 3 + 1], F0[i * 3 + 2]) + 0.012 ? 1 : 0;
      hcOrHalf[i] = hc[i] | halfNow[i];
    }
    const hReach = flood8(hcOrHalf, halfNow, w, h);
    let any = false;
    for (let i = 0; i < n; i++) {
      if (hReach[i] && hc[i]) {
        A[i] = 1;
        white[i] = 0;
        any = true;
      }
    }
    if (any) F = whiteFill(B, white, need, w, h) ?? F;
  }
  // any other pixel just round the rim that is not plain eye white (a fleck of the rim's edge) moves
  // with the iris rather than stay behind as a dotted arc
  for (let i = 0; i < n; i++) {
    if (!fitD2[i] || A[i] > 0 || O2b[i] || !open[i]) continue;
    if (Math.max(Math.abs(B[i * 3] - F[i * 3]), Math.abs(B[i * 3 + 1] - F[i * 3 + 1]), Math.abs(B[i * 3 + 2] - F[i * 3 + 2])) > 0.02) A[i] = 1;
  }
  inside = ins();
  // iris the opening's soft edge cut off under the lash (plain iris colour, joined to the opening),
  // and plain iris right beside a line: it moves too, so no strip of iris stays stuck there
  const irisLike = (i: number, tol: number): boolean =>
    !!okK[i] && Math.max(Math.abs(B[i * 3] - K[i * 3]), Math.abs(B[i * 3 + 1] - K[i * 3 + 1]), Math.abs(B[i * 3 + 2] - K[i * 3 + 2])) < tol;
  const underM = new Uint8Array(n);
  const underOrOpen = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    underM[i] = A[i] >= 0.999 && C[i] < 0.98 && !near[i] && irisLike(i, 0.05) ? 1 : 0;
    underOrOpen[i] = underM[i] | open[i];
  }
  const underReach = flood8(underOrOpen, open, w, h);
  const solidD = dilate(atLeast(0.999), w, h, 1);
  const by = new Uint8Array(n);
  for (let i = 0; i < n; i++) by[i] = near[i] && !O[i] && Afit[i] >= 0.5 && irisLike(i, 0.06) && C[i] > 0.02 && solidD[i] ? 1 : 0;
  C = new Float32Array(C);
  for (let i = 0; i < n; i++) {
    if (by[i]) A[i] = 1;
    if ((underM[i] && underReach[i]) || by[i]) C[i] = 1;
  }
  // the lash's lower edge over the iris on the opening's soft edge, a mix of line and iris colour:
  // kept in the empty it stays behind as a blue fringe once the iris slides. It is line over iris
  // (the iris runs on under it, the line goes to the overlay, the empty there is eye white).
  const lineOut = new Uint8Array(n);
  for (let i = 0; i < n; i++) lineOut[i] = O[i] && C[i] < 0.02 ? 1 : 0;
  const LG0 = growFill(B, lineOut, near, w, h);
  const viM = new Uint8Array(n);
  const solid1 = atLeast(0.999);
  const viSeed = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    viSeed[i] = solid1[i];
    if (!(near[i] && A[i] === 0 && Afit[i] >= 0.5 && C[i] > 0.02 && okK[i] && LG0.ok[i])) continue;
    let num = 0;
    let den = 0;
    for (let k = 0; k < 3; k++) {
      const dk = LG0.rgb[i * 3 + k] - K[i * 3 + k];
      num += (B[i * 3 + k] - K[i * 3 + k]) * dk;
      den += dk * dk;
    }
    const o = clamp01(num / Math.max(den, 1e-4));
    let res = 0;
    for (let k = 0; k < 3; k++) res = Math.max(res, Math.abs(B[i * 3 + k] - (K[i * 3 + k] + o * (LG0.rgb[i * 3 + k] - K[i * 3 + k]))));
    if (res < LINE_IRIS_TOL && o < 0.97) viM[i] = 1;
    viSeed[i] |= viM[i];
  }
  const viReach = flood8(viSeed, solid1, w, h);
  const vi = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    vi[i] = viM[i] && viReach[i] ? 1 : 0;
    if (vi[i]) A[i] = C[i] = 1;
  }
  inside = ins();
  // iris colour under the lines, grown in from the iris next to them
  const solid = new Uint8Array(n);
  for (let i = 0; i < n; i++) solid[i] = inside[i] && A[i] >= 0.999 && !near[i] ? 1 : 0;
  const IG = growFill(B, solid, inside, w, h);
  const I = new Float32Array(n * 3);
  for (let i = 0; i < n * 3; i++) I[i] = IG.ok[(i / 3) | 0] ? IG.rgb[i] : B[i];
  // how much a line covers what sits under it at rest (iris or eye white), against the line's own
  // colour (grown in from the line pixels next to the iris): its overlay alpha
  const nearOrIn = new Uint8Array(n);
  for (let i = 0; i < n; i++) nearOrIn[i] = near[i] | inside[i];
  const LG = growFill(B, O, nearOrIn, w, h);
  const Lc = new Float32Array(n * 3);
  for (let i = 0; i < n * 3; i++) Lc[i] = LG.ok[(i / 3) | 0] ? LG.rgb[i] : Lline;
  const Os = new Float32Array(n);
  const cov = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const u = (k: number): number => I[i * 3 + k] * A[i] + F![i * 3 + k] * (1 - A[i]);
    const Yu = lum3(u(0), u(1), u(2));
    cov[i] = (Yu - Yb[i]) / Math.max(Yu - lum3(Lc[i * 3], Lc[i * 3 + 1], Lc[i * 3 + 2]), 0.05);
    Os[i] = vi[i] ? Math.min(1, Math.max(OS_MIN, cov[i])) : near[i] && free[i] && cov[i] >= OS_MIN && C[i] > 0 ? clamp01(cov[i]) : 0;
  }
  // the empty eye: the base where nothing moves, the eye white where the iris was (open part); right
  // under the upper lash the eye white is in the lash's shadow, tinted half like the iris's top
  const wv = new Float32Array(n);
  for (let i = 0; i < n; i++) wv[i] = inside[i] ? ramp(C[i], 0.5, 1) * (near[i] && C[i] < 0.98 ? 0 : 1) : 0;
  const notOpen = new Uint8Array(n);
  for (let i = 0; i < n; i++) notOpen[i] = open[i] ? 0 : 1;
  const dl = steps(notOpen, w, h, 6);
  let rowSum = 0;
  let rowN = 0;
  for (let i = 0; i < n; i++) if (inside[i]) (rowSum += Math.floor(i / w)), rowN++;
  const midRow = rowSum / Math.max(1, rowN);
  const tops: number[][] = [[], [], []];
  for (let i = 0; i < n; i++) {
    if (inside[i] && Math.floor(i / w) < midRow && dl[i] <= 4 && !near[i]) for (let k = 0; k < 3; k++) tops[k].push(B[i * 3 + k]);
  }
  let Kd: number[];
  if (tops[0].length >= 4) Kd = tops.map((v) => percentile(v, 50));
  else {
    Kd = [0, 0, 0];
    for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) Kd[k] += F[i * 3 + k] / n;
  }
  const Ykd = lum3(Kd[0], Kd[1], Kd[2]);
  Kd = Kd.map((v) => 0.5 * v + 0.5 * Ykd);
  // (the shade's steps softened: two 3x3 means, edges replicated)
  let sh = new Float32Array(n);
  for (let i = 0; i < n; i++) sh[i] = Math.floor(i / w) < midRow ? SHADE * clamp01(1 - (dl[i] - 1) / 4) : 0;
  for (let pass = 0; pass < SHADE_BLUR; pass++) {
    const nx = new Float32Array(n);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0;
        for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) sum += sh[Math.min(h - 1, Math.max(0, y + a)) * w + Math.min(w - 1, Math.max(0, x + b))];
        nx[y * w + x] = sum / 9;
      }
    }
    sh = nx;
  }
  const E2 = new Float32Array(n * 3);
  const Fs = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) {
      Fs[i * 3 + k] = F[i * 3 + k] + (Kd[k] - F[i * 3 + k]) * sh[i];
      E2[i * 3 + k] = Fs[i * 3 + k] * wv[i] + B[i * 3 + k] * (1 - wv[i]);
    }
  }
  // on the opening's soft edge, where the base shows something darker than eye white, the part the
  // clip hides is lid or lash, not iris: the empty shows the colour just outside the opening there
  const softE = new Uint8Array(n);
  const outside = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const dark = Yb[i] < lum3(Fs[i * 3], Fs[i * 3 + 1], Fs[i * 3 + 2]) - SOFT_DARK;
    softE[i] = inside[i] && C[i] < 0.98 && C[i] > 0 && dark ? 1 : 0;
    outside[i] = C[i] < 0.02 || (O[i] && !inside[i]) ? 1 : 0;
  }
  const KG2 = growFill(B, outside, softE, w, h);
  for (let i = 0; i < n; i++) {
    if (!softE[i] || !KG2.ok[i]) continue;
    for (let k = 0; k < 3; k++) E2[i * 3 + k] = Fs[i * 3 + k] * C[i] + KG2.rgb[i * 3 + k] * (1 - C[i]);
    wv[i] = 1;
  }
  // the sprite: the base's iris; on the soft edge un-mixed from the empty under it; under lines, iris
  // colour. A pixel the iris and the eye white can't make at its alpha: more alpha when that makes it
  // (the iris's own dark outline, which then moves with it); a line pixel goes to the overlay; else it
  // stays in the empty and does not move (a moving copy would slide over the eye white).
  const rgb = new Float32Array(n * 3);
  const fg = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const unmix = (): boolean => {
      const ac = A[i] * C[i];
      let bad = false;
      for (let k = 0; k < 3; k++) {
        fg[k] = (B[i * 3 + k] - E2[i * 3 + k] * (1 - ac)) / Math.max(ac, 1e-3);
        if (fg[k] < -0.02 || fg[k] > 1.02) bad = true;
      }
      return bad;
    };
    let odd = unmix() && Os[i] === 0;
    if (odd && C[i] > 0.3) {
      let dn = 0;
      for (let k = 0; k < 3; k++) {
        const b = B[i * 3 + k];
        const e = E2[i * 3 + k];
        dn = Math.max(dn, b < e ? (e - b) / Math.max(e, 1e-3) : (b - e) / Math.max(1 - e, 1e-3));
      }
      const aNew = dn / Math.max(C[i], 1e-3) + 0.02;
      if (aNew <= 1 && aNew > A[i]) {
        A[i] = aNew;
        unmix();
        odd = false;
      }
    }
    if (odd && near[i] && C[i] > 0 && cov[i] > 0.02) {
      Os[i] = Math.min(1, Math.max(0.1, cov[i]));
      odd = false;
    }
    if (odd) A[i] = 0;
    for (let k = 0; k < 3; k++) {
      if (odd) E2[i * 3 + k] = B[i * 3 + k];
      const f = odd ? B[i * 3 + k] : clamp01(fg[k]);
      let v = Os[i] > 0 ? I[i * 3 + k] : A[i] >= 0.999 && C[i] >= 0.999 ? B[i * 3 + k] : f;
      // under a line, the iris colour the line was laid over (its darker top moves with it)
      if (Os[i] > 0 && Os[i] < 0.9 && A[i] > 0) v = clamp01((B[i * 3 + k] - Lc[i * 3 + k] * Os[i]) / Math.max(1 - Os[i], 1e-3));
      rgb[i * 3 + k] = v;
    }
  }
  // the lines' overlay, un-mixed from what the composite shows under them at rest
  const L = new Float32Array(n * 3);
  let err = 0;
  for (let i = 0; i < n; i++) {
    const al = Os[i] + A[i] * (1 - Os[i]);
    for (let k = 0; k < 3; k++) {
      const col = (B[i * 3 + k] - E2[i * 3 + k] * (1 - al * C[i])) / Math.max(C[i], 1e-3);
      const l = Os[i] > 0 ? clamp01((col - rgb[i * 3 + k] * A[i] * (1 - Os[i])) / Math.max(Os[i], 1e-3)) : 0;
      L[i * 3 + k] = l;
      // the rest frame must come out as the base
      const c2 = l * Os[i] + rgb[i * 3 + k] * A[i] * (1 - Os[i]);
      err = Math.max(err, Math.abs(c2 * C[i] + E2[i * 3 + k] * (1 - al * C[i]) - B[i * 3 + k]));
    }
  }
  if (err > REST_MAX) return null;
  const out: RebuiltEye = { rgb, A, E2, C, L, Os };
  if (holes(out, Afit, Lsc, w, h, moves) > HOLE_MAX) return null;
  return out;
}

/**
 * Eye-white pixels showing through the iris moved by each of `moves`: well
 * inside its moved fitted ellipse, in the opening, and much brighter than the
 * moved sprite there.
 */
export function holes(e: RebuiltEye, Afit: Float32Array, Lsc: number, w: number, h: number, moves: readonly (readonly [number, number])[]): number {
  const n = w * h;
  let worst = 0;
  for (const [dx, dy] of moves) {
    const rs = shift(e.rgb, 3, w, h, dx, dy);
    const As = shift(e.A, 1, w, h, dx, dy);
    const Af = shift(Afit, 1, w, h, dx, dy);
    const m = new Uint8Array(n);
    for (let i = 0; i < n; i++) m[i] = Af[i] >= 0.5 ? 1 : 0;
    const well = erode(m, w, h, 1);
    let cnt = 0;
    for (let i = 0; i < n; i++) {
      if (!well[i] || e.C[i] < 0.5) continue;
      const al = e.Os[i] + As[i] * (1 - e.Os[i]);
      const o = [0, 1, 2].map((k) => (e.L[i * 3 + k] * e.Os[i] + rs[i * 3 + k] * As[i] * (1 - e.Os[i])) * e.C[i] + e.E2[i * 3 + k] * (1 - al * e.C[i]));
      const Yo = lum3(o[0], o[1], o[2]);
      if (Yo > lum3(rs[i * 3], rs[i * 3 + 1], rs[i * 3 + 2]) + 0.25 && Yo > Lsc - 0.2) cnt++;
    }
    worst = Math.max(worst, cnt);
  }
  return worst;
}

/** The window `r` of `img` (RGBA bytes, rows packed). */
function crop(img: RgbaImage, r: Rect): Uint8ClampedArray {
  const w = r[2] - r[0];
  const out = new Uint8ClampedArray(w * (r[3] - r[1]) * 4);
  for (let y = r[1]; y < r[3]; y++) out.set(img.data.subarray((y * img.width + r[0]) * 4, (y * img.width + r[2]) * 4), (y - r[1]) * w * 4);
  return out;
}

/** The rebuilt layer (RGBA bytes, the layer's box), or the given layer's pixels when an eye can't be rebuilt. */
export interface RebuiltLayer {
  sprite: Uint8ClampedArray<ArrayBuffer>;
  empty: Uint8ClampedArray<ArrayBuffer>;
  clip: Uint8ClampedArray<ArrayBuffer>;
  /** Lines in front of the iris, drawn over the moved sprite before the clip (transparent elsewhere). */
  overlay: Uint8ClampedArray<ArrayBuffer>;
  /** Eyes rebuilt: all of them, or 0 (every image is the given layer's). */
  rebuilt: number;
}

const byte = (v: number): number => Math.round(clamp01(v) * 255);

/**
 * The layer with each eye rebuilt (see the top of the file). All images are
 * the layer's box (the base cropped to it); `sprite` is the sprite to keep
 * when the eyes are not rebuilt (the tight matte's or the baked one). Each eye
 * gives its rect in the box's pixels and its whole-px offsets at the ends of
 * its range. Both eyes or neither: when one eye can't be rebuilt the layer
 * stays as given, so the two irises never move over differently made eyes (a
 * chibi face whose one eye passed showed a ghost of its thick outline there).
 */
export function rebuildIrisLayer(base: RgbaImage, sprite: RgbaImage, bakedSprite: RgbaImage, empty: RgbaImage, clip: RgbaImage, eyes: readonly { rect: Rect; moves: readonly (readonly [number, number])[] }[]): RebuiltLayer {
  const { width: W, height: H } = sprite;
  const out: RebuiltLayer = {
    sprite: new Uint8ClampedArray(sprite.data),
    empty: new Uint8ClampedArray(empty.data),
    clip: new Uint8ClampedArray(clip.data),
    overlay: new Uint8ClampedArray(W * H * 4),
    rebuilt: 0,
  };
  const done: { r: Rect; res: RebuiltEye }[] = [];
  for (const e of eyes) {
    const r: Rect = [Math.max(0, e.rect[0]), Math.max(0, e.rect[1]), Math.min(W, e.rect[2]), Math.min(H, e.rect[3])];
    const w = r[2] - r[0];
    const h = r[3] - r[1];
    if (w < 4 || h < 4) return out;
    const c4 = crop(clip, r);
    const C = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) C[i] = c4[i * 4 + 3];
    let res: RebuiltEye | null = null;
    try {
      res = rebuildEye(crop(base, r), crop(bakedSprite, r), crop(empty, r), C, w, h, e.moves);
    } catch {
      res = null;
    }
    if (!res) return out;
    done.push({ r, res });
  }
  for (const { r, res } of done) {
    const w = r[2] - r[0];
    const h = r[3] - r[1];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const j = ((r[1] + y) * W + r[0] + x) * 4;
        for (let k = 0; k < 3; k++) {
          out.sprite[j + k] = byte(res.rgb[i * 3 + k]);
          out.empty[j + k] = byte(res.E2[i * 3 + k]);
          out.overlay[j + k] = byte(res.L[i * 3 + k]);
        }
        out.sprite[j + 3] = byte(res.A[i]);
        out.empty[j + 3] = 255;
        out.overlay[j + 3] = byte(res.Os[i]);
        out.clip[j + 3] = byte(res.C[i]);
      }
    }
    out.rebuilt++;
  }
  return out;
}
