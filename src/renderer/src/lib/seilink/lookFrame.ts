/**
 * One framing for every WorldLink avatar menu preview (261207 v2, product
 * call 261207: "chibi sui has a background"). Each tile shows her figure
 * cut out on the tile's own background, head and shoulders, at the same
 * scale, whatever it came from:
 *
 * - her face set frame or the cloud cut-out: already a figure on
 *   transparency, framed as it is;
 * - a picture (her card image, a downloaded library picture): cut out
 *   locally first with the existing colour key (portraitCutout.ts
 *   `buildCutout`, $0). Only when the key cannot find a clean figure (a
 *   painted room, a photo) does the tile show the picture itself, with its
 *   own background: the last resort before the silhouette.
 */
import { buildCutout } from './portraitCutout';

/** Side of the framed preview, px (tiles are about 128 css px, 2x). */
export const LOOK_FRAME_PX = 256;
/** Alpha at or below this is background. */
const CLEAR = 12;
/** Under this share of clear pixels, an image has no transparency to frame. */
const MIN_CLEAR = 0.02;
/** Room above her head, as a share of the frame. */
const HEADROOM = 0.06;

/** A square in image pixels; may reach past the image (that part stays clear). */
export interface FigureCrop {
  x: number;
  y: number;
  size: number;
}

/**
 * The head-and-shoulders square of a figure on transparency (RGBA rows), or
 * null when the image has (almost) no clear pixels or no figure. The square
 * is as wide as the figure (at most its height), starts just above her head,
 * and is centred on her head (the opaque mass of the top rows), so a stray
 * arm or long hair on one side does not push her off centre.
 */
export function figureCrop(data: Uint8ClampedArray, w: number, h: number): FigureCrop | null {
  if (w <= 0 || h <= 0 || data.length < w * h * 4) return null;
  let x0 = w;
  let x1 = -1;
  let y0 = h;
  let y1 = -1;
  let clear = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] <= CLEAR) {
        clear++;
        continue;
      }
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      y1 = y;
    }
  }
  if (x1 < 0 || clear < w * h * MIN_CLEAR) return null;
  const fw = x1 - x0 + 1;
  const fh = y1 - y0 + 1;
  const inner = Math.min(fw, fh);
  // Her head: the opaque columns of the top 40% of the square.
  const headEnd = Math.min(y1, y0 + Math.round(inner * 0.4));
  let sum = 0;
  let n = 0;
  for (let y = y0; y <= headEnd; y++) {
    for (let x = x0; x <= x1; x++) {
      if (data[(y * w + x) * 4 + 3] > CLEAR) {
        sum += x;
        n++;
      }
    }
  }
  const cx = n ? sum / n : (x0 + x1) / 2;
  const size = Math.round(inner / (1 - HEADROOM));
  return { x: Math.round(cx - size / 2), y: Math.round(y0 - size * HEADROOM), size };
}

/** Decode an image URL onto a canvas (at most `maxSide` px), or null. */
async function decode(url: string, maxSide = 640): Promise<HTMLCanvasElement | null> {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.decoding = 'async';
  img.src = url;
  try {
    await img.decode();
  } catch {
    return null;
  }
  const s = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(img.naturalWidth * s));
  c.height = Math.max(1, Math.round(img.naturalHeight * s));
  c.getContext('2d')?.drawImage(img, 0, 0, c.width, c.height);
  return c;
}

/** The framed preview of a figure canvas as an object URL, or null (no transparency, no readback). */
async function frame(src: HTMLCanvasElement): Promise<string | null> {
  const ctx = src.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  let data: ImageData;
  try {
    data = ctx.getImageData(0, 0, src.width, src.height);
  } catch {
    return null;
  }
  const crop = figureCrop(data.data, src.width, src.height);
  if (!crop) return null;
  const out = document.createElement('canvas');
  out.width = LOOK_FRAME_PX;
  out.height = LOOK_FRAME_PX;
  const octx = out.getContext('2d');
  if (!octx) return null;
  octx.imageSmoothingQuality = 'high';
  const k = LOOK_FRAME_PX / crop.size;
  octx.drawImage(src, -crop.x * k, -crop.y * k, src.width * k, src.height * k);
  const blob = await new Promise<Blob | null>((res) => out.toBlob(res, 'image/png'));
  return blob ? URL.createObjectURL(blob) : null;
}

/** How a preview ended up: a figure framed as it came, a picture cut out here, or the picture itself. */
export type FramedKind = 'figure' | 'keyed' | 'picture';

export interface FramedPreview {
  /** An object URL the caller revokes ('figure'/'keyed'), or the input URL ('picture'). */
  url: string;
  kind: FramedKind;
  /** True when `url` was made here (revoke it). */
  owned: boolean;
}

/**
 * Frame one preview. `figure`: the image is already a cut-out (face set
 * frame, cloud cut-out). `picture`: key it out first. Null only when the
 * image does not load at all.
 */
export async function framePreview(url: string, input: 'figure' | 'picture'): Promise<FramedPreview | null> {
  try {
    if (input === 'figure') {
      const c = await decode(url);
      if (!c) return null;
      const framed = await frame(c);
      return framed ? { url: framed, kind: 'figure', owned: true } : { url, kind: 'picture', owned: false };
    }
    const cut = await buildCutout(url, 640);
    if (!cut) return null;
    if (cut.method === 'key') {
      const framed = await frame(cut.canvas);
      if (framed) return { url: framed, kind: 'keyed', owned: true };
    }
    // The key found no clean figure: the picture itself, with its background.
    return { url, kind: 'picture', owned: false };
  } catch {
    return null;
  }
}
