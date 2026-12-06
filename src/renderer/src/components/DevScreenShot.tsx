/**
 * DevScreenShot — dev-only screenshot harness (261103, the spacing pass).
 *
 * The real screens in the real shell (MacosWindow + IconRail + <main>) over
 * fixture data, in a plain browser tab with no IPC, so layout and spacing can
 * be reviewed screen by screen. Adapted from the T262 explore's DevFlowShot,
 * without its flow layer.
 *
 *   http://localhost:5173/?dashshot=screen&screen=<screen>[&modal=<modal>]
 *     screen = home | character | chat | call | settings | edit (&section=basic|appearance|voice|persona|games)
 *              (edit, 261119: the Edit companion popup is gone; its sections
 *              are your own companion's profile tabs, so this opens the
 *              character screen on the tab that holds the section)
 *     &ownkey=0|1   (character tab=voice, or edit section=voice) no ElevenLabs
 *                   key / a saved one with one own voice: the picker's Voice
 *                   Library tile (261119)
 *     &backend=local  your own keys instead of Sei cloud (the Voice Library
 *                   link with its key note instead of the paste field)
 *     &lib=rejected|removed  (tab=voice) a pasted library voice is refused /
 *                   her stored library voice is gone (261120)
 *     modal  = delete | feedback | report | signout | apikey | creationlimit |
 *              topup | factoryreset | deleteaccount | movein   (over the Home screen)
 *     &seilink=on|unsupported       SeiLink availability (261104; no setting since 261105)
 *     movein: &pack=<url of a pack dir> (its thumbnail), &swap=1 (Lyra lives there now)
 *     display (261206): the WorldLink display picker, &displays=2|3 (DEV_FAKE_DISPLAYS),
 *              &remembered=102 (that display id preselected)
 *     &theme=light|dark  &lang=zh  &backdrop=1 (call: the character-art view)
 *     &ttsfail=1     (call) the voice could not load: notice + unvoiced line
 *                    as the caption with captions off (261121)
 *     &tour=1[&audience=new]  the guide's SeiLink tour, live from its offer on
 *                    Home (261105): the screen follows the tour's navigation,
 *                    and its end opens the move-in sheet (&pack= as movein)
 *
 *     &loginitem=off|on|approval  "Open on login" (261107): Settings >
 *                    Appearance as on a packaged mac/win build; approval =
 *                    macOS waiting for the user in System Settings. Without
 *                    it the row is hidden. (The setup step after the guided
 *                    room setup: ?seilinkflow=1&phase=login, DevFirstRoomFlow.)
 *
 *     &regenhint=1   (character) the one-time "Not happy with the look?" hint
 *                    on the Look tab's card image Regenerate button
 *                    (261107); without it the hint is marked seen so other
 *                    character shots stay as they were.
 *     &tab=overview|settings|worldlink|more   (character, someone else's
 *                    companion) the tab to open on; &tab=look|voice|
 *                    personality|games|worldlink|more opens that tab of your
 *                    own companion's section menu (worldlink needs
 *                    &seilink=on), and a row group (sharing|danger) opens
 *                    the tab that holds it (product call 261110)
 *     &who=own|builtin|world   (character) Sui as your own companion
 *                    (default), as a built-in, or as another player's World
 *                    companion in your library; &movedin=1 with &seilink=on
 *                    puts her on the desktop (the Idle lines row)
 *     &img=custom    (character, own) the card image is one the player
 *                    uploaded, so there is no Regenerate (261110); without
 *                    it the active image is a regenerated version
 *     &noskin=1      (character) skin still the creation placeholder, so
 *                    the Look section shows Add / Generate
 *     &attach=1      (chat, T630) the last exchange carries an image and a
 *                    file (bubble thumbnails / chips)
 *     &readaloud=1   (chat, T630) "Read replies aloud" on; &readaloudnotice=1
 *                    adds its quiet failure notice
 *     &novision=1    (chat, T630) the active model cannot see images
 *
 * The World tab and a profile opened from World: ?dashshot=screen&screen=world|worldprofile
 * (DevWorldShot, 261110).
 *
 * Other surfaces already have harnesses: ?dashshot=creditwall&part=modal|credits,
 * ?dashshot=signinmodal, ?dashshot=authchoice, ?dashshot=onboard.
 */
