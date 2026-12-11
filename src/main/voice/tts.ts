/**
 * Voice-call TTS (260705) — synthesize a companion's spoken line (MAIN only).
 *
 * Normal path: POST `${proxy}/tts/speech` with the Supabase Bearer JWT — the
 * ElevenLabs key lives on the proxy and never ships in the client. Requires a
 * signed-in session, like every other cloud surface.
 *
 * Direct path: when resolveElevenLabsRoute (voice/elevenLabsKeyStore.ts)
 * yields a key — the SEI_TTS_DEV_KEY env (dev shells only — never a committed
 * file; see .env.example) or, for BYOK ('local' backend) users, their own
 * stored ElevenLabs key — main talks to ElevenLabs directly. Model/format
 * pins mirror the proxy (sei-proxy src/tts/forward.ts). BYOK with no key
 * stored throws VOICE_NOT_CONFIGURED instead of falling through to the proxy.
 *
 * Errors are thrown as Error with a sentinel message prefix the renderer can
 * match on: VOICE_NO_SESSION, VOICE_NO_CREDITS (402 — playtime balance
 * exhausted; TTS bills from the same ledger as LLM turns), VOICE_RATE_LIMITED
 * (429 — daily $ cap), VOICE_NOT_CONFIGURED, VOICE_NOT_IN_LIBRARY (direct
 * route: the voice is not in that ElevenLabs account), VOICE_TTS_FAILED.
 * 261019, direct route only (the user's own ElevenLabs account answered):
 * VOICE_NEEDS_PAID_PLAN (a free ElevenLabs plan cannot use Voice Library
 * voices over the API), VOICE_ELEVEN_QUOTA (their ElevenLabs credits ran
 * out, which is NOT Sei's credit wall), VOICE_ELEVEN_KEY_INVALID.
 *
 * 261020 (T158), own voices on CLOUD: a voice from the user's own ElevenLabs
 * account speaks DIRECT with their optional stored key, while Sei's pool
 * voices keep the proxy (resolveTtsRoute in elevenLabsKeyStore.ts has the
 * table). When that key is missing, or ElevenLabs refuses it for the voice,
 * the line is spoken through the proxy with the character's stand-in pool
 * voice (ownVoiceStandInId) and a TtsNotice says why, so a call never goes
 * silent over it. The pick itself is never swapped. (This replaced the old
 * VOICE_OWN_NEEDS_KEY refusal, which muted every line.)
 *
 * 261119, Voice Library voices on Sei cloud (metadata.voiceLibrary): they
 * live in Sei's ElevenLabs account and speak through the proxy like a pool
 * voice. When the proxy answers that it no longer has one (400 `unknown
 * voice_id`, reason `library_voice_unavailable`: retired after 30 idle days),
 * the line is spoken through the proxy with the close stand-in pool voice
 * (libraryVoiceStandInId), a `library-voice-unavailable` TtsNotice says so,
 * and the refusal is remembered for a while (libraryVoices.ts) so later lines
 * go straight to the stand-in. Never silent, and the pick is never swapped.
 */
import { createHash } from 'node:crypto';
import { getClient } from '../auth/supabaseClient';
import { getCharacter } from '../characterStore';
import { loadConfig } from '../configStore';
import { cloudVoiceProvider, localTtsModel } from '../../shared/ttsEngine';
import { loadAnalytics } from '../lazyAnalytics';
import { voiceStabilityFor } from '../../shared/voicePitch';
import type { Character } from '../../shared/characterSchema';
import type { AiBackendKind } from '../apiKeyStore';
import { userChatLanguage, type ChatLanguage } from '../../shared/chatLanguage';
import { companionLanguageFor } from '../companionLanguage';
import { toSpokenRegister, toSpokenUtterance } from './spokenRegister';
import { stripAudioTags, SUPPORTS_AUDIO_TAGS } from './audioTags';
import {
  resolveVoiceId,
  isPoolVoiceId,
  libraryVoicePickOf,
  libraryVoiceStandInId,
  ownVoicePickOf,
  ownVoiceStandInId,
  previewVoiceIdFor,
} from './voiceAssign';
import {
  forgetLibraryRefusal,
  isKnownLibraryVoiceId,
  libraryVoiceRefused,
  rememberLibraryRefusal,
} from './libraryVoices';
import { previewCacheKey, readCachedPreview, writeCachedPreview } from './previewCache';
import { NO_VOICE_ID } from '../../shared/voiceIds';
import { resolveSpeakRoute, resolveTtsRoute, type ElevenLabsRoute } from './elevenLabsKeyStore';
import { isOwnVoiceId } from './ownVoices';
import type { SpeechPackId } from '../speech/packs';
import { noteCreditWall } from '../creditWall';
import { newTtsTrace, reportTtsFailure, type TtsProvider, type TtsTrace } from './ttsFailure';
import { resolveFishKey } from './fishKeyStore';
import {
  fishFailureReason,
  openFishStream,
  planFishVoice,
  rememberFishFailure,
  rememberedFishFailure,
  synthesizeFish,
  type FishFailureReason,
  type FishVoicePlan,
  type OpenedFishStream,
} from './fishTts';
import { FISH_OVERRIDE_DEFAULT_SPEED } from '../../shared/fishVoices';

const PROXY_BASE_URL = process.env.SEI_PROXY_URL ?? 'https://api.sei.gg';
const ELEVENLABS_TTS_MODEL = 'eleven_flash_v2_5';
const ELEVENLABS_OUTPUT_FORMAT = 'mp3_44100_128';
const TTS_TIMEOUT_MS = 30_000;
/** Streaming synthesis: max quiet gap between body chunks before the stream is
 * declared dead. ElevenLabs (and the proxy relaying it) emits chunks at a
 * sub-second cadence for the whole clip, so this long a silence only ever means
 * a stalled socket — and a stream that never terminates is what wedged a whole
 * call mute (the renderer's audio queue and pendingTts counter unwedge ONLY on
 * the pump's terminal {done}/{error} event). */
const TTS_STREAM_STALL_MS = 10_000;
/** Proxy-side request cap (ttsGate); clip rather than 400 on long replies.
 * PROXY PATH ONLY (260725) — the direct path (dev env key or the BYOK stored
 * key) talks to ElevenLabs directly (model limit ~40k chars), so clipping
 * there just cut long lines off mid-sentence for no reason. 2500 mirrors the
 * proxy's cap as of release v35 (260725, was 1000); raising it further needs
 * the proxy cap lifted first or cloud users get a hard 400. */
const MAX_TTS_CHARS = 2500;

/** Clip to the proxy request cap only when the request will hit the proxy. */
function clipForRoute(text: string, route: ElevenLabsRoute): string {
  return route.kind === 'direct' ? text : text.slice(0, MAX_TTS_CHARS);
}

/** Renderer-facing sentinel for a BYOK user with no ElevenLabs key stored.
 * No em dash: this string is user-visible error copy. */
const NOT_CONFIGURED_BYOK = 'VOICE_NOT_CONFIGURED: add your ElevenLabs key in Settings to enable voice';

/**
 * Renderer-facing sentinel for a voice the direct route's account cannot use
 * (260726). The curated pool is community voices synced into SEI's ElevenLabs
 * account; a BYOK user's key talks to THEIR account, where those voices are
 * not in the library, and BYOK never falls through to the proxy. ElevenLabs
 * answers that with a `voice_not_found` body, which used to surface as a
 * generic failure on every single clip. No em dash: user-visible copy.
 */
const VOICE_NOT_IN_LIBRARY =
  'VOICE_NOT_IN_LIBRARY: this voice is not in your own ElevenLabs library. Add it there, or pick a different voice.';

/** The proxy no longer has a Voice Library voice (see header, 261119). */
const VOICE_LIBRARY_UNAVAILABLE = 'VOICE_LIBRARY_UNAVAILABLE: this Voice Library voice is no longer available';

/** The proxy's refusal of a voice id it does not serve (ttsGate). Matches the
 * deployed proxy's body too (no `reason` field before 261119). */
export function isProxyVoiceRefusal(status: number, body: string): boolean {
  return status === 400 && /library_voice_unavailable|unknown voice_id/.test(body);
}

function isLibraryUnavailableError(err: unknown): boolean {
  return String((err as Error)?.message ?? err ?? '').startsWith('VOICE_LIBRARY_UNAVAILABLE');
}

/** ElevenLabs' "no such voice for this account" answer: a 4xx whose body names
 * the voice id as missing. Status has drifted between 400/404/422 across API
 * revisions, so the body signal is what we match on. */
function isVoiceNotFound(status: number, body: string): boolean {
  if (status !== 400 && status !== 404 && status !== 422) return false;
  return /voice_not_found|voice_does_not_exist|voice[ _]?id[^.]{0,80}(not found|does not exist)/i.test(body);
}

/**
 * Pool voices on the user's own key (261019). Sei's curated pool is public
 * ElevenLabs Voice Library voices. ElevenLabs' docs say a library voice can be
 * used over the API WITHOUT saving it to My Voices first, but "Voice Library
 * voices are not available via the API to free tier users". So on a paid
 * plan the pool just works through the key, and on a free plan every pool
 * clip is refused. Unverified live (no key on the build machine), so the
 * match is on the body's wording and codes rather than one exact status.
 * No em dash: user-visible copy.
 */
const VOICE_NEEDS_PAID_PLAN =
  'VOICE_NEEDS_PAID_PLAN: free ElevenLabs plans cannot use library voices through the API. Pick one of your own voices, or upgrade your ElevenLabs plan.';
const VOICE_ELEVEN_QUOTA = 'VOICE_ELEVEN_QUOTA: your ElevenLabs account is out of credits';
const VOICE_ELEVEN_KEY_INVALID = 'VOICE_ELEVEN_KEY_INVALID: ElevenLabs rejected your key. Check it in Settings.';

/**
 * Map a DIRECT-route (the user's own ElevenLabs account) failure to a
 * sentinel, or null for "no specific meaning, use the generic mapping".
 * Must run before the generic 402 → VOICE_NO_CREDITS mapping: that copy
 * talks about Sei's credits, which a BYOK user does not have.
 */
export function directElevenLabsError(status: number, body: string): string | null {
  if (isVoiceNotFound(status, body)) return VOICE_NOT_IN_LIBRARY;
  if (
    (status === 402 || status === 403 || status === 401) &&
    /free[ _-]?(users?|tier|plan)|library voices?|free_users_not_allowed/i.test(body)
  ) {
    return VOICE_NEEDS_PAID_PLAN;
  }
  // ElevenLabs reports quota as 401 quota_exceeded (long-standing) or 402
  // insufficient_credits (current error table); both mean their own account.
  if (/quota_exceeded|insufficient_credits|exceeds your quota/i.test(body) || status === 402) {
    return VOICE_ELEVEN_QUOTA;
  }
  if (status === 401) return VOICE_ELEVEN_KEY_INVALID;
  return null;
}

