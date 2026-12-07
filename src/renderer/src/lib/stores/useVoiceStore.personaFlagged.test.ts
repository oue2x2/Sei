/**
 * Persona moderation on a call (T643a follow-up, 261207): main refused a
 * flagged companion on Sei cloud and pushed moderation:persona-blocked. A solo
 * call ends AND leaves the call screen (it used to stay open behind the popup,
 * idle at 00:00), with the mic released whether the push lands while the
 * dictation is still booting or once the call is live. A group call only
 * drops the flagged companion and keeps going.
 *
 * Drives the REAL useVoiceStore.startCall with the audio pieces stubbed, the
 * same way useVoiceStore.openerPrefetch.test.ts does.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { PersonaBlockedEvent } from '@shared/personaModeration';

const h = vi.hoisted(() => ({
  dictations: [] as Array<{ stop: ReturnType<typeof vi.fn> }>,
  personaListener: null as null | ((ev: PersonaBlockedEvent) => void),
}));

/** Any method, any depth: the dictation surface the store pokes. */
function anything(): unknown {
  const fn = (): unknown => anything();
  return new Proxy(fn, {
    get: (_t, k) => (k === 'then' ? undefined : anything()),
    apply: () => anything(),
  });
}

vi.mock('../voice/audioQueue', () => ({
  createAudioQueue: () => ({
    enqueue: () => {},
    enqueueStream: () => ({ push: () => {}, end: () => {}, fail: () => {} }),
    speaking: () => false,
    clear: () => {},
    duck: () => {},
    setOutputMuted: () => {},
    stop: () => {},
  }),
}));
vi.mock('../voice/callTones', () => ({
  startRingtone: () => () => {},
  startAmbience: () => () => {},
  playConnectedChime: () => {},
  playHangupChime: () => {},
  playMuteClick: () => {},
}));
vi.mock('../voice/pitchBus', () => ({ warm: () => {} }));
vi.mock('../voice/modelPrefetch', () => ({ prefetchVoiceModel: () => {} }));
vi.mock('../voice/dictation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../voice/dictation')>()),
  // The mic opens ~300ms into the boot; the returned session owns it.
  createDictation: async (opts: { onMicReady?: () => void }) => {
    await new Promise((r) => setTimeout(r, 300));
    opts.onMicReady?.();
    await new Promise((r) => setTimeout(r, 50));
    const stop = vi.fn();
    h.dictations.push({ stop });
    const rest = anything() as Record<string | symbol, unknown>;
    return new Proxy({ stop }, { get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : rest[k as string]) });
  },
}));

let callState: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({
    now: 1_800_000_000_000,
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  h.dictations = [];
  h.personaListener = null;
  callState = vi.fn(async () => {});
  const sei = new Proxy(
    {
      platform: 'linux',
      voiceCallSetActive: callState,
      voiceGreet: vi.fn(async () => {}),
      getConfig: vi.fn(async () => ({ ai_backend_kind: 'cloud-proxy' })),
      voiceElevenKeyStatus: vi.fn(async () => ({ present: false })),
      speechPackStatus: vi.fn(async () => ({ packs: {} })),
      track: vi.fn(),
      onChatMessage: () => () => {},
      onVoiceTtsChunk: () => () => {},
      onPersonaBlocked: (cb: (ev: PersonaBlockedEvent) => void) => {
        h.personaListener = cb;
        return () => {};
      },
    } as Record<string | symbol, unknown>,
    { get: (t, k) => (k in t ? t[k] : vi.fn(async () => undefined)) },
  );
  (globalThis as unknown as { window: unknown }).window = {
    sei,
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setInterval: (fn: () => void, ms?: number) => setInterval(fn, ms),
    clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
  };
});

afterEach(() => {
  vi.useRealTimers();
});

function flagged(characterId: string): PersonaBlockedEvent {
  return { characterId, name: characterId, reason_code: 'explicit', reason: 'explicit sexual content', surface: 'call' };
}

function endReports(characterId: string): Array<Record<string, unknown>> {
  return callState.mock.calls
    .map((c) => c[0] as Record<string, unknown>)
    .filter((a) => a.characterId === characterId && a.active === false);
}