import React from 'react';
import { useDataStore } from '../lib/stores/useDataStore';
import { useUiStore } from '../lib/stores/useUiStore';
import { useVoiceStore } from '../lib/stores/useVoiceStore';
import { useAuthStore } from '../lib/stores/useAuthStore';
import { useCreditsStore } from '../lib/stores/useCreditsStore';
import { useSeilinkStore } from '../lib/stores/useSeilinkStore';
import { useLibraryStateStore } from '../lib/stores/useLibraryStateStore';
import { t, useLangStore } from '../lib/i18n';
import { applyTheme } from '../lib/theme';
import { MacosWindow } from './MacosWindow';
import { IconRail } from './IconRail';
import { DeleteConfirmModal } from './DeleteConfirmModal';
import { FeedbackModal } from './FeedbackModal';
import { ReportCompanionModal } from './ReportCompanionModal';
import { SignOutConfirmModal } from './SignOutConfirmModal';
import { ApiKeySetupModal } from './ApiKeySetupModal';
import { CreationLimitModal } from './CreationLimitModal';
import { TopUpModal } from './TopUpModal';
import { FactoryResetConfirmModal } from './FactoryResetConfirmModal';
import { DeleteAccountModal } from './DeleteAccountModal';
import { MoveInSheetView } from './seilink/MoveInSheet';
import { DisplayPickerView } from './seilink/DisplayPicker';
import { DEV_FAKE_DISPLAYS, PRIMARY_PREF, displayChoices, type RoomDisplayPref } from '@shared/seilinkDisplay';
import { TutorialOverlay } from './tutorial/TutorialOverlay';
import { useTutorialStore } from '../lib/stores/useTutorialStore';
import type { SeilinkAvailability } from '@shared/seilinkHost';
import { CharactersScreen } from '../screens/CharactersScreen';
import { CharacterPage } from '../screens/CharacterPage';
import { ChatScreen } from '../screens/ChatScreen';
import { VoiceCallScreen } from '../screens/VoiceCallScreen';
import { AwakenScreen } from '../screens/AwakenScreen';
import { Banner } from './Banner';
import { useT } from '../lib/i18n';
import { PARTY_FULL_LINE } from './ImportLocalProfileModal';
import { FreeSlotButton } from './PartyFullHint';
import { SettingsScreen } from '../screens/SettingsScreen';
import suiArt from '../../../../vendor/skin-gen/examples/sui-input.png';
import lyraArt from '../../../../vendor/skin-gen/examples/lyra-input.png';
import { isUiLanguage } from '@shared/uiLanguage';
import { markRegenHintSeen, regenHintKey } from '../lib/regenHintPref';
import { isProfileFocus, requestProfileFocus } from '../lib/profileRows';

const SUI = '3f6c2a1e-9b7d-4c1a-8e2f-5a6b7c8d9e01';
const LYRA = '7a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c03';
const MARV = 'c2d3e4f5-a6b7-4c8d-9e0f-1a2b3c4d5e06';
const PEBBLE = '6d0a3f0e-58a4-4d43-9a43-6c1f0d2b7e11';

type Screen = 'home' | 'character' | 'chat' | 'call' | 'settings' | 'awaken';

