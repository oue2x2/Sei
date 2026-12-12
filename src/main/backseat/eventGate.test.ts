import { describe, expect, it } from 'vitest';
import { isEventTick, speakGapVerdict } from './eventGate';
import { EVENT_LINES_MAX, EVENT_WINDOW_MS, MIN_SPEAK_GAP_MS, quietExtraMs } from '../../shared/backseatIpc';

const now = 1_000_000;
const gain = { kind: 'jolt' as const, joltReason: 'gain' as const };
const hud = { kind: 'jolt' as const, joltReason: 'hud' as const };
const idle = { kind: 'idle' as const };
const slowSwitch = { kind: 'jolt' as const, joltReason: 'switch' as const };
const fastSwitch = { kind: 'jolt' as const, joltReason: 'switch' as const, fastSwitch: true };

describe('speak gap for event ticks (261213, QA R3-R5)', () => {
  it('classifies events', () => {
    expect([gain, hud, fastSwitch].map(isEventTick)).toEqual([true, true, true]);
    expect([idle, slowSwitch, { kind: 'user' as const }].map(isEventTick)).toEqual([false, false, false]);
  });

  it('an event survives the quiet backoff that drops an idle look', () => {
    // Three unanswered lines: the backoff is on, the last line 15 s ago.
    expect(quietExtraMs(3)).toBeGreaterThan(0);
    const spoke = now - 15_000;
    expect(speakGapVerdict(idle, now, spoke, 6, []).ok).toBe(false);
    expect(speakGapVerdict(slowSwitch, now, spoke, 6, []).ok).toBe(false);
    for (const t of [gain, hud, fastSwitch]) expect(speakGapVerdict(t, now, spoke, 6, []).ok).toBe(true);
  });

  it('an event still waits the base gap', () => {
    expect(speakGapVerdict(hud, now, now - MIN_SPEAK_GAP_MS + 500, 0, []).ok).toBe(false);
  });

  it('caps event lines per window, so a firefight is not a commentary', () => {
    const recent = Array.from({ length: EVENT_LINES_MAX }, (_, i) => now - 10_000 * (i + 1));
    expect(speakGapVerdict(hud, now, now - 10_000, 0, recent).ok).toBe(false);
    const old = recent.map((t) => t - EVENT_WINDOW_MS);
    expect(speakGapVerdict(hud, now, now - 10_000, 0, old).ok).toBe(true);
  });

  it('never gates the player', () => {
    expect(speakGapVerdict({ kind: 'user' }, now, now, 9, [now, now]).ok).toBe(true);
  });
});
