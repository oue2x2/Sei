/**
 * The audio side of "Read replies aloud" in text chat (T630). The state
 * machine is chatBroadcast.ts; this file gives it a speaker and owns the one
 * app-wide instance (`chatBroadcast`).
 *
 * Every clip comes from `sei.voiceChatTts`: main synthesizes it exactly as a
 * call line (the user's own ElevenLabs key, Fish Audio, or an on-device pack)
 * except that it never uses Sei's cloud voices (/tts/speech on Sei's key):
 * that route resolves VOICE_CLOUD_BLOCKED (261207, until TTS metering). Main
 * also says which provider it used, which is what analytics records. Nothing
 * here picks a provider; it only reads the config to choose how to PLAY the
 * result (Kokoro sentence by sentence, like a call).
 *
 * Its audio queue is separate from a call's and is created on first use.
 * A call starting stops it (ChatScreen), and the state machine never offers
 * a line while a call is active.
 */
import { sei } from '../ipcClient';
import { t } from '../i18n';
import { useDataStore } from '../stores/useDataStore';
import { useUiStore } from '../stores/useUiStore';
import { voicePitchRate } from '@shared/voicePitch';
import { createAudioQueue, type AudioQueue } from './audioQueue';
import { createSentenceTts } from './sentenceTts';
import { isVoiceCallActive } from './voiceBridge';
import {
  broadcastRoute,
  createChatBroadcast,
  registerChatBroadcast,
  type BroadcastRoute as Route,
  type BroadcastErrorClass,
  type BroadcastLine,
  type BroadcastOutcome,
  type BroadcastProvider,
  type BroadcastSpeaker,
} from './chatBroadcast';
import type { UserConfig } from '@shared/characterSchema';

/** The quiet notice for a failed line. Same wording as the call notices
 * (useVoiceStore surfaceTtsError), so the strings are already translated. */
export function broadcastNoticeText(cls: BroadcastErrorClass, error: string, provider: BroadcastProvider): string {
  switch (cls) {
    case 'rate_limited':
      return t('[voice paused, too many requests right now]');
    case 'no_credits':
      return /VOICE_ELEVEN_QUOTA/.test(error)
        ? t('[voice paused, your ElevenLabs account is out of credits]')
        : t('[voice paused, out of credits]');
    case 'voice_unavailable':
      return /VOICE_NEEDS_PAID_PLAN/.test(error)
        ? t('[voice unavailable, free ElevenLabs plans cannot use this voice]')
        : t('[voice unavailable, this voice is not in your ElevenLabs library]');
    case 'not_configured':
      return /VOICE_ELEVEN_KEY_INVALID/.test(error)
        ? t('[voice unavailable, ElevenLabs rejected your key]')
        : t('[no voice to read with, set one up in Playtime]');
    case 'no_voice':
      return t('[no voice to read with, set one up in Playtime]');
    case 'pack_missing': {
      const packId = /VOICE_PACK_MISSING:([\w-]+)/.exec(error)?.[1];
      if (packId === 'tts-zh') return t('[voice unavailable, download the Chinese voice pack in Playtime]');
      if (packId === 'tts-kokoro') return t('[voice unavailable, download the Kokoro voice pack in Playtime]');
      if (packId === 'tts-en') return t('[voice unavailable, download the English voice pack in Playtime]');
      return t('[voice unavailable, download the local voice pack in Playtime]');
    }
    case 'runtime':
      return /os_blocked/.test(error)
        ? t('[voice blocked by Windows security, pick an online voice in Playtime]')
        : t('[voice unavailable, local speech cannot run on this install]');
    default:
      return provider === 'local'
        ? t('[voice could not play this line]')
        : t('[voice could not load, check your connection]');
  }
}

/** Config reads are shared by the lines of one reply (they land together). */
const ROUTE_TTL_MS = 2000;

/** One read-aloud clip through main (voice:chat-tts). Rejects with main's
 * error on a failed line; `onProvider` gets the provider main used either way. */
async function chatClip(
  request: { characterId: string; text: string; prev?: string; more?: boolean },
  onProvider: (provider: BroadcastProvider) => void,
): Promise<ArrayBuffer> {
  const res = await sei.voiceChatTts(request);
  onProvider(res.provider);
  if (!res.ok) throw new Error(res.error);
  return res.audio;
}