const params = new URLSearchParams(window.location.search);
/** The old Edit companion sections, and the profile tab each one lives on now (261119). */
const EDIT_SECTION_TAB: Record<string, string> = {
  basic: 'personality',
  appearance: 'look',
  voice: 'voice',
  persona: 'personality',
  games: 'games',
};
const rawScreen = params.get('screen') ?? 'home';
if (rawScreen === 'edit' && !params.has('tab')) {
  params.set('tab', EDIT_SECTION_TAB[params.get('section') ?? 'basic'] ?? 'personality');
}
const screen = (rawScreen === 'edit' ? 'character' : rawScreen) as Screen;
const modal = params.get('modal');
const seilinkShot = params.get('seilink');
const tourShot = params.get('tour') === '1';
const seilinkAvailability: SeilinkAvailability | null =
  seilinkShot === 'on'
    ? { supported: true, enabled: true, dev: false }
    : seilinkShot === 'unsupported'
      ? { supported: false, reason: 'platform', enabled: false, dev: false }
      : null;
const loginItemShot = params.get('loginitem');
const loginItemState =
  loginItemShot === 'on' || loginItemShot === 'off' || loginItemShot === 'approval'
    ? { supported: true, enabled: loginItemShot !== 'off', needsApproval: loginItemShot === 'approval', decided: true }
    : null;
const HOUR = 3_600_000;
const now = Date.now();

function character(id: string, name: string, source: string, art: string | null, chattedHoursAgo: number) {
  return {
    id,
    kind: 'custom',
    public_id: null,
    name,
    persona: { source, expanded: '' },
    is_default: false,
    description: source,
    shared: true,
    slug: null,
    metadata: {},
    created: new Date(now - 40 * 24 * HOUR).toISOString(),
    last_launched: new Date(now - (chattedHoursAgo + 2) * HOUR).toISOString(),
    last_chatted: new Date(now - chattedHoursAgo * HOUR).toISOString(),
    playtime_ms: 14 * HOUR,
    ...(art ? { portrait_image: art } : {}),
    skin: { source: 'none', mojang_username: null, png_sha256: null, applied_at: null },
    username: null,
    owner: null,
  };
}

const CHARACTERS = [
  character(
    SUI,
    'Sui',
    'A cute, warm AI who loves building things with you in Minecraft, cheers you on when the same creeper gets you twice, and always remembers what you were worried about last week.',
    suiArt,
    1,
  ),
  character(LYRA, 'Lyra', 'A calm, bookish catgirl who plans every farm three seasons ahead and hums while she fishes.', lyraArt, 26),
  character(MARV, 'Marv', 'A grumpy red lobster with a heart of gold and strong opinions about redstone.', null, 70),
  character(PEBBLE, 'Pebble', 'A tiny stone golem who collects shiny rocks and speaks in short, earnest sentences.', null, 140),
];

// The character screen's companion (261107): whose Sui the profile shows.
const who = screen === 'character' ? (params.get('who') ?? 'own') : 'own';
const OTHER_PLAYER = '2b9e7c11-0d4f-4e8a-9a3b-6f1e2d3c4b5a';
if (screen === 'character') {
  const sui = CHARACTERS[0] as Record<string, unknown>;
  sui.public_id = 'K7Q2';
  sui.metadata = who === 'builtin' ? { voiceId: 'v-lily' } : { voiceId: 'v-sarah', voicePitch: 1.1 };
  if (who === 'builtin') {
    sui.is_default = true;
    sui.shared = false;
  }
  if (who === 'world') sui.owner = OTHER_PLAYER;
  // &noskin=1: still on the free creation placeholder (skin_pending).
  if (params.get('noskin') === '1') sui.metadata = { ...(sui.metadata as object), skin_pending: true };
  // &lib=removed: her voice is a Voice Library voice the proxy says is gone.
  if (params.get('lib') === 'removed') {
    sui.metadata = { voiceId: 'LibVoice0000000000aa', voiceLibrary: { name: 'Captain Wren', gender: 'female' } };
  }
}
/** &backend=local: your own keys (BYOK) instead of Sei cloud (261120). */
const shotBackend = params.get('backend') === 'local' ? 'local' : 'cloud-proxy';
const LIB_VOICE = {
  voiceId: 'LibVoice0000000000aa',
  name: 'Captain Wren',
  gender: 'female',
  age: 'middle_aged',
  accent: 'british',
  description: 'A weathered sea captain with a warm, steady voice.',
  hasPreview: true,
};

