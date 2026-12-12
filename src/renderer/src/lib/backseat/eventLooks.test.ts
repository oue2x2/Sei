import { describe, expect, it } from 'vitest';
import { createEventLooks, type EventLookReason } from './eventLooks';

function harness(gate = { allow: true }) {
  let t = 0;
  const timers: Array<{ at: number; fn: () => void; id: number }> = [];
  let nextId = 1;
  const looks: Array<[number, EventLookReason]> = [];
  const ev = createEventLooks({
    onLook: (r) => {
      if (!gate.allow) return false;
      looks.push([t, r]);
      return true;
    },
    gainDelayMs: 1_200,
    coalesceMs: 3_000,
    now: () => t,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.push({ at: t + ms, fn, id });
      return id;
    },
    clearTimer: (id) => {
      const i = timers.findIndex((x) => x.id === id);
      if (i >= 0) timers.splice(i, 1);
    },
  });
  const advance = (ms: number): void => {
    const end = t + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > end) break;
      timers.shift();
      t = next.at;
      next.fn();
    }
    t = end;
  };
  return { ev, looks, advance };
}

describe('event looks (261213, QA R3-R5)', () => {
  it('takes the gain look after the delay, so the banner after the bang is in frame', () => {
    const h = harness();
    h.ev.gain();
    h.advance(1_000);
    expect(h.looks).toHaveLength(0);
    h.advance(300);
    expect(h.looks).toEqual([[1_200, 'gain']]);
  });

  it('a HUD event while a gain look waits is one look, taken at once', () => {
    const h = harness();
    h.ev.gain();
    h.advance(600);
    h.ev.hud();
    h.advance(3_000);
    expect(h.looks).toEqual([[600, 'hud']]);
  });

  it('drops a second trigger for the same moment, then allows the next event', () => {
    const h = harness();
    h.ev.hud();
    h.advance(1_000);
    h.ev.gain();
    h.ev.hud();
    h.advance(3_000);
    expect(h.looks).toHaveLength(1);
    h.ev.hud();
    expect(h.looks).toHaveLength(2);
  });

  it('a look that was not taken (player talking) does not swallow the next event', () => {
    const gate = { allow: false };
    const h = harness(gate);
    h.ev.hud();
    expect(h.looks).toHaveLength(0);
    gate.allow = true;
    h.advance(500);
    h.ev.hud();
    expect(h.looks).toEqual([[500, 'hud']]);
  });
});
