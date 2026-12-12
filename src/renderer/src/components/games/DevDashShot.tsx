/**
 * DevDashShot — dev-only screenshot harness for the game dashboards, NOT
 * part of the app UI (260909; same pattern as chess/DevChessShot).
 *
 * main.tsx lazy-loads this behind `import.meta.env.DEV` when the renderer
 * URL carries `?dashshot=1`, e.g.
 *
 *     http://localhost:5173/?dashshot=1            both panels stacked
 *     http://localhost:5173/?dashshot=dontstarve   one panel, full viewport
 *     http://localhost:5173/?dashshot=stardew
 *     http://localhost:5173/?dashshot=mclaunch     the Minecraft launch panel (add &ready=1 for the set-up state)
 *     http://localhost:5173/?dashshot=dstlaunch    the Don't Starve Together launch panel
 *         (any DST shot: &theme=light|dark, &deathmode=ghost for a stored ghost pick;
 *         chatlaunch: &connecting=1 for the waiting-for-world state)
 *     http://localhost:5173/?dashshot=stardewlaunch  the Stardew Valley launch panel
 *     http://localhost:5173/?dashshot=creditwall&part=modal|credits|draw|banner  the credit wall surfaces (DevCreditWallShot)
 *     http://localhost:5173/?dashshot=personamod&part=save|block&reason=...  the persona moderation popup (DevPersonaModShot, 261207)
 *     http://localhost:5173/?dashshot=roblox&part=picker|intro|pick|share|waiting  the Roblox backseat tile flow (DevRobloxShot)
 *     http://localhost:5173/?dashshot=mcprofile&part=lan|unsupported|forge|setup|done  the Sei profile / Start Minecraft surfaces (DevMcProfileShot)
 *     http://localhost:5173/?dashshot=chatfirst    the guided first moment (260926) in the real ChatScreen
 *     http://localhost:5173/?dashshot=perms&part=mic|screen|...  the OS permission cards (DevPermsShot, 260929)
 *     http://localhost:5173/?dashshot=playtime&setup=cloud|chatgpt|mykeys&tab=...  the Playtime page (DevPlaytimeShot, 261110)
 *     http://localhost:5173/?dashshot=voicekey&part=settings|picker&backend=cloud|local&key=1  the ElevenLabs key
 *                                              field and the picker's add-your-key line (DevVoiceKeyShot, 261020);
 *                                              &backend=local&tts=fish&fishkey=1 shows the Fish Audio rows (261103)
 *     http://localhost:5173/?dashshot=onboard  the first-run Sui scene from the top (261012; &signin=1 opens on the sign-in panel); every
 *                                              sei.track call is kept on window.__seiDevTrack
 *     http://localhost:5173/?dashshot=chatlaunch&game=minecraft|dontstarve|stardew  a launch panel inside the real ChatScreen
 *                                                  (&ready=1 set up, &pack=missing the pack card, &fs=1 in-app fullscreen)
 *     http://localhost:5173/?dashshot=chatchess    a finished chess game (the result card) inside the real ChatScreen
 *     http://localhost:5173/?dashshot=chatcall     a live call with Sui on her scene (VoiceCallScreen, backdrop mode)
 *     http://localhost:5173/?dashshot=home&step=plan|call|untagged|goal|long|none  the Home wall with the "up next" strip (261013);
 *                                                  (&art=<url>,<url>: the wall's portraits in order, 261023)
 *                                                  (&name=Marv&text=...&surface=game|call: a given plan for that companion, 261014)
 *                                                  sei.track calls land on window.__seiDevTrack
 *     http://localhost:5173/?dashshot=art&part=browse|page|call&art=<url>  names over character art (DevArtShot, 261023)
 *     http://localhost:5173/?dashshot=chatui&part=chat|picker|settings  the rail + a screen, for theme/accent checks
 *                                                  (&lang=zh on any of these for the Chinese copy)
 *                                                  (&nomc=1: no Minecraft install; &lan=1: a LAN world open;
 *                                                  &novision=1: text-only model, chess leads)
 *                                                  (&update=downloading|ready|restarting|updated: the sidebar
 *                                                  "Update Sei" button / "Updated to vX" toast, 261023;
 *                                                  &live=game: a companion online, so a click asks first;
 *                                                  &update=optional|forced|whatsnew: the UpdatePopup modal, 261104)
 *
 * It seeds useMcDashboardStore with fixture snapshots and useDataStore with
 * two named characters (window.sei is stubbed by devHarnessStubs.ts, which
 * has to run before ipcClient captures it), and renders the real DstDashboardPanel / StardewDashboardPanel, so
 * the game-styled exceptions can be checked in a plain browser tab without
 * a summon. Deliberately no real IPC.
 */