const CHAT = [
  ['user', 'morning! did you end up finishing the lake house roof?', 46],
  ['companion', 'not yet, i ran out of spruce planks halfway across the west side', 45.5],
  ['companion', "the chest by the dock still has like 40 logs though. we could do it tonight if you're on", 45.4],
  ['user', "yeah i'll hop on after dinner. should we do the dock first or the roof?", 44],
  ['companion', 'roof first. last time we left a hole in it a phantom got in and you screamed for a solid minute', 43.6],
  ['user', 'that was ONE time', 43],
  ['companion', 'one time is all it takes. i have it on record', 42.8],
  ['user', 'ok roof first. bring the stairs you crafted', 6],
  ['companion', "already in my bag. 64 spruce stairs and a stack of lanterns for the dock, because i'm thinking ahead for once", 5.8],
] as const;

const VOICES = [
  ['v-sarah', 'Sarah', 'female', 'young', 'bright and playful, American'],
  ['v-lily', 'Lily', 'female', 'adult', 'warm and calm, British'],
  ['v-aria', 'Aria', 'female', 'young', 'soft and dreamy'],
  ['v-roger', 'Roger', 'male', 'adult', 'laid back, casual'],
  ['v-george', 'George', 'male', 'elder', 'deep storyteller, British'],
  ['v-river', 'River', 'neutral', 'adult', 'relaxed and even'],
].map(([id, label, gender, age, vibe]) => ({ id, label, gender, age, tags: [], vibe }));

/** T630: a JPEG thumbnail drawn on the spot (a sky over grass with a hut), as
 * the composer would store it, and the exchange that carried it. */
function shotThumb(): string {
  const c = document.createElement('canvas');
  c.width = 160;
  c.height = 100;
  const g = c.getContext('2d');
  if (!g) return '';
  g.fillStyle = '#8fc9ff';
  g.fillRect(0, 0, 160, 100);
  g.fillStyle = '#5aa04a';
  g.fillRect(0, 64, 160, 36);
  g.fillStyle = '#8a5a2b';
  g.fillRect(58, 38, 44, 30);
  g.fillStyle = '#6b3f1d';
  g.fillRect(74, 50, 12, 18);
  return c.toDataURL('image/jpeg', 0.7);
}

function attachRows(): Array<Record<string, unknown>> {
  return [
    {
      id: 'shot-att-1',
      role: 'user',
      text: 'this is the base so far, and the plan for the roof',
      ts: now - 5.5 * HOUR,
      attachments: [
        { id: 'a1', kind: 'image', name: 'base.png', mime: 'image/jpeg', size: 182_000, thumb: shotThumb() },
        { id: 'a2', kind: 'text', name: 'roof-plan.md', mime: 'text/plain', size: 1_200 },
      ],
    },
    {
      id: 'shot-att-2',
      role: 'companion',
      text: 'oh the dock looks so good from up here. the plan works, just do the west side first',
      ts: now - 5.4 * HOUR,
    },
  ];
}

