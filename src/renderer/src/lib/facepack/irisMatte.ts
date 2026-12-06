/**
 * A tight matte for an iris layer's sprite (T641b, 261207).
 *
 * The baked sprite's alpha is soft and wide: a feathered band of about 3-4
 * pack px round the iris whose colours are the eye white (and bits of the lid
 * line) of the base. When the sprite slides, that band slides with it, so a
 * sliver of eye white rides along inside the iris outline and the cut looks
 * smeared ("a bit of the white / side of the eye is included").
 *
 * Per eye this fits an ellipse to the iris rim where the base's iris meets the
 * eye white, and replaces the sprite's alpha with that ellipse (about 1 px of
 * anti-aliasing). The colours stay the sprite's where it was solid; on the new
 * edge they are the base un-mixed from the eye white, so the rest frame keeps
 * matching the base. (Where the old alpha was faint the sprite's colours are
 * not kept: the canvas stores them premultiplied, so they read back coarse.) The empty eye and the clip are left as baked.
 *
 * An eye the fit is not sure of (no clear iris/eye-white contrast, too little
 * rim visible, a fit that is not an ellipse or does not cover the iris) keeps
 * its baked sprite. Pure: RGBA bytes in, RGBA bytes out (vitest, no DOM).
 */

export interface RgbaImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** [x0, y0, x1, y1] in the images' pixels, x1/y1 exclusive. */
export type Rect = readonly [number, number, number, number];

/** How far (px) the matte's half-alpha line sits outside the fitted rim. */
const GROW = 0.75;

const lum = (r: number, g: number, b: number): number => (0.299 * r + 0.587 * g + 0.114 * b) / 255;

/** numpy.percentile (linear) of `v` at p (0..100); `v` is sorted in place. */
export function percentile(v: number[], p: number): number {
  v.sort((a, b) => a - b);
  const i = (p / 100) * (v.length - 1);
  const lo = Math.floor(i);
  const hi = Math.min(v.length - 1, lo + 1);
  return v[lo] + (v[hi] - v[lo]) * (i - lo);
}

/** The 8-connected parts of `mask` that hold a seed. */
export function flood8(mask: Uint8Array, seeds: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h);
  const q: number[] = [];
  for (let i = 0; i < w * h; i++) if (seeds[i] && mask[i]) (out[i] = 1), q.push(i);
  while (q.length) {
    const i = q.pop()!;
    const x = i % w;
    const y = (i - x) / w;
    for (let dy = -1; dy <= 1; dy++) {
      const yy = y + dy;
      if (yy < 0 || yy >= h) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx;
        if (xx < 0 || xx >= w) continue;
        const j = yy * w + xx;
        if (mask[j] && !out[j]) (out[j] = 1), q.push(j);
      }
    }
  }
  return out;
}

/** `m` with every hole (background not 4-connected to the border) filled. */
export function fillHoles(m: Uint8Array, w: number, h: number): Uint8Array {
  const reach = new Uint8Array(w * h);
  const q: number[] = [];
  const seed = (i: number): void => {
    if (!m[i] && !reach[i]) (reach[i] = 1), q.push(i);
  };
  for (let x = 0; x < w; x++) seed(x), seed((h - 1) * w + x);
  for (let y = 0; y < h; y++) seed(y * w), seed(y * w + w - 1);
  while (q.length) {
    const i = q.pop()!;
    const x = i % w;
    if (x > 0) seed(i - 1);
    if (x < w - 1) seed(i + 1);
    if (i >= w) seed(i - w);
    if (i < w * (h - 1)) seed(i + w);
  }
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = reach[i] ? 0 : 1;
  return out;
}

/** 4-neighbour erosion, `r` times; the image border counts as outside. */
export function erode(m: Uint8Array, w: number, h: number, r = 1): Uint8Array {
  let cur = m;
  for (let k = 0; k < r; k++) {
    const g = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        g[i] = cur[i] && cur[i - 1] && cur[i + 1] && cur[i - w] && cur[i + w] ? 1 : 0;
      }
    }
    cur = g;
  }
  return cur;
}

