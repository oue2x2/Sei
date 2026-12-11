/**
 * Slow speakers (261202, ja feedback: "speaking slowly cuts the sentence and
 * it gets misheard"). A pause past END_SILENCE_MS closes the utterance; this
 * pins what happens when the player goes on after it:
 *   1. Transcript still out: the closed clip is taken back and the new speech
 *      continues it. One STT pass over the whole sentence, one turn.
 *   2. Transcript already delivered: a 'split' is counted and the pause is
 *      learned, so the NEXT closed utterance is held that long and merges.
 *   3. Companion audio in between: the next speech answers her, never merges.
 *   4. A player who never pauses mid-sentence gets every turn with no hold.
 *
 * Real VAD frame loop with the browser stubbed as in dictation.silence.test.ts;
 * cloud-only mode with hand-resolved passes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDictation } from './dictation';

const FRAME = 2048;
const FRAME_MS = (FRAME / 16_000) * 1000; // 128

let nodes: FakeWorkletNode[] = [];
let clock = 0;

class FakeAudioContext {
  close = vi.fn(async () => {});
  audioWorklet = { addModule: vi.fn(async () => {}) };
  destination = {};
  createMediaStreamSource(): { connect: () => void; disconnect: () => void } {
    return { connect: () => {}, disconnect: () => {} };
  }
  createGain(): { gain: { value: number }; connect: () => void; disconnect: () => void } {
    return { gain: { value: 0 }, connect: () => {}, disconnect: () => {} };
  }
}

class FakeWorkletNode {
  port = { onmessage: null as ((e: { data: unknown }) => void) | null };
  constructor() {
    nodes.push(this);
  }
  connect(): void {}
  disconnect(): void {}
}

beforeEach(() => {
  nodes = [];
  clock = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
  vi.stubGlobal('navigator', {
    mediaDevices: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: () => {} }] })) },
  });
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A voiced vowel: a 180 Hz fundamental with a few harmonics. */
function vowel(n: number, offset: number): Float32Array {
  const out = new Float32Array(n);
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const t = (i + offset) / 16_000;
    let v = 0;
    for (let h = 1; h <= 5; h += 1) v += Math.sin(2 * Math.PI * 180 * h * t) / h;
    out[i] = v;
    sum += v * v;
  }
  const k = 0.05 / Math.sqrt(sum / n);
  for (let i = 0; i < n; i += 1) out[i] *= k;
  return out;
}

type Pass = { samples: number; resolve: (text: string) => void };

async function rig() {
  const passes: Pass[] = [];
  const turns: string[] = [];
  const continuations: string[] = [];
  const dictation = await createDictation({
    localModel: 'none',
    cloudTranscribe: (audio) =>
      new Promise<string>((resolve) => {
        passes.push({ samples: audio.length, resolve });
      }),
    onUtterance: (text) => {
      turns.push(text);
    },
    onStatus: () => {},
    onContinuation: (kind) => {
      continuations.push(kind);
    },
  });
  const node = nodes[nodes.length - 1];
  const feed = (frame: Float32Array): void => {
    clock += FRAME_MS;
    node.port.onmessage?.({ data: frame });
    vi.advanceTimersByTime(FRAME_MS);
  };
  let offset = 0;
  const speak = (ms: number): void => {
    for (let i = 0; i < Math.round(ms / FRAME_MS); i += 1) {
      feed(vowel(FRAME, offset));
      offset += FRAME;
    }
  };
  const pause = (ms: number): void => {
    for (let i = 0; i < Math.round(ms / FRAME_MS); i += 1) feed(new Float32Array(FRAME));
  };
  return { dictation, passes, turns, continuations, speak, pause };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

describe('slow-speaker continuation (261202)', () => {
  it('going on while the first transcript is out makes one clip and one turn', async () => {
    const r = await rig();
    r.pause(1_000);
    r.speak(1_000);
    r.pause(900); // closes the utterance (END_SILENCE_MS 600), pass goes out
    expect(r.passes).toHaveLength(1);
    r.speak(1_000); // the player goes on before STT answers
    r.pause(900);
    expect(r.passes).toHaveLength(2);
    expect(r.continuations).toEqual(['merged']);
    // The second pass carries both halves and the pause between them.
    expect(r.passes[1].samples).toBeGreaterThan(r.passes[0].samples * 2);
    r.passes[0].resolve('I want to go');
    r.passes[1].resolve('I want to go to the mine');
    await settle();
    r.pause(2_000); // past the learned hold
    await settle();
    expect(r.turns).toEqual(['I want to go to the mine']);
    r.dictation.stop();
  });

  it('a split teaches the pause: the next closed utterance is held and merges', async () => {
    const r = await rig();
    r.pause(1_000);
    r.speak(1_000);
    r.pause(700);
    r.passes[0].resolve('first part');
    await settle();
    expect(r.turns).toEqual(['first part']); // no hold yet: delivered at once
    r.pause(300); // ~1.0 s after speech ended
    r.speak(800);
    expect(r.continuations).toEqual(['split']);
    r.pause(700);
    r.passes[1].resolve('second part');
    await settle();
    expect(r.turns).toEqual(['first part']); // held: this player pauses
    r.pause(300);
    r.speak(800);
    expect(r.continuations).toEqual(['split', 'merged']);
    r.pause(700);
    r.passes[2].resolve('second part and the rest');
    await settle();
    r.pause(2_000);
    await settle();
    expect(r.turns).toEqual(['first part', 'second part and the rest']);
    r.dictation.stop();
  });

  it('companion audio in between: the next speech is its own turn', async () => {
    const r = await rig();
    r.pause(1_000);
    r.speak(1_000);
    r.pause(700);
    r.dictation.setHold(true);
    r.pause(300);
    r.dictation.setHold(false);
    r.pause(1_500); // past the hold-release grace
    r.speak(1_000);
    r.pause(900);
    expect(r.continuations).toEqual([]);
    r.passes[0].resolve('one');
    r.passes[r.passes.length - 1].resolve('two');
    await settle();
    expect(r.turns).toContain('one');
    r.dictation.stop();
  });

  it('a player who never pauses mid-sentence is never held', async () => {
    const r = await rig();
    for (let i = 0; i < 3; i += 1) {
      r.pause(3_000);
      r.speak(1_000);
      r.pause(700);
      r.passes[i].resolve(`turn ${i}`);
      await settle();
      expect(r.turns).toHaveLength(i + 1); // delivered the moment STT answers
    }
    expect(r.continuations).toEqual([]);
    r.dictation.stop();
  });
});