function seed(): void {
  const shotLang = params.get('lang');
  if (isUiLanguage(shotLang)) useLangStore.getState().setLang(shotLang);
  const theme = params.get('theme');
  if (theme === 'light' || theme === 'dark') applyTheme(theme === 'light' ? 'ice' : 'midnight');
  const sei = window.sei as unknown as Record<string, unknown>;
  // The stub Proxy forwards writes to its target, so these replace answers.
  Object.assign(sei, {
    chatHistory: async () => [
      ...CHAT.map(([role, text, hoursAgo], i) => ({ id: `shot-${i}`, role, text, ts: now - hoursAgo * HOUR })),
      ...(params.get('attach') === '1' ? attachRows() : []),
    ],
    chatPreviews: async () => ({
      [SUI]: { role: 'companion', text: CHAT[CHAT.length - 1][1], ts: now - 5.8 * HOUR },
      [LYRA]: { role: 'companion', text: 'the cauliflower is ready, come look', ts: now - 26 * HOUR },
      [MARV]: { role: 'system', text: 'You and Marv played chess for 12 minutes.', ts: now - 70 * HOUR },
    }),
    getConfig: async () => ({
      preferred_name: 'Robin',
      ai_backend_kind: shotBackend,
      ui_language: params.get('lang') ?? 'en',
      added_default_ids: who === 'builtin' ? [SUI] : [],
      added_world_ids: who === 'world' ? [SUI] : [],
      // Your DST pick for a companion in your library (the Overview's games).
      dst_survivor: who === 'own' ? {} : { [SUI]: { prefab: 'willow' } },
    }),
    seilinkAvailability: async () => seilinkAvailability,
    // 261207: Float on top answers as main would (the store is the status main pushes).
    seilinkFloatSet: async (mode: 'off' | 'calls' | 'always') => {
      const st = { ...useSeilinkStore.getState().status, float: mode, pinned: mode === 'always' ? true : undefined, floating: mode === 'always' || (mode === 'calls' && screen === 'call') || undefined };
      useSeilinkStore.setState({ status: st });
      return st;
    },
    seilinkPinPress: async () => {
      const cur = useSeilinkStore.getState().status;
      const st = cur.floating ? { ...cur, floating: undefined, pinned: undefined, float: 'off' as const } : { ...cur, floating: true, float: 'calls' as const };
      useSeilinkStore.setState({ status: st });
      return st;
    },
    seilinkLoginItemGet: async () => loginItemState ?? { supported: false, enabled: false, needsApproval: false, decided: false },
    seilinkLoginItemSet: async (enabled: boolean) => ({ ...(loginItemState ?? { supported: true, needsApproval: false }), enabled, decided: true }),
    getCharacter: async (id: string) => CHARACTERS.find((c) => c.id === id) ?? null,
    listCharacters: async () => CHARACTERS,
    getSkinServerUrl: async () => ({ baseUrl: 'http://127.0.0.1:1' }),
    voiceListVoices: async () => VOICES,
    voiceListOwnVoices: async () =>
      params.get('ownkey') === '1'
        ? { status: 'ok', voices: [{ id: 'own1', name: 'My voice', category: 'cloned', hasPreview: true }] }
        : { status: 'unavailable', voices: [] },
    // &ownkey=0|1 (edit, section=voice): no ElevenLabs key / a saved one, so
    // the picker's Voice Library tile renders (261119). Absent: no answer.
    ...(params.has('ownkey') ? { voiceElevenKeyStatus: async () => ({ present: params.get('ownkey') === '1' }) } : {}),
    // The Voice Library line (Sei cloud, 261119). A lookup finds Captain
    // Wren; &lib=rejected refuses it (a custom-rate voice); &lib=removed
    // makes her the stored voice and the proxy says she is gone.
    voiceLibraryLookup: async () =>
      params.get('lib') === 'rejected' ? { ok: false, reason: 'custom_rate' } : { ok: true, voice: LIB_VOICE },
    voiceLibraryAdd: async () => ({ ok: true, already: false, voice: LIB_VOICE }),
    voiceLibraryStatus: async () => ({
      status: params.get('lib') === 'removed' ? 'removed' : 'active',
      name: 'Captain Wren',
      gender: 'female',
    }),
    voiceLibraryPreview: async () => new ArrayBuffer(0),
    // &img=custom: the player's own upload is showing (no Regenerate);
    // otherwise a regenerated version is (Regenerate, 2 left).
    charsPortraitVersions: async (id: string) =>
      params.get('img') === 'custom'
        ? {
            versions: [{ file: `${id}.png`, created_at: new Date(now - 30 * 24 * HOUR).toISOString(), source: 'upload' }],
            active: `${id}.png`,
            regenCount: 0,
            regenLimit: 3,
          }
        : {
            versions: [
              { file: `${id}.png`, created_at: new Date(now - 30 * 24 * HOUR).toISOString(), source: 'original' },
              { file: `${id}-v2.png`, created_at: new Date(now - 2 * 24 * HOUR).toISOString(), source: 'regen' },
            ],
            active: `${id}-v2.png`,
            regenCount: 1,
            regenLimit: 3,
          },
    // The profile's cloud facts (261110): author, add count, sample voice.
    charsOverviewInfo: async () =>
      who === 'world'
        ? { creatorName: 'kitsune', addCount: 72, sampleVoiceId: 'v-sarah' }
        : who === 'builtin'
          ? { creatorName: null, addCount: 1840, sampleVoiceId: 'v-lily' }
          : { creatorName: null, addCount: 12, sampleVoiceId: 'v-sarah' },
    // Someone else's companion shows its public avatars; your own has the card only.
    avatarLibraryList: async (id: string) => {
      const item = (aid: string, kind: string, source: string, name: string | null, url: string | null) => ({
        id: aid, kind, source, name, sha256: null, rev: aid, bytes: 1, mime: 'image/png', is_public: true,
        is_default: source === 'card', sort_order: 0, moderation: 'clean', shareable: true, url, created_at: '',
      });
      const avatars = [item(`${id}-card`, 'portrait', 'card', null, suiArt)];
      if (who !== 'own') {
        avatars.push(item(`${id}-a1`, 'portrait', 'upload', null, suiArt));
        avatars.push(item(`${id}-a2`, 'live2d', 'upload', null, null));
      }
      return {
        state: 'ready',
        list: { is_owner: who === 'own', avatars, default_id: `${id}-card` },
        pick_id: null,
        effective_id: `${id}-card`,
      };
    },
    onAvatarLibrary: () => () => undefined,
    track: () => undefined,
    knowledgeList: async () => [
      { id: 'k1', title: 'Base coordinates', bytes: 420, added: new Date(now - 9 * 24 * HOUR).toISOString(), source: 'text' },
      { id: 'k2', title: 'Farm plan.md', bytes: 3100, added: new Date(now - 3 * 24 * HOUR).toISOString(), source: 'upload' },
    ],
    seilinkRoomGet: async () => ({ saved: true, state: { preset: 'cozy' } }),
    // &localimport=ready|full (261116): Settings, Account's "Companions from
    // before you signed in" row, with room in the party or with it full.
    ...(params.get('localimport')
      ? {
          profilePeekLocal: async () => ({
            migratableCharacterIds: ['5f0c0c4e-0000-4000-8000-00000000aa01', '5f0c0c4e-0000-4000-8000-00000000aa02'],
            memoryOnlyCharacterIds: [],
            mcUsername: null,
            preferredName: null,
            hasData: true,
            hasCompanionData: true,
            untouchedSeedIds: [],
            party:
              params.get('localimport') === 'full'
                ? { count: 3, incoming: 2, limit: 4, fits: false }
                : { count: 1, incoming: 2, limit: 4, fits: true },
          }),
        }
      : {}),
  });
  useDataStore.setState({
    characters: CHARACTERS as unknown as ReturnType<typeof useDataStore.getState>['characters'],
    summons: {},
  });
  if (screen === 'call') {
    useUiStore.getState().setCallBackdropFor(SUI, params.get('backdrop') === '1');
    useVoiceStore.setState({ participants: [SUI], status: 'live', liveAt: now - 3 * 60_000 - 12_000 });
    // 261121 (T507): &ttsfail=1, the voice could not load: the unvoiced
    // line shows as a caption (captions setting off) under the notice.
    if (params.get('ttsfail') === '1') {
      useUiStore.setState({ callCaptions: false });
      useVoiceStore.setState({
        lastSpoken: "wait, you found diamonds already? show me where, I'm coming over.",
        lastSpokenId: SUI,
        voiceFailing: true,
        callNotice: t('[voice could not load, check your connection]'),
      });
    }
  }
  // A signed-in cloud account: the common case.
  useAuthStore.setState({
    state: {
      kind: 'signed_in',
      user: { id: '8c41e2d7-5b9a-4f3e-a1c6-2d7e9f0b4a18', email: 'robin@example.com', emailVerified: true, createdAt: '2026-09-20T10:00:00Z' },
    },
  } as never);
  useCreditsStore.setState({ ai_backend_kind: shotBackend } as never);
  // 261107: the one-time regenerate hint shows only with &regenhint=1.
  try {
    if (params.get('regenhint') === '1') localStorage.removeItem(regenHintKey());
    else markRegenHintSeen();
  } catch {
    /* no storage: the hint may show */
  }
  if (seilinkAvailability) useSeilinkStore.setState({ availability: seilinkAvailability });
  if (seilinkAvailability && params.get('movedin') === '1') {
    // 261207 (T641): &float=off|calls|always, her Float on top mode (Settings row, call bar pin).
    const fm = params.get('float');
    const float = fm === 'calls' || fm === 'always' ? fm : 'off';
    const floating = float === 'always' || (float === 'calls' && screen === 'call');
    useSeilinkStore.setState({
      status: { state: 'running', characterId: SUI, covered: false, paused: false, fps: 30, float, ...(float === 'always' ? { pinned: true } : {}), ...(floating ? { floating } : {}) },
    });
  }
  useLibraryStateStore.setState({
    addedDefaultIds: new Set(who === 'builtin' ? [SUI] : []),
    addedWorldIds: new Set(who === 'world' ? [SUI] : []),
  });
  // The profile tab (someone else's companion) or section (your own) to open on.
  const shotTab = params.get('tab');
  if (isProfileFocus(shotTab)) requestProfileFocus(shotTab);
  if (params.get('readaloud') === '1') useUiStore.getState().setChatReadAloud(true);
  if (params.get('readaloudnotice') === '1') {
    useUiStore.getState().setChatReadAloudNotice('[voice paused, out of credits]');
  }
  if (params.get('novision') === '1') useUiStore.getState().setLlmVision('no');
  const nav = useUiStore.getState().navigate;
  if (screen === 'home') nav({ kind: 'home' });
  if (screen === 'character') nav({ kind: 'character', id: SUI });
  if (screen === 'chat') nav({ kind: 'chat', characterId: SUI });
  if (screen === 'call') nav({ kind: 'voice-call', characterId: SUI });
  if (screen === 'settings') nav({ kind: 'settings' });
  if (screen === 'awaken') nav({ kind: 'awaken' });
  if (tourShot) {
    nav({ kind: 'home' });
    useTutorialStore.getState().startSeilink(SUI, params.get('audience') === 'new' ? 'new' : 'existing', 1);
  }
}