async function load() {
  const { useVoiceStore } = await import('./useVoiceStore');
  const { useUiStore } = await import('./useUiStore');
  expect(h.personaListener).not.toBeNull();
  return { useVoiceStore, useUiStore };
}

describe('persona-flagged push on a call', () => {
  it('solo call, push while the mic is still booting: call ends, screen goes to chat, the mic it opens is closed', async () => {
    const { useVoiceStore, useUiStore } = await load();
    useUiStore.getState().navigate({ kind: 'voice-call', characterId: 'x' });
    const dial = useVoiceStore.getState().startCall('x');
    await vi.advanceTimersByTimeAsync(100);
    // Main checks on the call-start report, then pushes the refusal.
    expect(callState).toHaveBeenCalledWith({ characterId: 'x', active: true });
    h.personaListener!(flagged('x'));
    expect(useVoiceStore.getState().participants).toEqual([]);
    expect(useVoiceStore.getState().status).toBe('idle');
    expect(useUiStore.getState().view).toEqual({ kind: 'chat', characterId: 'x' });
    expect(endReports('x').at(-1)?.reason).toBe('persona_flagged');
    await vi.advanceTimersByTimeAsync(5000);
    await dial;
    // The dictation that finished booting after the refusal was stopped at once.
    expect(h.dictations).toHaveLength(1);
    expect(h.dictations[0].stop).toHaveBeenCalled();
    expect(useVoiceStore.getState().status).toBe('idle');
    expect(useUiStore.getState().view).toEqual({ kind: 'chat', characterId: 'x' });
  });

  it('solo call, push once live: the live mic is stopped and the call screen closes', async () => {
    const { useVoiceStore, useUiStore } = await load();
    useUiStore.getState().navigate({ kind: 'voice-call', characterId: 'x' });
    const dial = useVoiceStore.getState().startCall('x');
    await vi.advanceTimersByTimeAsync(8000); // ring floor + greeting cap + beat
    await dial;
    expect(useVoiceStore.getState().status).toBe('live');
    expect(h.dictations).toHaveLength(1);
    expect(h.dictations[0].stop).not.toHaveBeenCalled();
    h.personaListener!(flagged('x'));
    expect(h.dictations[0].stop).toHaveBeenCalled();
    expect(useVoiceStore.getState().status).toBe('idle');
    expect(useVoiceStore.getState().participants).toEqual([]);
    expect(useUiStore.getState().view).toEqual({ kind: 'chat', characterId: 'x' });
  });

  it('in-place solo call (no call screen): ends, the page stays where it is', async () => {
    const { useVoiceStore, useUiStore } = await load();
    useUiStore.getState().navigate({ kind: 'chat', characterId: 'x' });
    const dial = useVoiceStore.getState().startCall('x');
    await vi.advanceTimersByTimeAsync(100);
    h.personaListener!(flagged('x'));
    await vi.advanceTimersByTimeAsync(5000);
    await dial;
    expect(useVoiceStore.getState().status).toBe('idle');
    expect(useUiStore.getState().view).toEqual({ kind: 'chat', characterId: 'x' });
  });

  it('group call: only the flagged companion drops, the call and its screen stay', async () => {
    const { useVoiceStore, useUiStore } = await load();
    useUiStore.getState().navigate({ kind: 'voice-call', characterId: 'a' });
    const dial = useVoiceStore.getState().startCall('a');
    await vi.advanceTimersByTimeAsync(8000);
    await dial;
    useVoiceStore.getState().addParticipant('b');
    expect(useVoiceStore.getState().participants).toEqual(['a', 'b']);
    h.personaListener!(flagged('b'));
    expect(useVoiceStore.getState().participants).toEqual(['a']);
    expect(useVoiceStore.getState().status).toBe('live');
    expect(h.dictations[0].stop).not.toHaveBeenCalled();
    expect(useUiStore.getState().view).toEqual({ kind: 'voice-call', characterId: 'a' });
    expect(endReports('b').at(-1)?.reason).toBe('persona_flagged');
    // A push for someone not on the call changes nothing.
    h.personaListener!(flagged('zz'));
    expect(useVoiceStore.getState().participants).toEqual(['a']);
    useVoiceStore.getState().endCall('user_hangup');
  });
});
