/**
 * Local TTS model choice (261102). `tts_engine` says WHO speaks in local
 * (BYOK) mode: ElevenLabs or a "local voice". `local_tts_model` says WHICH
 * local voice: 'fast' (the original sherpa-onnx voice packs, the default),
 * 'kokoro', or (261103) 'fish': Fish Audio's free online model with the
 * user's own Fish API key (main/voice/fishTts.ts). Absent or unknown means
 * 'fast', so nobody is moved off the Fast voices without choosing it.
 */
export type LocalTtsModel = 'fast' | 'kokoro' | 'fish';

export function localTtsModel(config: { local_tts_model?: unknown } | null | undefined): LocalTtsModel {
  const v = config?.local_tts_model;
  return v === 'kokoro' || v === 'fish' ? v : 'fast';
}

/**
 * Who speaks on a Sei (cloud) account (261120, product call 261120): Sei's
 * voices, the default, or Fish Audio with the user's own Fish key, chosen
 * only in Playtime > Sei > Voice > Advanced. Absent or unknown means 'sei',
 * so no line goes to Fish unless the user picked it there (a BYOK Fish setup
 * carried over to cloud does not count). Read only on the cloud backend.
 */
export type CloudVoiceProvider = 'sei' | 'fish';

export function cloudVoiceProvider(config: { cloud_tts_provider?: unknown } | null | undefined): CloudVoiceProvider {
  return config?.cloud_tts_provider === 'fish' ? 'fish' : 'sei';
}

/**
 * Sei voices for ChatGPT-plan users: OFF until the proxy meters voice
 * (review 261110). Today a ChatGPT-plan user never draws on the Sei
 * allowance, so this choice would be unlimited cloud speech at Sei's cost.
 * While false: Playtime > ChatGPT offers only On this device and ElevenLabs
 * key, hides "Free this week", and a saved tts_engine 'sei' never routes
 * speech to the proxy (seiVoicesActive is false, so main's
 * resolveSpeakRoute never returns the Sei voices route). The Sei (cloud)
 * tab's voices do not depend on it.
 */
export const SEI_VOICES_FOR_CHATGPT_ENABLED = false;

/**
 * "Sei voices" with the ChatGPT brain (261110, product call 261110): a
 * ChatGPT-plan user (ai_backend_kind 'local' + provider 'chatgpt') can keep
 * Sei's cloud voices, billed to the account's existing weekly allowance like
 * a cloud call, instead of on-device or own-key voices. Chosen on Playtime >
 * ChatGPT > Voice, stored as tts_engine 'sei'. Any other setup ignores the
 * value (an own-key setup reads 'sei' as "not local", the ElevenLabs engine).
 */
export function seiVoicesActive(
  config: { ai_backend_kind?: unknown; provider?: unknown; tts_engine?: unknown } | null | undefined,
  enabled: boolean = SEI_VOICES_FOR_CHATGPT_ENABLED,
): boolean {
  return (
    enabled &&
    config?.ai_backend_kind === 'local' &&
    config?.provider === 'chatgpt' &&
    config?.tts_engine === 'sei'
  );
}

/** Where a companion's voice comes from, as the Playtime Voice picker shows it. */
export type VoiceSource = 'sei' | 'device' | 'elevenlabs' | 'fish';

/**
 * The Voice picker's current choice for an off-cloud setup. 'device' covers
 * the Fast and Kokoro packs; 'fish' is Fish Audio with the user's key.
 */
export function voiceSourceOf(
  config: {
    ai_backend_kind?: unknown;
    provider?: unknown;
    tts_engine?: unknown;
    local_tts_model?: unknown;
  } | null | undefined,
): VoiceSource {
  if (seiVoicesActive(config)) return 'sei';
  if (config?.tts_engine === 'local') return localTtsModel(config) === 'fish' ? 'fish' : 'device';
  return 'elevenlabs';
}

/** Which synthesis path a spoken line took in main (voice/tts.ts): the
 * voice_tts_failed provider and read-aloud's chat_broadcast_spoken provider. */
export type TtsProvider =
  /** Sei's cloud voices through the proxy (api.sei.gg/tts/speech). */
  | 'sei_cloud'
  /** "Sei voices" on the ChatGPT plan (proxy, on-device fallback). */
  | 'sei_voices'
  /** ElevenLabs direct with the user's (or the dev) key. */
  | 'elevenlabs_key'
  /** Fish Audio as the local engine (user's key). */
  | 'fish'
  /** Fish Audio picked on a cloud account. */
  | 'fish_cloud'
  /** On-device voice packs (Fast / Kokoro). */
  | 'local'
  /** BYOK on the ElevenLabs engine with no key and no local pack. */
  | 'unconfigured'
  | 'unknown';