/**
 * 260709: conversation language for TTS. Non-English pins ElevenLabs'
 * `language_code` (eleven_flash_v2_5 is multilingual; auto-detect is flaky on
 * the short one-liners a live call produces, so pinning wins). 'en' sends
 * nothing — request bodies stay byte-identical to before. Read fresh per
 * synthesis so an auto-switch applies to the very next spoken line.
 */
/** The config, or null when it cannot be read (callers fall back to defaults). */
async function loadConfigOrNull(): Promise<Awaited<ReturnType<typeof loadConfig>> | null> {
  try {
    return await loadConfig();
  } catch {
    return null;
  }
}

/** The player's language (261116: heard on calls, else the UI language): previews. */
async function ttsLanguage(): Promise<ChatLanguage> {
  try {
    return userChatLanguage(await loadConfig());
  } catch {
    return 'en';
  }
}

/** The language she speaks to this player (261116, companionLanguage): her own pin, else the player's. */
async function characterTtsLanguage(character: Parameters<typeof companionLanguageFor>[0]): Promise<ChatLanguage> {
  try {
    return companionLanguageFor(character, await loadConfig()).language;
  } catch {
    return companionLanguageFor(character, null).language;
  }
}

// Unicode script ranges for the per-message pin below. Kana (hiragana,
// katakana, halfwidth katakana) can only be Japanese; hangul only Korean;
// han is shared by zh and ja, so it reads as Japanese only when the
// conversation is already Japanese (a kanji-only line mid-ja-call).
const KANA_RE = /[぀-ヿㇰ-ㇿｦ-ﾟ]/g;
const HANGUL_RE = /[가-힣ᄀ-ᇿ㄰-㆏]/g;
const HAN_RE = /[一-鿿㐀-䶿豈-﫿]/g;

/** Letters in any script — the denominator of the dominance ratio below. */
const LETTER_RE = /\p{L}/gu;
/**
 * How much of a line's letter content must be CJK before its script overrides
 * the conversation language. 260726: the test was a single unanchored
 * character, so ONE quoted kanji/hanzi/hangul in an otherwise English line
 * pinned the whole clip to zh/ja/ko and it came back garbled. A third of the
 * letters is far above an incidental quote and still below a genuinely mixed
 * CJK line (which carries latin loanwords, names and product terms).
 */
const CJK_PIN_RATIO = 0.3;

function countMatches(text: string, re: RegExp): number {
  return text.match(re)?.length ?? 0;
}

/**
 * Per-message language pin (260726). The conversation language follows the
 * player's voice with a 2-utterance detection lag, and a single reply can mix
 * languages line by line, so pinning every clip to the global chat_language
 * rendered CJK lines with English phonemes on a live call (Lyra spoke
 * English-accented Japanese while chat_language was still 'en'). For CJK the
 * text itself is the ground truth, so it overrides the conversation language,
 * but only when CJK actually DOMINATES the line (CJK_PIN_RATIO); Latin script
 * is ambiguous (en/fr/es share it) and falls back to it.
 */
export function ttsLanguageForText(text: string, conversationLanguage: ChatLanguage): ChatLanguage {
  const kana = countMatches(text, KANA_RE);
  const hangul = countMatches(text, HANGUL_RE);
  const han = countMatches(text, HAN_RE);
  const letters = countMatches(text, LETTER_RE);
  if (!letters || (kana + hangul + han) / letters < CJK_PIN_RATIO) return conversationLanguage;
  if (kana) return 'ja';
  if (hangul) return 'ko';
  return conversationLanguage === 'ja' ? 'ja' : 'zh';
}

/**
 * Chat-register → spoken-register shorthand expansion is an ENGLISH word list
 * ("lmao" → "haha"); on any other conversation language it must not touch the
 * text (a \b-bounded English token can still shadow a real word in French or
 * Spanish). Pure pass-through for non-English.
 */
function spokenTextFor(text: string, language: ChatLanguage): string {
  return language === 'en' ? toSpokenRegister(text) : text.trim();
}

/**
 * The full chat-register → spoken-register conversion for one clip: bracketed
 * stage directions removed (see audioTags.ts — the shipped model READS `[laughs]`
 * aloud as a word rather than performing it), then shorthand expansion (English
 * only), then utterance form — sentence casing and the terminal full stop the
 * texting register drops (see toSpokenUtterance for why that is prosody and not
 * formality). Every language gets tag-stripping and utterance form; the stop
 * mark itself is per-script.
 */
function speechTextFor(text: string, language: ChatLanguage): string {
  const untagged = stripAudioTags(text, SUPPORTS_AUDIO_TAGS);
  return toSpokenUtterance(spokenTextFor(untagged, language), language);
}

// Delivery calmness (260724): voiceStabilityFor moved to shared/voicePitch.ts
// (260725) so the renderer's voice sliders share the same baked defaults.

/**
 * Utterance-context conditioning (260726). ElevenLabs renders the end of a
 * request's text with utterance-FINAL prosody — a hard terminal pitch drop —
 * whenever nothing follows it. `next_text` is read by the model but never
 * spoken: it says "more speech comes after this", so the last word keeps a
 * mid-conversation contour instead of landing hard. The string's content
 * barely matters (only that speech plausibly continues); per-language so a
 * non-English call isn't conditioned on English. `previous_text` is the
 * character's own last spoken line, which stops each clip's START from
 * resetting to fresh-utterance pitch. Live-call speech only — the voice-picker
 * sample SHOULD sound like a complete statement, and its cache key must stay
 * param-stable. The proxy relays both fields (v36); an older deployed proxy
 * strips them (endings just fall again, never an error).
 */
const TTS_NEXT_TEXT: Record<ChatLanguage, string> = {
  en: " anyway, there's more I wanted to say about that.",
  zh: '总之，这件事我还有话想说。',
  ja: 'とにかく、それについてまだ話したいことがあるんだ。',
  ko: '아무튼, 그 얘기는 아직 더 하고 싶은 게 남았어.',
  fr: " enfin, j'ai encore des choses à dire là-dessus.",
  es: ' en fin, todavía tengo más que decir sobre eso.',
  ru: ' в общем, я ещё хотела кое-что об этом сказать.',
  pt: ' enfim, ainda tenho mais coisa pra dizer sobre isso.',
  it: " comunque, ho ancora qualcosa da dire su questo.",
};
/** Keep the conditioning tail short (and under the proxy's 1000-char field cap). */
const TTS_PREVIOUS_TEXT_MAX = 500;
/**
 * Below this many characters a clip carries no NEXT_TEXT. The floor is about
 * one specific failure and only one: a greeting rendered as "yo what's up, eh",
 * the head of next_text SPOKEN ALOUD. That needs so little primary text that
 * the trailing context outweighs it, so it is a next_text problem end to end.
 *
 * 260730: previous_text is no longer gated by it (and the floor itself went
 * 24 → 10). previous_text never bled — it is behind the clip, not in front of
 * it, so there is no head for the model to run into — and gating it was the
 * direct cause of the "starts squeaky, then calms down" report: a call opens on
 * its shortest lines, all of them fell under the floor, and a clip told nothing
 * about what preceded it is synthesized as an isolated exclamation (high onset,
 * wide excursion, no declination) which then takes the character's pitch shift
 * on top. Long sentences carry their own falling contour, so the same shift
 * reads as calm and the call seemed to settle as it went on. It deliberately no
 * longer mirrors STREAM_MIN_CHARS (24) in the voice store — that one picks a
 * PLAYBACK route and says nothing about how a clip is rendered.
 */
const TTS_NEXT_TEXT_MIN_CHARS = 10;

/**
 * Utterance-context conditioning, scoped to ONE reply.
 *
 *   previous_text — the line of THIS SAME reply that ran immediately before
 *     this clip. Supplied by the renderer, which is the only layer that knows
 *     the reply's line array; main used to keep its own last-spoken-per-
 *     character map with a 3-minute TTL, which bled context ACROSS turns (and
 *     raced: a multi-line reply fires all its TTS requests in one tick, so the
 *     map still held the PREVIOUS turn's last line for every one of them).
 *   next_text — sent when another line of this same reply follows, so the clip
 *     does not land a sentence-final pitch drop mid-reply.
 *
 * Both are strictly intra-reply now: the first line of a reply has no
 * previous_text, the last has no next_text, and a single-line reply gets
 * neither. A reply is the unit of speech, so its boundaries are where the
 * prosody should reset.
 *
 * 260726: next_text used to go out on EVERY clip, including final lines, where
 * nothing followed. On the call-opening clip flash stopped merely READING the
 * continuation string and started SPEAKING it.
 */
function ttsContextFor(
  text: string,
  language: ChatLanguage,
  prev: string | undefined,
  more: boolean,
): Record<string, string> {
  // previous_text at ANY length (260730 — see TTS_NEXT_TEXT_MIN_CHARS): the
  // shortest clips are the ones that most need to know what they follow, and
  // they are exactly what the old shared floor withheld it from.
  const withNext = more && text.trim().length >= TTS_NEXT_TEXT_MIN_CHARS;
  return {
    ...(prev ? { previous_text: prev.slice(-TTS_PREVIOUS_TEXT_MAX) } : {}),
    ...(withNext ? { next_text: TTS_NEXT_TEXT[language] ?? TTS_NEXT_TEXT.en } : {}),
  };
}

/**
 * ElevenLabs voice_settings for the dev path (the proxy path sends the same
 * knobs as flat fields — see synthesize). `style: 0` rides along with any
 * stability pin so a nonzero per-voice style default can't re-dramatize the
 * delivery that stability just flattened.
 *
 * 260731: `speed` is gone. It existed only to slow a clip so the renderer's
 * pitched playback landed at normal pace, and it was the unreliable half of
 * that pair — a conditioning hint, not arithmetic, and a short utterance gives
 * the model no room to express it. Pitch is shifted locally now
 * (renderer lib/voice/pitchBus.ts) and synthesis is asked for its natural pace.
 */
function voiceSettingsFor(stability?: number): Record<string, number> | undefined {
  if (stability === undefined) return undefined;
  return { stability, style: 0 };
}

async function getJwtOrNull(): Promise<string | null> {
  try {
    const { data } = await getClient().auth.getSession();
    return data.session?.access_token ?? null;
  } catch {
    return null;
  }
}

/**
 * Local TTS route (260816, china-compat W3+W4): BYOK ('local' backend) users
 * with `tts_engine: 'local'` synthesize through the sherpa-onnx voice packs in
 * main (src/main/speech/) instead of ElevenLabs. Absent means 'elevenlabs'.
 *
 * 261118: the local voice PACKS stay BYOK-only, but Fish Audio also speaks
 * on a cloud account (see fishOnCloud) — the text still bills Sei's credits,
 * the user's own Fish key only generates the audio.
 */