seed();

const noop = (): void => undefined;

function PartyFullLine(): React.ReactElement {
  const t = useT();
  return (
    <Banner kind="info" message={t(PARTY_FULL_LINE)} action={<FreeSlotButton surface="import_notice" />} onDismiss={noop} />
  );
}

/**
 * The move-in sheet (261106: a first room starts blank; &saved=1 = she has a room already).
 * 261116: &look=busy_background|uploaded = her uploaded look keeps her out (uploadedLooks.ts).
 * 261118: &custom=1 = her look is a custom uploaded picture (the custom-image line).
 */
function MoveInShot(): React.ReactElement {
  const look = params.get('look');
  return (
    <MoveInSheetView
      name={params.get('name') ?? 'Sui'}
      otherName={params.get('swap') === '1' ? 'Lyra' : null}
      firstRoom={params.get('saved') !== '1'}
      busy={false}
      lookBlocked={look === 'busy_background' || look === 'uploaded' ? look : null}
      customImage={params.get('custom') === '1'}
      error={null}
      onCancel={() => useSeilinkStore.getState().closeFlow()}
      onConfirm={noop}
    />
  );
}

/** 261206: the WorldLink display picker over fake displays (&displays=2|3, &remembered=<id>). */
function DisplayShot(): React.ReactElement {
  const list = DEV_FAKE_DISPLAYS[params.get('displays') === '3' ? '3' : '2'];
  const id = Number(params.get('remembered'));
  const d = list.find((x) => x.id === id);
  const pref: RoomDisplayPref = d
    ? { kind: 'display', id: d.id, label: d.label, width: d.bounds.width * d.scaleFactor, height: d.bounds.height * d.scaleFactor, x: d.bounds.x, y: d.bounds.y }
    : PRIMARY_PREF;
  return <DisplayPickerView name={params.get('name') ?? 'Sui'} choices={displayChoices(pref, list)} onPick={noop} onCancel={noop} />;
}