/** Conic a x^2 + b xy + c y^2 + d x + e y = 1 through the points, least squares; null when degenerate. */
export function fitConic(xs: number[], ys: number[]): number[] | null {
  const n = 5;
  const M = Array.from({ length: n }, () => new Array<number>(n + 1).fill(0));
  for (let k = 0; k < xs.length; k++) {
    const x = xs[k];
    const y = ys[k];
    const row = [x * x, x * y, y * y, x, y];
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) M[i][j] += row[i] * row[j];
      M[i][n] += row[i];
    }
  }
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-12) return null;
    [M[col], M[piv]] = [M[piv], M[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col] / M[col][col];
      for (let j = col; j <= n; j++) M[r][j] -= f * M[col][j];
    }
  }
  const p = M.map((row, i) => row[n] / row[i]);
  return p.every(Number.isFinite) ? p : null;
}

/** Signed distance (px, first order) from (x, y) to the conic; negative inside. */
export function conicDist(p: number[], x: number, y: number): number {
  const [a, b, c, d, e] = p;
  const f = a * x * x + b * x * y + c * y * y + d * x + e * y - 1;
  const gx = 2 * a * x + b * y + d;
  const gy = b * x + 2 * c * y + e;
  return f / Math.max(Math.hypot(gx, gy), 1e-6);
}

const isEllipse = (p: number[]): boolean => p[1] * p[1] - 4 * p[0] * p[2] < 0 && p[0] > 0;

/**
 * One eye: `B` the base, `S` the sprite, `E` the empty eye, `C` the clip's
 * alpha, all the eye's window (w x h, RGBA bytes; C one byte per pixel).
 * Returns the new sprite RGBA for the window, or null to keep the baked one.
 */
export function refineEye(B: Uint8ClampedArray, S: Uint8ClampedArray, E: Uint8ClampedArray, C: Uint8Array, w: number, h: number): Uint8ClampedArray | null {
  const n = w * h;
  const a0 = new Float32Array(n);
  const Yb = new Float32Array(n);
  const Ye = new Float32Array(n);
  const open = new Uint8Array(n);
  const core = new Uint8Array(n);
  let coreN = 0;
  for (let i = 0; i < n; i++) {
    a0[i] = S[i * 4 + 3] / 255;
    Yb[i] = lum(B[i * 4], B[i * 4 + 1], B[i * 4 + 2]);
    Ye[i] = lum(E[i * 4], E[i * 4 + 1], E[i * 4 + 2]);
    open[i] = C[i] >= 127.5 ? 1 : 0;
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
  // the iris: dark (not eye white) base pixels in the opening joined to the core, no holes
  const dark = new Uint8Array(n);
  for (let i = 0; i < n; i++) dark[i] = Yb[i] < thr && a0[i] > 0.02 && open[i] ? 1 : 0;
  const reach = flood8(dark, core, w, h);
  for (let i = 0; i < n; i++) reach[i] |= core[i];
  const R = fillHoles(reach, w, h);
  // its rim, 2 px in from the opening's edge (the lids cut it elsewhere)
  const Rin = erode(R, w, h, 1);
  const inner = erode(open, w, h, 2);
  const xs: number[] = [];
  const ys: number[] = [];
  let ox = 0;
  let oy = 0;
  let rN = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (core[i]) (ox += x), (oy += y);
      if (R[i]) rN++;
      if (R[i] && !Rin[i] && inner[i]) xs.push(x), ys.push(y);
    }
  }
  if (xs.length < 12) return null;
  ox /= coreN;
  oy /= coreN;
  const X = xs.map((v) => v - ox);
  const Y = ys.map((v) => v - oy);
  // fit, then refit on the 80% closest (lash and lid bits on the rim drop out)
  let keep = X.map(() => true);
  let p: number[] | null = null;
  for (let k = 0; k < 4; k++) {
    const kx: number[] = [];
    const ky: number[] = [];
    for (let j = 0; j < X.length; j++) if (keep[j]) kx.push(X[j]), ky.push(Y[j]);
    if (kx.length < 8) return null;
    p = fitConic(kx, ky);
    if (!p || !isEllipse(p)) return null;
    const r = X.map((x, j) => Math.abs(conicDist(p!, x, Y[j])));
    const cut = Math.max(1, percentile(r.filter((_, j) => keep[j]), 80));
    keep = r.map((v) => v <= cut);
  }
  if (!p) return null;
  const A = new Float32Array(n);
  let inside = 0;
  let coreIn = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      A[i] = Math.min(1, Math.max(0, 0.5 - (conicDist(p, x - ox, y - oy) - GROW)));
      if (A[i] > 0) inside++;
      if (core[i] && A[i] >= 0.5) coreIn++;
    }
  }
  if (coreIn < 0.8 * coreN || inside > 3 * Math.max(1, rN)) return null;
  // the eye white next to it: the colour the soft edge is un-mixed from
  const wr: number[] = [];
  const wg: number[] = [];
  const wb: number[] = [];
  const bright = thr + 0.5 * (Lsc - thr);
  for (let i = 0; i < n; i++) {
    if (open[i] && A[i] === 0 && Ye[i] >= bright) wr.push(E[i * 4]), wg.push(E[i * 4 + 1]), wb.push(E[i * 4 + 2]);
  }
  if (wr.length < 8) return null;
  const F = [percentile(wr, 50), percentile(wg, 50), percentile(wb, 50)];
  const out = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    const a = A[i];
    for (let k = 0; k < 3; k++) {
      let v: number;
      if (a >= 0.999) v = a0[i] >= 0.5 ? S[i * 4 + k] : B[i * 4 + k];
      else v = (B[i * 4 + k] - F[k] * (1 - a)) / Math.max(a, 1e-3);
      out[i * 4 + k] = Math.round(Math.min(255, Math.max(0, v)));
    }
    out[i * 4 + 3] = Math.round(a * 255);
  }
  return out;
}