async function localTtsSelected(backend?: AiBackendKind | null): Promise<boolean> {
  try {
    const kind = backend === undefined ? await aiBackendKind() : backend;
    if (kind !== 'local') return false;
    return (await loadConfig()).tts_engine === 'local';
  } catch {
    return false;
  }
}

/** The AI backend kind, or null when it cannot be read (treated as not-local). */
async function aiBackendKind(): Promise<AiBackendKind | null> {
  try {
    const { getAiBackendKind } = await import('../apiKeyStore');
    return await getAiBackendKind();
  } catch {
    return null;
  }
}

/** Fish Audio is offered on cloud too (261118). Its fallback differs by
 * backend: the Fast voices on a local one, Sei's voices (the proxy route) on
 * cloud. 261120 (privacy): on cloud it speaks ONLY when the user picked it in
 * Playtime > Sei > Voice > Advanced (cloud_tts_provider 'fish'). tts_engine
 * and local_tts_model are BYOK settings and never send a cloud line to Fish. */
async function fishOnCloud(backend: AiBackendKind | null): Promise<boolean> {
  if (backend !== 'cloud-proxy') return false;
  return cloudVoiceProvider(await loadConfigOrNull()) === 'fish';
}

/** Fish failure classes already reported this run (analytics, shape only). */
const fishCloudFailuresReported = new Set<string>();
let fishCloudUseReported = false;

/** A cloud Fish line failed: Sei's voices speak it (the caller falls
 * through), the call shows one notice per reason, and analytics gets the
 * failure class once per run. */
function noteFishCloudFallback(characterId: string, reason: FishFailureReason, stage: 'clip' | 'stream'): void {
  console.warn(`[sei/voice] Fish Audio unavailable (${reason}) on cloud, using Sei voices`);
  emitTtsNotice({ kind: 'fish-cloud-fallback', characterId, reason });
  const key = `${stage}:${reason}`;
  if (fishCloudFailuresReported.has(key)) return;
  fishCloudFailuresReported.add(key);
  void loadAnalytics()
    .then((a) => a.capture('voice_fish_cloud_failed', { reason, stage }))
    .catch(() => {});
}

/** First cloud line Fish spoke this run (analytics, shape only). */
function noteFishCloudSpoke(stage: 'clip' | 'stream'): void {
  if (fishCloudUseReported) return;
  fishCloudUseReported = true;
  void loadAnalytics()
    .then((a) => a.capture('voice_fish_cloud_spoke', { stage }))
    .catch(() => {});
}

/**
 * A local synthesis spoke with a SUBSTITUTE voice pack because the pack
 * matching the line's language (the conversation language, or the line's own
 * script when it is predominantly Chinese — see detectSpokenLanguage) is not
 * installed (260908). Pushed to the renderer (main/ipc.ts forwards over
 * voice:tts-notice) so the call UI can show a system notice naming the
 * better-fitting download; the line itself still plays. Fields are pack ids
 * from speech/packs.ts.
 */
export type TtsNotice =
  | {
      kind: 'substitute-pack';
      characterId: string;
      /** Pack that would fit the conversation language but is not installed. */
      missingPackId: string;
      /** Pack the line was actually spoken with. */
      spokenPackId: string;
    }
  | {
      /** 261102: Kokoro is the chosen local model but could not speak this
       * line ('pack-missing': not downloaded; 'failed': the pack would not
       * load or produced no audio), so it was spoken with the Fast voices. */
      kind: 'kokoro-fallback';
      characterId: string;
      reason: 'pack-missing' | 'failed';
    }
  | {
      /** 261103: Fish Audio is the chosen local voice but could not speak
       * this line (see fishTts.ts for the reasons), so it was spoken with the
       * Fast voices. */
      kind: 'fish-fallback';
      characterId: string;
      reason: FishFailureReason;
    }
  | {
      /** 261120: Fish Audio is the chosen CLOUD voice but could not speak
       * this line, so Sei's voices (the proxy route) spoke it instead. */
      kind: 'fish-cloud-fallback';
      characterId: string;
      reason: FishFailureReason;
    }
  | {
      /** 261020 (T158): a cloud line for an OWN ElevenLabs voice was spoken
       * with the character's stand-in Sei voice instead (see header). */
      kind: 'own-voice-stand-in';
      characterId: string;
      reason: OwnVoiceStandInReason;
    }
  | {
      /** 261110: "Sei voices" with the ChatGPT brain could not speak this
       * line (the weekly allowance is out, the rate limit, no session, the
       * service unreachable), so an on-device voice spoke it. */
      kind: 'sei-voices-fallback';
      characterId: string;
      reason: SeiVoicesFallbackReason;
    }
  | {
      /** 261119: the Voice Library voice is gone from Sei cloud; the
       * stand-in pool voice spoke the line (see header). */
      kind: 'library-voice-unavailable';
      characterId: string;
    };

/** Why a "Sei voices" line was spoken on-device (see TtsNotice). */
export type SeiVoicesFallbackReason = 'no-credits' | 'rate-limited' | 'no-session' | 'failed';

/** After the allowance or rate limit refused a "Sei voices" line, lines go
 * straight to the on-device voice for this long instead of asking again. */
export const SEI_VOICES_PAUSE_MS = 10 * 60_000;
let seiVoicesPausedUntil = 0;
let seiVoicesPauseReason: SeiVoicesFallbackReason = 'no-credits';

export function _resetSeiVoicesPauseForTests(): void {
  seiVoicesPausedUntil = 0;
}

function isSeiVoicesRoute(route: ElevenLabsRoute): boolean {
  return route.kind === 'proxy' && route.seiVoices === true;
}

/** The voice_tts_failed provider for a speech route (see ttsFailure.ts). */
function providerOfRoute(route: ElevenLabsRoute): TtsProvider {
  if (route.kind === 'direct') return 'elevenlabs_key';
  if (route.kind === 'unconfigured') return 'unconfigured';
  return route.seiVoices === true ? 'sei_voices' : 'sei_cloud';
}

/** The fallback reason for a failed "Sei voices" request, or null when the
 * error is not one the on-device voice should cover (e.g. VOICE_DISABLED). */
export function seiVoicesFallbackReason(err: unknown): SeiVoicesFallbackReason | null {
  const msg = String((err as Error)?.message ?? err ?? '');
  if (msg.startsWith('VOICE_NO_CREDITS')) return 'no-credits';
  if (msg.startsWith('VOICE_RATE_LIMITED')) return 'rate-limited';
  if (msg.startsWith('VOICE_NO_SESSION')) return 'no-session';
  if (msg.startsWith('VOICE_NOT_CONFIGURED') || msg.startsWith('VOICE_TTS_FAILED')) return 'failed';
  return null;
}

/**
 * "Sei voices" could not speak a line: speak it with the on-device voice and
 * say so. Allowance and rate-limit refusals pause the proxy for
 * SEI_VOICES_PAUSE_MS. Returns null when no on-device voice can speak it
 * either (the caller rethrows the original error).
 */
async function seiVoicesLocalFallback(
  reason: SeiVoicesFallbackReason,
  text: string,
  voiceId: string,
  language: ChatLanguage,
  characterId: string,
  genderHint?: string,
): Promise<ArrayBuffer | null> {
  if (reason === 'no-credits' || reason === 'rate-limited') {
    seiVoicesPausedUntil = Date.now() + SEI_VOICES_PAUSE_MS;
    seiVoicesPauseReason = reason;
  }
  const clip = await tryLocalFallbackClip(text, voiceId, language, characterId, genderHint);
  if (clip) emitTtsNotice({ kind: 'sei-voices-fallback', characterId, reason });
  return clip;
}

/** The pause reason while "Sei voices" is paused, else null. */
function seiVoicesPaused(): SeiVoicesFallbackReason | null {
  return Date.now() < seiVoicesPausedUntil ? seiVoicesPauseReason : null;
}

/** Why an own voice was not spoken with the user's key (see TtsNotice). */
export type OwnVoiceStandInReason = 'no-key' | 'key-invalid' | 'voice-missing' | 'quota' | 'plan';

const ttsNoticeListeners = new Set<(notice: TtsNotice) => void>();
export function onTtsNotice(cb: (notice: TtsNotice) => void): () => void {
  ttsNoticeListeners.add(cb);
  return () => ttsNoticeListeners.delete(cb);
}
function emitTtsNotice(notice: TtsNotice): void {
  for (const l of ttsNoticeListeners) l(notice);
}

const PROXY_ROUTE: ElevenLabsRoute = { kind: 'proxy' };

/**
 * The direct-route sentinel that means "the user's key cannot speak this own
 * voice right now", mapped to a stand-in reason; null for anything else (a
 * network blip or 5xx keeps its normal error, it is not the key's fault).
 */
export function ownKeyFailureReason(err: unknown): OwnVoiceStandInReason | null {
  const msg = String((err as Error)?.message ?? err);
  if (msg.startsWith('VOICE_ELEVEN_KEY_INVALID')) return 'key-invalid';
  if (msg.startsWith('VOICE_NOT_IN_LIBRARY')) return 'voice-missing';
  if (msg.startsWith('VOICE_ELEVEN_QUOTA')) return 'quota';
  if (msg.startsWith('VOICE_NEEDS_PAID_PLAN')) return 'plan';
  return null;
}

/**
 * Own-key refusals remembered per (key, voice) for a few minutes, so a call
 * on a dead key does not pay a failed ElevenLabs round trip before every
 * line. Keyed on a key fingerprint: saving a different key retries at once.
 */
const OWN_KEY_FAILURE_TTL_MS = 5 * 60_000;
/** Hard cap on remembered refusals (expired ones are pruned first). */
const OWN_KEY_FAILURE_MAX = 64;
const ownKeyFailures = new Map<string, { reason: OwnVoiceStandInReason; until: number }>();
function ownKeyFailureKey(key: string, voiceId: string): string {
  return `${createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16)}:${voiceId}`;
}
function rememberOwnKeyFailure(k: string, reason: OwnVoiceStandInReason): void {
  const now = Date.now();
  for (const [key, v] of ownKeyFailures) if (v.until <= now) ownKeyFailures.delete(key);
  ownKeyFailures.delete(k);
  // Map iteration is insertion order: drop the oldest past the cap.
  while (ownKeyFailures.size >= OWN_KEY_FAILURE_MAX) {
    const oldest = ownKeyFailures.keys().next().value;
    if (oldest === undefined) break;
    ownKeyFailures.delete(oldest);
  }
  ownKeyFailures.set(k, { reason, until: now + OWN_KEY_FAILURE_TTL_MS });
}
/**
 * Forget every remembered refusal. Called when the stored key is saved or
 * removed: re-saving the SAME key (after topping up ElevenLabs credits, or
 * restoring a deleted voice) should retry at once, not wait out the TTL.
 */
export function clearOwnKeyFailures(): void {
  ownKeyFailures.clear();
}
/** Test seam. */
export function _resetOwnKeyFailuresForTests(): void {
  ownKeyFailures.clear();
}
/** Test seam: how many refusals are remembered. */
export function _ownKeyFailureCountForTests(): number {
  return ownKeyFailures.size;
}