function Modal(): React.ReactElement | null {
  switch (modal) {
    case 'delete':
      return <DeleteConfirmModal characterName="Sui" onCancel={noop} onConfirm={noop} />;
    case 'feedback':
      return <FeedbackModal onClose={noop} />;
    case 'report':
      return <ReportCompanionModal characterName="Sui" onClose={noop} />;
    case 'signout':
      return <SignOutConfirmModal botRunning={false} onCancel={noop} onConfirm={async () => undefined} />;
    case 'apikey':
      return <ApiKeySetupModal onCancel={noop} onComplete={noop} />;
    case 'creationlimit':
      return <CreationLimitModal resetsAt={new Date(now + 3 * 24 * HOUR).toISOString()} onClose={noop} />;
    case 'topup':
      return <TopUpModal onClose={noop} />;
    case 'factoryreset':
      return <FactoryResetConfirmModal onCancel={noop} />;
    case 'deleteaccount':
      return <DeleteAccountModal accountEmail="robin@example.com" onCancel={noop} onConfirmed={noop} />;
    case 'movein':
      return <MoveInShot />;
    case 'display':
      return <DisplayShot />;
    default:
      return null;
  }
}

export function DevScreenShot(): React.ReactElement {
  const view = useUiStore((s) => s.view);
  const flow = useSeilinkStore((s) => s.flow);
  const shown: Screen = tourShot ? (view.kind === 'chat' ? 'chat' : 'home') : screen;
  const body = (() => {
    switch (shown) {
      case 'character':
        return <CharacterPage id={SUI} />;
      case 'chat':
        return <ChatScreen characterId={SUI} />;
      case 'call':
        return <VoiceCallScreen characterId={SUI} />;
      case 'settings':
        return <SettingsScreen />;
      case 'awaken':
        return <AwakenScreen />;
      default:
        return <CharactersScreen />;
    }
  })();
  return (
    <div style={{ position: 'fixed', inset: 0, display: 'flex' }}>
      <MacosWindow railHidden={false}>
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0 }}>
          {/* &partyfull=1 (261116): App's own-key import line, party full. */}
          {params.get('partyfull') === '1' ? <PartyFullLine /> : null}
          <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
            <IconRail />
            <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0, background: 'var(--elbow)' }}>
              <main
                style={{
                  flex: 1,
                  minWidth: 0,
                  minHeight: 0,
                  overflow: 'auto',
                  background: 'var(--window)',
                  borderTopLeftRadius: 'var(--radius)',
                  borderTop: '1px solid var(--border)',
                  borderLeft: '1px solid var(--border)',
                }}
              >
                {body}
              </main>
            </div>
          </div>
        </div>
      </MacosWindow>
      <Modal />
      {tourShot && flow?.kind === 'sheet' ? <MoveInShot /> : null}
      {tourShot ? <TutorialOverlay /> : null}
    </div>
  );
}