import React from 'react';
import type { DstDashboardSnapshot } from '@shared/dstIpc';
import type { StardewDashboardSnapshot } from '@shared/stardewIpc';
import type { GenericGameDashboardSnapshot } from '@shared/gameIpc';
import { useMcDashboardStore } from '../../lib/stores/useMcDashboardStore';
import { useDataStore } from '../../lib/stores/useDataStore';
import { DstDashboardPanel } from '../dontstarve/DstDashboardPanel';
import { StardewDashboardPanel } from '../stardew/StardewDashboardPanel';
import { McLaunchPanel } from '../mcdash/McLaunchPanel';
import { DstLaunchPanel } from '../dontstarve/DstLaunchPanel';
import { StardewLaunchPanel } from '../stardew/StardewLaunchPanel';
import { ChatScreen } from '../../screens/ChatScreen';
import { DevCreditWallShot } from '../DevCreditWallShot';
import { DevPersonaModShot } from '../DevPersonaModShot';
import { DevRobloxShot } from '../backseat/DevRobloxShot';
import { DevMcProfileShot } from '../mcdash/DevMcProfileShot';
import { DevPermsShot } from '../permissions/DevPermsShot';
import { DevPlaytimeShot } from '../DevPlaytimeShot';
import { DevVoiceKeyShot } from '../DevVoiceKeyShot';
import { DevArtShot, devArtList } from '../DevArtShot';
import { OnboardApp } from '../../onboard/OnboardApp';
import { useFirstMomentStore } from '../../lib/stores/useFirstMomentStore';
import { useChessStore } from '../../lib/stores/useChessStore';
import { useVoiceStore } from '../../lib/stores/useVoiceStore';
import { useUpdateStore } from '../../lib/stores/useUpdateStore';
import { topChangelogLine } from '../../lib/changelog';
import { UpdatedToast } from '../UpdatedToast';
import { UpdatePopup, type UpdatePopupState } from '../UpdatePopup';
import { useUiStore } from '../../lib/stores/useUiStore';
import { useLangStore } from '../../lib/i18n';
import { DEFAULT_CHARACTER_UUIDS } from '@shared/defaultCharacters';
import { VoiceCallScreen } from '../../screens/VoiceCallScreen';
import { SettingsScreen } from '../../screens/SettingsScreen';
import { SignInModal } from '../SignInModal';
import { PlaytimeScreen } from '../../screens/PlaytimeScreen';
import { CharactersScreen } from '../../screens/CharactersScreen';
import { IconRail } from '../IconRail';
import { GamesPickerModal } from '../GamesPickerModal';
import { isUiLanguage } from '@shared/uiLanguage';
import { applyTheme } from '../../lib/theme';

const DST_ID = 'dashshot-dst';
const SDV_ID = 'dashshot-sdv';
const SDV_PEER_ID = 'dashshot-sdv-peer';
const FIRST_ID = 'dashshot-first';
/** The built-in Sui id, so the call harness gets her scene. */
const SUI_ID = DEFAULT_CHARACTER_UUIDS.sui;

