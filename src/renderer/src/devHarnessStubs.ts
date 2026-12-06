/**
 * Dev-only window.sei stubs for the `?dashshot=` screenshot harness (260909).
 *
 * lib/ipcClient.ts captures `window.sei` the moment it is evaluated, and
 * main.tsx's static import of App reaches it before any harness code can
 * run, so a stub installed from inside the harness component arrives too
 * late. This module is main.tsx's FIRST import for exactly that reason: it
 * runs ahead of the rest of the graph. Outside a dev build, or in a window
 * that already has the real bridge (Electron's preload), it does nothing.
 * See components/games/DevDashShot.tsx for what the harness renders.
 */
const w = typeof window !== 'undefined' ? (window as unknown as { sei?: unknown; location: Location }) : null;
if (import.meta.env.DEV && w && w.sei == null && new URLSearchParams(w.location.search).has('dashshot')) {
  const noop = async (): Promise<undefined> => undefined;
  const params = new URLSearchParams(w.location.search);
  const ready = params.has('ready');
  // ?dashshot=chat|chatdst (260917): the dashboard mounted INSIDE ChatScreen,
  // so the game/chat split, the drag handle and the composer can be checked
  // in a plain tab. ChatScreen reaches many more bridge methods than the
  // panels do, so the stub becomes a Proxy: anything not listed answers an
  // async undefined (or, for on* subscriptions, an unsubscribe), and the chat
  // history is a fixture long enough to scroll.
  const chatMode = (params.get('dashshot') ?? '').startsWith('chat');
  // ?dashshot=creditwall (260926): the credit wall surfaces (usage-limit
  // popup, Credits screen callout, Draw! paused card, free-play-back banner)
  // over a fixture plan snapshot that is at the wall with the reset 3 days out.
  // Add &lang=zh for the Chinese copy.
  const creditWallMode = (params.get('dashshot') ?? '') === 'creditwall' || (params.get('dashshot') ?? '') === 'mcprofile';
  // ?dashshot=roblox (260929): the backseat game tile flow. The lookups call
  // through to functions a screenshot driver exposed (backed by the real
  // main-side Roblox client), else answer from a small fixture.
  const robloxMode = (params.get('dashshot') ?? '') === 'roblox';
  type DevRoblox = {
    __seiDevRobloxResolve?: (input: string) => Promise<unknown>;
    __seiDevRobloxPopular?: () => Promise<unknown>;
    __seiDevRobloxDetails?: (id: number) => Promise<unknown>;
  };
  const dev = window as unknown as DevRoblox;
  const fixturePopular = [
    { universeId: 1686885941, name: 'Brookhaven 🏡RP', creator: 'Brookhaven by Voldex', playing: 402_113 },
    { universeId: 994732206, name: 'Blox Fruits', creator: 'Gamer Robot Inc', playing: 311_940 },
    { universeId: 66654135, name: 'Murder Mystery 2', creator: 'Nikilis', playing: 98_310 },
  ];
  const thumb = (label: string, hue: number): string => {
    try {
      const c = document.createElement('canvas');
      c.width = 320;
      c.height = 180;
      const g = c.getContext('2d')!;
      g.fillStyle = `hsl(${hue} 45% 22%)`;
      g.fillRect(0, 0, 320, 180);
      g.fillStyle = `hsl(${hue} 60% 70%)`;
      g.font = '600 22px sans-serif';
      g.fillText(label, 16, 96);
      return c.toDataURL();
    } catch {
      return '';
    }
  };
  // ?dashshot=perms (260929): the OS permission cards. Every permission reads
  // denied and the Screen Recording probe never succeeds, so the cards hold
  // still; `platform` follows the part (mic-win is Windows).
  const permsMode = (params.get('dashshot') ?? '') === 'perms';
  // ?dashshot=onboard (261012): OnboardApp from the intro. Analytics calls are
  // kept on window.__seiDevTrack so a driver can read onboarding_step.
  const onboardMode = (params.get('dashshot') ?? '') === 'onboard';
  // ?dashshot=home (261013): the Home wall with the "up next" strip. `&step=`
  // picks the card for the first companion: plan (a Minecraft plan, the
  // default), call, untagged, goal, long (two-line clamp), or none (no card).
  // Analytics calls are kept on window.__seiDevTrack.
  // ?dashshot=screen (261103): DevScreenShot, the real screens in the real
  // shell for spacing/layout review. Rides the Home stubs (the up-next strip).
  const homeMode = (params.get('dashshot') ?? '') === 'home' || (params.get('dashshot') ?? '') === 'screen';
  // ?dashshot=art (261023): names over character art (DevArtShot). The
  // generic Proxy answers whatever the page, call and grid ask.
  const artMode = (params.get('dashshot') ?? '') === 'art';
  // ?dashshot=authchoice|signinmodal (261023): the sign-in surfaces with
  // "Continue with ChatGPT". &reason=existing_account|new_device|unverified_email
  // picks the code step the stubbed login answers; &gpt=fail answers a
  // linked-elsewhere refusal instead. Code 000000 is "wrong", anything else
  // signs in.
  const authMode = ['authchoice', 'signinmodal'].includes(params.get('dashshot') ?? '');
  // ?dashshot=voicekey (261020, T158): the ElevenLabs key surfaces.
  // `&backend=local` for My key (default Sei Cloud), `&key=1` for a saved key.
  const voiceKeyMode = (params.get('dashshot') ?? '') === 'voicekey';
  const voiceKeyBackend = params.get('backend') === 'local' ? 'local' : 'cloud-proxy';
  const voiceKeySaved = params.get('key') === '1';
  // &chatgpt=1 (261023): local backend on the ChatGPT plan, one signed-in
  // account, so the connected row renders.
  const voiceKeyChatgpt = params.get('chatgpt') === '1';
  // &tts=fish (261103): local voice set to Fish Audio, with &fishkey=1 a saved key.
  const voiceKeyFish = params.get('tts') === 'fish';
  const voiceKeyFishSaved = params.get('fishkey') === '1';
  const voiceKeyChatgptStatus = {
    accounts: voiceKeyChatgpt
      ? [{ id: 'acc1', email: 'player@example.com', label: 'player@example.com', signedIn: true, planEnabled: true }]
      : [],
    activeId: voiceKeyChatgpt ? 'acc1' : null,
    signingIn: false,
    usageLimited: false,
    blockedCode: null,
    welcomeSeen: true,
    models: [],
  };
  // ?dashshot=playtime (261110): the Playtime page. &setup=cloud|chatgpt|mykeys
  // (default cloud), &gpt=connected|none|limited (the ChatGPT sign-in; default
  // connected on setup=chatgpt), &voice=sei|device|elevenlabs|fish,
  // &provider=<kind> on mykeys (default anthropic), &nokey=1, &alert=1.
  const playtimeMode = (params.get('dashshot') ?? '') === 'playtime';
  const ptSetup = params.get('setup') === 'chatgpt' || params.get('setup') === 'mykeys' ? params.get('setup') : 'cloud';
  const ptGpt = params.get('gpt') ?? (ptSetup === 'chatgpt' ? 'connected' : 'none');
  const ptVoice = params.get('voice') ?? 'device';
  const ptConfig: Record<string, unknown> = {
    ai_backend_kind: ptSetup === 'cloud' ? 'cloud-proxy' : 'local',
    provider: ptSetup === 'chatgpt' ? 'chatgpt' : (params.get('provider') ?? 'anthropic'),
    provider_config:
      ptSetup === 'chatgpt'
        ? { chatgpt: { model: 'gpt-6-luna' } }
        : { [params.get('provider') ?? 'anthropic']: { model: 'claude-haiku-5-5' } },
    tts_engine: ptVoice === 'sei' ? 'sei' : ptVoice === 'elevenlabs' ? 'elevenlabs' : 'local',
    local_tts_model: ptVoice === 'fish' ? 'fish' : params.get('engine') === 'kokoro' ? 'kokoro' : 'fast',
    // 261120: &cloudvoice=fish = Fish picked in Playtime > Sei > Advanced.
    ...(params.get('cloudvoice') === 'fish' ? { cloud_tts_provider: 'fish' } : {}),
    stt_engine: 'whisper',
    spend_alert_enabled: params.has('alert'),
    spend_alert_usd: 20,
  };
  const ptGptStatus = {
    accounts:
      ptGpt === 'none'
        ? []
        : [{ id: 'acc1', email: 'robin@example.com', label: 'robin@example.com', signedIn: true, planEnabled: true }],
    activeId: ptGpt === 'none' ? null : 'acc1',
    signingIn: false,
    usageLimited: ptGpt === 'limited',
    blockedCode: null,
    welcomeSeen: true,
    models: [
      { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
      { id: 'gpt-6-mini', label: 'GPT-6 mini' },
    ],
  };
  const ptDays = (() => {
    const replies = [12, 18, 9, 25, 16, 30, 10];
    const spend = [0.41, 0.62, 0.18, 0.84, 0.73, 1.12, 0.21];
    return replies.map((r, i) => {
      const d = new Date();
      d.setDate(d.getDate() - (6 - i));
      const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      return { day, weekday: d.getDay(), chatgptReplies: r, spendUsd: spend[i], unpricedTokens: 0 };
    });
  })();
  const now = Date.now();
  const chatRows = Array.from({ length: 24 }, (_, i) => ({
    id: `row-${i}`,
    role: i % 3 === 0 ? 'user' : 'companion',
    text:
      i % 3 === 0
        ? `did you find any ${['iron', 'copper', 'a good fishing spot', 'the mine'][i % 4]} yet?`
        : `not yet, still ${['watering the parsnips', 'chopping wood by the pond', 'clearing the debris north of the house', 'checking the shipping bin'][i % 4]}. give me a minute and i'll head over.`,
    ts: now - (24 - i) * 90_000,
  }));
  // ?dashshot=chatfirst (260926): the guided first moment. An empty
  // transcript, so the armed greeting fires, answered after a short think with
  // a two-bubble greeting that ends on the Backseat offer (261023). `&nomc=1`
  // reports no Minecraft install (Backseat + chess + call); `&lan=1` has a LAN
  // world open (Minecraft leads); `&novision=1` is a text-only model (chess
  // leads, no Backseat).
  const firstMode = params.get('dashshot') === 'chatfirst';
  const noMc = params.has('nomc');
  const firstGreeting = async (): Promise<unknown[]> => {
    await new Promise((r) => setTimeout(r, 900));
    const lan = params.has('lan');
    return [
      { id: 'fm-1', role: 'companion', text: 'oh hey Robin, you made it!', ts: Date.now() },
      {
        id: 'fm-2',
        role: 'companion',
        text: lan
          ? "i see your world is open. want me to hop in right now?"
          : params.has('novision')
            ? 'wanna play a quick game of chess with me? i promise to go easy. maybe.'
            : "put a game on and share your screen, i'll watch and talk along.",
        ts: Date.now(),
      },
    ];
  };
  const base: Record<string, unknown> = {
    ...(robloxMode
      ? {
          track: () => undefined,
          // The share picker checks Screen Recording first on macOS; the
          // harness has it granted (?dashshot=perms&part=screen shows the gate).
          permissionsStatus: async () => 'granted',
          backseatGameResolve: async (_g: string, input: string) =>
            dev.__seiDevRobloxResolve
              ? dev.__seiDevRobloxResolve(input)
              : { kind: 'results', results: fixturePopular.slice(0, 1) },
          backseatGamePopular: async () =>
            dev.__seiDevRobloxPopular ? dev.__seiDevRobloxPopular() : fixturePopular,
          backseatGameDetails: async (_g: string, id: number) =>
            dev.__seiDevRobloxDetails ? dev.__seiDevRobloxDetails(id) : null,
          backseatSources: async () => [
            { id: 'window:11:0', name: 'Notes', kind: 'window', thumbnail: thumb('Notes', 40) },
            { id: 'window:12:0', name: 'Brookhaven - Roblox - Google Chrome', kind: 'window', thumbnail: thumb('Chrome', 210) },
            { id: 'window:13:0', name: 'Roblox', kind: 'window', thumbnail: thumb('Roblox', 220) },
            { id: 'window:14:0', name: 'Discord', kind: 'window', thumbnail: thumb('Discord', 250) },
            { id: 'screen:0:0', name: 'Entire screen', kind: 'screen', thumbnail: thumb('Screen', 0) },
          ],
        }
      : {}),
    chatHistory: async () => (firstMode ? [] : chatMode ? chatRows : []),
    chatOpened: firstMode ? firstGreeting : async () => [],
    // The Proxy's generic answer is not a LanState; the data store seeds from
    // this on start, so answer the real shape (open with `&lan=1`).
    getLanState: async () =>
      params.has('lan') ? { kind: 'open', port: 25565, motd: 'My World', lastSeenAt: Date.now() } : { kind: 'closed' },
    chatHistoryOlder: async () => [],
    chatPreviews: async () => ({}),
    gameDashboardSetWatching: noop,
    gameDashboardGet: async () => null,
    mcDashboardSetWatching: noop,
    mcDashboardSetPaused: noop,
    mcDashboardSetMode: noop,
    gameDashboardSetPaused: noop,
    gameDashboardSetMode: noop,
    stop: noop,
    // The launch panels (?dashshot=mclaunch|dstlaunch|stardewlaunch): the
    // game found but not set up; add `&ready=1` for the set-up state, so
    // both the "Set up" and the "Launch" faces of a panel can be checked.
    // detectMcInstalls answers `{ installs }`, the wizard's shape: a stub
    // returning a bare array hid the 260909 "not detected" bug.
    detectMcInstalls: async () => ({
      installs: noMc ? [] : [
        {
          id: 'v1', kind: 'vanilla', label: 'Vanilla Launcher', path: '/Users/you/Library/Application Support/minecraft', mc_version: '26.1',
          loader: ready ? 'fabric' : null, loader_version: ready ? '0.19.5' : null, fabric_mc_versions: ready ? ['26.1'] : [],
          csl_installed: ready, csl_version: ready ? '14.28' : null, sei_enabled: ready, compatibility: 'full',
        },
      ],
    }),
    dstInstallState: async () => ({
      kind: 'found', installPath: '/Applications/dontstarve_steam.app', modsDir: '/Applications/dontstarve_steam.app/Contents/mods',
      modInstalled: ready, modVersion: ready ? '0.2.0' : null, enabled: ready, gameRunning: false, needsRestart: false,
    }),
    dstInstall: noop,
    dstLaunch: noop,
    dstOpenAppManagement: noop,
    // A real-length reason (the v0.6.5 smoke test's ran three lines).
    dstSurvivorGet: async () => ({
      prefab: 'winona',
      source: 'auto',
      reason: "she's the only one who gets that being bad at games is actually fine, just make the tools work smarter, not harder, and let your teammate carry the rest.",
    }),
    dstSurvivorSet: async () => ({ prefab: 'wickerbottom', source: 'user', reason: '' }),
    onDstInstallProgress: () => () => undefined,
    stardewInstallState: async () => ({
      gamePath: '/Users/you/Library/Application Support/Steam/steamapps/common/Stardew Valley/Contents/MacOS',
      candidates: ['/Users/you/Library/Application Support/Steam/steamapps/common/Stardew Valley/Contents/MacOS', '/Applications/Stardew Valley.app/Contents/MacOS'],
      smapiInstalled: ready, smapiVersion: ready ? '4.5.2' : null, modInstalled: ready, modVersion: ready ? '0.1.0' : null,
      modConfig: ready ? { port: 27431, hasToken: true } : null, store: 'steam', platform: 'darwin', ready,
    }),
    stardewInstall: noop,
    stardewLaunch: async () => ({ launched: true, via: 'launcher' }),
    onStardewInstallProgress: () => () => undefined,
    // 260929: Start Minecraft. `&nolauncher=1` answers the fallback line.
    startMinecraft: async () =>
      params.has('nolauncher')
        ? { ok: false, reason: 'no_launcher', profileName: 'Sei 26.1' }
        : { ok: true, profileName: 'Sei 26.1', mcVersion: '26.1', launcher: 'mac', alreadyOpen: false },
    // `&launcherquit=1`: the launcher is gone by the first check, so the
    // hint under Start Minecraft changes after 20 seconds.
    minecraftRunning: async () => !params.has('launcherquit'),
    platform: params.get('platform') ?? 'darwin',
    worldCheckNow: async () => null,
    lanCheckNow: async () => ({ kind: 'closed' }),
    getConfig: async () => ({}),
    // `&plan=quest|party` (261023): a subscriber's plan cards; `&under=1`
    // answers an account that still has allowance left (no wall).
    creditsGet: async () => ({
      plan: params.get('plan') === 'quest' || params.get('plan') === 'party' ? params.get('plan') : 'free',
      usage_pct: params.has('under') ? 40 : 100,
      over_limit: !params.has('under'),
      resets_at: new Date(now + 3 * 86_400_000).toISOString(),
      extra_credits_used: 0,
      extra_credits_total: 0,
      renews_at: null,
      ends_at: null,
      subscription_status_raw: null,
      ai_backend_kind: 'cloud-proxy',
      feedback_reward_available: false,
    }),
    saveConfig: noop,
    openExternal: noop,
    // `&pack=missing` (260929): the pack card's download offer, the tallest
    // state a launch panel has.
    gamePackState: async () => (params.get('pack') === 'missing' ? { kind: 'missing' } : { kind: 'ready', root: '/r' }),
    gamePackEnsure: async () => ({ kind: 'ready', root: '/r' }),
    onGamePackProgress: () => () => undefined,
    wizardPromptShown: async () => ({ shown: true }),
    getWizardState: async () => ({ version: 1, hasRunOnce: false, enabledInstallIds: [], lastRunAt: null, lastSkinServerPort: null }),
    ...(permsMode
      ? {
          platform: params.get('part') === 'mic-win' ? 'win32' : 'darwin',
          permissionsStatus: async () => 'denied',
          permissionsProbeScreen: async () => false,
          permissionsTakeResume: async () => null,
          track: () => undefined,
        }
      : {}),
    ...(homeMode
      ? {
          // &art= (261023): every wall slot has a last line, the call row
          // the bug report showed, so the hover reveal has text to measure.
          ...(params.has('art')
            ? {
                chatPreviews: async () =>
                  Object.fromEntries(
                    ['sui', 'marv', 'lyra'].map((n) => [
                      `dashshot-home-${n}`,
                      { role: 'system', text: `You and ${n[0].toUpperCase()}${n.slice(1)} called for a few seconds.`, ts: Date.now() - 3_600_000 },
                    ]),
                  ),
              }
            : {}),
          homeNextSteps: async (ids: string[]) => {
            const kind = params.get('step') ?? 'plan';
            const id = ids[0];
            if (!id || kind === 'none') return {};
            const at = Date.now() - 20 * 3_600_000;
            // &text= (261014): a given plan text, for rendering real
            // generated plans (scripts/next-step-examples.ts); &surface=call
            // makes it a call plan, anything else a Minecraft plan.
            // &game= (261020) picks the plan's game: stardew, dontstarve,
            // or unknown (a game plan with no game, which offers the picker).
            const given = params.get('text');
            const surface = params.get('surface') === 'call' ? 'call' : 'game';
            const gameParam = params.get('game');
            const game = surface !== 'game' ? null : gameParam === 'unknown' ? null : gameParam === 'stardew' || gameParam === 'dontstarve' ? gameParam : 'minecraft';
            const card = given
              ? { source: 'plan', text: given, surface, game }
              : kind === 'goal'
                ? { source: 'goal', text: 'Get iron tools together', surface: 'game', game: 'minecraft' }
                : kind === 'call'
                  ? { source: 'plan', text: 'Ask how the job interview went', surface: 'call', game: null }
                  : kind === 'untagged'
                    ? { source: 'plan', text: 'Finish the cabin roof', surface: null, game: null }
                    : kind === 'long'
                      ? {
                          source: 'plan',
                          text: 'Finish the lake house roof with the spruce planks we saved, then build the dock out past the reeds so we can fish from it at night',
                          surface: 'game',
                          game: 'minecraft',
                        }
                      : { source: 'plan', text: 'Finish the lake house roof with the spruce planks we saved', surface: 'game', game: 'minecraft' };
            return { [id]: { characterId: id, at, ...card } };
          },
          track: (event: string, props: unknown) => {
            const dev = window as unknown as { __seiDevTrack?: Array<{ event: string; props: unknown; at: number }> };
            (dev.__seiDevTrack ??= []).push({ event, props, at: Date.now() });
          },
        }
      : {}),
    ...(voiceKeyMode
      ? {
          getConfig: async () => ({
            ai_backend_kind: voiceKeyBackend,
            tts_engine: voiceKeyFish ? 'local' : 'elevenlabs',
            ...(voiceKeyFish ? { local_tts_model: 'fish' } : {}),
            ...(voiceKeyChatgpt ? { provider: 'chatgpt' } : {}),
          }),
          voiceFishKeyStatus: async () => ({ present: voiceKeyFishSaved }),
          chatgptStatus: async () => voiceKeyChatgptStatus,
          onChatgptStatus: () => () => {},
          creditsGet: async () => ({
            plan: 'free',
            usage_pct: 10,
            over_limit: false,
            resets_at: new Date(now + 3 * 86_400_000).toISOString(),
            extra_credits_used: 0,
            extra_credits_total: 0,
            renews_at: null,
            ends_at: null,
            subscription_status_raw: null,
            ai_backend_kind: voiceKeyBackend,
            feedback_reward_available: false,
          }),
          hasApiKey: async () => voiceKeyBackend === 'local',
          voiceElevenKeyStatus: async () => ({ present: voiceKeySaved }),
          voicePreviewAvailable: async () => true,
          voiceListVoices: async () => [
            { id: 'f1', label: 'Sarah', gender: 'female', age: 'young', tags: [], vibe: 'bright and warm' },
            { id: 'f2', label: 'Lily', gender: 'female', age: 'adult', tags: [], vibe: 'soft, British' },
            { id: 'm1', label: 'Liam', gender: 'male', age: 'young', tags: [], vibe: 'easygoing, American' },
          ],
          // 261119: the Voice Library paste card. &lib=rejected answers a
          // lookup with a rejection; anything else finds a voice.
          voiceLibraryLookup: async () =>
            params.get('lib') === 'rejected'
              ? { ok: false, reason: 'custom_rate' }
              : {
                  ok: true,
                  voice: {
                    voiceId: 'LibVoice0000000000aa',
                    name: 'Captain Wren',
                    gender: 'female',
                    age: 'middle_aged',
                    accent: 'british',
                    description: 'A weathered sea captain with a warm, steady voice.',
                    hasPreview: true,
                  },
                },
          voiceLibraryAdd: async () => ({
            ok: true,
            already: false,
            voice: {
              voiceId: 'LibVoice0000000000aa',
              name: 'Captain Wren',
              gender: 'female',
              age: 'middle_aged',
              accent: 'british',
              description: null,
              hasPreview: true,
            },
          }),
          voiceLibraryStatus: async () =>
            params.get('lib') === 'removed'
              ? { status: 'removed', name: 'Captain Wren', gender: 'female' }
              : { status: 'active', name: 'Captain Wren', gender: 'female' },
          voiceLibraryPreview: async () => new ArrayBuffer(0),
          voiceListOwnVoices: async () =>
            voiceKeySaved
              ? {
                  status: 'ok',
                  voices: [
                    { id: 'own1', name: 'My voice', category: 'cloned', hasPreview: true },
                    { id: 'own2', name: 'Narrator', category: 'generated', description: 'calm storyteller', hasPreview: true },
                  ],
                }
              : { status: 'unavailable', voices: [] },
        }
      : {}),
    ...(playtimeMode
      ? {
          getConfig: async () => ({ ...ptConfig }),
          saveConfig: async (next: Record<string, unknown>) => {
            Object.assign(ptConfig, next);
          },
          proxyConfigure: async (kind: string) => {
            ptConfig.ai_backend_kind = kind;
            return { ok: true };
          },
          chatgptStatus: async () => ptGptStatus,
          onChatgptStatus: () => () => {},
          creditsGet: async () => ({
            plan: params.get('plan') === 'quest' || params.get('plan') === 'party' ? params.get('plan') : 'free',
            usage_pct: 35,
            over_limit: false,
            resets_at: new Date(now + 3 * 86_400_000).toISOString(),
            extra_credits_used: 0,
            extra_credits_total: 0,
            renews_at: null,
            ends_at: null,
            subscription_status_raw: null,
            ai_backend_kind: ptConfig.ai_backend_kind,
            feedback_reward_available: false,
          }),
          hasApiKey: async () => !params.has('nokey'),
          saveApiKey: async () => undefined,
          voiceElevenKeyStatus: async () => ({ present: params.get('key') === '1' }),
          voiceFishKeyStatus: async () => ({ present: params.get('fishkey') === '1' }),
          voiceFishKeySet: async () => undefined,
          speechPackStatus: async () => ({
            packs: {
              'tts-en': { state: 'ready', bytes: 64_000_000 },
              'tts-zh': { state: 'absent', bytes: 71_000_000 },
              'tts-kokoro': { state: params.get('engine') === 'kokoro' ? 'ready' : 'absent', bytes: 330_000_000 },
              'stt-sensevoice': { state: 'absent', bytes: 240_000_000 },
            },
          }),
          llmListModels: async (provider: string) =>
            provider === 'chatgpt'
              ? { models: ptGptStatus.models.map((m) => ({ id: m.id, label: m.label, vision: 'yes' })) }
              : {
                  models: [
                    { id: 'claude-haiku-5-5', vision: 'yes' },
                    { id: 'claude-sonnet-5', vision: 'yes' },
                    { id: 'claude-opus-5-5', vision: 'yes' },
                  ],
                },
          onSpendAlert: (cb: (e: { limitUsd: number; spendMonthUsd: number }) => void) => {
            if (params.has('banner')) setTimeout(() => cb({ limitUsd: 20, spendMonthUsd: 21.4 }), 50);
            return () => undefined;
          },
          usageSummary: async () => ({
            days: ptDays,
            chatgptRepliesWeek: ptDays.reduce((a, d) => a + d.chatgptReplies, 0),
            spendWeekUsd: ptDays.reduce((a, d) => a + d.spendUsd, 0),
            spendMonthUsd: 13.8,
            unpricedTokensWeek: 0,
            unpricedTokensMonth: 0,
            tokensWeek: 1_240_000,
            tokensMonth: 4_100_000,
          }),
          track: (event: string, props: unknown) => {
            const dev = window as unknown as { __seiDevTrack?: Array<{ event: string; props: unknown }> };
            (dev.__seiDevTrack ??= []).push({ event, props });
          },
        }
      : {}),
    // The onboarding AuthPanel reuses the same ChatGPT stubs (?dashshot=onboard).
    ...(authMode || onboardMode
      ? {
          regionStatus: async () => ({ blocked: false }),
          signInChatgpt: async () => {
            await new Promise((r) => setTimeout(r, 400));
            if (params.get('gpt') === 'fail') {
              return { ok: false, reason: 'linked_elsewhere', message: 'linked elsewhere' };
            }
            return {
              ok: true,
              kind: 'email_code',
              emailHint: 's***@example.com',
              reason: params.get('reason') ?? 'existing_account',
            };
          },
          chatgptLoginVerifyCode: async (code: string) =>
            code === '000000'
              ? { ok: false, reason: 'invalid_code', message: 'wrong' }
              : { ok: true, kind: 'signed_in', created: false, planEnabled: true },
          chatgptLoginResendCode: async () => ({ ok: true }),
        }
      : {}),
    // ?dashshot=creditwall&checkout=fail (261122): the checkout session
    // cannot be created, so the plan page shows its "Couldn't open checkout"
    // state instead of "finish in your browser". Records the call either way.
    ...(creditWallMode
      ? {
          creditsOpenCheckout: async (kind: string, source?: string) => {
            const dev = window as unknown as { __seiDevCheckout?: Array<{ kind: string; source?: string }> };
            (dev.__seiDevCheckout ??= []).push({ kind, source });
            return params.get('checkout') === 'fail' ? { ok: false, code: 'PROXY_NETWORK' } : { ok: true };
          },
        }
      : {}),
    // ?dashshot=onboard and ?dashshot=creditwall (the usage-limit popup's
    // credit_wall_action clicks, 261103) record track calls. So does
    // ?dashshot=roblox (the Suggest-a-game hint events, 261109).
    ...(onboardMode || creditWallMode || robloxMode
      ? {
          track: (event: string, props: unknown) => {
            const dev = window as unknown as { __seiDevTrack?: Array<{ event: string; props: unknown; at: number }> };
            (dev.__seiDevTrack ??= []).push({ event, props, at: Date.now() });
          },
        }
      : {}),
  };
  (window as unknown as { sei: Record<string, unknown> }).sei = authMode || chatMode || creditWallMode || robloxMode || permsMode || onboardMode || homeMode || voiceKeyMode || artMode || playtimeMode
    ? new Proxy(base, {
        get(target, key) {
          if (key in target) return target[key as string];
          if (typeof key === 'string' && key.startsWith('on')) return () => () => undefined;
          return noop;
        },
      })
    : base;
}

// ?facepack=1 (261028): the facepack dev preview in a plain browser tab. It
// reads packs over HTTP (urlPackSource), so the bridge only has to answer
// the view's optional subscriptions: everything is an async undefined, every
// on* an unsubscribe. ?seilink=1 (261104) gets the same, so RoomAvatar runs
// in a plain tab; with &rig=<url of a rig dir> it also answers avatarGet and
// avatarModelFiles from that dir, so the imported-avatar path can be shot.
// ?seilinkhost=1 (261105) gets it too, and with &facepacks=<url of a packs
// dir>&facepackid=<pack id>[&facepackat=<ms>] her face set "arrives" that
// long after the room first draws (data-room-ready; an avatar-manifest push,
// like the anima client's), so the portrait-to-face-set crossfade can be shot.
// ?seilinkintro=1 (261105, the first-link intro) and ?seilinkflow=1 (261106,
// the first-room flow) get the plain stub.
const harnessParams = w ? new URLSearchParams(w.location.search) : null;
if (
  import.meta.env.DEV &&
  w &&
  w.sei == null &&
  harnessParams &&
  (harnessParams.has('facepack') || harnessParams.has('seilink') || harnessParams.has('seilinkhost') || harnessParams.has('seilinkintro') || harnessParams.has('seilinkflow'))
) {
  const noop = async (): Promise<undefined> => undefined;
  const rigBase = harnessParams.get('rig')?.replace(/\/?$/, '/') ?? null;
  const rigFiles = async (): Promise<Array<{ path: string; bytes: Uint8Array }>> => {
    if (!rigBase) return [];
    const get = async (rel: string): Promise<{ path: string; bytes: Uint8Array }> => ({ path: rel, bytes: new Uint8Array(await (await fetch(rigBase + rel)).arrayBuffer()) });
    const spec = (await (await fetch(`${rigBase}rig.json`)).json()) as { layers: Array<{ src?: string; states?: { open: string; closed: string } }> };
    const refs = spec.layers.flatMap((l) => [l.src, l.states?.open, l.states?.closed]).filter((r): r is string => !!r);
    return Promise.all(['rig.json', ...refs].map(get));
  };
  // &live2d=<url of a model dir>&live2dentry=<x.model3.json> (261122): a Live2D model the same
  // way, as an older store hands it over (no resolved `params`, so Live2DView resolves them from
  // the files, the fallback path).
  const l2dBase = harnessParams.get('live2d')?.replace(/\/?$/, '/') ?? null;
  const l2dEntry = harnessParams.get('live2dentry') ?? 'model.model3.json';
  const l2dFiles = async (): Promise<Array<{ path: string; bytes: Uint8Array }>> => {
    if (!l2dBase) return [];
    const get = async (rel: string): Promise<{ path: string; bytes: Uint8Array }> => ({ path: rel, bytes: new Uint8Array(await (await fetch(l2dBase + rel)).arrayBuffer()) });
    const refs = ((await (await fetch(l2dBase + l2dEntry)).json()) as { FileReferences?: Record<string, unknown> }).FileReferences ?? {};
    const list = [refs.Moc, refs.Physics, refs.Pose, refs.DisplayInfo, ...((refs.Textures as string[] | undefined) ?? []), ...((refs.Expressions as Array<{ File: string }> | undefined) ?? []).map((e) => e.File)];
    return Promise.all([l2dEntry, ...list.filter((r): r is string => typeof r === 'string' && !!r)].map(get));
  };
  const answers: Record<string, unknown> = rigBase
    ? {
        avatarGet: async () => ({ version: 2, kind: 'rig', name: 'dev rig', entry: 'rig.json', importedAt: '', bytes: 0, expressions: [], emotions: {} }),
        avatarModelFiles: rigFiles,
      }
    : l2dBase
      ? {
          avatarGet: async () => ({ version: 2, name: 'dev live2d', entry: l2dEntry, importedAt: '', bytes: 0, expressions: [], emotions: {} }),
          avatarModelFiles: l2dFiles,
        }
      : {};
  const packsBase = harnessParams.get('facepacks')?.replace(/\/?$/, '/') ?? null;
  const packId = harnessParams.get('facepackid');
  if (packsBase && packId) {
    const delay = Number(harnessParams.get('facepackat') ?? 0) || 0;
    let arrived = false;
    const listeners = new Set<(u: { characterId: string; manifest: null }) => void>();
    const poll = setInterval(() => {
      if (document.body?.dataset.roomReady !== '1') return;
      clearInterval(poll);
      setTimeout(() => {
        arrived = true;
        for (const cb of listeners) cb({ characterId: 'dev-preview', manifest: null });
      }, delay);
    }, 50);
    const url = (id: string, rel: string): string => `${packsBase}${encodeURIComponent(id)}/${rel.split('/').map(encodeURIComponent).join('/')}`;
    answers.facepackForCharacter = async () => (arrived ? packId : null);
    answers.facepackManifest = async (id: string) => {
      const r = await fetch(url(id, 'facepack.json'));
      return r.ok ? r.json() : null;
    };
    answers.facepackFile = async (id: string, rel: string) => {
      const r = await fetch(url(id, rel));
      return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
    };
    answers.onAvatarManifest = (cb: (u: { characterId: string; manifest: null }) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    };
  }
  // &cursorfeed=1 (261119): her gaze feed from the page's own pointer, the way the
  // desktop host makes it (hostEntry pollHover + dock.ts gazeSample): polled every
  // 150 ms, [-1, 1] around her face (y up), sent on a change or every 0.7 s.
  if (harnessParams.has('cursorfeed')) {
    const subs = new Set<(pt: { x: number; y: number }) => void>();
    let ptr: { x: number; y: number } | null = null;
    let last: { x: number; y: number } | null = null;
    let sentAt = 0;
    window.addEventListener('pointermove', (e) => (ptr = { x: e.clientX, y: e.clientY }), { passive: true });
    setInterval(() => {
      const her = document.querySelector('[data-seilink-hit]')?.getBoundingClientRect();
      if (!ptr || !her || her.width <= 0) return;
      const c = (v: number): number => Math.round(Math.max(-1, Math.min(1, v)) * 1000) / 1000;
      const g = { x: c((ptr.x - (her.x + her.width / 2)) / (window.innerWidth / 2)), y: c((her.y + her.height * 0.22 - ptr.y) / (window.innerHeight / 2)) };
      const now = Date.now();
      if (last && Math.abs(last.x - g.x) <= 0.004 && Math.abs(last.y - g.y) <= 0.004 && now - sentAt < 700) return;
      last = g;
      sentAt = now;
      subs.forEach((cb) => cb(g));
    }, 150);
    answers.onAvatarOverlayCursor = (cb: (pt: { x: number; y: number }) => void) => {
      subs.add(cb);
      return () => subs.delete(cb);
    };
  }
  // &cutout=<png url> (261118): her cloud cut-out (anima no_pack + cutout), from the
  // start, or &cutoutat=<ms> after the room is ready (a manifest push, like a bake landing).
  const cutoutUrl = harnessParams.get('cutout');
  if (cutoutUrl) {
    const at = harnessParams.get('cutoutat');
    let ready = at === null;
    const subs = new Set<(u: { characterId: string; manifest: null }) => void>();
    if (!ready) {
      const poll = setInterval(() => {
        if (document.body?.dataset.roomReady !== '1') return;
        clearInterval(poll);
        setTimeout(() => {
          ready = true;
          for (const cb of subs) cb({ characterId: 'dev-preview', manifest: null });
        }, Number(at) || 0);
      }, 50);
    }
    let bytes: Promise<Uint8Array | null> | null = null;
    answers.seilinkAnimaCutout = async () => {
      if (!ready) return null;
      bytes ??= fetch(cutoutUrl).then(async (r) => (r.ok ? new Uint8Array(await r.arrayBuffer()) : null));
      const png = await bytes;
      return png ? { sha256: 'c'.repeat(48) + String(png.byteLength).padStart(16, '0'), png } : null;
    };
    const prevSub = answers.onAvatarManifest as ((cb: (u: { characterId: string; manifest: null }) => void) => () => void) | undefined;
    answers.onAvatarManifest = (cb: (u: { characterId: string; manifest: null }) => void) => {
      subs.add(cb);
      const off = prevSub?.(cb);
      return () => {
        subs.delete(cb);
        off?.();
      };
    };
  }
  // &together=<name> (261105, T336): the shared editor (RoomTogether). An empty
  // chat; window.__seiTogether lets a shot script push her chat lines, emit her
  // edit events and script the talk-box reply (`reply(text)` -> her line).
  if (harnessParams.has('together')) {
    const chatCbs = new Set<(p: unknown) => void>();
    const editorCbs = new Set<(e: unknown) => void>();
    const dev = {
      synced: [] as unknown[],
      tracked: [] as Array<{ event: string; props: unknown }>,
      replyMs: 1400,
      reply: (text: string): string => `ok: ${text}`,
      push: (characterId: string, text: string): void => {
        const message = { id: `dev-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, role: 'companion', text, ts: Date.now() };
        chatCbs.forEach((cb) => cb({ characterId, message }));
      },
      emit: (ev: unknown): void => editorCbs.forEach((cb) => cb(ev)),
    };
    (window as unknown as { __seiTogether: typeof dev }).__seiTogether = dev;
    answers.chatHistory = async () => [];
    answers.chatOpened = undefined;
    answers.chatSend = async (req: { characterId: string; text: string }) => {
      await new Promise((r) => setTimeout(r, dev.replyMs));
      return { replies: [{ id: `dev-r-${Date.now()}`, role: 'companion', text: dev.reply(req.text), ts: Date.now() }] };
    };
    answers.onChatMessage = (cb: (p: unknown) => void) => {
      chatCbs.add(cb);
      return () => chatCbs.delete(cb);
    };
    answers.onSeilinkEditorEvent = (cb: (e: unknown) => void) => {
      editorCbs.add(cb);
      return () => editorCbs.delete(cb);
    };
    answers.seilinkEditorSync = (sync: unknown) => {
      dev.synced.push(sync);
    };
    answers.track = (event: string, props: unknown) => {
      dev.tracked.push({ event, props });
    };
    // &voicegate=consent (261110): the Call button meets a missing voice module
    // (the local fallback on, nothing in the cache), so it asks first.
    if (harnessParams.get('voicegate') === 'consent') answers.getConfig = async () => ({ stt_local_fallback: true });
  }
  // &looks=sui (261207): the WorldLink avatar menu with Sui's library data (her card row and her
  // default upload row). &lookpacks=<url of a packs dir>&chibipack=<pack id>: the chibi look's face set;
  // &classiccut=<png url>: the classic look's figure (as the cloud cut-out); &lookpick=chibi starts
  // on the chibi look; &lookthumb=0: main has no previews (the card picture / silhouette fallback).
  // A pick lands like main's: the library view, then (after &lookms, default 600) an avatar-manifest push.
  if (harnessParams.get('looks') === 'sui') {
    const charId = harnessParams.get('char') ?? 'dev-preview';
    const CHIBI = '11111111-1111-4111-8111-111111111111';
    const CLASSIC = '22222222-2222-4222-8222-222222222222';
    const lookBase = harnessParams.get('lookpacks')?.replace(/\/?$/, '/') ?? null;
    const chibiPack = harnessParams.get('chibipack');
    const classicCut = harnessParams.get('classiccut');
    const thumbsOn = harnessParams.get('lookthumb') !== '0';
    const landMs = Number(harnessParams.get('lookms') ?? 600) || 0;
    let pick: string | null = harnessParams.get('lookpick') === 'chibi' ? CHIBI : null;
    let shown: string = pick ?? CLASSIC;
    const row = (id: string, card: boolean) => ({
      id, kind: 'portrait', source: card ? 'card' : 'upload', name: card ? 'Chibi' : 'Sui', sha256: null,
      rev: (card ? 'a' : 'b').repeat(32), bytes: 1, mime: 'image/png', is_public: true, is_default: !card,
      sort_order: card ? 1 : 0, moderation: 'clean', shareable: true, url: null, created_at: '',
    });
    const view = () => ({
      state: 'ready',
      list: { character_id: charId, is_owner: false, character_public: true, default_id: CLASSIC, avatars: [row(CLASSIC, false), row(CHIBI, true)] },
      pick_id: pick,
      effective_id: pick ?? CLASSIC,
    });
    const libSubs = new Set<(u: unknown) => void>();
    const manSubs = new Set<(u: { characterId: string; manifest: null }) => void>();
    const packUrl = (id: string, rel: string): string => `${lookBase}${encodeURIComponent(id)}/${rel.split('/').map(encodeURIComponent).join('/')}`;
    const getBytes = async (url: string): Promise<Uint8Array | null> => {
      const r = await fetch(url);
      return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
    };
    answers.avatarLibraryList = async () => view();
    answers.onAvatarLibrary = (cb: (u: unknown) => void) => {
      libSubs.add(cb);
      return () => libSubs.delete(cb);
    };
    answers.avatarLibraryPick = async (_c: string, id: string | null) => {
      pick = id;
      setTimeout(() => {
        shown = pick ?? CLASSIC;
        manSubs.forEach((cb) => cb({ characterId: charId, manifest: null }));
      }, landMs);
      const v = view();
      libSubs.forEach((cb) => cb({ characterId: charId, view: v }));
      return { ok: true, view: v };
    };
    answers.onAvatarManifest = (cb: (u: { characterId: string; manifest: null }) => void) => {
      manSubs.add(cb);
      return () => manSubs.delete(cb);
    };
    answers.facepackForCharacter = async () => (shown === CHIBI && lookBase && chibiPack ? chibiPack : null);
    answers.facepackManifest = async (id: string) => (lookBase ? fetch(packUrl(id, 'facepack.json')).then((r) => (r.ok ? r.json() : null)) : null);
    answers.facepackFile = async (id: string, rel: string) => (lookBase ? getBytes(packUrl(id, rel)) : null);
    let cut: Promise<Uint8Array | null> | null = null;
    answers.seilinkAnimaCutout = async () => {
      if (shown !== CLASSIC || !classicCut) return null;
      cut ??= getBytes(classicCut);
      const png = await cut;
      return png ? { sha256: 'd'.repeat(48) + String(png.byteLength).padStart(16, '0'), png } : null;
    };
    answers.seilinkLookThumb = async (_c: string, id: string | null) => {
      if (!thumbsOn) return null;
      if (id === CHIBI && shown === CHIBI && lookBase && chibiPack) {
        const m = (await fetch(packUrl(chibiPack, 'facepack.json')).then((r) => r.json())) as { expressions: Record<string, { poses: Record<string, { base: string }> }> };
        const bytes = await getBytes(packUrl(chibiPack, m.expressions.neutral.poses.c.base));
        return bytes ? { bytes, mime: 'image/webp', source: 'face' } : null;
      }
      if (id === CLASSIC && classicCut) {
        cut ??= getBytes(classicCut);
        const bytes = await cut;
        // Her current look: main's cloud cut-out; otherwise main's downloaded picture (keyed in the renderer).
        return bytes ? { bytes, mime: 'image/png', source: shown === CLASSIC ? 'cutout' : 'portrait' } : null;
      }
      return null;
    };
  }
  (window as unknown as { sei: unknown }).sei = new Proxy(
    {},
    {
      get(_t, key) {
        if (typeof key === 'string' && key in answers) return answers[key];
        if (typeof key === 'string' && key.startsWith('on')) return () => () => undefined;
        return noop;
      },
    },
  );
}

export {};

// &ipclatency=<ms> (261116): every async bridge answer arrives that much
// later, like the real IPC round trip, so a harness can show what a screen
// paints before its reads land (the profile tab switch was checked this way).
if (import.meta.env.DEV && w && harnessParams?.has('dashshot') && Number(harnessParams.get('ipclatency')) > 0) {
  const lag = Number(harnessParams.get('ipclatency'));
  const inner = (w as { sei?: unknown }).sei as Record<string, unknown> | undefined;
  if (inner) {
    (w as { sei?: unknown }).sei = new Proxy(inner, {
      get(target, key) {
        const value = target[key as string];
        if (typeof value !== 'function' || (typeof key === 'string' && key.startsWith('on'))) return value;
        return (...args: unknown[]) => {
          const out = (value as (...a: unknown[]) => unknown)(...args);
          if (!out || typeof (out as Promise<unknown>).then !== 'function') return out;
          return new Promise((resolve, reject) => setTimeout(() => (out as Promise<unknown>).then(resolve, reject), lag));
        };
      },
    });
  }
}