interface SpeakPlan {
  route: ElevenLabsRoute;
  /** The voice id to send: the pick, or the stand-in pool voice. */
  speakId: string;
  /** A refusal of the user's key may retry once via the proxy stand-in. */
  canFallBack: boolean;
  /** A Voice Library voice on the proxy: a refusal retries once with the
   * stand-in pool voice (261119). */
  libraryRetry?: boolean;
}

/**
 * Where one ElevenLabs line goes and in which voice (261020, T158). Only an
 * own voice on cloud differs from the base route: with a key it goes direct
 * (unless that key was just refused for this voice), without one it speaks
 * the stand-in pool voice through the proxy and says so.
 */
async function planSpeech(
  character: Character,
  voiceId: string,
  own: boolean,
  library = false,
): Promise<SpeakPlan> {
  const { route, ownKeyOnCloud } = await resolveTtsRoute({ own });
  // Voice Library voice (261119): the proxy refused it a moment ago, so the
  // stand-in speaks without asking again until the memory expires.
  if (library && route.kind === 'proxy') {
    if (libraryVoiceRefused(voiceId)) {
      emitTtsNotice({ kind: 'library-voice-unavailable', characterId: character.id });
      return { route, speakId: libraryVoiceStandInId(character), canFallBack: false };
    }
    return { route, speakId: voiceId, canFallBack: false, libraryRetry: true };
  }
  if (own && route.kind === 'proxy') {
    emitTtsNotice({ kind: 'own-voice-stand-in', characterId: character.id, reason: 'no-key' });
    return { route, speakId: ownVoiceStandInId(character), canFallBack: false };
  }
  if (ownKeyOnCloud && route.kind === 'direct') {
    const failed = ownKeyFailures.get(ownKeyFailureKey(route.key, voiceId));
    if (failed && failed.until > Date.now()) {
      emitTtsNotice({ kind: 'own-voice-stand-in', characterId: character.id, reason: failed.reason });
      return { route: PROXY_ROUTE, speakId: ownVoiceStandInId(character), canFallBack: false };
    }
  }
  return { route, speakId: voiceId, canFallBack: ownKeyOnCloud };
}

/**
 * Run one synthesis attempt with the planned voice; when the proxy refuses a
 * Voice Library voice, remember it, say so, and run it once more with the
 * stand-in pool voice (261119).
 */
async function withLibraryStandIn<T>(
  plan: SpeakPlan,
  character: Character,
  attempt: (speakId: string) => Promise<T>,
): Promise<T> {
  try {
    return await attempt(plan.speakId);
  } catch (err) {
    if (!plan.libraryRetry || !isLibraryUnavailableError(err)) throw err;
    rememberLibraryRefusal(plan.speakId);
    emitTtsNotice({ kind: 'library-voice-unavailable', characterId: character.id });
    return await attempt(libraryVoiceStandInId(character));
  }
}

/**
 * After a failed direct attempt: the reason to fall back with (and the
 * refusal remembered), or null when the error must propagate as-is.
 */
function ownKeyFallback(plan: SpeakPlan, character: Character, err: unknown): OwnVoiceStandInReason | null {
  if (!plan.canFallBack || plan.route.kind !== 'direct') return null;
  const reason = ownKeyFailureReason(err);
  if (!reason) return null;
  rememberOwnKeyFailure(ownKeyFailureKey(plan.route.key, plan.speakId), reason);
  emitTtsNotice({ kind: 'own-voice-stand-in', characterId: character.id, reason });
  return reason;
}

/**
 * Synthesize via the local sherpa engine and encode as WAV bytes. The
 * character's persisted ElevenLabs voiceId maps to a local voice by GENDER
 * (speech/localVoice.ts) plus the clip's language; `voicePitch` still applies
 * renderer-side through pitchBus playbackRate, untouched.
 *
 * 260908: the pack pick is INSTALLED-AWARE (speech pickLocalVoice). The old
 * resolution demanded exactly the (gender, language) slot's pack, so a zh
 * conversation with only the English pack installed threw VOICE_PACK_MISSING
 * on every line and the whole call went silent while a working voice sat on
 * disk. Now any installed pack can speak (language match preferred), and a
 * cross-language substitute additionally emits a TtsNotice naming the pack
 * that would fit better. Only when NO voice pack is installed does
 * `VOICE_PACK_MISSING:<packId>` still throw, carrying the language-matching
 * pack id — the renderer turns that into a download hint; never
 * auto-download mid-call.
 *
 * The language keyed on is the LINE's effective language, not just the
 * conversation's (speech detectSpokenLanguage): a predominantly Chinese line
 * in an 'en' conversation prefers an installed zh pack, and when the zh pack
 * is missing the notice names it — the line is what cannot be spoken well,
 * whatever the session language says.
 */
async function synthesizeLocalClip(
  text: string,
  voiceId: string,
  language: ChatLanguage,
  characterId: string,
  /** metadata.voiceOwn.gender for an own-account voice (261019). */
  genderHint?: string,
): Promise<ArrayBuffer> {
  const speech = await import('../speech');
  const effLanguage = speech.detectSpokenLanguage(text, language);
  const gender = speech.voiceGenderFor(voiceId, genderHint);
  // 261102: Kokoro, when chosen, speaks the languages/genders it has a voice
  // for. A missing or broken Kokoro pack falls through to the Fast voices
  // below (with a call notice) instead of leaving the companion silent.
  let kokoroFallback: 'pack-missing' | 'failed' | null = null;
  if (localTtsModel(await loadConfigOrNull()) === 'kokoro') {
    const voice = speech.pickKokoroVoice(gender, effLanguage);
    if (voice) {
      try {
        const { samples, sampleRate } = await speech.synthesizeKokoro(text, voice);
        const { encodeWav } = await import('./stt');
        return encodeWav(samples, sampleRate);
      } catch (err) {
        const msg = String((err as Error)?.message ?? err);
        // The Fast voices run on the same sherpa-onnx runtime: when that
        // would not load (issue #59: Smart App Control blocking it), falling
        // back only turns the real cause into a pack-missing prompt.
        const runtimeAt = msg.indexOf('SPEECH_RUNTIME_FAILED');
        if (runtimeAt >= 0) throw new Error(msg.slice(runtimeAt));
        kokoroFallback = msg.startsWith('VOICE_PACK_MISSING') ? 'pack-missing' : 'failed';
        console.warn(`[sei/voice] Kokoro unavailable, using the Fast voices: ${msg}`);
      }
    }
  } else {
    // Switched away from Kokoro: free its engines now rather than at the
    // idle timeout (a no-op when none are loaded).
    speech.releaseKokoroEngines('model switched');
  }
  const ready: SpeechPackId[] = [];
  for (const id of speech.SPEECH_PACK_IDS) {
    if (id.startsWith('tts-') && id !== 'tts-kokoro' && (await speech.packReady(id))) ready.push(id);
  }
  const pick = speech.pickLocalVoice(gender, effLanguage, ready);
  if (!pick) {
    // Kokoro was chosen and only its pack is missing: name that download.
    throw speech.packMissingError(
      kokoroFallback === 'pack-missing'
        ? 'tts-kokoro'
        : speech.LOCAL_VOICE_SPEC[speech.localVoiceFor(gender, effLanguage)].packId,
    );
  }
  if (kokoroFallback) {
    emitTtsNotice({ kind: 'kokoro-fallback', characterId, reason: kokoroFallback });
  } else if (pick.missingPreferredPack) {
    emitTtsNotice({
      kind: 'substitute-pack',
      characterId,
      missingPackId: pick.missingPreferredPack,
      spokenPackId: speech.LOCAL_VOICE_SPEC[pick.voice].packId,
    });
  }
  const { samples, sampleRate } = await speech.synthesizeLocal(text, pick.voice);
  const { encodeWav } = await import('./stt');
  return encodeWav(samples, sampleRate);
}

/**
 * Last-resort local synthesis when the CONFIGURED voice route cannot produce
 * audio at all (260908): a BYOK user with no ElevenLabs key stored used to get
 * a hard VOICE_NOT_CONFIGURED on every line even with a local voice pack
 * installed and ready. Returns null (caller throws its original sentinel)
 * when no pack is installed or local synthesis fails.
 */
async function tryLocalFallbackClip(
  text: string,
  voiceId: string,
  language: ChatLanguage,
  characterId: string,
  genderHint?: string,
): Promise<ArrayBuffer | null> {
  try {
    return await synthesizeLocalClip(text, voiceId, language, characterId, genderHint);
  } catch (err) {
    console.warn(`[sei/voice] local TTS fallback unavailable: ${(err as Error).message}`);
    return null;
  }
}

/**
 * Fish Audio (261103): the line's plan, or why it cannot be spoken with Fish
 * right now (no key, or a refusal remembered for this key and voice). The
 * voice and the request language key on the LINE's effective language, the
 * same way the local packs do (detectSpokenLanguage).
 */
async function prepareFishLine(
  characterId: string,
  text: string,
  voiceId: string,
  language: ChatLanguage,
  genderHint?: string,
): Promise<{ key: string; plan: FishVoicePlan; language: string } | { fail: FishFailureReason }> {
  const key = await resolveFishKey();
  if (!key) return { fail: 'no-key' };
  const speech = await import('../speech');
  const effLanguage = speech.detectSpokenLanguage(text, language);
  const gender = speech.voiceGenderFor(voiceId, genderHint);
  const override = (await loadConfigOrNull())?.fish_voice_overrides?.[characterId];
  const plan = planFishVoice(override, gender, effLanguage);
  const remembered = rememberedFishFailure(key, plan.id);
  if (remembered) return { fail: remembered };
  return { key, plan, language: effLanguage };
}

/** A Fish failure for one line: remember it when it is terminal. The notice
 * waits until the Fast voice has actually spoken the line (emitFishFallback). */
function noteFishFailure(
  err: unknown,
  prep: { key: string; plan: FishVoicePlan },
): FishFailureReason {
  const reason = fishFailureReason(err) ?? 'failed';
  rememberFishFailure(prep.key, prep.plan.id, reason);
  return reason;
}

/** Say the Fast voice spoke a line Fish could not. Only after the Fast clip
 * is in hand: with no Fast pack the line throws VOICE_PACK_MISSING instead,
 * and that pack-missing notice is the one the user sees. */
function emitFishFallback(characterId: string, reason: FishFailureReason): void {
  console.warn(`[sei/voice] Fish Audio unavailable (${reason}), using the Fast voices`);
  emitTtsNotice({ kind: 'fish-fallback', characterId, reason });
}

async function fishSelected(): Promise<boolean> {
  return localTtsModel(await loadConfigOrNull()) === 'fish';
}

/**
 * One whole Fish clip (mp3), or why Fish could not speak the line: the caller
 * then speaks it with the Fast voices and, once that worked, sends the notice.
 */
