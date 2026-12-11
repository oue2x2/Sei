/**
 * "Read replies aloud" state machine (T630, issue #60): new replies in the
 * open chat speak once; history never replays; toggle off / send / switch /
 * leave stop playback; failures stay quiet (one notice per toggle-on).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  broadcastRoute,
  createChatBroadcast,
  notifyChatUserSend,
  offerChatLine,
  readAloudActive,
  registerChatBroadcast,
  ttsErrorClass,
  type BroadcastLine,
  type BroadcastOutcome,
} from './chatBroadcast';
import type { ChatMessage } from '@shared/ipc';

const reply = (id: string, text = `line ${id}`, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  role: 'companion',
  text,
  ts: 1,
  ...over,
});

function fixture(opts: { callActive?: boolean } = {}) {
  const spoken: Array<{ line: BroadcastLine; done: (o: BroadcastOutcome) => void }> = [];
  const speaker = {
    speak: vi.fn((line: BroadcastLine, done: (o: BroadcastOutcome) => void) => {
      spoken.push({ line, done });
    }),
    stop: vi.fn(),
  };
  const onNotice = vi.fn();
  const track = vi.fn();
  const b = createChatBroadcast({
    speaker,
    isCallActive: () => opts.callActive === true,
    onNotice,
    track,
  });
  return { b, speaker, spoken, onNotice, track };
}

describe('createChatBroadcast', () => {
  it('is off by default and speaks nothing', () => {
    const { b, speaker } = fixture();
    b.setTarget('sui');
    expect(b.isEnabled()).toBe(false);
    expect(b.offer('sui', reply('m1'))).toBe(false);
    expect(speaker.speak).not.toHaveBeenCalled();
  });

  it('speaks a new reply in the open chat once, with its place in the reply', () => {
    const { b, spoken } = fixture();
    b.setTarget('sui');
    b.setEnabled(true);
    expect(b.offer('sui', reply('m1', 'hi there'), { more: true })).toBe(true);
    expect(b.offer('sui', reply('m2', 'second'), { prev: 'hi there' })).toBe(true);
    // The same row revealed again (blocking send result + push) is not re-read.
    expect(b.offer('sui', reply('m1', 'hi there'))).toBe(false);
    expect(spoken.map((s) => s.line)).toEqual([
      { characterId: 'sui', id: 'm1', text: 'hi there', more: true },
      { characterId: 'sui', id: 'm2', text: 'second', prev: 'hi there' },
    ]);
  });

  it('never replays history: lines offered before it was on stay unspoken', () => {
    const { b, spoken } = fixture();
    b.setTarget('sui');
    b.offer('sui', reply('old1'));
    b.offer('sui', reply('old2'));
    b.setEnabled(true);
    expect(spoken).toHaveLength(0);
    b.offer('sui', reply('new1'));
    expect(spoken.map((s) => s.line.id)).toEqual(['new1']);
  });

  it('only speaks the companion whose chat is open', () => {
    const { b, spoken } = fixture();
    b.setEnabled(true);
    expect(b.offer('sui', reply('m1'))).toBe(false); // no chat open
    b.setTarget('sui');
    expect(b.offer('lyra', reply('m2'))).toBe(false);
    expect(b.offer('sui', reply('m3'))).toBe(true);
    expect(spoken.map((s) => s.line.id)).toEqual(['m3']);
  });

  it('skips call lines, desktop lines, local error bubbles, player and system rows, empty text', () => {
    const { b, speaker } = fixture();
    b.setTarget('sui');
    b.setEnabled(true);
    expect(b.offer('sui', reply('v', 'spoken on call', { voice: true }))).toBe(false);
    expect(b.offer('sui', reply('d', 'desktop', { desktop: true }))).toBe(false);
    expect(b.offer('sui', reply('local-err-1', 'Sorry, try again'))).toBe(false);
    expect(b.offer('sui', reply('u', 'mine', { role: 'user' }))).toBe(false);
    expect(b.offer('sui', reply('s', 'joined', { role: 'system' }))).toBe(false);
    expect(b.offer('sui', reply('e', '   '))).toBe(false);
    expect(speaker.speak).not.toHaveBeenCalled();
  });

  it('stays quiet while a call is active for that companion', () => {
    const { b, speaker } = fixture({ callActive: true });
    b.setTarget('sui');
    b.setEnabled(true);
    expect(b.offer('sui', reply('m1'))).toBe(false);
    expect(speaker.speak).not.toHaveBeenCalled();
  });

  it('stops playback when toggled off, and speaks nothing more', () => {
    const { b, speaker, spoken } = fixture();
    b.setTarget('sui');
    b.setEnabled(true);
    b.offer('sui', reply('m1'));
    b.setEnabled(false);
    expect(speaker.stop).toHaveBeenCalledTimes(1);
    expect(b.offer('sui', reply('m2'))).toBe(false);
    expect(spoken).toHaveLength(1);
  });

  it('stops when the player sends in that chat, not in another', () => {
    const { b, speaker } = fixture();
    b.setTarget('sui');
    b.setEnabled(true);
    b.onUserSend('lyra');
    expect(speaker.stop).not.toHaveBeenCalled();
    b.onUserSend('sui');
    expect(speaker.stop).toHaveBeenCalledTimes(1);
  });

  it('stops on switching companion and on leaving the chat', () => {
    const { b, speaker } = fixture();
    b.setTarget('sui');
    expect(speaker.stop).not.toHaveBeenCalled(); // first open: nothing to stop
    b.setTarget('lyra');
    expect(speaker.stop).toHaveBeenCalledTimes(1);
    b.setTarget(null);
    expect(speaker.stop).toHaveBeenCalledTimes(2);
    b.setTarget(null);
    expect(speaker.stop).toHaveBeenCalledTimes(2);
  });

  it('a stopped line reports nothing, even if its failure lands later', () => {
    const { b, spoken, onNotice, track } = fixture();
    b.setTarget('sui');
    b.setEnabled(true);
    b.offer('sui', reply('m1'));
    b.stop('call');
    spoken[0].done({ ok: false, error: 'VOICE_RATE_LIMITED', provider: 'sei_cloud' });
    expect(onNotice).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalled();
  });

  it('tracks spoken lines by provider (shape only) and ignores cancels', () => {
    const { b, spoken, track } = fixture();
    b.setTarget('sui');
    b.setEnabled(true);
    b.offer('sui', reply('m1', 'private words'));
    b.offer('sui', reply('m2'));
    spoken[0].done({ ok: true, provider: 'local' });
    spoken[1].done({ ok: false, cancelled: true });
    expect(track).toHaveBeenCalledTimes(1);
    expect(track).toHaveBeenCalledWith('chat_broadcast_spoken', { provider: 'local', ok: true, error_class: null });
    expect(JSON.stringify(track.mock.calls)).not.toContain('private words');
  });

  it('a failure never throws into chat: one quiet notice per toggle-on', () => {
    const { b, spoken, onNotice, track } = fixture();
    b.setTarget('sui');
    b.setEnabled(true);
    b.offer('sui', reply('m1'));
    b.offer('sui', reply('m2'));
    spoken[0].done({ ok: false, error: 'VOICE_NO_CREDITS: out', provider: 'sei_cloud' });
    spoken[1].done({ ok: false, error: 'VOICE_NO_CREDITS: out', provider: 'sei_cloud' });
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledWith('no_credits', 'VOICE_NO_CREDITS: out', 'sei_cloud');
    expect(track).toHaveBeenCalledWith('chat_broadcast_spoken', { provider: 'sei_cloud', ok: false, error_class: 'no_credits' });
    // Turning it off and on again earns one more notice.
    b.setEnabled(false);
    b.setEnabled(true);
    b.offer('sui', reply('m3'));
    spoken[2].done({ ok: false, error: 'boom', provider: 'elevenlabs_key' });
    expect(onNotice).toHaveBeenCalledTimes(2);
  });
});

describe('never Sei cloud voices (261207)', () => {
  it('a cloud refusal from main is tracked with main\'s provider and shows no notice', () => {
    const { b, spoken, onNotice, track } = fixture();
    b.setTarget('sui');
    b.setEnabled(true);
    b.offer('sui', reply('m1'));
    spoken[0].done({ ok: false, error: 'VOICE_CLOUD_BLOCKED: read-aloud does not use Sei cloud voices', provider: 'sei_cloud' });
    expect(track).toHaveBeenCalledWith('chat_broadcast_spoken', { provider: 'sei_cloud', ok: false, error_class: 'cloud_blocked' });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('runs only when saved on AND main allows the route; unknown counts as no', () => {
    expect(readAloudActive(true, { allowed: true })).toBe(true);
    // A stale saved "on" from a beta on a cloud account stays inert.
    expect(readAloudActive(true, { allowed: false })).toBe(false);
    expect(readAloudActive(true, null)).toBe(false);
    expect(readAloudActive(true, undefined)).toBe(false);
    expect(readAloudActive(false, { allowed: true })).toBe(false);
  });
});

describe('the store bridge', () => {
  beforeEach(() => registerChatBroadcast(null));

  it('drops offers until a broadcast registers', () => {
    expect(offerChatLine('sui', reply('m1'))).toBe(false);
    expect(() => notifyChatUserSend('sui')).not.toThrow();
  });

  it('forwards offers and sends to the registered broadcast', () => {
    const { b, spoken, speaker } = fixture();
    registerChatBroadcast(b);
    b.setTarget('sui');
    b.setEnabled(true);
    expect(offerChatLine('sui', reply('m1'), { more: true })).toBe(true);
    expect(spoken[0].line.more).toBe(true);
    notifyChatUserSend('sui');
    expect(speaker.stop).toHaveBeenCalledTimes(1);
  });
});

describe('ttsErrorClass', () => {
  it('maps main TTS sentinels to shape-only classes', () => {
    expect(ttsErrorClass('VOICE_RATE_LIMITED: slow down')).toBe('rate_limited');
    expect(ttsErrorClass('VOICE_NO_CREDITS')).toBe('no_credits');
    expect(ttsErrorClass('VOICE_ELEVEN_QUOTA')).toBe('no_credits');
    expect(ttsErrorClass('VOICE_DISABLED: this companion has no voice')).toBe('no_voice');
    expect(ttsErrorClass('VOICE_NOT_CONFIGURED: add your ElevenLabs key')).toBe('not_configured');
    expect(ttsErrorClass('VOICE_NOT_IN_LIBRARY')).toBe('voice_unavailable');
    expect(ttsErrorClass('VOICE_PACK_MISSING:tts-en')).toBe('pack_missing');
    expect(ttsErrorClass('SPEECH_RUNTIME_FAILED: os_blocked')).toBe('runtime');
    expect(ttsErrorClass('VOICE_NO_SESSION: sign in')).toBe('no_session');
    expect(ttsErrorClass('VOICE_CLOUD_BLOCKED: read-aloud does not use Sei cloud voices')).toBe('cloud_blocked');
    expect(ttsErrorClass('PLAYBACK')).toBe('playback');
    expect(ttsErrorClass('fetch failed')).toBe('failed');
  });
});

describe('broadcastRoute (mirrors a call setup, never picks a provider)', () => {
  it('cloud speaks with Sei voices, or Fish when chosen there', () => {
    expect(broadcastRoute({ ai_backend_kind: 'cloud-proxy' }, false).voice).toBe('sei');
    expect(broadcastRoute(null, false).voice).toBe('sei');
    expect(broadcastRoute({ ai_backend_kind: 'cloud-proxy', cloud_tts_provider: 'fish' }, false).voice).toBe('fish');
  });

  it('own key: ElevenLabs with a key, on-device without one', () => {
    expect(broadcastRoute({ ai_backend_kind: 'local', tts_engine: 'elevenlabs' }, true).voice).toBe('elevenlabs');
    expect(broadcastRoute({ ai_backend_kind: 'local', tts_engine: 'elevenlabs' }, false).voice).toBe('local');
  });

  it('on-device voices: Kokoro goes sentence by sentence, Fish keeps its override ids', () => {
    const k = broadcastRoute({ ai_backend_kind: 'local', tts_engine: 'local', local_tts_model: 'kokoro' }, false);
    expect(k).toMatchObject({ voice: 'kokoro', sentences: true });
    const f = broadcastRoute(
      { ai_backend_kind: 'local', tts_engine: 'local', local_tts_model: 'fish', fish_voice_overrides: { sui: { id: 'x', name: 'X' } } },
      false,
    );
    expect(f.voice).toBe('fish');
    expect(f.sentences).toBe(false);
    expect(f.fishOverrides.has('sui')).toBe(true);
  });

  it('a saved "Sei voices" choice on ChatGPT stays off while the flag is off', () => {
    const r = broadcastRoute({ ai_backend_kind: 'local', provider: 'chatgpt', tts_engine: 'sei' }, false);
    expect(r.voice).not.toBe('sei');
  });
});