/** The window `r` of `img` (RGBA bytes, rows packed). */
function crop(img: RgbaImage, r: Rect): Uint8ClampedArray {
  const w = r[2] - r[0];
  const out = new Uint8ClampedArray(w * (r[3] - r[1]) * 4);
  for (let y = r[1]; y < r[3]; y++) out.set(img.data.subarray((y * img.width + r[0]) * 4, (y * img.width + r[2]) * 4), (y - r[1]) * w * 4);
  return out;
}

/**
 * The layer's sprite with each eye's alpha refit (see the top of the file).
 * All four images are the layer's box (the base cropped to it); `eyes` are
 * the eyes' rects in the box's pixels. `refined` counts the eyes changed (0:
 * the bytes are the sprite's own).
 */
export function refineIrisSprite(base: RgbaImage, sprite: RgbaImage, empty: RgbaImage, clip: RgbaImage, eyes: readonly Rect[]): { data: Uint8ClampedArray<ArrayBuffer>; refined: number } {
  const { width: W, height: H } = sprite;
  const data = new Uint8ClampedArray(sprite.data);
  let refined = 0;
  for (const e of eyes) {
    const r: Rect = [Math.max(0, e[0]), Math.max(0, e[1]), Math.min(W, e[2]), Math.min(H, e[3])];
    const w = r[2] - r[0];
    const h = r[3] - r[1];
    if (w < 4 || h < 4) continue;
    const c4 = crop(clip, r);
    const C = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) C[i] = c4[i * 4 + 3];
    const res = refineEye(crop(base, r), crop(sprite, r), crop(empty, r), C, w, h);
    if (!res) continue;
    for (let y = 0; y < h; y++) data.set(res.subarray(y * w * 4, (y + 1) * w * 4), ((r[1] + y) * W + r[0]) * 4);
    refined++;
  }
  return { data, refined };
}
