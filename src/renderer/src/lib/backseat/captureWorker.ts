/**
 * Backseat capture worker — the ring buffer, the local signals, and the
 * image-grid compositor. Runs off the main thread because the capture loop must
 * survive the player being in a fullscreen game with Sei behind it: a worker is
 * never rAF-throttled, and MediaStreamTrackProcessor's readable is
 * transferable, so the frames come straight here.
 *
 * ── Why this does not hold 900 frames ────────────────────────────────────
 *
 * At 30-60 fps, BUFFER_MS of retained 720p video is several hundred raw frames —
 * several GB, or 60 JPEG encodes a second, and neither is survivable on a
 * machine that is also running a game.
 *
 * It does not have to be. The grid only ever reads six moments out of the
 * buffer, and GRID_OFFSETS_S says in advance roughly where they land, so the
 * ring only needs to be fine enough to resolve the tightest gap in that table
 * (187 ms). SAMPLE_INTERVAL_MS = 100 ms clears it with room to spare: one
 * cell-sized JPEG every tenth of a second, ~90 of them (~3 MB) covering
 * BUFFER_MS, at 10 encodes/second rather than 60.
 *
 * The full-rate video is kept only when the player turned Clip That on
 * (261123): MediaRecorder in the controller keeps it for clip export, the
 * only thing that needs every frame. Off (the default), no recorder runs.
 *
 * 260801: this used to keep ONE frame per one-second bucket, chosen by running
 * argmax over audio gain. That made the cell spacing depend on where the loud
 * moments fell — consecutive cells 40 ms to 1.9 s apart, under a prompt that
 * claimed "about a second apart" — which is why the companion could never read
 * a sequence off the grid. Uniform sampling plus a fixed offset table replaces
 * it, and the selection rule no longer depends on audio at all (which also
 * retires the video-only special case it used to need).
 *
 * Frames are still examined at capture rate for two signals, both cheap enough
 * to run on every single frame: the audio gain, and a 32x18 thumbnail whose
 * frame-to-frame distance is the colour-jolt trigger.
 *
 * 260804: that thumbnail now has a second job. It is retained with each ring
 * sample, and the compositor uses it to drop cells that show the same picture
 * as the cell before them, so a still screen produces a one-cell grid rather
 * than six copies of itself. See composite() and GRID_DUPLICATE_DELTA.
 */

import {
  BUFFER_MS,
  CELL_W,
  CELL_H,
  GRID_W,
  GRID_H,
  GRID_OFFSETS_S,
  gridLayout,
  PREV_GRID_SCALE,
  SAMPLE_INTERVAL_MS,
  JOLT_COLOR_FLOOR,
  JOLT_COLOR_MAD,
  JOLT_GAIN_DB,
  JOLT_REFRACTORY_MS,
  SCENE_THUMB_INTERVAL_MS,
} from '../../../../shared/backseatIpc';
import {
  baselineGain,
  colorDelta,
  colorThreshold,
  createJoltState,
  decideJolt,
  pushGain,
  pushThumb,
  THUMB_H,
  THUMB_W,
} from './signals';
import { pickGridSamples } from './gridPick';
import { createHudState, decideHud, HUD_THUMB_H, HUD_THUMB_W } from './hudSignal';

/** How often a thumbnail is retained for the colour comparison. At capture
 *  rate that would be 60 a second to answer a question about one second ago. */
const THUMB_INTERVAL_MS = 100;
/** Retained-frame JPEG quality. The model reads shapes and banners off these,
 *  not fine text, so this is well above what it needs. */
const CELL_QUALITY = 0.72;
const GRID_QUALITY = 0.82;

interface Sample {
  /** Capture time of the frame this was encoded from. */
  at: number;
  jpeg: Blob;
  /** The 32x18 thumbnail of the same frame, kept so the compositor can tell
   *  whether two cells are the same picture without decoding their JPEGs. It is
   *  a copy: the live thumbnail buffer is overwritten on the next frame. */
  thumb: Uint8ClampedArray;
}

