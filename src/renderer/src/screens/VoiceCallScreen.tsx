/**
 * VoiceCallScreen — the live Discord-style call view (260705, real audio;
 * multi-companion 260706).
 *
 * 260721: the standard ChatTopBar stays on top (back chevron, avatar, name,
 * tag, controller + phone buttons — identical to the chat header); only the
 * CONTENT area is the call surface. A cluster of avatars: every companion on
 * the call (lit while speaking, dimmed while idle from the per-companion
 * speaking state) plus the user's own avatar beside them, and a "＋" tile to
 * add another companion. A title (the companion's name solo, "Group call"
 * with 2+), a status subtitle (connecting / duration / error), optional
 * caption lines, and the shared CallControls (mute / deafen / hang up — the
 * same pills GameSurface's in-game call cluster uses). Reached via
 * view.kind === 'voice-call'.
 *
 * The call session itself lives in useVoiceStore (mic → local Whisper →
 * chat pipeline → TTS queue); this screen renders it and ensures a call is
 * started for the viewed character (idempotent — returning from the mini bar
 * re-enters without restarting the pipeline). Mute stays in useUiStore,
 * shared with the mini bar.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useT } from '../lib/i18n';
import { useUiStore } from '../lib/stores/useUiStore';
import { resolvedScheme } from '../lib/theme';
import { useDataStore } from '../lib/stores/useDataStore';
import { useVoiceStore } from '../lib/stores/useVoiceStore';
import { useBackseatStore } from '../lib/stores/useBackseatStore';
import { ShareWaiting } from '../components/backseat/ShareWaiting';
import { useAuthStore } from '../lib/stores/useAuthStore';
import { useLibraryStateStore } from '../lib/stores/useLibraryStateStore';
import { isHomeCharacter } from '../lib/homeLibrary';
import { pickPalette } from '../lib/portraitPalettes';
import { portraitSrc } from '../lib/portraitSrc';
import { PixelPortrait } from '../components/PixelPortrait';
import { Button } from '../components/Button';
import { sei } from '../lib/ipcClient';
import type { UserProfile } from '@shared/ipc';
import {
  isVoiceModelReady,
  prefetchInProgress,
  prefetchPct,
  prefetchVoiceModel,
} from '../lib/voice/modelPrefetch';
import { sttPolicy } from '../lib/voice/sttPolicy';
import { UserIcon, PlusIcon } from '../components/icons';
import { ChatTopBar } from '../components/ChatTopBar';
import { CallControls } from '../components/call/CallControls';
import { CallSceneHost } from '../components/call/CallSceneHost';
import { CallBackdrop } from '../components/call/CallBackdrop';
import { hasCallScene, resolveCallScene } from '../lib/callScenes';
import type { UserConfig } from '@shared/characterSchema';
import styles from './VoiceCallScreen.module.css';

/**
 * Remember how this character's calls should open. Re-reads config first: a
 * snapshot taken at mount would write back stale values for everything else in
 * it (main only takes renderer-owned keys, but the map itself must be fresh so
 * a toggle on another character in the same session is not lost).
 */
async function persistBackdropPref(characterId: string, on: boolean): Promise<void> {
  try {
    const cfg = await sei.getConfig();
    const next: UserConfig = {
      ...cfg,
      call_backdrop: { ...(cfg.call_backdrop ?? {}), [characterId]: on },
    };
    await sei.saveConfig(next);
  } catch (err) {
    // A preference that fails to stick is not worth interrupting a call over.
    // eslint-disable-next-line no-console
    console.error('[VoiceCallScreen] saveConfig (call_backdrop) failed', err);
  }
}

/** How long the backdrop controls stay up once a call goes live (260929). */
const CALL_INTRO_CHROME_MS = 5_000;

/** How close to the bottom edge the pointer must be to reveal the controls. */
const CHROME_PROXIMITY_PX = 132;