async function trySynthesizeFishLine(
  characterId: string,
  text: string,
  voiceId: string,
  language: ChatLanguage,
  genderHint?: string,
): Promise<{ audio: ArrayBuffer } | { fail: FishFailureReason }> {
  const prep = await prepareFishLine(characterId, text, voiceId, language, genderHint);
  if ('fail' in prep) return prep;
  try {
    return { audio: await synthesizeFish(prep.key, text.slice(0, MAX_TTS_CHARS), prep.plan, prep.language) };
  } catch (err) {
    return { fail: noteFishFailure(err, prep) };
  }
}

async function fetchAudio(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  direct = false,
  wall = !direct,
): Promise<ArrayBuffer> {
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), TTS_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (err) {
    clearTimeout(timeout);
    throw new Error(`VOICE_TTS_FAILED: ${(err as Error).message}`);
  }
  if (!res.ok) {
    clearTimeout(timeout);
    const text = await res.text().catch(() => '');
    // Direct route (the user's own ElevenLabs account): its own vocabulary
    // first (see directElevenLabsError), so a BYOK 402 never reads as Sei's
    // credit wall and a free-plan refusal says what it is.
    const directErr = direct ? directElevenLabsError(res.status, text) : null;
    if (directErr) throw new Error(directErr);
    if (!direct && isProxyVoiceRefusal(res.status, text)) throw new Error(VOICE_LIBRARY_UNAVAILABLE);
    if (res.status === 402) {
      // 261005: the proxy's ledger is out. A direct (own ElevenLabs key) 402 is
      // the user's own account, not Sei's credit wall.
      // 261110: nor is a "Sei voices" 402 (the ChatGPT brain still works,
      // the line falls back to an on-device voice), so `wall` is false there.
      if (wall) noteCreditWall({ reason: 'depleted' }, { surface: 'voice', trigger: 'tts' });
      throw new Error('VOICE_NO_CREDITS: playtime balance exhausted');
    }
    if (res.status === 429) throw new Error('VOICE_RATE_LIMITED: daily usage cap reached');
    if (res.status === 503) throw new Error('VOICE_NOT_CONFIGURED: voice service unavailable');
    // Log a truncated excerpt for diagnosis; never bubble upstream bodies.
    console.warn(`[sei/voice] tts upstream ${res.status}: ${text.slice(0, 200)}`);
    throw new Error(`VOICE_TTS_FAILED: status ${res.status}`);
  }
  // Response established (headers in): the timeout was a connect / time-to-
  // first-byte guard, NOT a whole-delivery deadline. A near-cap (up to 1000
  // char) clip's body can take longer than TTS_TIMEOUT_MS to download; clear
  // the timer now so reading it can't abort mid-stream.
  clearTimeout(timeout);
  const buf = await res.arrayBuffer();
  return buf;
}

/**
 * Route a (text, voiceId) pair to a resolved ElevenLabs key or the proxy
 * (see resolveElevenLabsRoute — the dev env key and the BYOK stored key are
 * the 'direct' branch; BYOK with no key throws VOICE_NOT_CONFIGURED).
 * `stability` (high for calm characters — see voiceStabilityFor) flattens
 * delivery. The proxy relays it into voice_settings; an older deployed proxy
 * strips the field (speech then runs expressive until the proxy ships, never
 * an error). Pitch is NOT a synthesis parameter — see voiceSettingsFor.
 */
async function synthesize(
  text: string,
  voiceId: string,
  language: ChatLanguage = 'en',
  stability?: number,
  routeArg?: ElevenLabsRoute,
  context?: Record<string, string>,
  opts: SpeakOpts = {},
): Promise<ArrayBuffer> {
  // Non-English pins the synthesis language (per-message via
  // ttsLanguageForText). An older deployed proxy strips the unknown field —
  // speech still auto-detects, never an error — same forward-compat stance
  // as `speed`.
  const langField = language !== 'en' ? { language_code: language } : {};
  const settings = voiceSettingsFor(stability);
  const route = routeArg ?? (await resolveSpeakRoute());
  if (route.kind === 'direct') {
    return fetchAudio(
      `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream?output_format=${ELEVENLABS_OUTPUT_FORMAT}`,
      { 'xi-api-key': route.key },
      { text, model_id: ELEVENLABS_TTS_MODEL, ...langField, ...(context ?? {}), ...(settings ? { voice_settings: settings } : {}) },
      true,
    );
  }
  // BYOK with no key: fail with the setup hint instead of trying the proxy
  // with a JWT a BYOK user may not have (and did not opt into being metered by).
  if (route.kind === 'unconfigured') throw new Error(NOT_CONFIGURED_BYOK);
  // Text-chat read-aloud never speaks with Sei's cloud voices (see
  // chatReadAloudTts): this is the last stop before /tts/speech.
  if (opts.noCloud) throw new Error(VOICE_CLOUD_BLOCKED);
  const jwt = await getJwtOrNull();
  if (!jwt) throw new Error('VOICE_NO_SESSION: sign in to use voice calls');
  return fetchAudio(
    `${PROXY_BASE_URL}/tts/speech`,
    { Authorization: `Bearer ${jwt}` },
    { text, voice_id: voiceId, ...langField, ...(context ?? {}), ...(stability !== undefined ? { stability } : {}) },
    false,
    !isSeiVoicesRoute(route),
  );
}

/**
 * 260724 latency: pre-establish the TCP+TLS connection to the TTS origin.
 * Conversation gaps outlive fetch's keep-alive window, so without this every
 * reply's first audio byte pays a fresh connection setup to the proxy edge.
 * Called fire-and-forget when a voice turn is DISPATCHED (chat:send while a
 * call is live, voice:greet, voice:companion-turn in src/main/ipc.ts) so the
 * handshake overlaps the LLM turn and the pooled connection is fresh when the
 * reply's synthesis request lands. Best-effort: never throws, any response
 * status counts (only the connection matters), throttled so bursty dispatch
 * paths cannot stack requests.
 */
let lastPrewarmAt = 0;
const PREWARM_MIN_INTERVAL_MS = 3_000;
export function prewarmTts(): void {
  const now = Date.now();
  if (now - lastPrewarmAt < PREWARM_MIN_INTERVAL_MS) return;
  lastPrewarmAt = now;
  // Fire-and-forget: the route only picks the ORIGIN to warm, so the key
  // store read rides inside the async wrapper (callers stay synchronous).
  void (async () => {
    const route = await resolveSpeakRoute().catch((): ElevenLabsRoute => ({ kind: 'proxy' }));
    // Unconfigured BYOK: no request will follow, so nothing to warm.
    if (route.kind === 'unconfigured') return;
    // 261125: the proxy edge answers HEAD with `connection: close`, so the
    // HEAD below left no pooled connection to reuse there; the proxy gets a
    // GET /health instead (proxyPrewarm.ts, which has its own throttle).
    if (route.kind !== 'direct') {
      const { prewarmProxyConnection } = await import('../proxyPrewarm');
      prewarmProxyConnection();
      return;
    }
    const origin = 'https://api.elevenlabs.io';
    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), 3_000);
    await fetch(origin, { method: 'HEAD', signal: ctrl.signal })
      .catch(() => {})
      .finally(() => clearTimeout(timeout));
  })();
}

/** Synthesize `text` in `characterId`'s voice; resolves to audio/mpeg bytes.
 * A failure is reported as voice_tts_failed (phase `clip`, see ttsFailure.ts)
 * and rethrown unchanged. */
export async function voiceTts(args: {
  characterId: string;
  text: string;
  /** Another line of this same reply follows (see ttsContextFor). */
  more?: boolean;
  /** The line of the SAME reply spoken immediately before this one. */
  prev?: string;
}): Promise<ArrayBuffer> {
  const trace = newTtsTrace();
  try {
    return await voiceTtsClip(args, trace);
  } catch (err) {
    reportTtsFailure('clip', trace.provider, err);
    throw err;
  }
}

/**
 * Text-chat "Read replies aloud" (T630) speaks only with voices that cost Sei
 * nothing: the on-device packs, or the user's own ElevenLabs / Fish key. Until
 * the proxy meters TTS, a line that would go to Sei's cloud voices
 * (/tts/speech on Sei's key: the cloud pool, a Voice Library voice, the
 * own-voice stand-in, the Fish-on-cloud fallback, "Sei voices") is refused
 * with this sentinel instead. Voice calls are unaffected.
 */
export const VOICE_CLOUD_BLOCKED = 'VOICE_CLOUD_BLOCKED: read-aloud does not use Sei cloud voices';

interface SpeakOpts {
  /** Refuse every route that reaches Sei's /tts/speech (read-aloud). */
  noCloud?: boolean;
}

/** Where a read-aloud line for one companion would be spoken. `allowed`
 * false means the route is Sei's cloud voices (reason 'cloud_tts'). */
export interface ChatReadAloudRoute {
  allowed: boolean;
  provider: TtsProvider;
  reason: 'cloud_tts' | null;
}

/**
 * The route a read-aloud line for `characterId` takes, read with the same
 * steps voiceTtsClip takes (Fish on cloud, local voices, then the ElevenLabs
 * route of resolveTtsRoute). The composer shows the toggle only when allowed;
 * voiceTtsClip refuses a cloud line on its own anyway (noCloud).
 */
export async function chatReadAloudRoute(characterId: string): Promise<ChatReadAloudRoute> {
  const ok = (provider: TtsProvider): ChatReadAloudRoute => ({ allowed: true, provider, reason: null });
  const character = await getCharacter(characterId);
  // Nothing is synthesized for these (the line fails with its own notice).
  if (!character || character.metadata?.voiceId === NO_VOICE_ID) return ok('unknown');
  const backend = await aiBackendKind();
  if (await fishOnCloud(backend)) return ok('fish_cloud');
  if (await localTtsSelected(backend)) return ok((await fishSelected()) ? 'fish' : 'local');
  const { route } = await resolveTtsRoute({ own: ownVoicePickOf(character) !== null });
  if (route.kind === 'proxy') return { allowed: false, provider: providerOfRoute(route), reason: 'cloud_tts' };
  return ok(providerOfRoute(route));
}

/** chat_read_aloud_suppressed goes out at most once per run. */
let readAloudSuppressedReported = false;

/** Read-aloud was wanted but the route is Sei's cloud voices (analytics,
 * shape only). `stage`: the composer hid an enabled toggle, or main refused
 * a line. */
export function noteChatReadAloudSuppressed(stage: 'toggle' | 'speak', provider: TtsProvider): void {
  if (readAloudSuppressedReported) return;
  readAloudSuppressedReported = true;
  void loadAnalytics()
    .then((a) => a.capture('chat_read_aloud_suppressed', { reason: 'cloud_tts', stage, provider }))
    .catch(() => {});
}

export function _resetChatReadAloudSuppressedForTests(): void {
  readAloudSuppressedReported = false;
}