const DST_SNAPSHOT: DstDashboardSnapshot = {
  game: 'dontstarve',
  characterId: DST_ID,
  ts: Date.now(),
  activity: 'gathering twigs...',
  actionName: 'gather',
  x: 112.4,
  z: -38.9,
  health: 96,
  healthMax: 125,
  hunger: 41,
  hungerMax: 150,
  sanity: 188,
  sanityMax: 250,
  temperature: 24,
  held: 'axe',
  items: [
    { prefab: 'twigs', count: 14 },
    { prefab: 'cutgrass', count: 9 },
    { prefab: 'log', count: 6 },
    { prefab: 'flint', count: 3 },
    { prefab: 'rocks', count: 7 },
    { prefab: 'berries', count: 5 },
    { prefab: 'torch', count: 1 },
    { prefab: 'pickaxe', count: 1 },
    { prefab: 'carrot', count: 2 },
    { prefab: 'goldnugget', count: 1 },
  ],
  day: 7,
  season: 'autumn',
  phase: 'dusk',
  prefab: 'wickerbottom',
};

const SDV_SNAPSHOT: StardewDashboardSnapshot = {
  game: 'stardew',
  characterId: SDV_ID,
  ts: Date.now(),
  location: 'Farm',
  x: 62,
  y: 18,
  stamina: 172,
  maxStamina: 270,
  health: 100,
  maxHealth: 100,
  gold: 1250,
  held: 'Watering Can',
  items: [
    { slot: 0, name: 'Axe', count: 1, kind: 'tool' },
    { slot: 1, name: 'Hoe', count: 1, kind: 'tool' },
    { slot: 2, name: 'Watering Can', count: 1, kind: 'tool' },
    { slot: 3, name: 'Pickaxe', count: 1, kind: 'tool' },
    { slot: 4, name: 'Scythe', count: 1, kind: 'scythe' },
    { slot: 5, name: 'Parsnip Seeds', count: 12, kind: 'seed' },
    { slot: 6, name: 'Wood', count: 38, kind: 'resource' },
    { slot: 7, name: 'Stone', count: 21, kind: 'resource' },
    { slot: 8, name: 'Fiber', count: 9, kind: 'resource' },
    { slot: 12, name: 'Leek', count: 2, kind: 'forage' },
    { slot: 13, name: 'Daffodil', count: 3, kind: 'forage' },
  ],
  activity: 'watering the crops...',
  actionName: 'water',
  day: 3,
  season: 'spring',
  year: 1,
  time: 1330,
  timeText: '1:30 PM',
  weather: 'sunny',
  paused: false,
  sleeping: false,
};