// ── Worker state ──────────────────────────────────────────────────────────

let cellCanvas: OffscreenCanvas | null = null;
let cellCtx: OffscreenCanvasRenderingContext2D | null = null;
/** Separate surface for the JPEG encode. It has to be separate: convertToBlob
 *  is async, and the frame loop keeps drawing into cellCanvas while it is
 *  pending, so encoding through the live canvas would sometimes write a LATER
 *  frame into the sample. The copy into it is synchronous, which is what pins
 *  the sample to the moment it claims. */
let encodeCanvas: OffscreenCanvas | null = null;
let encodeCtx: OffscreenCanvasRenderingContext2D | null = null;
let thumbCanvas: OffscreenCanvas | null = null;
let thumbCtx: OffscreenCanvasRenderingContext2D | null = null;
/** 261213: the HUD arm's own, finer thumbnail (hudSignal.ts). */
let hudCanvas: OffscreenCanvas | null = null;
let hudCtx: OffscreenCanvasRenderingContext2D | null = null;
let gridCanvas: OffscreenCanvas | null = null;
let gridCtx: OffscreenCanvasRenderingContext2D | null = null;
/** Half-size copy of the finished grid, kept by main and sent back with the
 *  next tick as the companion's memory of what it last looked at. */
let smallCanvas: OffscreenCanvas | null = null;
let smallCtx: OffscreenCanvasRenderingContext2D | null = null;

/** Samples, oldest first, spanning at most BUFFER_MS. */
const ring: Sample[] = [];
/** When the last sample was taken, so the 10 Hz cadence is independent of the
 *  capture rate (which varies with what the shared window is doing). */
let lastSampleAt = 0;
/** One encode in flight at a time. At 10 Hz with a ~2 ms encode this never
 *  actually skips; it exists so a stalled encode drops samples instead of
 *  queueing them and pushing them out of order. */
let encoding = false;

/** Latest audio loudness, posted from the main thread (dBFS, -100..0). It
 *  arrives on its own cadence, so it is held here and sampled per frame. */
let currentGain = -100;
/** Rolling state for both local signals. The arithmetic lives in signals.ts so
 *  the offline sim can run exactly this code over recorded footage. */
const jolt = createJoltState();
/** 261213: the HUD arm (a banner, toast or alert appearing in one region). */
const hud = createHudState();
let lastHudAt = 0;
/** 261213: the sample that was live when the player began talking or typing,
 *  kept past the ring so a long sentence's grid can still open on it. */
let pinned: Sample | null = null;

let running = false;
/** Frames analysed vs samples encoded, surfaced for diagnostics and the
 *  backseat_perf event (cumulative; the controller takes differences). */
let framesSeen = 0;
let encodes = 0;
/** 261123: frames closed on arrival because the stream runs faster than the
 *  analysis rate (Clip That at 60/120 fps), and samples skipped because the
 *  previous JPEG encode had not finished (the "falling behind" signal). */
let framesSkipped = 0;
let sampleBusy = 0;

/**
 * 261123: the worker analyses at most ANALYSIS_FPS frames a second (the
 * controller sends it), whatever the stream delivers. A frame inside the gap
 * is closed untouched. The 0.85 lets a 30 fps stream's jitter through whole
 * while a 60 fps stream keeps every other frame and a 120 fps one every
 * fourth. Nothing downstream needs more: sampling is 10 Hz and both jolt arms
 * are time-based (signals.test: "a 10 Hz sim and a 60 fps app agree").
 */
let minFrameGapMs = 0;
let lastAnalysedAt = 0;
/** A sample is due within this much of SAMPLE_INTERVAL_MS. Without it a 30 fps
 *  stream (frames ~33 ms apart) lands its 10 Hz sample on the frame AFTER the
 *  100 ms mark about half the time, and the ring thins to ~7.5 Hz. */