export type ChatReadAloudTtsResult =
  | { ok: true; audio: ArrayBuffer; provider: TtsProvider }
  | { ok: false; error: string; provider: TtsProvider };

/**
 * One read-aloud line (voice:chat-tts). Same synthesis as voiceTts with
 * noCloud set, and it resolves with the provider main actually used (for
 * chat_broadcast_spoken) instead of rejecting, so a failure keeps its
 * provider across IPC. A cloud refusal is not a voice_tts_failed.
 */
export async function chatReadAloudTts(args: {
  characterId: string;
  text: string;
  more?: boolean;
  prev?: string;
}): Promise<ChatReadAloudTtsResult> {
  const trace = newTtsTrace();
  try {
    const audio = await voiceTtsClip(args, trace, { noCloud: true });
    return { ok: true, audio, provider: trace.provider };
  } catch (err) {
    const error = String((err as Error)?.message ?? err ?? 'failed');
    if (error.startsWith('VOICE_CLOUD_BLOCKED')) noteChatReadAloudSuppressed('speak', trace.provider);
    else reportTtsFailure('clip', trace.provider, err);
    return { ok: false, error, provider: trace.provider };
  }
}

async function voiceTtsClip(
  args: { characterId: string; text: string; more?: boolean; prev?: string },
  trace: TtsTrace,
  opts: SpeakOpts = {},
): Promise<ArrayBuffer> {
  const character = await getCharacter(args.characterId);
  if (!character) throw new Error('VOICE_TTS_FAILED: character not found');
  // Explicit "no voice" pick (260720): a silent companion never synthesizes.
  // The renderer's TTS catch paths swallow this sentinel quietly (text still
  // lands in transcripts; no audio plays).
  if (character.metadata?.voiceId === NO_VOICE_ID) {
    throw new Error('VOICE_DISABLED: this companion has no voice');
  }
  const voiceId = await resolveVoiceId(character);
  // Per-message pin: the text's own script beats the conversation language
  // (see ttsLanguageForText — the fix for English-accented CJK). A
  // character-pinned language (metadata.language, 260730) beats auto-detect.
  const language = ttsLanguageForText(
    args.text,
    await characterTtsLanguage(character),
  );
  // Local TTS route (see localTtsSelected): same register conversion, no
  // proxy clip cap (the IPC boundary already bounds text length), WAV bytes
  // instead of mp3 — the renderer's blob playback sniffs the container.
  const own = ownVoicePickOf(character);
  // A Voice Library voice (261119): its gender picks the local voice and the
  // stand-in, like an own voice's.
  const library = libraryVoicePickOf(character);
  const genderHint = own?.gender ?? library?.gender;
  const backend = await aiBackendKind();
  // 261118: Fish Audio on a cloud account (261120: only when picked in
  // Playtime > Sei > Advanced). A failure here falls through to Sei's voices
  // below, never to the Fast voices (BYOK-only packs).
  if (await fishOnCloud(backend)) {
    trace.provider = 'fish_cloud';
    const fishText = speechTextFor(args.text, language);
    if (!fishText) throw new Error('VOICE_TTS_FAILED: empty text');
    const fish = await trySynthesizeFishLine(args.characterId, fishText, voiceId, language, genderHint);
    if ('audio' in fish) {
      noteFishCloudSpoke('clip');
      return fish.audio;
    }
    // Read-aloud has no Sei-voices fallback: the line fails as Fish's.
    if (opts.noCloud) throw new Error(`VOICE_TTS_FAILED: fish ${fish.fail}`);
    noteFishCloudFallback(args.characterId, fish.fail, 'clip');
  }
  if (await localTtsSelected(backend)) {
    trace.provider = 'local';
    const localText = speechTextFor(args.text, language);
    if (!localText) throw new Error('VOICE_TTS_FAILED: empty text');
    // 261103: Fish Audio, when chosen, speaks first; any failure falls back
    // to the Fast voices below, with a notice once that clip exists.
    if (await fishSelected()) {
      trace.provider = 'fish';
      const fish = await trySynthesizeFishLine(args.characterId, localText, voiceId, language, genderHint);
      if ('audio' in fish) return fish.audio;
      trace.provider = 'local';
      const clip = await synthesizeLocalClip(localText, voiceId, language, args.characterId, genderHint);
      emitFishFallback(args.characterId, fish.fail);
      return clip;
    }
    return await synthesizeLocalClip(localText, voiceId, language, args.characterId, genderHint);
  }
  // Read-aloud: refuse a line bound for Sei's cloud voices before planSpeech
  // emits stand-in notices for it (synthesize refuses any proxy route too).
  if (opts.noCloud) {
    const { route: base } = await resolveTtsRoute({ own: own !== null });
    if (base.kind === 'proxy') {
      trace.provider = providerOfRoute(base);
      throw new Error(VOICE_CLOUD_BLOCKED);
    }
  }
  // An own-account voice (261019) goes direct with the user's key, on cloud
  // too (261020); without a usable key on cloud it speaks the stand-in pool
  // voice through the proxy instead (planSpeech). The pick is never swapped.
  const plan = await planSpeech(character, voiceId, own !== null, library !== null);
  const { route } = plan;
  trace.provider = providerOfRoute(route);
  // BYOK on the ElevenLabs engine with no key stored (260908): before failing
  // with the setup hint, try any installed local voice pack — an accented or
  // substitute local voice beats a silent call, and the hint still shows when
  // nothing local can speak either.
  if (route.kind === 'unconfigured') {
    const localText = speechTextFor(args.text, language);
    if (!localText) throw new Error('VOICE_TTS_FAILED: empty text');
    const fallback = await tryLocalFallbackClip(localText, voiceId, language, args.characterId, genderHint);
    if (fallback) return fallback;
    throw new Error(NOT_CONFIGURED_BYOK);
  }
  // Spoken register BEFORE the cap: chat lines mirrored into the call carry
  // shorthand ("lmao", "rn") that TTS would read literally, and texting
  // punctuation that reads as an unfinished thought — see speechTextFor.
  const spoken = speechTextFor(args.text, language);
  const text = clipForRoute(spoken, route);
  if (!text) throw new Error('VOICE_TTS_FAILED: empty text');
  // previous_text is conditioning, so it gets the same register the clip
  // itself is rendered in.
  const prev = args.prev ? speechTextFor(args.prev, language) : undefined;
  const context = ttsContextFor(text, language, prev, args.more === true);
  const stability = voiceStabilityFor(character);
  // 261110: "Sei voices" with the ChatGPT brain. While the allowance or rate
  // limit has paused it, and whenever a line fails, an on-device voice
  // speaks the line instead (with a notice), never the credit wall.
  if (isSeiVoicesRoute(route)) {
    const paused = seiVoicesPaused();
    if (paused) {
      const clip = await seiVoicesLocalFallback(paused, spoken, voiceId, language, args.characterId, genderHint);
      if (clip) return clip;
    }
    try {
      return await withLibraryStandIn(plan, character, (id) =>
        synthesize(text, id, language, stability, route, context, opts),
      );
    } catch (err) {
      const reason = seiVoicesFallbackReason(err);
      if (!reason) throw err;
      const clip = await seiVoicesLocalFallback(reason, spoken, voiceId, language, args.characterId, genderHint);
      if (clip) return clip;
      throw err;
    }
  }
  try {
    return await withLibraryStandIn(plan, character, (id) =>
      synthesize(text, id, language, stability, route, context, opts),
    );
  } catch (err) {
    // Cloud + own voice + a key ElevenLabs refused: speak this line with the
    // stand-in pool voice through the proxy (the notice already went out).
    // Never for read-aloud: that stand-in is Sei's cloud voice.
    if (opts.noCloud || !ownKeyFallback(plan, character, err)) throw err;
    trace.provider = 'sei_cloud';
    const proxyText = clipForRoute(spoken, PROXY_ROUTE);
    return await synthesize(
      proxyText,
      ownVoiceStandInId(character),
      language,
      stability,
      PROXY_ROUTE,
      ttsContextFor(proxyText, language, prev, args.more === true),
    );
  }
}

interface OpenedTtsStream {
  body: NonNullable<Response['body']>;
  ctrl: AbortController;
}

/**
 * Open one streaming synthesis request (headers in, body not read yet).
 * Pre-flight failures throw the renderer-facing sentinels, direct-route
 * vocabulary first (see fetchAudio / directElevenLabsError). The fixed
 * timeout guards connect / time-to-first-byte only and is cleared once the
 * response is established; the body is guarded by the caller's stall
 * watchdog on the returned AbortController.
 */
async function openTtsStream(
  route: ElevenLabsRoute,
  voiceId: string,
  text: string,
  language: ChatLanguage,
  stability: number | undefined,
  context: Record<string, string>,
): Promise<OpenedTtsStream> {
  // Language pin for non-English (see synthesize — same forward-compat stance).
  const langField = language !== 'en' ? { language_code: language } : {};
  const settings = voiceSettingsFor(stability);
  const url = route.kind === 'direct'
    ? `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream?output_format=${ELEVENLABS_OUTPUT_FORMAT}`
    : `${PROXY_BASE_URL}/tts/speech`;
  let headers: Record<string, string>;
  let body: unknown;
  if (route.kind === 'direct') {
    headers = { 'xi-api-key': route.key };
    body = { text, model_id: ELEVENLABS_TTS_MODEL, ...langField, ...context, ...(settings ? { voice_settings: settings } : {}) };
  } else {
    const jwt = await getJwtOrNull();
    if (!jwt) throw new Error('VOICE_NO_SESSION: sign in to use voice calls');
    headers = { Authorization: `Bearer ${jwt}` };
    body = { text, voice_id: voiceId, ...langField, ...context, ...(stability !== undefined ? { stability } : {}) };
  }

  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), TTS_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (err) {
    clearTimeout(timeout);
    throw new Error(`VOICE_TTS_FAILED: ${(err as Error).message}`);
  }
  if (!res.ok || !res.body) {
    clearTimeout(timeout);
    const bodyText = await res.text().catch(() => '');
    // Direct route vocabulary first (see fetchAudio / directElevenLabsError).
    const directErr = route.kind === 'direct' && !res.ok ? directElevenLabsError(res.status, bodyText) : null;
    if (directErr) throw new Error(directErr);
    if (route.kind !== 'direct' && isProxyVoiceRefusal(res.status, bodyText)) {
      throw new Error(VOICE_LIBRARY_UNAVAILABLE);
    }
    if (res.status === 402) {
      // 261005: see fetchAudio; only the proxy route is Sei's credit wall.
      if (route.kind !== 'direct' && !isSeiVoicesRoute(route)) {
        noteCreditWall({ reason: 'depleted' }, { surface: 'voice', trigger: 'tts' });
      }
      throw new Error('VOICE_NO_CREDITS: playtime balance exhausted');
    }
    if (res.status === 429) throw new Error('VOICE_RATE_LIMITED: daily usage cap reached');
    if (res.status === 503) throw new Error('VOICE_NOT_CONFIGURED: voice service unavailable');
    console.warn(`[sei/voice] tts upstream ${res.status}: ${bodyText.slice(0, 200)}`);
    throw new Error(`VOICE_TTS_FAILED: status ${res.status}`);
  }
  // Response established (headers in): the fixed timeout guarded connect /
  // time-to-first-byte only, NOT the whole stream. A near-cap reply can take
  // longer than TTS_TIMEOUT_MS to fully stream, so a whole-delivery deadline
  // would abort playback mid-sentence; the body is instead guarded by the
  // caller's inter-chunk stall watchdog, on this same AbortController.
  clearTimeout(timeout);
  return { body: res.body, ctrl };
}