function seed(): void {
  // window.sei is stubbed by devHarnessStubs.ts (main.tsx's first import).
  useMcDashboardStore.setState((s) => ({
    gameSnapshots: {
      ...s.gameSnapshots,
      [DST_ID]: DST_SNAPSHOT as unknown as GenericGameDashboardSnapshot,
      [SDV_ID]: SDV_SNAPSHOT as unknown as GenericGameDashboardSnapshot,
      // A second farmhand on the same farm, so the status row shows two windows.
      [SDV_PEER_ID]: { ...SDV_SNAPSHOT, characterId: SDV_PEER_ID, activity: 'chopping wood...', actionName: 'chop' } as unknown as GenericGameDashboardSnapshot,
    },
  }));
  useDataStore.setState((s) => ({
    summons: {
      ...s.summons,
      [SDV_ID]: { kind: 'online', characterId: SDV_ID, game: 'stardew', uptimeMs: 0, startedAtMs: Date.now() },
      [SDV_PEER_ID]: { kind: 'online', characterId: SDV_PEER_ID, game: 'stardew', uptimeMs: 0, startedAtMs: Date.now() },
    },
  }));
  useDataStore.setState((s) => ({
    characters: [
      ...s.characters,
      { id: DST_ID, name: 'Sui', portrait_image: './img/onboard/sui-stand.png' } as unknown as (typeof s.characters)[number],
      { id: SDV_ID, name: 'Marv', portrait_image: './img/onboard/sui-talk-flipped.png' } as unknown as (typeof s.characters)[number],
      { id: SDV_PEER_ID, name: 'Lyra' } as unknown as (typeof s.characters)[number],
      { id: FIRST_ID, name: 'Nova', portrait_image: './img/onboard/sui-stand.png' } as unknown as (typeof s.characters)[number],
      { id: SUI_ID, name: 'Sui', portrait_image: './img/onboard/sui-stand.png' } as unknown as (typeof s.characters)[number],
    ],
  }));
  // ?dashshot=chatfirst: armed exactly as App.tsx arms it at onboarding
  // completion, so opening the chat runs the real greeting + card path.
  const params = new URLSearchParams(window.location.search);
  const shotLang = params.get('lang');
  if (isUiLanguage(shotLang)) useLangStore.getState().setLang(shotLang);
  // &theme=light|dark (261212): the app chrome around the game panels.
  const theme = params.get('theme');
  if (theme === 'light' || theme === 'dark') applyTheme(theme === 'light' ? 'ice' : 'midnight');
  // &deathmode=ghost (261212): a stored "Stay a ghost until revived" pick.
  if (params.get('deathmode') === 'ghost') {
    Object.assign(window.sei as unknown as Record<string, unknown>, { getConfig: async () => ({ dst_death_mode: 'ghost' }) });
  }
  const which = params.get('dashshot') ?? '';
  // ?dashshot=chatlaunch (260929): a launch panel opened from the games
  // picker, hosted by the real ChatScreen at the real game/chat split.
  if (which === 'chatlaunch') {
    const g = params.get('game');
    const game = g === 'dontstarve' || g === 'stardew' ? g : 'minecraft';
    useMcDashboardStore.getState().setLaunch(DST_ID, game);
    // &connecting=1 (261212): Launch pressed, waiting for the world.
    if (params.has('connecting')) {
      useDataStore.setState((s) => ({
        summons: { ...s.summons, [DST_ID]: { kind: 'connecting', characterId: DST_ID, stage: 'waiting_world' } },
      }));
    }
    if (params.has('fs')) useUiStore.getState().setGameFullscreen(true);
  }
  // ?dashshot=chatchess: a game the player resigned, so the result card shows.
  if (which === 'chatchess') {
    useChessStore.setState((s) => ({
      games: {
        ...s.games,
        [DST_ID]: {
          gameId: 'dashshot-chess',
          characterId: DST_ID,
          status: 'ended',
          fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
          history: [],
          playerColor: 'w',
          turn: 'w',
          aiThinking: false,
          pendingAiMove: null,
          drawOffer: null,
          result: { winner: 'b', reason: 'resign' },
          aiElo: 1200,
        },
      },
    }));
  }
  // ?dashshot=chatcall: already live with Sui (no dial), 42 seconds in
  // (&fresh=1: live this instant, for the first seconds of a call).
  if (which === 'chatcall') {
    useVoiceStore.setState({ participants: [SUI_ID], status: 'live', liveAt: Date.now() - (params.has('fresh') ? 0 : 42_000) });
  }
  // ?dashshot=home (261013): a clean three-companion wall (the other
  // harnesses seed characters with live games at import), nobody in a session.
  if (which === 'home') {
    const now = Date.now();
    useDataStore.setState({
      summons: {},
      // &name=<companion> (261014): that companion first (the one the strip
      // is for), then the default trio minus a duplicate. Only Sui has a
      // bundled portrait; the others get their pixel portrait.
      characters: [params.get('name') || 'Sui', 'Sui', 'Marv', 'Lyra']
        .filter((n, i, all) => all.findIndex((m) => m.toLowerCase() === n.toLowerCase()) === i)
        .slice(0, 3)
        .map((name, i) => ({
          id: `dashshot-home-${name.toLowerCase()}`,
          name,
          // &art= (261023): a portrait per wall slot, for the name contrast checks.
          ...(params.has('art')
            ? devArtList()[i]?.art
              ? { portrait_image: devArtList()[i].art }
              : {}
            : name === 'Sui'
              ? { portrait_image: './img/onboard/sui-stand.png' }
              : {}),
          last_chatted: new Date(now - [20, 50, 90][i] * 3_600_000).toISOString(),
        })) as unknown as ReturnType<typeof useDataStore.getState>['characters'],
    });
  }
  if (params.get('dashshot') === 'chatfirst') {
    if (params.has('lan')) useDataStore.setState({ lan: { kind: 'open', port: 25565, motd: 'My World', lastSeenAt: Date.now() } });
    if (params.has('novision')) useUiStore.getState().setLlmVision('no');
    useFirstMomentStore.getState().arm(FIRST_ID);
  }
}