const SAMPLE_SLACK_MS = 10;

/**
 * Periodic signal report (260728), so "is the jolt arm alive" is answerable
 * from the dev console instead of by faith: the controller logs each one, and
 * the overlay's console is forwarded to the terminal in dev. Numbers only —
 * the controller owns the wording.
 */
const STATS_INTERVAL_MS = 10_000;
let lastStatsAt = 0;
/** 261010: last thumbnail handed to the renderer for the staleness gate. */
let lastSceneThumbAt = 0;
let statsFramesSeen = 0;
let statsEncodes = 0;

// ── Setup ─────────────────────────────────────────────────────────────────

function ensureCanvases(): void {
  if (cellCanvas) return;
  cellCanvas = new OffscreenCanvas(CELL_W, CELL_H);
  cellCtx = cellCanvas.getContext('2d', { alpha: false });
  encodeCanvas = new OffscreenCanvas(CELL_W, CELL_H);
  encodeCtx = encodeCanvas.getContext('2d', { alpha: false });
  thumbCanvas = new OffscreenCanvas(THUMB_W, THUMB_H);
  thumbCtx = thumbCanvas.getContext('2d', { alpha: false, willReadFrequently: true });
  hudCanvas = new OffscreenCanvas(HUD_THUMB_W, HUD_THUMB_H);
  hudCtx = hudCanvas.getContext('2d', { alpha: false, willReadFrequently: true });
  // Allocated at the LARGEST layout and resized down per composite: the grid is
  // variable-size now (duplicates are dropped), and reallocating a canvas per
  // tick would churn GPU memory for nothing.
  gridCanvas = new OffscreenCanvas(GRID_W, GRID_H);
  gridCtx = gridCanvas.getContext('2d', { alpha: false });
  smallCanvas = new OffscreenCanvas(GRID_W * PREV_GRID_SCALE, GRID_H * PREV_GRID_SCALE);
  smallCtx = smallCanvas.getContext('2d', { alpha: false });
}

/**
 * Draw a source into a cell, preserving aspect ratio with letterbox/pillarbox
 * bars rather than stretching. The cell is 602x336 (1.79:1) and a 16:9 source
 * is 1.78:1, so on a normal game window the bars are about two pixels — but
 * the player can share ANY window, including a portrait one, and a stretched
 * frame is a frame the model reads wrong.
 */
function drawFitted(
  ctx: OffscreenCanvasRenderingContext2D,
  src: CanvasImageSource,
  srcW: number,
  srcH: number,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
): void {
  ctx.fillStyle = '#000';
  ctx.fillRect(dx, dy, dw, dh);
  if (!srcW || !srcH) return;
  const scale = Math.min(dw / srcW, dh / srcH);
  const w = srcW * scale;
  const h = srcH * scale;
  ctx.drawImage(src, dx + (dw - w) / 2, dy + (dh - h) / 2, w, h);
}

/** The thresholds the app runs at. signals.ts takes them as an argument so the
 *  offline sim can sweep them without touching shipped constants. */
const JOLT_THRESHOLDS = {
  gainDb: JOLT_GAIN_DB,
  colorMad: JOLT_COLOR_MAD,
  colorFloor: JOLT_COLOR_FLOOR,
  refractoryMs: JOLT_REFRACTORY_MS,
};

// ── Sampling ──────────────────────────────────────────────────────────────

/**
 * Freeze the current frame into the ring. The copy onto the encode surface is
 * synchronous, so the JPEG is of the frame that was live at `at` even though
 * the encode itself finishes later and the frame loop has moved on.
 */
