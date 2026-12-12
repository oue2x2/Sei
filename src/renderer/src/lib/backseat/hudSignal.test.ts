import { describe, expect, it } from 'vitest';
import { createHudState, decideHud, HUD_THUMB_H as H, HUD_THUMB_W as W } from './hudSignal';

/** A textured scene shifted `dx` px, with optional boxes painted on top. */
function frame(dx: number, boxes: Array<{ x: number; y: number; w: number; h: number; v: number }> = [], gain = 0): Uint8ClampedArray {
  const t = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      let v = 90 + 60 * Math.sin((x + dx) / 3) * Math.cos(y / 4) + gain;
      for (const b of boxes) if (x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h) v = b.v;
      t[i] = v;
      t[i + 1] = v * 0.8;
      t[i + 2] = v * 0.6;
      t[i + 3] = 255;
    }
  return t;
}

/** Feed 10 Hz frames from `scene(tSeconds)`; return fire times in seconds. */
function run(seconds: number, scene: (t: number) => Uint8ClampedArray): number[] {
  const st = createHudState();
  const fires: number[] = [];
  for (let i = 0; i < seconds * 10; i++) if (decideHud(st, i * 100, scene(i / 10))) fires.push(i / 10);
  return fires;
}

const sway = (t: number): number => Math.round(3 * Math.sin(t * 1.1));
const banner = { x: 18, y: 24, w: 28, h: 6, v: 250 };

describe('HUD arm (261213, QA R3-R5)', () => {
  it('fires once when a banner appears over a swaying scene and holds', () => {
    const fires = run(30, (t) => frame(sway(t), t >= 15 && t < 18 ? [banner] : []));
    expect(fires.filter((f) => f >= 15 && f < 16.5)).toHaveLength(1);
    // Not when it goes away, and nothing else in the calm stretches.
    expect(fires.filter((f) => f < 15 || f >= 16.5)).toEqual([]);
  });

  it('stays quiet through a steady pan, the scene moving everywhere at once', () => {
    expect(run(30, (t) => frame(Math.round(t * 4)))).toEqual([]);
  });

  it('does not fire on a whole-screen flash or cut (that is the colour arm)', () => {
    const fires = run(30, (t) => frame(sway(t), [], t >= 15 && t < 15.3 ? 120 : 0));
    expect(fires).toEqual([]);
    const cut = run(30, (t) => (t < 15 ? frame(sway(t)) : frame(sway(t) + 20, [], -40)));
    expect(cut).toEqual([]);
  });

  it('fires again for a second, different event in another place', () => {
    const toast = { x: 8, y: 2, w: 30, h: 4, v: 20 };
    const fires = run(40, (t) => frame(sway(t), [...(t >= 12 && t < 16 ? [banner] : []), ...(t >= 26 && t < 30 ? [toast] : [])]));
    expect(fires.filter((f) => f >= 12 && f < 13.5)).toHaveLength(1);
    expect(fires.filter((f) => f >= 26 && f < 27.5)).toHaveLength(1);
    expect(fires).toHaveLength(2);
  });
});
