/**
 * rebuildIrisLayer (irisRebuild.ts) in a worker (irisRebuildWorker.ts), one
 * shared by every face on screen. Where a worker cannot start it runs inline.
 */
import { rebuildIrisLayer, type RebuiltLayer } from './irisRebuild';
import type { Rect, RgbaImage } from './irisMatte';

export interface RebuildInput {
  base: RgbaImage;
  sprite: RgbaImage;
  baked: RgbaImage;
  empty: RgbaImage;
  clip: RgbaImage;
  eyes: { rect: Rect; moves: [number, number][] }[];
}
export interface RebuildRequest extends RebuildInput {
  id: number;
}
export interface RebuildReply {
  id: number;
  layer?: RebuiltLayer;
  error?: string;
}

let worker: Worker | null | undefined;
let nextId = 1;
const waiting = new Map<number, { resolve(l: RebuiltLayer): void; reject(e: Error): void }>();

const inline = (r: RebuildInput): RebuiltLayer => rebuildIrisLayer(r.base, r.sprite, r.baked, r.empty, r.clip, r.eyes);

const failAll = (why: string): void => {
  worker?.terminate();
  worker = null;
  for (const w of waiting.values()) w.reject(new Error(why));
  waiting.clear();
};

const workerOf = (): Worker | null => {
  if (worker !== undefined) return worker;
  try {
    worker = typeof Worker === 'undefined' ? null : new Worker(new URL('./irisRebuildWorker.ts', import.meta.url), { type: 'module' });
  } catch {
    worker = null;
  }
  if (worker) {
    worker.onmessage = (ev: MessageEvent<RebuildReply>): void => {
      const w = waiting.get(ev.data.id);
      if (!w) return;
      waiting.delete(ev.data.id);
      if (ev.data.layer) w.resolve(ev.data.layer);
      else w.reject(new Error(ev.data.error ?? 'iris rebuild failed'));
    };
    worker.onerror = (ev): void => failAll(ev.message || 'iris rebuild worker error');
  }
  return worker;
};

/** The rebuilt layer; the input's pixel buffers are handed to the worker (do not reuse them). */
export function rebuildIrisLayerAsync(r: RebuildInput): Promise<RebuiltLayer> {
  const w = workerOf();
  if (!w) {
    try {
      return Promise.resolve(inline(r));
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  }
  const id = nextId++;
  return new Promise<RebuiltLayer>((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    const msg: RebuildRequest = { ...r, id };
    const bufs = [r.base, r.sprite, r.baked, r.empty, r.clip].map((i) => i.data.buffer);
    w.postMessage(msg, [...new Set(bufs)]);
  });
}