function sample(at: number, thumb: Uint8ClampedArray): void {
  encoding = true;
  try {
    encodeCtx!.drawImage(cellCanvas!, 0, 0);
  } catch {
    encoding = false;
    return;
  }
  // Copied here, synchronously with the pixel copy above, so the thumbnail and
  // the JPEG are of the same instant. getImageData hands back a live view that
  // the next frame overwrites.
  const thumbCopy = new Uint8ClampedArray(thumb);
  void encodeCanvas!
    .convertToBlob({ type: 'image/jpeg', quality: CELL_QUALITY })
    .then((jpeg) => {
      ring.push({ at, jpeg, thumb: thumbCopy });
      while (ring.length && at - ring[0].at > BUFFER_MS) ring.shift();
      encodes++;
    })
    // A dropped sample costs at most one grid cell, never the session.
    .catch(() => {})
    .finally(() => {
      encoding = false;
    });
}

async function onFrame(frame: VideoFrame): Promise<void> {
  const now = Date.now();
  if (minFrameGapMs && lastAnalysedAt && now - lastAnalysedAt < minFrameGapMs) {
    frame.close();
    framesSkipped++;
    return;
  }
  lastAnalysedAt = now;
  const srcW = frame.displayWidth;
  const srcH = frame.displayHeight;
  // Uniform 10 Hz, independent of the capture rate. 261123: decided BEFORE
  // drawing, because the cell-sized copy is only ever read by sample(); it used
  // to be drawn on every frame (60 a second) to be used on ten.
  const sampleDue = now - lastSampleAt >= SAMPLE_INTERVAL_MS - SAMPLE_SLACK_MS;
  if (sampleDue) {
    lastSampleAt = now;
    if (encoding) sampleBusy++;
  }
  const drawCell = sampleDue && !encoding;
  let hudDue = false;
  try {
    if (drawCell) drawFitted(cellCtx!, frame, srcW, srcH, 0, 0, CELL_W, CELL_H);
    thumbCtx!.drawImage(frame, 0, 0, THUMB_W, THUMB_H);
    hudDue = now - lastHudAt >= THUMB_INTERVAL_MS;
    if (hudDue) hudCtx!.drawImage(frame, 0, 0, HUD_THUMB_W, HUD_THUMB_H);
  } finally {
    // A VideoFrame holds a hardware buffer; not closing it stalls the whole
    // pipeline within a few dozen frames.
    frame.close();
  }
  framesSeen++;

  const thumb = thumbCtx!.getImageData(0, 0, THUMB_W, THUMB_H).data;
  pushGain(jolt, now, currentGain);
  const lastThumbAt = jolt.thumbTrace.length
    ? jolt.thumbTrace[jolt.thumbTrace.length - 1][0]
    : 0;
  if (now - lastThumbAt >= THUMB_INTERVAL_MS) pushThumb(jolt, now, thumb);
  if (hudDue) {
    lastHudAt = now;
    // Copied: getImageData's buffer is reused and the trace keeps ~2 s of these.
    const hudThumb = new Uint8ClampedArray(hudCtx!.getImageData(0, 0, HUD_THUMB_W, HUD_THUMB_H).data);
    const hit = decideHud(hud, now, hudThumb);
    if (hit) {
      self.postMessage({
        type: 'jolt',
        reason: 'hud',
        at: now,
        gainDb: round1(currentGain),
        baseDb: round1(baselineGain(jolt)),
        colorDelta: null,
        colorThr: null,
        hudScore: round3n(hit.score),
        hudBar: round3n(hit.bar),
        hudBlock: hit.block,
      });
    }
  }

  // sample() returns immediately; the encode finishes on a microtask so the
  // frame loop is never stalled by it. One encode in flight at a time: a
  // stalled encode drops samples instead of queueing them out of order.
  if (drawCell) sample(now, thumb);
  // 261010: a 2.3 KB thumbnail twice a second, so the renderer can tell at
  // playback time how far the screen has moved from a line's frame without a
  // round trip (the audio queue's check is synchronous).
  if (now - lastSceneThumbAt >= SCENE_THUMB_INTERVAL_MS) {
    lastSceneThumbAt = now;
    const copy = new Uint8ClampedArray(thumb);
    self.postMessage({ type: 'thumb', at: now, thumb: copy }, { transfer: [copy.buffer] });
  }

  const fired = decideJolt(jolt, now, thumb, JOLT_THRESHOLDS);
  if (fired) {
    self.postMessage({
      type: 'jolt',
      reason: fired,
      at: now,
      gainDb: round1(currentGain),
      baseDb: round1(baselineGain(jolt)),
      colorDelta: round3n(colorDelta(jolt, now, thumb)),
      colorThr: round3n(colorThreshold(jolt, JOLT_THRESHOLDS)),
    });
  }

  if (now - lastStatsAt >= STATS_INTERVAL_MS) {
    const span = now - lastStatsAt;
    self.postMessage({
      type: 'stats',
      // null on the first report: there is no previous window to rate against.
      fps: lastStatsAt ? Math.round(((framesSeen - statsFramesSeen) * 1000) / span) : null,
      // Should sit at ~10/s. Below that means the encode is not keeping up and
      // the grid's recent cells are landing off their offsets.
      eps: lastStatsAt ? Math.round(((encodes - statsEncodes) * 1000) / span) : null,
      gainDb: round1(currentGain),
      baseDb: round1(baselineGain(jolt)),
      colorDelta: round3n(colorDelta(jolt, now, thumb)),
      // The bar the colour arm has to clear right now. It moves with the
      // screen, so a log line reporting the delta alone says nothing.
      colorThr: round3n(colorThreshold(jolt, JOLT_THRESHOLDS)),
      samples: ring.length,
      // 261123: cumulative counters for the backseat_perf event.
      totals: { analysed: framesSeen, skipped: framesSkipped, encodes, sampleBusy },
    });
    lastStatsAt = now;
    statsFramesSeen = framesSeen;
    statsEncodes = encodes;
  }
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round3n(n: number | null): number | null {
  return n === null ? null : Math.round(n * 1000) / 1000;
}

// ── Grid compositing ──────────────────────────────────────────────────────

/**
 * Build the grid: the cells pickGridSamples chose (gridPick.ts: one per
 * GRID_OFFSETS_S entry, near-duplicate runs collapsed to their NEWEST frame,
 * the oldest cell pulled back to `anchorAt` for a player's long sentence),
 * oldest in the top-left, filled row-first — the arrangement IG-VLM (arXiv
 * 2403.18406) found best, and the one the prompt describes to the model.
 *
 * `ages` is what was ACTUALLY drawn, in seconds before capturedAt, oldest
 * first, one entry per cell. It goes to the model, because a variable-size
 * grid cannot be described once in the cached contract. capturedAt is the
 * newest drawn frame, which since 261213 is also the newest frame there is.
 */
async function composite(anchorAt: number | null): Promise<{
  dataUrl: string;
  smallUrl: string;
  nowUrl?: string;
  capturedAt: number;
  ages: number[];
  dropped: number;
} | null> {
  if (!ring.length) return null;
  const now = Date.now();

  const picked = pickGridSamples(ring, now, { anchorAt, pinned });
  // Every offset missed: the ring holds only samples older than the whole
  // table, so there is no honest grid to build.
  if (!picked.length) return null;

  const { cols, w, h } = gridLayout(picked.length);
  gridCanvas!.width = w;
  gridCanvas!.height = h;
  gridCtx!.fillStyle = '#000';
  gridCtx!.fillRect(0, 0, w, h);

  for (let i = 0; i < picked.length; i++) {
    let bmp: ImageBitmap | null = null;
    try {
      bmp = await createImageBitmap(picked[i].jpeg);
      const col = i % cols;
      const row = Math.floor(i / cols);
      gridCtx!.drawImage(bmp, col * CELL_W, row * CELL_H, CELL_W, CELL_H);
    } catch {
      /* leave the cell black */
    } finally {
      bmp?.close();
    }
  }

  const newestAt = picked[picked.length - 1].at;
  smallCanvas!.width = Math.round(w * PREV_GRID_SCALE);
  smallCanvas!.height = Math.round(h * PREV_GRID_SCALE);
  smallCtx!.drawImage(gridCanvas!, 0, 0, smallCanvas!.width, smallCanvas!.height);
  const [blob, small] = await Promise.all([
    gridCanvas!.convertToBlob({ type: 'image/jpeg', quality: GRID_QUALITY }),
    smallCanvas!.convertToBlob({ type: 'image/jpeg', quality: GRID_QUALITY }),
  ]);
  return {
    dataUrl: `data:image/jpeg;base64,${await b64(blob)}`,
    smallUrl: `data:image/jpeg;base64,${await b64(small)}`,
    // 261213: the newest frame on its own, for the player's turn, which
    // shows it as a separate "right now" image after the grid.
    ...(picked.length > 1 ? { nowUrl: `data:image/jpeg;base64,${await b64(picked[picked.length - 1].jpeg)}` } : {}),
    capturedAt: newestAt,
    ages: picked.map((s) => Math.round(newestAt - s.at) / 1000),
    dropped: Math.max(0, GRID_OFFSETS_S.length - picked.length),
  };
}

async function b64(blob: Blob): Promise<string> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  // Chunked: String.fromCharCode(...buf) blows the argument limit on a grid.
  const CH = 0x8000;
  for (let i = 0; i < buf.length; i += CH) bin += String.fromCharCode(...buf.subarray(i, i + CH));
  return btoa(bin);
}