/** Monotonic stream ids for voiceTtsStream (uniqueness within one main run). */
let nextStreamSeq = 1;

export type TtsStreamEvent =
  | { streamId: string; chunk: ArrayBuffer }
  | { streamId: string; done: true }
  | { streamId: string; error: string };

/**
 * Streaming synthesis (260705). Same request as voiceTts — the proxy (and the
 * dev path) already hit ElevenLabs' /stream endpoint; the buffering was OURS
 * (res.arrayBuffer()). This resolves { streamId } as soon as upstream says
 * 200 and then pumps body chunks to `sink` (ordered; terminal {done} or
 * {error}), so the renderer can start playback on the first mp3 frame.
 * Pre-flight failures (no session, 402/429/503, fetch error) reject the
 * returned promise with the same sentinels as voiceTts — the renderer's
 * existing catch copy applies unchanged.
 */
export async function voiceTtsStream(
  args: { characterId: string; text: string; more?: boolean; prev?: string },
  sink: (event: TtsStreamEvent) => void,
): Promise<{ streamId: string }> {
  // voice_tts_failed (261121): a rejection here is a line that failed before
  // any audio arrived; pumpTtsStream reports failures inside the body.
  const trace = newTtsTrace();
  try {
    return await voiceTtsStreamOpen(args, sink, trace);
  } catch (err) {
    reportTtsFailure('pre_audio', trace.provider, err);
    throw err;
  }
}

async function voiceTtsStreamOpen(
  args: { characterId: string; text: string; more?: boolean; prev?: string },
  sink: (event: TtsStreamEvent) => void,
  trace: TtsTrace,
): Promise<{ streamId: string }> {
  const character = await getCharacter(args.characterId);
  if (!character) throw new Error('VOICE_TTS_FAILED: character not found');
  // Silent companion (see voiceTts) — reject before any network work.
  if (character.metadata?.voiceId === NO_VOICE_ID) {
    throw new Error('VOICE_DISABLED: this companion has no voice');
  }
  const voiceId = await resolveVoiceId(character);
  // Per-message pin (see ttsLanguageForText and voiceTts).
  const language = ttsLanguageForText(
    args.text,
    await characterTtsLanguage(character),
  );
  // Local TTS route (260816): the renderer's voice store never picks the
  // streaming path while local TTS is selected (a WAV clip cannot ride the
  // audio/mpeg MSE pipeline), but any caller that does anyway degrades to a
  // whole-clip synthesis delivered as one chunk + done.
  const own = ownVoicePickOf(character);
  // A Voice Library voice (261119): its gender picks the local voice and the
  // stand-in, like an own voice's.
  const library = libraryVoicePickOf(character);
  const genderHint = own?.gender ?? library?.gender;
  const backend = await aiBackendKind();
  // 261118: Fish Audio streams its mp3 on a cloud account too (261120: only
  // when picked in Playtime > Sei > Advanced). A failure before the first
  // byte falls through to Sei's voices stream below; a
  // failure mid-body ends the stream with an error, like any other stream.
  if (await fishOnCloud(backend)) {
    trace.provider = 'fish_cloud';
    const fishText = speechTextFor(args.text, language);
    if (!fishText) throw new Error('VOICE_TTS_FAILED: empty text');
    const prep = await prepareFishLine(args.characterId, fishText, voiceId, language, genderHint);
    if ('fail' in prep) {
      noteFishCloudFallback(args.characterId, prep.fail, 'stream');
    } else {
      try {
        const opened = await openFishStream(prep.key, fishText.slice(0, MAX_TTS_CHARS), prep.plan, prep.language);
        noteFishCloudSpoke('stream');
        return pumpTtsStream(opened, sink, trace.provider);
      } catch (err) {
        noteFishCloudFallback(args.characterId, noteFishFailure(err, prep), 'stream');
      }
    }
  }
  if (await localTtsSelected(backend)) {
    trace.provider = 'local';
    const localText = speechTextFor(args.text, language);
    if (!localText) throw new Error('VOICE_TTS_FAILED: empty text');
    // 261103: Fish Audio streams its mp3 like the ElevenLabs path. A failure
    // before the first byte (no key, a refusal, the connect timeout) falls
    // back to a Fast clip delivered as one WAV chunk + done; the renderer's
    // stream player sniffs the container. A failure mid-body ends the stream
    // with an error, like any other stream. The notice goes out only once
    // the Fast clip exists (no Fast pack = the pack-missing error instead).
    let fishFail: FishFailureReason | null = null;
    if (await fishSelected()) {
      const prep = await prepareFishLine(args.characterId, localText, voiceId, language, genderHint);
      if ('fail' in prep) {
        fishFail = prep.fail;
      } else {
        try {
          const opened = await openFishStream(prep.key, localText.slice(0, MAX_TTS_CHARS), prep.plan, prep.language);
          return pumpTtsStream(opened, sink, 'fish');
        } catch (err) {
          fishFail = noteFishFailure(err, prep);
        }
      }
    }
    const buf = await synthesizeLocalClip(localText, voiceId, language, args.characterId, genderHint);
    if (fishFail) emitFishFallback(args.characterId, fishFail);
    const streamId = `tts-${nextStreamSeq++}`;
    queueMicrotask(() => {
      sink({ streamId, chunk: buf });
      sink({ streamId, done: true });
    });
    return { streamId };
  }
  // Own-account voice (see voiceTts / planSpeech).
  const plan = await planSpeech(character, voiceId, own !== null, library !== null);
  const { route } = plan;
  trace.provider = providerOfRoute(route);
  // Spoken register BEFORE the cap (see voiceTts / speechTextFor).
  const spoken = speechTextFor(args.text, language);
  const text = clipForRoute(spoken, route);
  if (!text) throw new Error('VOICE_TTS_FAILED: empty text');
  // BYOK with no key: try any installed local voice pack before the setup
  // sentinel (see voiceTts, 260908), degraded to one whole-clip chunk + done
  // exactly like the localTtsSelected branch.
  if (route.kind === 'unconfigured') {
    const fallback = await tryLocalFallbackClip(text, voiceId, language, args.characterId, genderHint);
    if (!fallback) throw new Error(NOT_CONFIGURED_BYOK);
    const streamId = `tts-${nextStreamSeq++}`;
    queueMicrotask(() => {
      sink({ streamId, chunk: fallback });
      sink({ streamId, done: true });
    });
    return { streamId };
  }
  // Delivery calmness (see voiceStabilityFor). Pitch is not a synthesis
  // parameter — the renderer shifts it locally (see voiceSettingsFor).
  const stability = voiceStabilityFor(character);
  // Utterance-context conditioning (see ttsContextFor) — keeps a multi-line
  // reply from dropping pitch between its own sentences. `prev` is normalized
  // like the clip itself (see voiceTts).
  const prev = args.prev ? speechTextFor(args.prev, language) : undefined;
  const more = args.more === true;

  // 261110: "Sei voices" fallback (see voiceTts): a whole on-device clip
  // delivered as one chunk + done; the renderer's stream player sniffs it.
  if (isSeiVoicesRoute(route)) {
    const deliver = (buf: ArrayBuffer): { streamId: string } => {
      const streamId = `tts-${nextStreamSeq++}`;
      queueMicrotask(() => {
        sink({ streamId, chunk: buf });
        sink({ streamId, done: true });
      });
      return { streamId };
    };
    const paused = seiVoicesPaused();
    if (paused) {
      const clip = await seiVoicesLocalFallback(paused, spoken, voiceId, language, args.characterId, genderHint);
      if (clip) return deliver(clip);
    }
    try {
      const sOpened = await withLibraryStandIn(plan, character, (id) =>
        openTtsStream(route, id, text, language, stability, ttsContextFor(text, language, prev, more)),
      );
      return pumpTtsStream(sOpened, sink, 'sei_voices');
    } catch (err) {
      const reason = seiVoicesFallbackReason(err);
      if (!reason) throw err;
      const clip = await seiVoicesLocalFallback(reason, spoken, voiceId, language, args.characterId, genderHint);
      if (clip) return deliver(clip);
      throw err;
    }
  }
  let opened: OpenedTtsStream;
  try {
    opened = await withLibraryStandIn(plan, character, (id) =>
      openTtsStream(route, id, text, language, stability, ttsContextFor(text, language, prev, more)),
    );
  } catch (err) {
    // Cloud + own voice + a key ElevenLabs refused: stand-in via the proxy
    // (see voiceTts). Pre-flight only, so nothing has reached the sink yet.
    if (!ownKeyFallback(plan, character, err)) throw err;
    trace.provider = 'sei_cloud';
    const proxyText = clipForRoute(spoken, PROXY_ROUTE);
    opened = await openTtsStream(
      PROXY_ROUTE,
      ownVoiceStandInId(character),
      proxyText,
      language,
      stability,
      ttsContextFor(proxyText, language, prev, more),
    );
  }
  return pumpTtsStream(opened, sink, trace.provider);
}

/**
 * Pump an opened synthesis body to `sink` in the background (ordered chunks,
 * then exactly one terminal {done} or {error}) and return its id at once.
 * Shared by the ElevenLabs and Fish Audio streams.
 */