/** mm:ss (h:mm:ss past the hour) for the live-call duration readout. */
function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Voice-module install gate (260705): 'ready' lets the dial effect run;
 * 'consent' asks first (the user skipped the onboarding opt-in). */
type InstallGate = 'checking' | 'consent' | 'installing' | 'failed' | 'ready';

export interface VoiceCallScreenProps {
  characterId: string;
}

export function VoiceCallScreen({ characterId }: VoiceCallScreenProps): React.ReactElement {
  const t = useT();
  const navigate = useUiStore((s) => s.navigate);
  const characters = useDataStore((s) => s.characters);
  const character = characters.find((c) => c.id === characterId);
  // Mute lives in the UI store so it is shared with GameSurface's in-game
  // call cluster (the user tile below dims while muted).
  const muted = useUiStore((s) => s.callMuted);
  const captionsSetting = useUiStore((s) => s.callCaptions);
  // 261121 (T507): while a line could not be voiced, its text is the only
  // way to know what was said, so captions show whatever the setting says.
  const voiceFailing = useVoiceStore((s) => s.voiceFailing);
  const captionsOn = captionsSetting || voiceFailing;

  const status = useVoiceStore((s) => s.status);
  const speakingId = useVoiceStore((s) => s.speakingId);
  const userSpeaking = useVoiceStore((s) => s.userSpeaking);
  const reconnecting = useVoiceStore((s) => s.reconnecting);
  const lastHeard = useVoiceStore((s) => s.lastHeard);
  const lastSpoken = useVoiceStore((s) => s.lastSpoken);
  // 260908: voice-pipeline notice (unavailable / substitute pack). A system
  // line, styled apart from the companion caption so it never reads as speech.
  const callNotice = useVoiceStore((s) => s.callNotice);
  const error = useVoiceStore((s) => s.error);
  const participants = useVoiceStore((s) => s.participants);
  const liveAt = useVoiceStore((s) => s.liveAt);
  const startCall = useVoiceStore((s) => s.startCall);
  const addParticipant = useVoiceStore((s) => s.addParticipant);
  // 260725: cloud STT failed on a model-less call — offer the local backup.
  const sttFallbackPrompt = useVoiceStore((s) => s.sttFallbackPrompt);
  const acceptSttFallback = useVoiceStore((s) => s.acceptSttFallback);
  const dismissSttFallback = useVoiceStore((s) => s.dismissSttFallback);

  // The user's own avatar (shown beside the companion pfps).
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  useEffect(() => {
    let cancelled = false;
    void sei
      .userGetProfile()
      .then((p) => !cancelled && setUserProfile(p))
      .catch(() => {
        /* generic glyph fallback */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Add-a-companion picker (task 3): companions in the user's party (the SAME
  // home-library rule the IconRail + Home grid use, so "who I can invite" matches
  // the roster exactly), minus whoever is already on the call.
  const authState = useAuthStore((s) => s.state);
  const currentUserId = authState.kind === 'signed_in' ? authState.user.id : null;
  const addedDefaultIds = useLibraryStateStore((s) => s.addedDefaultIds);
  const addedWorldIds = useLibraryStateStore((s) => s.addedWorldIds);
  const [pickerOpen, setPickerOpen] = useState(false);
  const addable = useMemo(
    () =>
      characters.filter(
        (c) =>
          !participants.includes(c.id) &&
          isHomeCharacter(c, currentUserId, addedDefaultIds, addedWorldIds),
      ),
    [characters, participants, currentUserId, addedDefaultIds, addedWorldIds],
  );

  // Live-call duration readout, ticking once a second while live.
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (liveAt === null) return;
    setNowTick(Date.now());
    const t = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [liveAt]);

  // Voice-module gate (260705). A call physically needs the ~40 MB Whisper
  // model; if the user skipped the onboarding opt-in, ask before downloading
  // (popup → yes/no → progress). An already-running background download skips
  // the question and just shows its progress.
  const [gate, setGate] = useState<InstallGate>('checking');
  const [installPct, setInstallPct] = useState(0);
  useEffect(() => {
    let alive = true;
    // A call already includes this character → the pipeline is already up.
    if (useVoiceStore.getState().participants.includes(characterId)) {
      setGate('ready');
      return;
    }
    // 260725: cloud users without the local-fallback opt-in run calls in the
    // 'none' local-model mode (Scribe only) — no Whisper model is needed, so
    // the install gate opens immediately and the call connects without the
    // ~40MB download. A failed config read falls back to the eager gate.
    void sei
      .getConfig()
      .catch(() => null)
      .then((cfg) => {
        if (!alive) return;
        // 260725: kind from the fresh config read (main truth), not the
        // display store — the store can be UNKNOWN (null) at call time.
        if (sttPolicy(cfg, cfg?.ai_backend_kind ?? 'cloud-proxy').localModel === 'none') {
          setGate('ready');
          return;
        }
        void isVoiceModelReady().then((ready) => {
          if (!alive) return;
          if (ready) setGate('ready');
          else if (prefetchInProgress()) {
            setGate('installing');
            setInstallPct(prefetchPct());
            prefetchVoiceModel((pct) => alive && setInstallPct(pct)).then(
              () => alive && setGate('ready'),
              () => alive && setGate('failed'),
            );
          } else setGate('consent');
        });
      });
    return () => {
      alive = false;
    };
  }, [characterId]);

  const handleInstall = (): void => {
    setGate('installing');
    setInstallPct(prefetchPct());
    prefetchVoiceModel((pct) => setInstallPct(pct)).then(
      () => setGate('ready'),
      () => setGate('failed'),
    );
  };

  // Entering this view IS the intent to be on a call (idempotent when the
  // pipeline is already up for this character, e.g. restore-from-minimize) —
  // once the voice module is in place. We dial this character AT MOST ONCE per
  // mount: if they later drop from the call (their own end_call, or the call
  // collapses), we must NOT auto re-dial them back in — that re-entered the
  // 'connecting' state and snapped the screen back to "Calling…", and made
  // hang-up impossible ("no way to stop, had to quit the app").
  const dialedRef = useRef<string | null>(null);
  useEffect(() => {
    if (gate !== 'ready') return;
    // Already a member (incl. restore-from-minimize) → nothing to dial.
    if (useVoiceStore.getState().participants.includes(characterId)) {
      dialedRef.current = characterId;
      return;
    }
    if (dialedRef.current === characterId) return; // already dialed once; don't re-dial after a drop
    dialedRef.current = characterId;
    // startCall() is smart: it dials a fresh call, or adds this character to a
    // call already open (multi-companion).
    void startCall(characterId);
  }, [gate, characterId, startCall]);

  // Screen share (260803). While it runs, this window shows the picture and the
  // people shrink to a strip under it, the same demotion the game surfaces do.
  const shareStream = useBackseatStore((s) => s.stream);
  const shareSourceName = useBackseatStore((s) => s.sourceName);
  // 261004: an auto-share watch waiting for its game's window holds the same
  // place the picture will take, with the waiting card in it.
  const shareWatch = useBackseatStore((s) => s.watch);
  const shareError = useBackseatStore((s) => s.error);
  const waitingShare =
    !shareStream && shareWatch && participants.includes(shareWatch.characterId) ? shareWatch : null;
  const sharing = shareStream !== null || waitingShare !== null;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    // srcObject rather than a src: the preview is a second sink on the same
    // live tracks capture is already reading, not a copy of anything.
    el.srcObject = shareStream;
    if (shareStream) void el.play().catch(() => {});
    return () => {
      el.srcObject = null;
    };
  }, [shareStream]);

  const theme: 'light' | 'dark' = resolvedScheme();

  const companionName = character?.name ?? t('Companion');
  const isGroup = participants.length > 1;

  // ── Backdrop mode (260730) ───────────────────────────────────────────────
  // Two views of the same call: the avatar tiles, or the character filling the
  // window — their custom scene if they have one, otherwise their art.
  //
  // The preference is keyed on the DIALED character (participants[0], or this
  // screen's character before the call exists) so inviting someone along does
  // not change which view you get, and an absent key means "never chosen":
  // characters with a scene open in it, everyone else opens on the tiles.
  const backdropPrefs = useUiStore((s) => s.callBackdropByCharacter);
  const setCallBackdropFor = useUiStore((s) => s.setCallBackdropFor);
  const prefKey = participants[0] ?? characterId;
  const dialed = characters.find((c) => c.id === prefKey);
  const backdropOn = backdropPrefs[prefKey] ?? hasCallScene(dialed);
  // Scenes stage ONE actor, so a group call always falls back to split art.
  const scene = isGroup ? null : resolveCallScene(dialed);
  const backdropCharacters = participants
    .map((id) => characters.find((c) => c.id === id))
    .filter((c): c is NonNullable<typeof c> => c !== undefined);
  // Nothing to show is not a mode: with no scene and no known character, stay
  // on the tiles rather than render an empty window. A live screen share also
  // suspends it (260803) rather than turning the preference off: the window has
  // room for one picture, the shared one is the one that was asked for, and
  // stopping the share should return the player to the mode they chose.
  const backdropShown =
    !sharing && backdropOn && (scene !== null || backdropCharacters.length > 0);

  const toggleBackdrop = (): void => {
    const next = !backdropOn;
    setCallBackdropFor(prefKey, next);
    void persistBackdropPref(prefKey, next);
  };

  // In backdrop mode the chrome gets out of the art's way and comes back when
  // the pointer nears the bottom edge — the same reveal GameSurface uses for
  // its in-game row. Always revealed while not live, so a call that is ringing
  // or has failed can always be hung up.
  const [nearBottom, setNearBottom] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  // 260929: the bar also stays up for the first few seconds of a live call,
  // so hang-up is seen once before it tucks away.
  // Reopening a call that has run for a while (restore from minimize) starts
  // hidden rather than flashing the bar.
  const [introShown, setIntroShown] = useState(() => liveAt === null || Date.now() - liveAt < CALL_INTRO_CHROME_MS);
  useEffect(() => {
    if (liveAt === null) return;
    const left = CALL_INTRO_CHROME_MS - (Date.now() - liveAt);
    if (left <= 0) {
      setIntroShown(false);
      return;
    }
    setIntroShown(true);
    const timer = window.setTimeout(() => setIntroShown(false), left);
    return () => window.clearTimeout(timer);
  }, [liveAt]);
  const chromeRevealed = !backdropShown || nearBottom || focusWithin || introShown || status !== 'live';
  const onStagePointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!backdropShown) return;
    const rect = e.currentTarget.getBoundingClientRect();
    setNearBottom(rect.bottom - e.clientY <= CHROME_PROXIMITY_PX);
  };
  // Header title: the companion's name on a solo call, "Group call" with 2+.
  const title = isGroup ? t('Group call') : companionName;
  // Avatar size shrinks as the roster grows so every companion + the user + the
  // "＋" tile stay on ONE row (the "＋ pushed to its own ugly second row" fix).
  const companionCount = participants.length;
  const avatarPx =
    companionCount <= 1 ? 176 : companionCount === 2 ? 140 : companionCount === 3 ? 118 : companionCount === 4 ? 104 : 92;
  const userName = userProfile?.preferredName?.trim() || t('You');
  const userAvatarSrc = portraitSrc(userProfile?.profilePicture);

  // Live: the call duration (00:00, ticking). Everything else keeps words.
  // 260725: while a failed turn is being retried (LLM/proxy hiccup) the
  // duration gives way to "Reconnecting…" so the quiet reads as a connection
  // blip instead of a frozen companion; the timer returns on success.
  const subtitle =
    status === 'error'
      ? error ?? t('Call failed')
      : status === 'connecting'
        ? // Outgoing state: always just "Calling…" (no "setting up 99%" — the
          // model-load percentage flashed on every call even from cache, task 3).
          t('Calling…')
        : reconnecting
          ? t('Reconnecting…')
          : liveAt !== null
            ? formatDuration(nowTick - liveAt)
            : '00:00';

  // The live dot in front of the status line. Shared by both layouts so the
  // tile view and the backdrop bar can never drift apart.
  const statusDot =
    status !== 'error' ? <span className={styles.subtitleDot} aria-hidden="true" /> : null;

  // Install gate overlay: consent question, live progress, or failure. The
  // call UI behind it stays in its idle pose until the gate opens.
  const installOverlay =
    gate === 'consent' || gate === 'installing' || gate === 'failed' ? (
      <div
        className={styles.installScrim}
        role="dialog"
        aria-modal="true"
        aria-label={t('Voice module setup')}
      >
        <div className={styles.installModal}>
          <h2 className={styles.installTitle}>
            {gate === 'failed' ? t('Download failed') : t('Set up voice calls')}
          </h2>
          {gate === 'consent' ? (
            <>
              <p className={styles.installBody}>
                {t(
                  'Calling {name} needs the voice module, a one-time ~40 MB download that lets Sei understand your voice. Install it now?',
                  { name: companionName },
                )}
              </p>
              <div className={styles.installActions}>
                <Button kind="ghost" onClick={() => navigate({ kind: 'chat', characterId })}>
                  {t('Not now')}
                </Button>
                <Button kind="primary" onClick={handleInstall}>
                  {t('Install')}
                </Button>
              </div>
            </>
          ) : gate === 'installing' ? (
            <>
              <p className={styles.installBody}>
                {t('Downloading the voice module… {pct}%', { pct: installPct })}
              </p>
              <div
                className={styles.installBar}
                role="progressbar"
                aria-valuenow={installPct}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div className={styles.installBarFill} style={{ width: `${installPct}%` }} />
              </div>
            </>
          ) : (
            <>
              <p className={styles.installBody}>
                {t("The voice module couldn't be downloaded. Check your connection and try again.")}
              </p>
              <div className={styles.installActions}>
                <Button kind="ghost" onClick={() => navigate({ kind: 'chat', characterId })}>
                  {t('Back')}
                </Button>
                <Button kind="primary" onClick={handleInstall}>
                  {t('Retry')}
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
    ) : null;

  // Add-companion picker: pick from companions not already on the call. Choosing
  // one adds them to the live call (they greet the room and join the turn-taking).
  const pickerOverlay = pickerOpen ? (
    <div
      className={styles.pickerScrim}
      role="dialog"
      aria-modal="true"
      aria-label={t('Add a companion to the call')}
      onClick={() => setPickerOpen(false)}
    >
      <div className={styles.pickerModal} onClick={(e) => e.stopPropagation()}>
        <h2 className={styles.pickerTitle}>{t('Add to call')}</h2>
        {addable.length === 0 ? (
          <p className={styles.pickerEmpty}>{t('Everyone is already on the call.')}</p>
        ) : (
          <div className={styles.pickerList}>
            {addable.map((c) => {
              const src = portraitSrc(c.portrait_image);
              const pal = pickPalette(c.id + c.name, theme);
              return (
                <button
                  key={c.id}
                  type="button"
                  className={styles.pickerRow}
                  onClick={() => {
                    addParticipant(c.id);
                    setPickerOpen(false);
                  }}
                >
                  <span className={styles.pickerRowAvatar}>
                    {src ? (
                      // 50% 18%: the face sits high in the tall portrait (261130).
                      <img
                        src={src}
                        alt=""
                        style={{ width: '100%', height: '100%', objectFit: 'cover', objectPosition: '50% 18%' }}
                      />
                    ) : (
                      <PixelPortrait
                        seed={c.id + c.name}
                        palette={pal}
                        size={34}
                        portraitImage={c.portrait_image}
                        style={{ width: '100%', height: '100%' }}
                      />
                    )}
                  </span>
                  <span className={styles.pickerRowName}>{c.name}</span>
                </button>
              );
            })}
          </div>
        )}
        <div className={styles.installActions}>
          <Button kind="ghost" onClick={() => setPickerOpen(false)}>
            {t('Done')}
          </Button>
        </div>
      </div>
    </div>
  ) : null;

  return (
    <div className={styles.root}>
      {/* ── Top bar: the standard chat header stays during calls (260721);
          back / phone return to the chat, the controller opens the games
          picker mid-call. ── */}
      <ChatTopBar characterId={characterId} />

      {/* Three stage layouts, and a share outranks a backdrop: the picture is
          the thing the player asked to be looked at, and a scene behind it
          would have nowhere left to be seen. `backdropShown` already accounts
          for that, so the two branches below are genuinely exclusive. */}
      <div
        className={
          sharing
            ? `${styles.stage} ${styles.stageSharing}`
            : backdropShown
              ? `${styles.stage} ${styles.stageBackdrop}`
              : styles.stage
        }
        onPointerMove={onStagePointerMove}
        onPointerLeave={() => setNearBottom(false)}
        onFocusCapture={() => setFocusWithin(true)}
        onBlurCapture={() => setFocusWithin(false)}
      >
        {/* Backdrop mode: the character fills the window instead of sitting in
            a tile. Her custom scene when she has one, her art otherwise, and
            split art for a group (a scene stages a single actor). Behind
            everything else on the stage. */}
        {backdropShown ? (
          scene ? (
            <CallSceneHost scene={scene} characterId={prefKey} />
          ) : (
            <CallBackdrop
              characters={backdropCharacters}
              theme={theme}
              speakingId={speakingId}
            />
          )
        ) : null}

        {installOverlay}
        {pickerOverlay}

        {sharing ? (
          <>
            {/* The shared picture is the content now. */}
            {waitingShare ? (
              <div className={`${styles.share} ${styles.shareWaiting}`}>
                <ShareWaiting
                  characterId={waitingShare.characterId}
                  game={waitingShare.game}
                  resumed={waitingShare.resumed}
                  stalled={waitingShare.stalled}
                  error={shareError}
                />
              </div>
            ) : (
              <div className={styles.share}>
                <video ref={videoRef} className={styles.shareVideo} autoPlay muted playsInline />
                <span className={styles.shareLabel}>
                  <span className={styles.shareDot} aria-hidden="true" />
                  {t('Sharing {what}', { what: shareSourceName ?? t('your screen') })}
                </span>
              </div>
            )}

            {/* Captions stay available while sharing: with the avatars this
                small, they are the only visible trace of what was said. */}
            {captionsOn && (lastSpoken || lastHeard) ? (
              <div className={styles.captions} aria-live="polite">
                {lastSpoken ? <p className={styles.captionCompanion}>{lastSpoken}</p> : null}
                {lastHeard ? <p className={styles.captionUser}>{t('You: {text}', { text: lastHeard })}</p> : null}
              </div>
            ) : null}
            {/* Voice notice (260908): shown regardless of captions — it is a
                status line about the call's voice, not a caption of speech. */}
            {callNotice ? (
              <p className={styles.captionNotice} role="status">
                {callNotice}
              </p>
            ) : null}

            {/* The demoted call cluster: small round tiles, no names, the same
                compact pills the in-game chrome row uses. */}
            <div className={styles.miniBar}>
              <div className={styles.miniTiles}>
                {participants.map((id) => {
                  const c = characters.find((x) => x.id === id);
                  const isSpeaking = speakingId === id;
                  const pal = pickPalette((c?.id ?? '') + (c?.name ?? ''), theme);
                  return (
                    <span
                      key={id}
                      className={`${styles.miniTile} ${
                        isSpeaking
                          ? styles.miniTileSpeaking
                          : isGroup
                            ? styles.miniTileIdle
                            : ''
                      }`}
                      title={c?.name ?? 'Companion'}
                    >
                      {c ? (
                        <PixelPortrait
                          seed={c.id + c.name}
                          palette={pal}
                          size={34}
                          portraitImage={c.portrait_image}
                          style={{ width: '100%', height: '100%' }}
                        />
                      ) : (
                        <UserIcon size={16} />
                      )}
                    </span>
                  );
                })}
                <span
                  className={`${styles.miniTile} ${
                    userSpeaking && !muted ? styles.miniTileSpeaking : muted ? styles.miniTileIdle : ''
                  }`}
                  title={userName}
                >
                  {userAvatarSrc ? (
                    <img
                      src={userAvatarSrc}
                      alt=""
                      style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                    />
                  ) : (
                    <UserIcon size={16} />
                  )}
                </span>
              </div>
              <CallControls size="sm" onHangUp={() => navigate({ kind: 'chat', characterId })} />
              <span className={styles.miniSubtitle}>{subtitle}</span>
            </div>
          </>
        ) : (
          <>
        {/* Participant cluster (260706): every companion on the call, lit while
          speaking and dimmed while idle (per-companion speaking state), plus the
          user's own avatar beside them, and a "＋" tile to add another. */}
      {backdropShown ? null : (
      <div className={styles.cluster}>
        {participants.map((id) => {
          const c = characters.find((x) => x.id === id);
          const isSpeaking = speakingId === id;
          const dim = !isSpeaking && isGroup;
          const pal = pickPalette((c?.id ?? '') + (c?.name ?? ''), theme);
          return (
            <div key={id} className={styles.tile}>
              <div
                className={`${styles.tileAvatar} ${
                  isSpeaking ? styles.tileSpeaking : dim ? styles.tileIdle : ''
                }`}
                style={{ width: avatarPx, height: avatarPx }}
              >
                {c ? (
                  <PixelPortrait
                    seed={c.id + c.name}
                    palette={pal}
                    size={avatarPx}
                    portraitImage={c.portrait_image}
                    style={{ width: '100%', height: '100%' }}
                  />
                ) : (
                  <UserIcon size={Math.round(avatarPx * 0.4)} />
                )}
              </div>
              {/* Always name each companion under their avatar, like the user's
                  own tile, even on a 1:1 call. */}
              <span className={styles.tileName}>{c?.name ?? t('Companion')}</span>
            </div>
          );
        })}

        {/* The user's own tile — lit with the speaking ring while they talk
            (same ring the companions get), dimmed when their mic is muted, and
            dimmed while idle in a group call exactly like the companions (so the
            speaker always stands out, whoever it is). */}
        <div className={styles.tile}>
          <div
            className={`${styles.tileAvatar} ${
              userSpeaking && !muted
                ? styles.tileSpeaking
                : muted
                  ? styles.tileMutedSelf
                  : isGroup
                    ? styles.tileIdle
                    : ''
            }`}
            style={{ width: avatarPx, height: avatarPx }}
          >
            {userAvatarSrc ? (
              <img src={userAvatarSrc} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
            ) : (
              <UserIcon size={Math.round(avatarPx * 0.4)} />
            )}
          </div>
          <span className={`${styles.tileName} ${styles.tileNameSelf}`}>{userName}</span>
        </div>

        {/* Add another companion to the call. */}
        {addable.length > 0 ? (
          <div className={styles.tile}>
            <button
              type="button"
              className={styles.addBtn}
              style={{ width: avatarPx, height: avatarPx }}
              onClick={() => setPickerOpen(true)}
              aria-label={t('Add a companion to the call')}
              title={t('Add a companion')}
            >
              <PlusIcon size={Math.round(avatarPx * 0.3)} />
            </button>
            <span className={styles.tileName}>{t('Add')}</span>
          </div>
        ) : null}
      </div>
      )}

      {backdropShown ? null : (
        <>
          <h1 className={styles.name}>{title}</h1>
          <span
            className={
              status === 'error' ? `${styles.subtitle} ${styles.subtitleError}` : styles.subtitle
            }
          >
            {statusDot}
            {subtitle}
          </span>
        </>
      )}

      {/* Captions — opt-in (Appearance & feel → Call captions, default off).
          Not rendered at all when off so the reserved min-height collapses and
          the controls sit closer to the name. Deliberately NOT hidden with the
          rest of the chrome in backdrop mode: captions are an accessibility
          aid, and one you have to hover to read is not one. */}
      {captionsOn ? (
        <div
          className={
            backdropShown ? `${styles.captions} ${styles.captionsOnArt}` : styles.captions
          }
          aria-live="polite"
        >
          {lastSpoken ? <p className={styles.captionCompanion}>{lastSpoken}</p> : null}
          {lastHeard ? (
            <p className={styles.captionUser}>{t('You: {text}', { text: lastHeard })}</p>
          ) : null}
        </div>
      ) : null}

      {/* Voice notice (260908): a status line about the call's voice (pack
          missing / substitute voice / paused). Deliberately OUTSIDE the
          captions gate — like the STT fallback prompt below, it is a system
          notice, not a caption of anything the companion said. */}
      {callNotice ? (
        <p
          className={
            backdropShown ? `${styles.captionNotice} ${styles.captionsOnArt}` : styles.captionNotice
          }
          role="status"
        >
          {callNotice}
        </p>
      ) : null}

      {/* Cloud-STT hiccup on a model-less call: a non-blocking offer to install
          the local backup. Accepting persists stt_local_fallback and starts the
          download (applies from the next call); dismissing hides it for the
          rest of this call (the prompt only fires once per call). */}
      {sttFallbackPrompt ? (
        <div className={styles.fallbackPrompt} role="status">
          <p className={styles.fallbackText}>
            {t(
              'Voice recognition hiccup. Install the local backup model so calls keep working offline?',
            )}
          </p>
          <div className={styles.fallbackActions}>
            <Button kind="quiet" size="sm" onClick={dismissSttFallback}>
              {t('Not now')}
            </Button>
            <Button kind="primary" size="sm" onClick={() => void acceptSttFallback()}>
              {t('Install')}
            </Button>
          </div>
        </div>
      ) : null}

      {/* Shared mute / deafen / backdrop / hang-up pills (also used, smaller and
          without the backdrop toggle, by GameSurface's in-game call cluster). */}
      {backdropShown ? null : (
        <div className={styles.controls}>
          <CallControls
            onHangUp={() => navigate({ kind: 'chat', characterId })}
            backdrop={backdropOn}
            onToggleBackdrop={toggleBackdrop}
          />
        </div>
      )}

      {/* Backdrop mode: name, status and controls collapse into one bar that
          stays out of the art's way and returns when the pointer nears the
          bottom edge (or anything in it takes focus, so the keyboard can still
          reach it). Always shown while not live — a ringing or failed call
          must never be un-hangupable. */}
      {backdropShown ? (
        <div
          className={`${styles.artChrome} ${chromeRevealed ? styles.artChromeShown : ''}`}
        >
          <div className={styles.artChromeText}>
            <span className={styles.artChromeName}>{title}</span>
            <span
              className={
                status === 'error'
                  ? `${styles.artChromeStatus} ${styles.subtitleError}`
                  : styles.artChromeStatus
              }
            >
              {statusDot}
              {subtitle}
            </span>
          </div>
          <CallControls
            onHangUp={() => navigate({ kind: 'chat', characterId })}
            backdrop={backdropOn}
            onToggleBackdrop={toggleBackdrop}
            onArt
          />
        </div>
      ) : null}
          </>
        )}
      </div>
    </div>
  );
}
