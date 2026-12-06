/**
 * Runs rebuildIrisLayer (irisRebuild.ts) off the main thread: a layer takes
 * a few hundred ms, which would stall her face (and the app) on the frame a
 * new expression's layer first shows. Client: irisRebuildClient.ts.
 */
import { rebuildIrisLayer } from './irisRebuild';
import type { RebuildRequest, RebuildReply } from './irisRebuildClient';

self.onmessage = (ev: MessageEvent<RebuildRequest>): void => {
  const { id, base, sprite, baked, empty, clip, eyes } = ev.data;
  let reply: RebuildReply;
  try {
    reply = { id, layer: rebuildIrisLayer(base, sprite, baked, empty, clip, eyes) };
  } catch (e) {
    reply = { id, error: String(e) };
  }
  const l = reply.layer;
  (self as unknown as Worker).postMessage(reply, l ? [l.sprite.buffer, l.empty.buffer, l.clip.buffer, l.overlay.buffer] : []);
};
