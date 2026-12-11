/**
 * "Read replies aloud" in text chat (T630, GitHub issue #60, product call
 * (261206)). The composer's speaker toggle: while it is on, each NEW companion
 * reply that lands in the open chat is spoken once in the companion's own
 * voice, through the TTS the calls use (voice:chat-tts in main: same routing,
 * same on-device / ElevenLabs / Fish choice). No microphone, no call, no STT.
 *
 * Never Sei's cloud voices (261207): until the proxy meters TTS, read-aloud
 * speaks only with voices that cost Sei nothing (on-device packs, the user's
 * own ElevenLabs or Fish key). Main refuses a cloud line (VOICE_CLOUD_BLOCKED)
 * and ChatScreen hides the toggle where the route is cloud (readAloudActive).
 *
 * This file is the state machine, kept free of audio so it can be tested:
 *   - lines are OFFERED by useChatStore at the moment a reply bubble is
 *     revealed (send() reveal loop, chat:message push, first greeting). A
 *     history load never offers anything, so reopening a chat never replays
 *     old messages;
 *   - only the companion whose chat is open (the target) is spoken, never a
 *     call line (the call speaks it already), a desktop line, or a local error
 *     bubble; each message id at most once;
 *   - toggling off, the player sending a message, switching companion,
 *     leaving the chat, or a call starting all stop playback at once;
 *   - a failed line never touches chat: at most one quiet notice per time the
 *     toggle is turned on, and a shape-only analytics event.
 *
 * The real speaker is lib/voice/chatBroadcastSpeaker.ts.
 */
import type { ChatMessage } from '@shared/ipc';
import type { UserConfig } from '@shared/characterSchema';
import { cloudVoiceProvider, localTtsModel, seiVoicesActive, type TtsProvider } from '@shared/ttsEngine';

/** Where a spoken line came from, as MAIN reports it (voice:chat-tts), for
 * analytics (never the text). */
export type BroadcastProvider = TtsProvider;

/** Which voice the config plays with, read in the renderer only to choose
 * HOW to play (Kokoro per sentence, a Fish override's rate). */
export type PlaybackVoice = 'sei' | 'elevenlabs' | 'local' | 'kokoro' | 'fish';

/** Shape-only failure class of a TTS rejection (main's VOICE_* sentinels). */
export type BroadcastErrorClass =
  | 'rate_limited'
  | 'no_credits'
  | 'no_voice'
  | 'not_configured'
  | 'voice_unavailable'
  | 'pack_missing'
  | 'runtime'
  | 'no_session'
  | 'cloud_blocked'
  | 'playback'
  | 'failed';

export function ttsErrorClass(message: string): BroadcastErrorClass {
  const m = String(message ?? '');
  if (/VOICE_RATE_LIMITED/.test(m)) return 'rate_limited';
  if (/VOICE_NO_CREDITS|VOICE_ELEVEN_QUOTA/.test(m)) return 'no_credits';
  if (/VOICE_DISABLED/.test(m)) return 'no_voice';
  if (/VOICE_NOT_CONFIGURED|VOICE_ELEVEN_KEY_INVALID/.test(m)) return 'not_configured';
  if (/VOICE_NOT_IN_LIBRARY|VOICE_NEEDS_PAID_PLAN/.test(m)) return 'voice_unavailable';
  if (/VOICE_PACK_MISSING/.test(m)) return 'pack_missing';
  if (/SPEECH_RUNTIME_FAILED/.test(m)) return 'runtime';
  if (/VOICE_NO_SESSION/.test(m)) return 'no_session';
  if (/VOICE_CLOUD_BLOCKED/.test(m)) return 'cloud_blocked';
  if (/PLAYBACK/.test(m)) return 'playback';
  return 'failed';
}

export type BroadcastRoute = { voice: PlaybackVoice; sentences: boolean; fishOverrides: Set<string> };

/** How the current config speaks, mirroring a call's setup read
 * (useVoiceStore: seiVoicesCall / localTtsCall / kokoroTtsCall / fishTtsCall). */
export function broadcastRoute(cfg: Partial<UserConfig> | null, elevenKeyPresent: boolean): BroadcastRoute {
  const none = new Set<string>();
  const kind = cfg?.ai_backend_kind ?? 'cloud-proxy';
  if (kind !== 'local') {
    return { voice: cloudVoiceProvider(cfg) === 'fish' ? 'fish' : 'sei', sentences: false, fishOverrides: none };
  }
  if (seiVoicesActive(cfg)) return { voice: 'sei', sentences: false, fishOverrides: none };
  const local = cfg?.tts_engine === 'local' || !elevenKeyPresent;
  if (!local) return { voice: 'elevenlabs', sentences: false, fishOverrides: none };
  const model = localTtsModel(cfg);
  if (model === 'kokoro') return { voice: 'kokoro', sentences: true, fishOverrides: none };
  if (model === 'fish' && cfg?.tts_engine === 'local') {
    return { voice: 'fish', sentences: false, fishOverrides: new Set(Object.keys(cfg?.fish_voice_overrides ?? {})) };
  }
  return { voice: 'local', sentences: false, fishOverrides: none };
}

/**
 * Whether read-aloud runs for the open chat: the saved toggle AND main's
 * answer that this companion's route is not Sei's cloud voices
 * (voice:chat-read-aloud-route). Unknown (not answered yet) counts as no, so
 * a stale saved `chat_read_aloud: true` on a cloud account never speaks.
 */