function pumpTtsStream(
  opened: OpenedTtsStream | OpenedFishStream,
  sink: (event: TtsStreamEvent) => void,
  provider: TtsProvider = 'unknown',
): { streamId: string } {
  const { body: resBody, ctrl } = opened;
  const streamId = `tts-${nextStreamSeq++}`;
  // Pump in the background; the caller gets the id NOW so it can route chunks.
  //
  // Stall watchdog (260725): every consumer of this stream (the renderer's
  // audio-queue slot, its pendingTts counter, the chess reveal gate polling
  // voiceTtsDrained) unwedges ONLY on the terminal {done}/{error} event. A
  // half-dead socket used to hang reader.read() forever with the timer already
  // cleared — no terminal event, so the call went permanently mute behind the
  // frozen playhead until the OS gave up on the socket minutes later (heard as
  // a "random TTS message" long after). Abort when no chunk arrives for
  // TTS_STREAM_STALL_MS: read() rejects and the catch emits the {error}.
  const reader = resBody.getReader();
  let stallTimer = setTimeout(() => ctrl.abort(), TTS_STREAM_STALL_MS);
  /** Any audio reached the sink: a failure after this is mid_stream. */
  let sentAudio = false;
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => ctrl.abort(), TTS_STREAM_STALL_MS);
        if (value && value.byteLength > 0) {
          // Copy out of the pooled buffer before it crosses the IPC boundary.
          const chunk = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
          sink({ streamId, chunk });
          sentAudio = true;
        }
      }
      sink({ streamId, done: true });
    } catch (err) {
      sink({ streamId, error: `VOICE_TTS_FAILED: ${(err as Error).message}` });
      // Analytics (260828): a mid-stream TTS failure mutes a spoken line —
      // previously invisible. The stall watchdog aborts read() on a hung
      // socket, so an abort HERE is that stall (a genuine failure), not a
      // user hang-up: emit it as its own class instead of dropping it.
      void (async () => {
        try {
          const { captureSurfaceError, surfaceErrorClass } = await import('../analytics');
          const cls = surfaceErrorClass(err);
          captureSurfaceError('voice', cls === 'aborted' ? 'tts_stream_stall' : `tts_stream_${cls}`);
        } catch { /* analytics is never load-bearing */ }
      })();
      // 261121: the same failure on voice_tts_failed, split by whether the
      // player heard any of the line (a stall before the first byte is a
      // silent line, like a pre-flight failure).
      reportTtsFailure(sentAudio ? 'mid_stream' : 'pre_audio', provider, err, true);
    } finally {
      clearTimeout(stallTimer);
    }
  })();
  return { streamId };
}

/**
 * The voice-picker sample line (260720). English is the exact spec line for
 * the picker ("Hi, this is what I sound like."); the other conversation
 * languages carry the same sentence (260709 localization: the sample should
 * demonstrate the voice the way the user will actually hear it).
 */
const PREVIEW_LINES: Record<ChatLanguage, string> = {
  en: 'Hi, this is what I sound like.',
  zh: '嗨，这就是我的声音。',
  ja: 'やあ、これが私の声だよ。',
  ko: '안녕, 이게 내 목소리야.',
  fr: 'Salut, voici ma voix.',
  es: 'Hola, así es como sueno.',
  ru: 'Привет, вот так звучит мой голос.',
  pt: 'Oi, essa é a minha voz.',
  it: 'Ciao, questa è la mia voce.',
};

/**
 * Voice-picker sample (260705; disk-cached 260720; playground params 260725):
 * speak the sample line in an arbitrary curated-pool voice — no character
 * needed (the picker runs before the voice is committed). Pool membership is
 * enforced here AND by the proxy allowlist. Each (voice, line, params) tuple
 * synthesizes at most once per machine — repeat plays are served from the
 * userData cache for free (params ride into the cache key via the hashed text
 * argument, so the no-params key is unchanged and old entries stay valid).
 *
 * 260731: `pitch` is gone. It used to ask for a pace compensation the renderer
 * cancelled by resampling; the shift is local now (lib/voice/pitchBus.ts), so
 * pitch changes nothing about these bytes and keying the cache on it would
 * re-synthesize the same clip once per slider position. `calmness` maps to
 * ElevenLabs stability and still does change them.
 */
export async function voicePreviewTts(args: {
  voiceId?: string;
  calmness?: number;
  characterId?: string;
}): Promise<ArrayBuffer> {
  const language = await ttsLanguage();
  const line = PREVIEW_LINES[language] ?? PREVIEW_LINES.en;
  // Local TTS (260915): the pitch slider in Edit companion had NO sample under
  // local voices (the ElevenLabs list and its play buttons are hidden there),
  // so dragging it gave no feedback at all until the next call line. The
  // sample now synthesizes through the same local voice the call would use:
  // the companion's resolved voiceId decides gender exactly like a live clip
  // (synthesizeLocalClip), falling back to the picker's voiceId, then to a
  // female voice for a companion that has none yet. WAV bytes, ~100 ms, not
  // disk-cached: the mp3 preview cache is keyed on voiceId+text and would
  // hand a local user a stale ElevenLabs clip (or the reverse) after an
  // engine switch.
  if (await localTtsSelected()) {
    let voiceId = args.voiceId;
    let genderHint: string | undefined;
    if (args.characterId) {
      const character = await getCharacter(args.characterId);
      if (character && character.metadata?.voiceId !== NO_VOICE_ID) {
        voiceId = await resolveVoiceId(character);
        genderHint = ownVoicePickOf(character)?.gender ?? libraryVoicePickOf(character)?.gender;
      }
    }
    // Same path for Fast and Kokoro: synthesizeLocalClip reads the model
    // choice (and falls back to Fast when Kokoro cannot speak).
    const localText = speechTextFor(line, language) || line;
    // 261103: Fish Audio speaks the sample in the voice the call would use
    // (the character's own pick when set). A failure plays the Fast sample;
    // the Settings Test button is where Fish errors are shown.
    if (await fishSelected()) {
      const prep = await prepareFishLine(args.characterId ?? '', localText, voiceId ?? '', language, genderHint);
      if (!('fail' in prep)) {
        try {
          return await synthesizeFish(prep.key, localText, prep.plan, prep.language);
        } catch (err) {
          const reason = fishFailureReason(err) ?? 'failed';
          rememberFishFailure(prep.key, prep.plan.id, reason);
          console.warn(`[sei/voice] Fish Audio sample failed (${reason}), using the Fast voices`);
        }
      }
    }
    return await synthesizeLocalClip(localText, voiceId ?? '', language, args.characterId ?? '', genderHint);
  }
  let voiceId = args.voiceId ?? '';
  /** The companion whose Voice Library voice this sample plays (261119). */
  let libraryCharacter: Character | null = null;
  // 261110: the profile Overview's sample asks by companion only: play the
  // voice a call with them would use (resolved without writing anything, so
  // a World preview's cached row is never touched).
  if (!voiceId && args.characterId) {
    const character = await getCharacter(args.characterId);
    if (!character) throw new Error('VOICE_TTS_FAILED: unknown character');
    if (character.metadata?.voiceId === NO_VOICE_ID) throw new Error('VOICE_DISABLED: this companion has no voice');
    voiceId = previewVoiceIdFor(character);
    if (libraryVoicePickOf(character) && voiceId === character.metadata?.voiceId) {
      // A Voice Library voice (261119) plays for everyone; once the proxy
      // refused it, the stand-in a live line would use.
      if (libraryVoiceRefused(voiceId)) voiceId = libraryVoiceStandInId(character);
      else libraryCharacter = character;
    } else if (!isPoolVoiceId(voiceId) && !(await isOwnVoiceId(voiceId))) {
      // The author's own ElevenLabs voice on a machine whose key cannot speak
      // it: the stand-in they approved for others, as a live line would.
      voiceId = ownVoiceStandInId(character);
    }
  }
  // Closed allowlist: the curated pool, or (261019) a voice in the user's
  // own ElevenLabs account as listed with the current own-voice key. Own
  // voices only list when that key exists, and they synthesize on its direct
  // route (on cloud too, 261020), so they never reach the proxy from here; a
  // pool voice keeps the base route (the proxy on cloud).
  const pool = isPoolVoiceId(voiceId);
  // 261119: or a Voice Library voice (stored on a character, or looked up in
  // the picker this session). It speaks on the base route like a pool voice;
  // the proxy decides whether it still has it.
  const library = !pool && (libraryCharacter !== null || (await isKnownLibraryVoiceId(voiceId)));
  if (!pool && !library && !(await isOwnVoiceId(voiceId))) {
    throw new Error('VOICE_TTS_FAILED: unknown voice');
  }
  const calmness =
    typeof args.calmness === 'number' && Number.isFinite(args.calmness)
      ? Math.min(1, Math.max(0, args.calmness))
      : undefined;
  // The tag shape is unchanged so entries cached before 260731 at pitch 1 stay
  // valid; only the pitch component of the key is gone.
  const paramTag = calmness !== undefined ? `\n#pitch=1;calm=${calmness}` : '';
  const key = previewCacheKey(voiceId, line + paramTag);
  // A library voice the proxy refused keeps no sample: the picker shows it
  // as gone, and an old cached clip would say otherwise.
  const cached = library && libraryVoiceRefused(voiceId) ? null : await readCachedPreview(key);
  if (cached) return cached;
  const { route } = await resolveTtsRoute({ own: !pool && !library });
  let buf: ArrayBuffer;
  try {
    buf = await synthesize(line, voiceId, language, calmness, route);
  } catch (err) {
    if (!library || !isLibraryUnavailableError(err)) throw err;
    rememberLibraryRefusal(voiceId);
    // The companion's sample plays the stand-in a call would use; the picker
    // asking for the voice itself gets the error (it shows the voice as gone).
    if (libraryCharacter) {
      return voicePreviewTts({ voiceId: libraryVoiceStandInId(libraryCharacter), calmness: args.calmness });
    }
    throw err;
  }
  if (library) forgetLibraryRefusal(voiceId);
  await writeCachedPreview(key, buf);
  return buf;
}

/**
 * Fish Audio sample in one voice, for the Settings Test button and the
 * character's voice-pick Preview (261103). Throws the FISH_* sentinels (no
 * fallback here: these buttons exist to show whether Fish works). `voiceId`
 * absent = the automatic female voice for the conversation language.
 */
export async function fishSampleTts(args: { voiceId?: string; speed?: number } = {}): Promise<ArrayBuffer> {
  const key = await resolveFishKey();
  if (!key) throw new Error('FISH_NO_KEY: add your Fish Audio key first');
  const language = await ttsLanguage();
  const line = PREVIEW_LINES[language] ?? PREVIEW_LINES.en;
  const text = speechTextFor(line, language) || line;
  const plan = args.voiceId
    ? planFishVoice({ id: args.voiceId, name: '', speed: args.speed ?? FISH_OVERRIDE_DEFAULT_SPEED }, 'female', language)
    : planFishVoice(undefined, 'female', language);
  return await synthesizeFish(key, text, plan, language);
}

/**
 * Whether voice samples can synthesize right now (260720). The picker uses
 * this to disable sample playback with a quiet hint (selection still works)
 * instead of failing on first click.
 *
 * 260726: the probe answers off the RESOLVED ROUTE, exactly as synthesize
 * decides. It used to fall back to "any signed-in session", but a BYOK
 * ('local' backend) user with no stored ElevenLabs key routes 'unconfigured'
 * and synthesize throws VOICE_NOT_CONFIGURED without ever reaching the proxy,
 * so a signed-in BYOK user got enabled play controls that errored on every
 * click.
 */
export async function voicePreviewAvailable(): Promise<boolean> {
  const route = await resolveSpeakRoute();
  if (route.kind === 'direct') return true;
  if (route.kind === 'unconfigured') return false;
  return (await getJwtOrNull()) !== null;
}
