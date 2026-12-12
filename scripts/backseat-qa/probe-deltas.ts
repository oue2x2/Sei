/**
 * scripts/backseat-qa/probe-deltas.ts — how large each synthetic screen event
 * is to the colour jolt arm (signals.blockMaxDelta over the 32x18 thumbnail),
 * against JOLT_COLOR_FLOOR. No model calls.
 */
import sharp from 'sharp';
import { renderSvg, type FrameState } from './scenes';
import { blockMaxDelta, THUMB_W, THUMB_H } from '../../src/renderer/src/lib/backseat/signals';
import { JOLT_COLOR_FLOOR, GRID_DUPLICATE_DELTA, STALE_SCENE_DELTA } from '../../src/shared/backseatIpc';
import { isJunkTranscript } from '../../src/renderer/src/lib/voice/pfcSteer';

const thumb = async (f: FrameState, t: number): Promise<Uint8ClampedArray> =>
  new Uint8ClampedArray(await sharp(Buffer.from(renderSvg(f, t))).resize(THUMB_W, THUMB_H, { fit: 'fill' }).ensureAlpha().raw().toBuffer());
const pairs: Array<[string, FrameState, FrameState]> = [
  ['field, 1 s of camera sway', { scene: 'field' }, { scene: 'field' }],
  ['trench, 1 s of camera sway', { scene: 'trench' }, { scene: 'trench' }],
  ['kill banner appears', { scene: 'field' }, { scene: 'field', overlays: [{ kind: 'kill' }], hud: { kills: 1 } }],
  ['loot toast appears', { scene: 'field' }, { scene: 'field', overlays: [{ kind: 'loot' }] }],
  ['low health (red edges, bar at 12)', { scene: 'field' }, { scene: 'field', overlays: [{ kind: 'lowhealth' }], hud: { health: 12 } }],
  ['enemy appears', { scene: 'field' }, { scene: 'field', overlays: [{ kind: 'enemy' }] }],
  ['level up banner', { scene: 'forest' }, { scene: 'forest', overlays: [{ kind: 'levelup' }] }],
  ['boss arena replaces forest', { scene: 'forest' }, { scene: 'boss' }],
  ['death screen', { scene: 'field' }, { scene: 'death' }],
  ['trench to field', { scene: 'trench' }, { scene: 'field' }],
  ['city milestone toast', { scene: 'city' }, { scene: 'city', overlays: [{ kind: 'toast', text: 'Milestone: Big Town (10,000 citizens)' }] }],
  ['city fire alert', { scene: 'city' }, { scene: 'city', overlays: [{ kind: 'firealert' }], city: { pop: '8,420', money: '41,300', fire: true } }],
  ['city build menu', { scene: 'city' }, { scene: 'city', overlays: [{ kind: 'buildmenu' }] }],
  ['map opened', { scene: 'field' }, { scene: 'field', overlays: [{ kind: 'map' }] }],
];
console.log(`floor ${JOLT_COLOR_FLOOR} (colour jolt), duplicate ${GRID_DUPLICATE_DELTA}, stale-scene ${STALE_SCENE_DELTA}`);
for (const [name, a, b] of pairs) {
  const d = blockMaxDelta(await thumb(a, 10), await thumb(b, 11));
  console.log(`${d.toFixed(3)}  ${d >= JOLT_COLOR_FLOOR ? 'above floor' : 'BELOW floor'}  ${name}`);
}
for (const s of ['so um', 'um', 'so', 'okay', 'nice', 'thank you']) console.log(`junk? "${s}" ->`, isJunkTranscript(s));