// ── Message plumbing ──────────────────────────────────────────────────────

async function consume(readable: ReadableStream<VideoFrame>): Promise<void> {
  const reader = readable.getReader();
  running = true;
  while (running) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    if (!running) {
      value.close();
      break;
    }
    try {
      await onFrame(value);
    } catch {
      // Never let one bad frame kill the loop; the frame is already closed.
    }
  }
  try {
    reader.releaseLock();
  } catch {
    /* already released */
  }
}

self.onmessage = async (e: MessageEvent): Promise<void> => {
  const msg = e.data as
    | { type: 'start'; readable: ReadableStream<VideoFrame>; analysisFps?: number }
    | { type: 'gain'; db: number }
    | { type: 'composite'; requestId: string; anchorAt?: number | null }
    | { type: 'pin' }
    | { type: 'unpin' }
    | { type: 'stop' };

  if (msg.type === 'start') {
    ensureCanvases();
    minFrameGapMs = msg.analysisFps && msg.analysisFps > 0 ? (1000 / msg.analysisFps) * 0.85 : 0;
    void consume(msg.readable);
    return;
  }
  if (msg.type === 'gain') {
    currentGain = msg.db;
    return;
  }
  if (msg.type === 'composite') {
    let out: Awaited<ReturnType<typeof composite>> = null;
    try {
      out = await composite(msg.anchorAt ?? null);
    } catch {
      out = null;
    }
    self.postMessage({ type: 'grid', requestId: msg.requestId, grid: out, framesSeen });
    return;
  }
  if (msg.type === 'pin') {
    pinned = ring.length ? ring[ring.length - 1] : null;
    return;
  }
  if (msg.type === 'unpin') {
    pinned = null;
    return;
  }
  if (msg.type === 'stop') {
    running = false;
    pinned = null;
    hud.trace.length = 0;
    hud.scoreTrace.length = 0;
    hud.fires.length = 0;
    encodeCanvas = null;
    encodeCtx = null;
    smallCanvas = null;
    smallCtx = null;
    ring.length = 0;
    jolt.gainTrace.length = 0;
    jolt.thumbTrace.length = 0;
    jolt.colorTrace.length = 0;
  }
};

export {};