// Seed once at import, never during render (React flags store writes from a render).
seed();

export function DevDashShot({ which }: { which: string }): React.ReactElement {
  // ?dashshot=creditwall&part=modal|credits|draw|banner (260926).
  if (which === 'creditwall') return <DevCreditWallShot />;
  // ?dashshot=personamod&part=save|block&reason=... (261207, T643a).
  if (which === 'personamod') return <DevPersonaModShot />;
  // ?dashshot=roblox&part=picker|intro|pick|share|waiting (260929, waiting 261004).
  if (which === 'roblox') return <DevRobloxShot />;
  // ?dashshot=mcprofile&part=... (260929).
  if (which === 'mcprofile') return <DevMcProfileShot />;
  // ?dashshot=perms&part=mic|mic-win|mic-restricted|mic-restart|screen|screen-waiting|screen-restart (260929).
  if (which === 'perms') return <DevPermsShot />;
  // ?dashshot=voicekey&part=settings|picker&backend=cloud|local&key=1 (261020, T158).
  if (which === 'voicekey') return <DevVoiceKeyShot />;
  // ?dashshot=playtime&setup=cloud|chatgpt|mykeys&tab=...&part=settings (261110).
  if (which === 'playtime') return <DevPlaytimeShot />;
  // ?dashshot=art&part=browse|page|call&art=<url> (261023): names over character art.
  if (which === 'art') return <DevArtShot />;
  // ?dashshot=onboard (261012): the first-run scene, for the intro's stage
  // gates (watchdog, skip, reduced motion). onComplete goes nowhere.
  // &signin=1 (261206): open straight on the sign-in panel (the boot
  // sign-in variant), for the auth panel's screenshots.
  if (which === 'onboard') {
    const signin = new URLSearchParams(window.location.search).get('signin') === '1';
    return <OnboardApp onComplete={() => undefined} startAtSignIn={signin} />;
  }
  // ?dashshot=signinmodal (261023): the in-app sign-in card with
  // "Continue with ChatGPT" (stubs in devHarnessStubs.ts).
  if (which === 'signinmodal') return <SignInModal framingLabel={null} onClose={() => undefined} />;
  // ?dashshot=chat (Stardew) | chatdst: the dashboard hosted inside the real
  // ChatScreen (260917), for the game/chat split, the drag handle and the
  // composer. The fixture summon is online, so the dashboard slot opens.
  if (which === 'chatfirst') {
    return (
      <div style={{ position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', background: 'var(--window)' }}>
        <ChatScreen characterId={FIRST_ID} />
      </div>
    );
  }
  if (which === 'chatlaunch' || which === 'chatchess') {
    return (
      <div style={{ position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', background: 'var(--window)' }}>
        <ChatScreen characterId={DST_ID} />
      </div>
    );
  }
  if (which === 'chatcall') {
    return (
      <div style={{ position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', background: 'var(--window)' }}>
        <VoiceCallScreen characterId={SUI_ID} />
      </div>
    );
  }
  if (which === 'home') return <DevHomeShot />;
  if (which === 'chatui') {
    const qs = new URLSearchParams(window.location.search);
    const part = qs.get('part') ?? 'chat';
    const update = qs.get('update');
    if (update === 'downloading') useUpdateStore.setState({ rail: { kind: 'downloading', percent: 42 } });
    if (update === 'ready') useUpdateStore.setState({ rail: { kind: 'ready', version: '0.7.0' } });
    if (update === 'restarting') useUpdateStore.setState({ rail: { kind: 'restarting', version: '0.7.0' } });
    if (update === 'updated') {
      useUpdateStore.setState({
        toast: {
          version: '0.7.0',
          headline: topChangelogLine(
            "## What's new in 0.7.0\n- New: use your own ElevenLabs voices. Save your key in Settings and pick them in the voice picker\n- Fixes",
          ),
        },
      });
    }
    if (qs.get('live') === 'game') {
      useDataStore.setState((s) => ({
        summons: { ...s.summons, [DST_ID]: { kind: 'online', characterId: DST_ID, game: 'dontstarve', uptimeMs: 0, startedAtMs: Date.now() } },
      }));
    }
    return (
      <div style={{ position: 'fixed', inset: 0, display: 'flex', background: 'var(--window)' }}>
        <IconRail />
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
          {/* &part=credits (261017): the pricing page's ChatGPT plan block. */}
          {part === 'settings' ? <SettingsScreen /> : part === 'credits' ? <PlaytimeScreen /> : <ChatScreen characterId={SDV_ID} />}
        </div>
        {part === 'picker' ? <GamesPickerModal characterId={SDV_ID} /> : null}
        {update === 'updated' ? <UpdatedToast /> : null}
        {DEV_POPUP_STATES[update ?? ''] ? <UpdatePopup state={DEV_POPUP_STATES[update ?? '']} platform="win32" onDismiss={() => undefined} onUpdateNow={() => undefined} /> : null}
      </div>
    );
  }
  if (which === 'chat' || which === 'chatdst') {
    if (which === 'chatdst') {
      useDataStore.setState((s) => ({
        summons: { ...s.summons, [DST_ID]: { kind: 'online', characterId: DST_ID, game: 'dontstarve', uptimeMs: 0, startedAtMs: Date.now() } },
      }));
    }
    return (
      <div style={{ position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', background: 'var(--window)' }}>
        <ChatScreen characterId={which === 'chatdst' ? DST_ID : SDV_ID} />
      </div>
    );
  }
  const only = which === 'dontstarve' || which === 'stardew' || which === 'mclaunch' || which === 'dstlaunch' || which === 'stardewlaunch' ? which : null;
  const box: React.CSSProperties = { height: only ? '100vh' : '50vh', minHeight: 420 };
  if (only === 'mclaunch' || only === 'dstlaunch' || only === 'stardewlaunch') {
    // The launch panels sit in the chat game aside, which is at most 62% of
    // the window; the harness box matches so a window that pushes Launch
    // below the fold is caught here rather than in the app.
    const Panel = only === 'mclaunch' ? McLaunchPanel : only === 'dstlaunch' ? DstLaunchPanel : StardewLaunchPanel;
    return (
      <div style={{ position: 'fixed', inset: 0, background: '#111', display: 'flex', flexDirection: 'column' }}>
        <div style={{ height: '62vh', minHeight: 360 }}>
          <Panel characterId={DST_ID} />
        </div>
      </div>
    );
  }
  return (
    <div style={{ position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', background: '#111' }}>
      {only !== 'stardew' ? (
        <div style={box}>
          <DstDashboardPanel characterId={DST_ID} />
        </div>
      ) : null}
      {only !== 'dontstarve' ? (
        <div style={box}>
          <StardewDashboardPanel characterId={SDV_ID} />
        </div>
      ) : null}
    </div>
  );
}

const DEV_CHANGELOG = "## What's new in 0.7.0\n- New: use your own ElevenLabs voices. Save your key in Settings and pick them in the voice picker\n- Fixes";
/** ?dashshot=chatui&update=optional|forced|whatsnew (261104): the update popup's three states. */
const DEV_POPUP_STATES: Record<string, UpdatePopupState> = {
  optional: { kind: 'available-optional', currentVersion: '0.6.12', latestVersion: '0.7.0', changelog: DEV_CHANGELOG },
  forced: { kind: 'forced' },
  whatsnew: { kind: 'whats-new', version: '0.7.0', changelog: DEV_CHANGELOG },
};

/** ?dashshot=home (261013): the Home wall, plus the games picker when the card opens it. */
function DevHomeShot(): React.ReactElement {
  const modal = useUiStore((s) => s.modal);
  return (
    <div style={{ position: 'fixed', inset: 0, display: 'flex', background: 'var(--window)' }}>
      <IconRail />
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <CharactersScreen />
      </div>
      {modal?.kind === 'games-picker' ? <GamesPickerModal characterId={modal.characterId} /> : null}
    </div>
  );
}