export function createRealSpeaker(): BroadcastSpeaker {
  let queue: AudioQueue | null = null;
  let generation = 0;
  let sentenceTts: { gen: number; speak: ReturnType<typeof createSentenceTts> } | null = null;
  let routeRead: { at: number; route: Promise<Route> } | null = null;

  const ensureQueue = (): AudioQueue => {
    queue ??= createAudioQueue(() => {});
    return queue;
  };

  const readRoute = (): Promise<Route> => {
    const now = Date.now();
    if (routeRead && now - routeRead.at < ROUTE_TTL_MS) return routeRead.route;
    const route = (async () => {
      const [cfg, key] = await Promise.all([
        sei.getConfig().catch(() => null),
        (async () => (await sei.voiceElevenKeyStatus?.())?.present === true)().catch(() => false),
      ]);
      return broadcastRoute(cfg as Partial<UserConfig> | null, key);
    })();
    routeRead = { at: now, route };
    return route;
  };

  const rateOf = (characterId: string, route: Route): number => {
    if (route.voice === 'fish' && route.fishOverrides.has(characterId)) return 1;
    const character = useDataStore.getState().characters.find((c) => c.id === characterId);
    return voicePitchRate(character ?? { id: characterId, metadata: {} });
  };

  const speakClip = (line: BroadcastLine, route: Route, gen: number, onDone: (o: BroadcastOutcome) => void): void => {
    let error: string | null = null;
    let provider: BroadcastProvider = 'unknown';
    const slot = ensureQueue().enqueueStream(line.characterId, line.text, rateOf(line.characterId, route), {
      blob: true,
      onDone: (completed) => {
        if (completed) onDone({ ok: true, provider });
        else if (gen !== generation) onDone({ ok: false, cancelled: true });
        else onDone({ ok: false, error: error ?? 'PLAYBACK', provider });
      },
    });
    const { characterId, text, prev, more } = line;
    chatClip({ characterId, text, ...(prev ? { prev } : {}), ...(more ? { more } : {}) }, (p) => {
      provider = p;
    })
      .then((buf) => {
        if (gen !== generation) {
          slot.fail();
          return;
        }
        slot.push(buf);
        slot.end();
      })
      .catch((err: unknown) => {
        error = String((err as Error)?.message ?? err ?? 'failed');
        slot.fail();
      });
  };

  // The provider main used for the latest sentence clip (one reply shares a
  // route, so the latest is the line's).
  let sentenceProvider: BroadcastProvider = 'unknown';
  const speakSentences = (line: BroadcastLine, route: Route, gen: number, onDone: (o: BroadcastOutcome) => void): void => {
    if (!sentenceTts || sentenceTts.gen !== gen) {
      const made = gen;
      sentenceTts = {
        gen,
        speak: createSentenceTts(
          ensureQueue(),
          (request) =>
            chatClip(request, (p) => {
              sentenceProvider = p;
            }),
          () => generation === made,
        ),
      };
    }
    let error: string | null = null;
    void sentenceTts.speak(
      { characterId: line.characterId, text: line.text, ...(line.prev ? { prev: line.prev } : {}), ...(line.more ? { more: true } : {}) },
      {
        rate: rateOf(line.characterId, route),
        onError: (err) => {
          error = String((err as Error)?.message ?? err ?? 'failed');
        },
        onDone: (completed) => {
          // onError runs before the cancel that reports onDone(false).
          if (completed) onDone({ ok: true, provider: sentenceProvider });
          else if (error) onDone({ ok: false, error, provider: sentenceProvider });
          else if (gen !== generation) onDone({ ok: false, cancelled: true });
          else onDone({ ok: false, error: 'PLAYBACK', provider: sentenceProvider });
        },
      },
    );
  };

  return {
    speak(line, onDone) {
      const gen = generation;
      // Reserve nothing until the route is known: the config read is a local
      // IPC, far shorter than any synthesis, and lines of one reply share it
      // (and resolve in order), so order is kept.
      void readRoute().then((route) => {
        if (gen !== generation) {
          onDone({ ok: false, cancelled: true });
          return;
        }
        if (route.sentences) speakSentences(line, route, gen, onDone);
        else speakClip(line, route, gen, onDone);
      });
    },
    stop() {
      generation += 1;
      queue?.clear();
    },
  };
}

/** The app-wide broadcast. useChatStore offers revealed replies to it;
 * ChatScreen owns the toggle, the target and the stop triggers. */
export const chatBroadcast = createChatBroadcast({
  speaker: createRealSpeaker(),
  isCallActive: (id) => isVoiceCallActive(id),
  onNotice: (cls, error, provider) => {
    useUiStore.getState().setChatReadAloudNotice(broadcastNoticeText(cls, error, provider));
  },
  track: (event, props) => {
    try {
      sei.track(event, props);
    } catch {
      /* analytics never breaks chat */
    }
  },
});

registerChatBroadcast(chatBroadcast);
