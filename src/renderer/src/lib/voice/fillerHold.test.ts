import { describe, expect, it } from 'vitest';
import { createFillerHold, isFillerOnly } from './fillerHold';

function harness(speaking = { v: false }, enabled = true) {
  let t = 0;
  const timers: Array<{ at: number; fn: () => void; id: number }> = [];
  let id = 1;
  const out: Array<[string, { t0: number; t1: number } | undefined]> = [];
  let drops = 0;
  const h = createFillerHold({
    deliver: (text, span) => out.push([text, span]),
    onDrop: () => drops++,
    speaking: () => speaking.v,
    enabled: () => enabled,
    now: () => t,
    setTimer: (fn, ms) => (timers.push({ at: t + ms, fn, id: ++id }), id),
    clearTimer: (x) => {
      const i = timers.findIndex((y) => y.id === x);
      if (i >= 0) timers.splice(i, 1);
    },
  });
  const advance = (ms: number): void => {
    const end = t + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const n = timers[0];
      if (!n || n.at > end) break;
      timers.shift();
      t = n.at;
      n.fn();
    }
    t = end;
  };
  return { h, out, advance, drops: () => drops };
}

describe('filler hold (261213, QA R8)', () => {
  it('knows a filler from a short answer', () => {
    expect(['so', 'so um', 'Uh...', 'and, uh'].map(isFillerOnly)).toEqual([true, true, true, true]);
    expect(['okay', 'yeah', 'no', 'wait', 'so what now', 'um what'].map(isFillerOnly)).toEqual([false, false, false, false, false, false]);
  });

  it('joins "so um" to the question that follows, spanning both', () => {
    const { h, out, advance } = harness();
    h.offer('so um', { t0: 1_000, t1: 1_600 });
    advance(900);
    expect(out).toEqual([]);
    h.offer('what do I do with this', { t0: 2_500, t1: 4_000 });
    expect(out).toEqual([['so um what do I do with this', { t0: 1_000, t1: 4_000 }]]);
  });

  it('drops a filler nobody followed up', () => {
    const { h, out, advance, drops } = harness();
    h.offer('um', { t0: 0, t1: 300 });
    advance(2_000);
    expect(out).toEqual([]);
    expect(drops()).toBe(1);
  });

  it('keeps holding while the player is still talking, and while that line is transcribed', () => {
    const speaking = { v: true };
    const { h, out, advance } = harness(speaking);
    h.offer('so', { t0: 0, t1: 300 });
    advance(3_000);
    speaking.v = false; // VAD closed; the transcript lands 1.2 s later
    advance(1_200);
    h.offer('where is the boss', { t0: 1_800, t1: 3_200 });
    expect(out.map((o) => o[0])).toEqual(['so where is the boss']);
  });

  it('passes real lines straight through, and everything when disabled', () => {
    const a = harness();
    a.h.offer('look at that', undefined);
    expect(a.out).toHaveLength(1);
    const b = harness({ v: false }, false);
    b.h.offer('um', undefined);
    expect(b.out).toEqual([['um', undefined]]);
  });
});