export function readAloudActive(saved: boolean, route: { allowed: boolean } | null | undefined): boolean {
  return saved && route?.allowed === true;
}

/** One line handed to the speaker. `prev` / `more` place it in its reply for
 * TTS conditioning, exactly as a call line is placed. */
export interface BroadcastLine {
  characterId: string;
  id: string;
  text: string;
  prev?: string;
  more?: boolean;
}

/** How a spoken line ended. `cancelled`: stopped by us (not a failure). */
export type BroadcastOutcome =
  | { ok: true; provider: BroadcastProvider }
  | { ok: false; cancelled: true }
  | { ok: false; cancelled?: false; error: string; provider: BroadcastProvider };

export interface BroadcastSpeaker {
  speak(line: BroadcastLine, onDone: (outcome: BroadcastOutcome) => void): void;
  /** Stop the current clip and drop everything queued. */
  stop(): void;
}

export interface BroadcastDeps {
  speaker: BroadcastSpeaker;
  isCallActive(characterId: string): boolean;
  /** A line failed and no notice was shown since the toggle went on. */
  onNotice(cls: BroadcastErrorClass, error: string, provider: BroadcastProvider): void;
  track(event: string, props: Record<string, string | number | boolean | null>): void;
}

export type BroadcastStopReason = 'toggle_off' | 'user_send' | 'switch' | 'leave' | 'call' | 'scope';

export interface ChatBroadcast {
  isEnabled(): boolean;
  setEnabled(on: boolean): void;
  /** The companion whose chat is open (null: no chat open). A change stops playback. */
  setTarget(characterId: string | null): void;
  /** A reply bubble was just revealed in chat. */
  offer(characterId: string, message: ChatMessage, ctx?: { prev?: string; more?: boolean }): boolean;
  /** The player sent a message: what she was reading is stale. */
  onUserSend(characterId: string): void;
  stop(reason: BroadcastStopReason): void;
}

/** Ids remembered so a line revealed twice (send result + push) speaks once. */
const SEEN_MAX = 300;

export function createChatBroadcast(deps: BroadcastDeps): ChatBroadcast {
  let enabled = false;
  let target: string | null = null;
  let noticeShown = false;
  /** Bumped by every stop: an outcome from before it is ignored. */
  let generation = 0;
  const seen = new Set<string>();

  const remember = (id: string): void => {
    seen.add(id);
    if (seen.size > SEEN_MAX) {
      const first = seen.values().next().value;
      if (first !== undefined) seen.delete(first);
    }
  };

  const stop = (_reason: BroadcastStopReason): void => {
    generation += 1;
    deps.speaker.stop();
  };

  return {
    isEnabled: () => enabled,
    setEnabled(on) {
      if (on === enabled) return;
      enabled = on;
      if (on) noticeShown = false;
      else stop('toggle_off');
    },
    setTarget(characterId) {
      if (characterId === target) return;
      const had = target !== null;
      target = characterId;
      if (had) stop(characterId === null ? 'leave' : 'switch');
    },
    offer(characterId, message, ctx = {}) {
      if (!enabled || characterId !== target) return false;
      if (message.role !== 'companion') return false;
      // A call line is spoken by the call; a desktop line stays a bubble; a
      // local error bubble (id local-err-*) is app copy, not her words.
      if (message.voice === true || message.desktop === true) return false;
      if (message.id.startsWith('local-')) return false;
      const text = message.text.trim();
      if (!text || seen.has(message.id)) return false;
      if (deps.isCallActive(characterId)) return false;
      remember(message.id);
      const gen = generation;
      deps.speaker.speak(
        { characterId, id: message.id, text, ...(ctx.prev ? { prev: ctx.prev } : {}), ...(ctx.more ? { more: true } : {}) },
        (outcome) => {
          if (gen !== generation) return;
          if (!outcome.ok && outcome.cancelled) return;
          if (outcome.ok) {
            deps.track('chat_broadcast_spoken', { provider: outcome.provider, ok: true, error_class: null });
            return;
          }
          const cls = ttsErrorClass(outcome.error);
          deps.track('chat_broadcast_spoken', { provider: outcome.provider, ok: false, error_class: cls });
          // A cloud refusal is policy, not a fault: no notice (main reports
          // chat_read_aloud_suppressed).
          if (cls === 'cloud_blocked') return;
          if (!noticeShown) {
            noticeShown = true;
            deps.onNotice(cls, outcome.error, outcome.provider);
          }
        },
      );
      return true;
    },
    onUserSend(characterId) {
      if (characterId === target) stop('user_send');
    },
    stop,
  };
}

/**
 * The bridge useChatStore talks to (same idea as voiceBridge.ts): the store
 * offers lines here without importing any audio code, and the real broadcast
 * (chatBroadcastSpeaker.ts, loaded by ChatScreen) registers itself. Before
 * that, or in tests, offers are dropped.
 */
let registered: ChatBroadcast | null = null;

export function registerChatBroadcast(broadcast: ChatBroadcast | null): void {
  registered = broadcast;
}

export function offerChatLine(
  characterId: string,
  message: ChatMessage,
  ctx?: { prev?: string; more?: boolean },
): boolean {
  return registered?.offer(characterId, message, ctx) ?? false;
}

export function notifyChatUserSend(characterId: string): void {
  registered?.onUserSend(characterId);
}
