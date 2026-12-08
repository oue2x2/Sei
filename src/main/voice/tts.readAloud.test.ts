/**
 * Text-chat "Read replies aloud" never speaks with Sei's cloud voices
 * (261207, until the proxy meters TTS): chatReadAloudTts refuses every route
 * that reaches /tts/speech on Sei's key, while own-key and on-device voices
 * still speak, and voice calls (voiceTts) are unchanged. chatReadAloudRoute
 * is the composer's answer for showing the toggle. Same harness as
 * tts.fish.test.ts, with fetch stubbed so a proxy request would be visible.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
const m = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  backend: 'cloud-proxy',
  own: null as null | { id: string; gender?: string },
  route: { kind: 'proxy' } as { kind: string; key?: string; seiVoices?: boolean },
  ownKeyOnCloud: false,
  fishKey: 'fish-key' as string | null,
  local: vi.fn(), ready: vi.fn(), fishSynth: vi.fn(), capture: vi.fn(),
  character: { id: 'c1', name: 'Test', metadata: { voiceId: 'voice123456789' } as Record<string, unknown> },
}));
vi.mock('../configStore', () => ({ loadConfig: async () => m.config }));
vi.mock('../apiKeyStore', () => ({ getAiBackendKind: async () => m.backend }));
vi.mock('../characterStore', () => ({ getCharacter: async (id: string) => (id === m.character.id ? m.character : null) }));
vi.mock('./voiceAssign', () => ({
  resolveVoiceId: async () => 'voice123456789',
  ownVoicePickOf: () => m.own,
  isPoolVoiceId: () => true, ownVoiceStandInId: () => 'standin12345678',
  libraryVoicePickOf: () => null, libraryVoiceStandInId: () => 'standin12345678',
}));
vi.mock('../speech', async () => ({
  ...await import('../speech/localVoice'),
  ...await import('../speech/packs'),
  ...await import('../speech/kokoro'),
  ...await import('../speech/spokenLanguage'),
  packMissingError: (id: string) => new Error(`VOICE_PACK_MISSING:${id}`),
  synthesizeKokoro: vi.fn(), synthesizeLocal: m.local, packReady: m.ready,
  releaseKokoroEngines: vi.fn(),
  voiceGenderFor: (_id: string, hint?: string) => hint ?? 'female',
}));
vi.mock('../auth/supabaseClient', () => ({
  getClient: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 'jwt' } } }) } }),
}));
vi.mock('./elevenLabsKeyStore', () => ({
  resolveSpeakRoute: async () => m.route,
  resolveElevenLabsRoute: async () => m.route,
  resolveTtsRoute: async ({ own }: { own: boolean }) =>
    own && m.ownKeyOnCloud
      ? { route: { kind: 'direct', key: 'own-key' }, ownKeyOnCloud: true }
      : { route: m.route, ownKeyOnCloud: false },
}));
vi.mock('./ownVoices', () => ({ isOwnVoiceId: () => false }));
vi.mock('../creditWall', () => ({ noteCreditWall: vi.fn() }));
vi.mock('../lazyAnalytics', () => ({ loadAnalytics: async () => ({ capture: m.capture }) }));
vi.mock('./stt', () => ({ encodeWav: () => new TextEncoder().encode('RIFF').buffer }));
vi.mock('./fishKeyStore', () => ({ resolveFishKey: async () => m.fishKey }));
vi.mock('./fishTts', async (orig) => ({
  ...await orig<typeof import('./fishTts')>(),
  synthesizeFish: m.fishSynth,
}));
import {
  chatReadAloudRoute,
  chatReadAloudTts,
  voiceTts,
  _resetChatReadAloudSuppressedForTests,
  clearOwnKeyFailures,
} from './tts';
import { clearFishFailures } from './fishTts';

const MP3 = new Uint8Array([0xff, 0xf3, 0x10, 0x20]).buffer;
const fetchMock = vi.fn();
const urls = (): string[] => fetchMock.mock.calls.map((c) => String(c[0]));
const proxyCalls = (): string[] => urls().filter((u) => u.includes('/tts/speech'));
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function cloud(): void {
  m.backend = 'cloud-proxy';
  m.route = { kind: 'proxy' };
}

describe('read-aloud never uses Sei cloud voices', () => {
  beforeEach(() => {
    for (const k of Object.keys(m.config)) delete m.config[k];
    m.config.chat_language = 'en';
    // A user who turned read-aloud on in a beta: the flag main never reads.
    m.config.chat_read_aloud = true;
    cloud();
    m.own = null;
    m.ownKeyOnCloud = false;
    m.fishKey = 'fish-key';
    m.character.metadata = { voiceId: 'voice123456789' };
    m.local.mockReset().mockResolvedValue({ samples: new Float32Array([0.1]), sampleRate: 24000 });
    m.ready.mockReset().mockImplementation(async (id) => id === 'tts-en' || id === 'tts-zh');
    m.fishSynth.mockReset().mockResolvedValue(MP3);
    m.capture.mockReset();
    fetchMock.mockReset().mockImplementation(async () => new Response(MP3, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    _resetChatReadAloudSuppressedForTests();
    clearOwnKeyFailures();
    clearFishFailures();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('cloud plan: no /tts/speech request, refused with main\'s provider, reported once', async () => {
    const res = await chatReadAloudTts({ characterId: 'c1', text: 'Hello there.' });
    expect(res).toMatchObject({ ok: false, provider: 'sei_cloud' });
    expect(!res.ok && res.error).toMatch(/^VOICE_CLOUD_BLOCKED/);
    await chatReadAloudTts({ characterId: 'c1', text: 'Second line.' });
    expect(fetchMock).not.toHaveBeenCalled();
    await flush();
    const suppressed = m.capture.mock.calls.filter((c) => c[0] === 'chat_read_aloud_suppressed');
    expect(suppressed).toEqual([['chat_read_aloud_suppressed', { reason: 'cloud_tts', stage: 'speak', provider: 'sei_cloud' }]]);
    // A policy refusal is not a TTS failure.
    expect(m.capture.mock.calls.some((c) => c[0] === 'voice_tts_failed')).toBe(false);
  });

  it('cloud plan: the composer is told the route is cloud', async () => {
    expect(await chatReadAloudRoute('c1')).toEqual({ allowed: false, provider: 'sei_cloud', reason: 'cloud_tts' });
  });

  it('a voice call on the same cloud account still speaks through /tts/speech', async () => {
    const buf = await voiceTts({ characterId: 'c1', text: 'Hello there.' });
    expect(buf.byteLength).toBe(MP3.byteLength);
    expect(proxyCalls()).toHaveLength(1);
  });

  it('BYOK ElevenLabs key: speaks direct with the user key', async () => {
    m.backend = 'local';
    m.route = { kind: 'direct', key: 'user-key' };
    m.config.tts_engine = 'elevenlabs';
    expect(await chatReadAloudRoute('c1')).toMatchObject({ allowed: true, provider: 'elevenlabs_key' });
    const res = await chatReadAloudTts({ characterId: 'c1', text: 'Hello there.' });
    expect(res).toMatchObject({ ok: true, provider: 'elevenlabs_key' });
    expect(urls()).toHaveLength(1);
    expect(urls()[0]).toContain('api.elevenlabs.io');
    expect(proxyCalls()).toEqual([]);
  });

  it('on-device voice: speaks with the local pack, no network', async () => {
    m.backend = 'local';
    m.route = { kind: 'unconfigured' };
    m.config.tts_engine = 'local';
    expect(await chatReadAloudRoute('c1')).toMatchObject({ allowed: true, provider: 'local' });
    const res = await chatReadAloudTts({ characterId: 'c1', text: 'Hello there.' });
    expect(res).toMatchObject({ ok: true, provider: 'local' });
    expect(m.local).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('BYOK Fish key: speaks with Fish', async () => {
    m.backend = 'local';
    m.route = { kind: 'unconfigured' };
    Object.assign(m.config, { tts_engine: 'local', local_tts_model: 'fish' });
    expect(await chatReadAloudRoute('c1')).toMatchObject({ allowed: true, provider: 'fish' });
    expect(await chatReadAloudTts({ characterId: 'c1', text: 'Hello.' })).toMatchObject({ ok: true, provider: 'fish' });
    expect(m.fishSynth).toHaveBeenCalled();
  });

  it('cloud + Fish picked: speaks with the user Fish key, and a Fish failure never falls back to Sei voices', async () => {
    m.config.cloud_tts_provider = 'fish';
    expect(await chatReadAloudRoute('c1')).toMatchObject({ allowed: true, provider: 'fish_cloud' });
    expect(await chatReadAloudTts({ characterId: 'c1', text: 'Hello.' })).toMatchObject({ ok: true, provider: 'fish_cloud' });
    m.fishSynth.mockRejectedValue(new Error('FISH_NO_CREDIT: status 402'));
    const res = await chatReadAloudTts({ characterId: 'c1', text: 'Again.' });
    expect(res.ok).toBe(false);
    expect(proxyCalls()).toEqual([]);
  });

  it('cloud + own ElevenLabs voice with a key: speaks direct; a refused key never falls back to the proxy stand-in', async () => {
    m.own = { id: 'own-voice-id-1234' };
    m.ownKeyOnCloud = true;
    expect(await chatReadAloudRoute('c1')).toMatchObject({ allowed: true, provider: 'elevenlabs_key' });
    expect(await chatReadAloudTts({ characterId: 'c1', text: 'Hello.' })).toMatchObject({ ok: true, provider: 'elevenlabs_key' });
    fetchMock.mockImplementation(async () => new Response('{"detail":{"status":"invalid_api_key"}}', { status: 401 }));
    const res = await chatReadAloudTts({ characterId: 'c1', text: 'Again.' });
    expect(res.ok).toBe(false);
    expect(proxyCalls()).toEqual([]);
    // And the next line (key remembered as refused) is refused, not stood in.
    fetchMock.mockClear();
    const next = await chatReadAloudTts({ characterId: 'c1', text: 'Third.' });
    expect(next.ok).toBe(false);
    expect(proxyCalls()).toEqual([]);
  });

  it('cloud + own voice without a key: the stand-in would be Sei cloud, so it is refused', async () => {
    m.own = { id: 'own-voice-id-1234' };
    expect(await chatReadAloudRoute('c1')).toMatchObject({ allowed: false, reason: 'cloud_tts' });
    expect(await chatReadAloudTts({ characterId: 'c1', text: 'Hello.' })).toMatchObject({ ok: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('"Sei voices" (ChatGPT plan, proxy) is refused too', async () => {
    m.backend = 'local';
    m.route = { kind: 'proxy', seiVoices: true };
    expect(await chatReadAloudRoute('c1')).toMatchObject({ allowed: false, provider: 'sei_voices' });
    expect(await chatReadAloudTts({ characterId: 'c1', text: 'Hello.' })).toMatchObject({ ok: false, provider: 'sei_voices' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
