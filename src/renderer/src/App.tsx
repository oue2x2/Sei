/**
 * App — root component.
 *
 * Responsibilities at mount:
 *  1. Apply persisted theme (or 'system' default → matchMedia) and subscribe to
 *     system theme changes when in 'system' mode.
 *  2. Subscribe to push IPC channels (onLog/onStatus/onLan) ONCE — store-level
 *     subscription per RESEARCH §Resolved Q5; navigation cannot drop log lines.
 *  3. Load characters into useDataStore.
 *  4. Decide first view based on `sei.hasApiKey()`:
 *       - no key → onboarding step 0
 *       - has key → home
 *  5. Hold the loading screen for ≥ LOADING_FLOOR_MS (1.6s) so the boot pulse
 *     animation reads (UI-SPEC §Animation Tokens).
 *  6. Render the modal layer (McSetupModal etc.) above the main view. Live
 *     sessions surface on the character page / chat game area only (260725:
 *     the floating "in your world" popup was removed).
 *
 * Source: CONTEXT.md D-15/D-17/D-33/D-35, UI-SPEC.md §Animation Tokens
 *         (LoadingScreen 1.6s floor) + §Interaction Contracts → Theme toggle.
 */

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { sei } from './lib/ipcClient';
import { profileSetUp } from './lib/profileSetUp';
import { effectiveAvatarMode } from '@shared/characterSchema';
import { applyTheme, clampThemeMode, rememberBootTheme, subscribeSystemTheme } from './lib/theme';
import { useLangStore, useT } from './lib/i18n';
import { useUiStore } from './lib/stores/useUiStore';
import { movedInId, useSeilinkStore } from './lib/stores/useSeilinkStore';
import { SeilinkFlowHost } from './components/seilink/SeilinkFlowHost';
import { introSeen } from './lib/seilink/introPref';
import {
  TOUR_FIRST_LOOK_MS,
  TOUR_POLL_MS,
  noteOnboardingThisSession,
  onboardingRanThisSession,
  pickTourCompanion,
  readTourRecord,
  retired,
  tourDecision,
  updateTourRecord,
} from './lib/seilink/tourPref';
import { beginSeilinkTour } from './lib/seilink/seilinkTour';
import { useDataStore, subscribeIpc } from './lib/stores/useDataStore';
import { MacosWindow } from './components/MacosWindow';
import { IconRail } from './components/IconRail';
import { OnboardingScreen } from './screens/OnboardingScreen';
import { OnboardApp, type OnboardResult } from './onboard/OnboardApp';
import { SuiPrefsScene } from './onboard/SuiPrefsScene';
import { TutorialOverlay } from './components/tutorial/TutorialOverlay';
import { useTutorialStore, type TutorialStep } from './lib/stores/useTutorialStore';
import { useFirstMomentStore } from './lib/stores/useFirstMomentStore';
import { firstMomentCompanion } from './lib/firstMoment';
import { DEFAULT_CHARACTER_UUIDS } from '@shared/defaultCharacters';
import { normalizeUiLanguage } from '@shared/uiLanguage';
import type { WhatsNewEvent } from '@shared/ipc';
import { SkinSetupScreen } from './screens/SkinSetupScreen';
import { CharactersScreen } from './screens/CharactersScreen';
import { AwakenScreen } from './screens/AwakenScreen';
import { AddCharacterScreen } from './screens/AddCharacterScreen';
import { ComingSoonScreen } from './screens/ComingSoonScreen';
import { CharacterPage } from './screens/CharacterPage';
import { ChatScreen } from './screens/ChatScreen';
import { VoiceCallScreen } from './screens/VoiceCallScreen';
import { DrawScreen } from './components/draw/DrawScreen';
import { SuiMeetScene } from './onboard/SuiMeetScene';
import { UniqueRevealScreen } from './screens/UniqueRevealScreen';
import { CallMiniBar } from './components/call/CallMiniBar';
import { MiniTile } from './components/MiniTile';
import { CallOverlayPusher } from './components/CallOverlayPusher';
import { SeilinkVoiceRelay } from './components/seilink/SeilinkVoiceRelay';
import { CrossLaunchConfirmModal } from './components/CrossLaunchConfirmModal';
import { ShareScreenModal } from './components/backseat/ShareScreenModal';
import { BackseatGameModal } from './components/backseat/BackseatGameModal';
import { GamesPickerModal } from './components/GamesPickerModal';
import { SettingsScreen } from './screens/SettingsScreen';
import { PlaytimeScreen } from './screens/PlaytimeScreen';
import { SpendAlertBanner } from './components/playtime/SpendAlertBanner';
import { ReceiptScreen } from './screens/ReceiptScreen';
import { McSetupModal } from './components/McSetupModal';
import { SummonConflictModal } from './components/SummonConflictModal';
import { LanHostWarningModal } from './components/LanHostWarningModal';
import { UnsupportedVersionModal } from './components/UnsupportedVersionModal';
import { LanNotOpenModal } from './components/LanNotOpenModal';
import { ModdedHostModal } from './components/ModdedHostModal';
import { GameSetupModal } from './components/GameSetupModal';
import { GameErrorModal } from './components/GameErrorModal';
// Don't Starve Together (game-adapters M2, 260908): registers the DST launch
// + dashboard panels, setup-modal body, summon flow and settings section.
import './components/dontstarve/register';
// Stardew Valley (game adapters M1): registers its panels, summon flow, error routes, settings group and setup modal.
import './components/stardew/registerStardew';
import { BotCrashModal } from './components/BotCrashModal';
import { SetupWizardModal } from './components/SetupWizardModal';
import { LogsBar } from './components/LogsBar';
import { UpdatePopup, type UpdatePopupState } from './components/UpdatePopup';
import { ChatgptPlanHost } from './components/ChatgptPlanHost';
import { UpdatedToast } from './components/UpdatedToast';
import { useUpdateStore } from './lib/stores/useUpdateStore';
import { topChangelogLine } from './lib/changelog';
import { StartupPopup } from './components/StartupPopup';
import { popupUiReady } from './lib/startupPopup';
import { RecoveryPrompt } from './components/recovery/RecoveryPrompt';
import { Banner } from './components/Banner';
import { FreePlayBackBanner } from './components/FreePlayBackBanner';
import { ERROR_COPY } from './lib/errors';
import * as authStore from './lib/stores/useAuthStore';
const { useAuthStore } = authStore;
import { useSyncStore } from './lib/stores/useSyncStore';
import { useCreditsStore } from './lib/stores/useCreditsStore';
import { useCloudCharactersStore } from './lib/stores/useCloudCharactersStore';
import { useLibraryStateStore } from './lib/stores/useLibraryStateStore';
import { handleScopeEnding, resetAccountScopedState } from './lib/scopeReset';
import { waitForAuthScope } from './lib/authBoot';
import { resolveBootRoute } from './lib/bootRoute';
import { reportFirstView, timeAuthWait } from './lib/firstView';
import { markRenderer } from './lib/rendererMarks';
import { BootSplash } from './components/BootSplash';
import { AuthChoiceScreen } from './screens/AuthChoiceScreen';
import { AcceptToSModal } from './components/AcceptToSModal';
import { OfflineRetryModal } from './components/OfflineRetryModal';
import { HardStopModal } from './components/HardStopModal';
import { PersonaFlaggedModal } from './components/PersonaFlaggedModal';
import { personaPopupNamesCharacter, usePersonaModerationStore } from './lib/stores/usePersonaModerationStore';
import { SetNewPasswordModal } from './components/SetNewPasswordModal';
import { MigrateLocalCharsModal } from './components/MigrateLocalCharsModal';
import { ImportLocalProfileModal, PARTY_FULL_LINE } from './components/ImportLocalProfileModal';
import { FreeSlotButton } from './components/PartyFullHint';
import {
  BOOT_OFFER_FIRST_MS,
  BOOT_OFFER_POLL_MS,
  checkBootImportOffer,
  localImportOfferTiming,
  shouldOfferLocalImport,
  importBlockedByParty,
  type BootOfferUi,
} from './lib/localImportOffer';
import { trackLocalImportPartyFull, type LocalImportEntry } from './lib/localImportTrack';
import { liveSessionForRestart } from './components/UpdateRailButton';
import { useVoiceStore } from './lib/stores/useVoiceStore';
import { useBackseatStore } from './lib/stores/useBackseatStore';
import { useChessStore } from './lib/stores/useChessStore';
import { useDrawStore } from './lib/stores/useDrawStore';
import type { PeekLocalProfileResult } from '../../shared/ipc';
import { usePermissionResume } from './lib/permissions/usePermissionResume';
import { requestComposerFocus } from './lib/composerFocus';

export function App(): React.ReactElement {
  const t = useT();
  const view = useUiStore((s) => s.view);
  // 260929: after "Restart Sei and continue" (a permission grant macOS would
  // only hand to a fresh process), reopen the share picker or the call.
  usePermissionResume();
  // 261031 (T277): boot safety. The app UI is up, so this start counts as
  // good once it stays up for a few seconds.
  useEffect(() => {
    try { sei.rendererReady?.(); } catch { /* older bridge */ }
  }, []);
  // 261205 (T627): launch timing, React's first commit of the shell (lib/rendererMarks.ts).
  useLayoutEffect(() => markRenderer('shell_commit'), []);
  // 261123: launch timing, the first view after the boot splash (lib/firstView.ts).
  useEffect(() => {
    if (view.kind === 'loading') return;
    reportFirstView(view.kind, { signin: view.kind === 'onboard' && 'signin' in view && view.signin === true });
  }, [view]);
  // 261104 SeiLink desktop host: she was clicked on the desktop wallpaper
  // (main focused this window first; src/main/seilink/host/seilinkHost.ts).
  useEffect(
    () =>
      sei.onSeilinkOpenChat?.((characterId) => {
        // Product call (261116): a double click on her; her chat comes up ready to type.
        requestComposerFocus(characterId);
        useUiStore.getState().navigate({ kind: 'chat', characterId });
      }),
    [],
  );
  // 261104 SeiLink M4: availability + host status for the companion page and
  // Settings, and the dock's edit button (her editor: on the desktop, 261106,
  // or on her page in the app).
  useEffect(() => useSeilinkStore.getState().init(), []);
  useEffect(
    () =>
      sei.onSeilinkOpenRoomEditor?.((req) => {
        useSeilinkStore.getState().requestEditor(req);
        // 261106: on the desktop the app steps aside again when the editor closes; only the in-app editor lands on her page.
        if (!req.desktop) useUiStore.getState().navigate({ kind: 'character', id: req.characterId });
      }),
    [],
  );
  // ui-A7: developer-console visibility toggle. Default OFF — LogsBar only
  // mounts when the Settings → Show developer console toggle is flipped.
  const devConsoleVisible = useUiStore((s) => s.devConsoleVisible);
  const authState = useAuthStore((s) => s.state);
  // Phase 11 D-26 — blocking ToS modal gate. tosAccepted is tristate:
  //   null  → unknown (initial / failed fetch) → DO NOT mount the modal
  //   true  → user has accepted current versions → render normal routes
  //   false → signed in but lacks a current-version acceptance row →
  //           mount AcceptToSModal as a top-level overlay above all other UI.
  const tosAccepted = useAuthStore((s) => s.tosAccepted);
  const refreshTosStatus = useAuthStore((s) => s.refreshTosStatus);
  // 260610 — inconclusive ToS check (offline / DNS failure). Drives the
  // dismissible OfflineRetryModal; dismissal is per-outage (the flag resets
  // when a check succeeds, so a NEW outage re-raises the notice).
  const tosCheckFailed = useAuthStore((s) => s.tosCheckFailed);
  const [offlineDismissed, setOfflineDismissed] = useState(false);
  useEffect(() => {
    if (!tosCheckFailed) setOfflineDismissed(false);
  }, [tosCheckFailed]);
  // Password-recovery prompt: set true by the auth:password-recovery push when a
  // reset link lands a recovery session; drives the SetNewPasswordModal overlay.
  const passwordRecovery = useAuthStore((s) => s.passwordRecovery);
  const setPasswordRecovery = useAuthStore((s) => s.setPasswordRecovery);
  const themeMode = useUiStore((s) => s.themeMode);
  const setThemeMode = useUiStore((s) => s.setThemeMode);
  // 260724 — custom app background. MacosWindow paints the image itself
  // (window-wide, under the chrome); here we derive the tint the surfaces
  // above it use and mirror the active/tint state onto <html> so module CSS
  // (IconRail, drag strip, chat) can adapt without prop drilling.
  const backgroundImage = useUiStore((s) => s.backgroundImage);
  const backgroundOpacity = useUiStore((s) => s.backgroundOpacity);
  // In-app game fullscreen (260728): the mounted game surface owns this flag.
  const gameFullscreen = useUiStore((s) => s.gameFullscreen);
  useEffect(() => {
    const root = document.documentElement;
    if (backgroundImage) {
      root.setAttribute('data-app-bg', '');
      root.style.setProperty('--app-bg-tint', `${Math.round((1 - backgroundOpacity) * 100)}%`);
    } else {
      root.removeAttribute('data-app-bg');
      root.style.removeProperty('--app-bg-tint');
    }
  }, [backgroundImage, backgroundOpacity]);
  const navigate = useUiStore((s) => s.navigate);
  const setHomeTab = useUiStore((s) => s.setHomeTab);
  const modal = useUiStore((s) => s.modal);
  // In-app updater (quick/260604-uoy). Two surfaces, split by whether the state
  // needs a decision RIGHT NOW (260801):
  //   • updatePopup — modal: the optional-update offer (changelog + consent),
  //     the post-update what's-new, and the critical apply:'now' restart.
  //   • useUpdateStore — never blocks: download progress, then the sidebar
  //     "Update Sei" button (261023, was the corner UpdatePill), and the
  //     "Updated to vX" toast after an accepted update relaunches. Downloading
  //     used to be a scrimmed modal, so both the consented download AND the
  //     silent mandatory patch download locked the user out of the app until
  //     they finished.
  const [updatePopup, setUpdatePopup] = useState<UpdatePopupState | null>(null);
  // Plan 11-18 (D-20) — one-shot local→cloud migration prompt. Auto-mounts
  // the first time a user is signed_in + ToS-accepted + has at least one
  // local-only character + has not yet seen this prompt. Re-openable from
  // Settings independently of this flag.
  const [autoMigrateOpen, setAutoMigrateOpen] = useState<boolean>(false);
  // 260603: on a sign-in from the anonymous `local` (own key) profile, offer to
  // import its companions. 261023: for an existing account too, and after the
  // first-run scene when the sign-in happened inside it. Non-null = the
  // import-offer modal is shown. `after` = what to do once the player chooses
  // (the scene's hand-off); absent = the scope-change routing.
  const [importOffer, setImportOffer] = useState<{
    peek: PeekLocalProfileResult;
    existingAccount: boolean;
    after?: () => void;
    entry: LocalImportEntry;
  } | null>(null);
  // 261116: the local companions would not fit the account's party, so the
  // import was not offered; one dismissible line says to free a slot and
  // import from Settings. Shown at most once per offer moment.
  const [importPartyFull, setImportPartyFull] = useState(false);
  const notePartyFull = useCallback((entry: LocalImportEntry, peek: PeekLocalProfileResult): void => {
    setImportPartyFull(true);
    trackLocalImportPartyFull(entry, peek.party);
    // Counts as this account's answer: the boot offer does not repeat it.
    void sei.profileImportOffered('set').catch(() => undefined);
  }, []);
  // A sign-in landed while the first-run scene was up: offer the import when
  // the scene hands off (handleOnboardComplete).
  const importAfterOnboardRef = useRef(false);
  // 261029: app:scope-changed pushes seen. The boot routing reads the profile
  // again when one landed while it was deciding.
  const scopeChangesRef = useRef(0);
  // RESEARCH §Pitfall 3 — Linux-only basic_text safeStorage warning. Main
  // computes this from `apiKeyStore.safeStorageBackendKind()` and exposes it via the
  // app:warnings IPC. The keychain banner (api_key.bin) is dismissed for the
  // rest of the session on first click. Phase 10 (Pitfall A2) adds the
  // sessionFallbackPlaintext banner for session.bin — its dismissal persists
  // across launches via UserConfig.linuxBasicTextWarnDismissed.
  const [warnings, setWarnings] = useState<{
    keychainFallbackPlaintext: boolean;
    keychainDismissed: boolean;
    sessionFallbackPlaintext: boolean;
    sessionDismissed: boolean;
  }>({
    keychainFallbackPlaintext: false,
    keychainDismissed: false,
    sessionFallbackPlaintext: false,
    sessionDismissed: false,
  });

  // ── The questionnaire is never interposed here (260802) ───────────────────
  //    There used to be a first-sign-in gate in this file: once a signed-in
  //    user landed on Home it read prefsGet and, on any gap, routed them to
  //    ProfileQuestionsScreen before letting them near the app. It ran from two
  //    places (this bootstrap path and the onScopeChanged sign-in path) and
  //    carried a small pile of refs to keep those two from fighting.
  //
  //    All of it is gone, along with the screen. Nobody asked to be asked: the
  //    questionnaire seeds companion generation, so it belongs to the moment
  //    the player asks for a companion, not to the moment they sign in. It is
  //    now asked in exactly two places, both deliberate — inside Sui's meet
  //    scene when answers are missing (SuiMeetScene), and the "Update my
  //    preferences" retake (SuiPrefsScene). A signed-in user with gaps simply
  //    lands on Home.
  // ── Theme apply + system listener ─────────────────────────────────────
  useEffect(() => {
    applyTheme(themeMode);
    if (themeMode !== 'system') return;
    return subscribeSystemTheme(() => applyTheme('system'));
  }, [themeMode]);

  // ── One-time IPC subscription (RESEARCH §Resolved Q5) ─────────────────
  useEffect(() => {
    const teardown = subscribeIpc();
    return teardown;
  }, []);

  // ── One-time auth:state subscription (Phase 10 — mirrors main's AuthState). ──
  useEffect(() => {
    const teardown = authStore.subscribeAuthState();
    return teardown;
  }, []);

  // ── One-time sync-queue subscription (Phase 11 D-18 — sync pill surface).
  //    useSyncStore.init() subscribes to sei.onSyncStatusUpdate and seeds via
  //    sei.syncStatus(). Fire-and-forget — failures fall back to no-pill until
  //    the next push arrives. The store-internal `initialized` flag makes init
  //    idempotent under React Strict-Mode double-invoke.
  useEffect(() => {
    void useSyncStore.getState().init();
  }, []);

  // ── One-time credits-status subscription (Phase 13-17 — PricingIcon surface).
  //    useCreditsStore.init() subscribes to sei.onCreditsStatusUpdate +
  //    sei.onCreditsHardStop, then seeds via sei.creditsGet(). Same idempotent
  //    fire-and-forget pattern as useSyncStore above. Backs the PricingIcon
  //    RailButton in IconRail (only mounts when ai_backend_kind==='cloud-proxy').
  useEffect(() => {
    void useCreditsStore.getState().init();
  }, []);

  // ── WR-02 (Phase 13 REVIEW): reset useCreditsStore on auth transitions.
  //
  //    The store's init() early-returns when `initialized` is already true.
  //    Without an auth-aware reset, a user who signs out and signs in to a
  //    DIFFERENT account keeps the previous account's plan, usage_pct and
  //    ai_backend_kind until either (a) a proxy call
  //    fires a push, (b) refresh() is called manually, or (c) the renderer
  //    reloads. PricingIcon, CreditsScreen, and HardStopModal would show
  //    the previous user's data to the new user.
  //
  //    Mirrors the useCloudCharactersStore pattern below (lines 154-162).
  //    Track the user.id across renders so a 'signed_in' → 'signed_in'
  //    transition with a different user.id triggers a reset+init too —
  //    not just 'signed_in' ⇄ 'local'.
  const prevUserIdRef = useRef<string | null>(null);
  useEffect(() => {
    const currentUserId =
      authState.kind === 'signed_in' ? authState.user.id : null;
    if (currentUserId !== prevUserIdRef.current) {
      // Transition: tear down old subscriptions + clear state, then
      // re-init (idempotent — init() checks `initialized` and rewires
      // the IPC subscriptions against the new session).
      useCreditsStore.getState().reset();
      // 260725: init() runs for signed-OUT transitions too. reset() leaves
      // ai_backend_kind UNKNOWN (null) and tears down the proxy:kind-changed
      // subscription; without a re-init the signed-out UI would show neither
      // mode forever. The signed-out creditsGet placeholder reports the real
      // local-profile kind, and re-subscribing keeps main's kind feed live.
      void useCreditsStore.getState().init();
      prevUserIdRef.current = currentUserId;
    }
  }, [authState]);

  // ── Cloud-character id refresh (Phase 11 plan 17 — LOCAL ONLY chip surface).
  //    Pulls the signed-in user's cloud character UUIDs and caches them in
  //    useCloudCharactersStore.cloudIds. CharacterCard uses the set to decide
  //    whether to render the subtle "LOCAL ONLY" chip on legacy local-mode
  //    characters (signed_in + !is_default + id ∉ cloudIds).
  //
  //    Fires every transition into signed_in. Signed-out → main returns an
  //    empty set (which keeps every user-created char unchipped, matching the
  //    "signed_out has no local-vs-cloud distinction" invariant from CONTEXT).
  //    On signed_in → local we also clear the set so a previously-signed-in
  //    user's cloud ids don't leak into a fresh local session.
  useEffect(() => {
    if (authState.kind === 'signed_in') {
      void useCloudCharactersStore.getState().refresh();
      // Pick up any deletions the main-side owner reconciliation just
      // performed (foreign-owned local leaks get wiped on sign-in).
      // Tiny stagger so the unlink calls have likely completed before we
      // re-read the index. The reconciler is best-effort and races with
      // this load; a second refresh fires when cloudIds resolves.
      const t = window.setTimeout(() => {
        void useDataStore.getState().loadCharacters();
      }, 600);
      return () => window.clearTimeout(t);
    } else {
      // Reset to the initial empty-set / uninitialized state on sign-out so
      // a stale cloudIds set can't make a chip appear when it shouldn't.
      useCloudCharactersStore.setState({ cloudIds: new Set<string>(), initialized: false });
    }
  }, [authState]);

  // ── Auto-mount the one-shot migration prompt (Plan 11-18, D-20). ─────
  //    Fires once per device after the user is signed_in AND has accepted ToS
  //    AND has at least one local-only character. The migration:shown flag
  //    (persisted at <userData>/migration-modal-shown.json) suppresses
  //    re-firing across launches; the Settings re-open entry remains.
  //
  //    Sequencing:
  //      1. Only run when signed_in AND tosAccepted === true (don't compete
  //         with AcceptToSModal — that one blocks everything else).
  //      2. Check the persisted shown flag — bail if already set.
  //      3. Pull the LOCAL ONLY list — only mount when non-empty (avoid the
  //         "empty modal pops up on a fresh account" UX).
  useEffect(() => {
    if (authState.kind !== 'signed_in' || tosAccepted !== true) return;
    let cancelled = false;
    void (async () => {
      try {
        const { shown } = await sei.migrationShown('get');
        if (cancelled || shown) return;
        // LR-03 — name this `localOnlyChars` so it does not shadow the outer
        // `characters = useDataStore((s) => s.characters)` selector and trip
        // a future maintainer who reaches for `.length` inside this effect.
        const { characters: localOnlyChars } = await sei.migrationListLocal();
        if (cancelled || localOnlyChars.length === 0) return;
        setAutoMigrateOpen(true);
      } catch {
        // Silent — auto-mount is a best-effort UX. The Settings re-open entry
        // remains, so the user can always reach this flow manually.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authState, tosAccepted]);

  // ── One-time own-key import offer at boot (261023). ──────────────────────
  //    The import used to be offered only on a local→account sign-in, so an
  //    account that signed in on an older build never saw it and its local
  //    companions stayed stranded. Once per account per device (main records
  //    the answer in local-import-offered.json), only on Home with nothing
  //    else on screen: no modal, no tour or first moment, no call or game.
  //    Polls instead of firing once because "nothing else on screen" is often
  //    false at launch (ToS, update popup, a call started straight away).
  const bootOfferUiRef = useRef({ importOffer, autoMigrateOpen, updatePopup, tosAccepted, passwordRecovery });
  bootOfferUiRef.current = { importOffer, autoMigrateOpen, updatePopup, tosAccepted, passwordRecovery };
  // What is on screen right now, read live from the stores. Shared by the
  // boot import offer and the startup popup; stable identity (refs only).
  const readCalmUi = useCallback((): BootOfferUi & { popupModalOpen: boolean } => {
    const r = bootOfferUiRef.current;
    const ui = useUiStore.getState();
    const fm = useFirstMomentStore.getState().status;
    const voice = useVoiceStore.getState();
    const backseat = useBackseatStore.getState();
    const live =
      liveSessionForRestart({
        callStatus: voice.status,
        summons: useDataStore.getState().summons,
        chessGames: useChessStore.getState().games,
        backseat: backseat.active,
        drawGames: useDrawStore.getState().games,
      }) !== null ||
      voice.participants.length > 0 ||
      backseat.sharingFor != null ||
      backseat.starting ||
      backseat.watch != null;
    const otherModal =
      ui.modal != null ||
      r.importOffer != null ||
      r.autoMigrateOpen ||
      r.updatePopup != null ||
      r.passwordRecovery ||
      (typeof document !== 'undefined' && document.querySelector('[aria-modal="true"]') != null);
    const signedIn = useAuthStore.getState().state.kind === 'signed_in';
    return {
      signedIn,
      viewKind: ui.view.kind,
      modalOpen: otherModal || r.tosAccepted !== true,
      // Same, but counting the ToS gate only for a signed-in user: until their
      // ToS status is known to be accepted (null = still checking, and the
      // AcceptToSModal may still mount). A local profile never has one.
      popupModalOpen: otherModal || (signedIn && r.tosAccepted !== true),
      tourActive: useTutorialStore.getState().active || fm === 'armed' || fm === 'greeting' || fm === 'ready',
      liveSession: live,
    };
  }, []);
  // The startup popup (261027) is not account-scoped: signed-out and own-key
  // installs see it too, so only the ToS modal being up holds it back.
  const popupCalm = useCallback((): boolean => {
    const ui = readCalmUi();
    return popupUiReady({ ...ui, modalOpen: ui.popupModalOpen });
  }, [readCalmUi]);
  const bootOfferUserId = authState.kind === 'signed_in' ? authState.user.id : null;
  useEffect(() => {
    if (!bootOfferUserId) return;
    let stopped = false;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ui = readCalmUi;
    const tick = async (): Promise<void> => {
      if (stopped || running) return;
      running = true;
      try {
        const res = await checkBootImportOffer({
          ui,
          peek: () => sei.profilePeekLocal(),
          offered: async () => (await sei.profileImportOffered('get')).offered,
        });
        if (stopped) return;
        if (res.kind === 'show') {
          // `after` keeps the player where they are (Home); only data reloads.
          setImportOffer({ peek: res.peek, existingAccount: true, after: () => undefined, entry: 'boot' });
          stopped = true;
          return;
        }
        if (res.kind === 'party_full') {
          notePartyFull('boot', res.peek);
          stopped = true;
          return;
        }
        if (res.kind === 'done') {
          stopped = true;
          return;
        }
      } catch {
        // Best effort: a failed peek waits for the next launch (Settings
        // still has the row).
        stopped = true;
        return;
      } finally {
        running = false;
      }
      timer = setTimeout(() => void tick(), BOOT_OFFER_POLL_MS);
    };
    timer = setTimeout(() => void tick(), BOOT_OFFER_FIRST_MS);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [bootOfferUserId]);

  // ── The guide's SeiLink tour (261105, T337). ─────────────────────────────
  //    Once per account (with one snoozed second ask), only where SeiLink can
  //    run, never in the session that ran onboarding, and only on a calm
  //    Home (no modal, tour, first moment, call, game or share). The rules
  //    are tourPref.tourDecision; this only polls for the calm moment.
  const tourScope = bootOfferUserId ?? 'local';
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = (): void => {
      if (stopped) return;
      const ui = readCalmUi();
      const calm = ui.viewKind === 'home' && !ui.popupModalOpen && !ui.tourActive && !ui.liveSession;
      const seilink = useSeilinkStore.getState();
      const characters = useDataStore.getState().characters;
      const companionId = pickTourCompanion(
        characters.map((c) => ({ id: c.id, lastAt: c.last_chatted ?? null })),
        DEFAULT_CHARACTER_UUIDS.sui,
      );
      const decision = tourDecision({
        record: readTourRecord(),
        now: Date.now(),
        available: seilink.availability?.enabled === true,
        onboardedThisSession: onboardingRanThisSession(),
        alreadyLinked: introSeen() || movedInId(seilink.status) != null,
        hasCompanion: companionId != null,
      });
      if (decision.kind === 'retire') {
        if (!readTourRecord().done) updateTourRecord(retired);
        return;
      }
      if (decision.kind === 'show' && calm && companionId) {
        beginSeilinkTour(companionId, decision.audience);
        return;
      }
      timer = setTimeout(tick, TOUR_POLL_MS);
    };
    timer = setTimeout(tick, TOUR_FIRST_LOOK_MS);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [tourScope, readCalmUi]);

  // ── In-app updater subscriptions (quick/260604-uoy). ──────────────────────
  //    Wired ONCE at mount. onUpdateAvailable fires only for OPTIONAL updates
  //    (mandatory ones download without asking) and opens the modal; progress /
  //    downloaded drive the non-blocking sidebar button; whats-new is the
  //    post-update changelog (or, for an update the user accepted after reading
  //    it, the brief "Updated to vX" toast) on the next launch.
  useEffect(() => {
    const updates = useUpdateStore.getState();
    const showWhatsNew = (ev: WhatsNewEvent): void => {
      if (ev.brief) {
        updates.showToast({ version: ev.version, headline: topChangelogLine(ev.changelog) });
        return;
      }
      setUpdatePopup((prev) => prev ?? { kind: 'whats-new', version: ev.version, changelog: ev.changelog });
    };
    const unsubs = [
      sei.onUpdateAvailable((info) => {
        setUpdatePopup({
          kind: 'available-optional',
          currentVersion: info.currentVersion,
          latestVersion: info.latestVersion,
          changelog: info.changelog,
        });
      }),
      sei.onUpdateProgress((ev) => {
        // Background: the sidebar, not the popup. Fires for the consented
        // download AND for the silent mandatory one, so it must never block.
        updates.setDownloading(ev.percent);
      }),
      sei.onUpdateDownloaded((ev) => {
        if (ev.forced) {
          // apply:'now' mandatory — main restarts automatically after a brief
          // delay; show the non-dismissable critical overlay until it does.
          updates.clearRail();
          setUpdatePopup({ kind: 'forced' });
          return;
        }
        // Everything else (consented optional + mandatory on-restart) is on
        // disk and applies on the next quit via autoInstallOnAppQuit. Offer the
        // restart, never take it: the user may be mid-game or on a call, and
        // the accepted download may have been started minutes ago.
        updates.setReady(ev.version);
      }),
      sei.onUpdateError(() => {
        // A download that dies mid-flight stops pushing progress, and the
        // downloading bar has no dismiss (there is nothing to decide while it
        // works), so without this it would sit at whatever percent it reached
        // for the rest of the session. Clear it and say nothing: the user did
        // not ask for a mandatory download, and Settings owns the error copy
        // for the check they DID ask for. A ready update stays (clearRail
        // only clears a download in flight).
        updates.clearRail();
      }),
      sei.onWhatsNew((ev) => {
        if (ev.brief) {
          showWhatsNew(ev);
          return;
        }
        setUpdatePopup({ kind: 'whats-new', version: ev.version, changelog: ev.changelog });
      }),
    ];
    // Pull any pending post-update changelog on mount. The onWhatsNew push above
    // fires during early main bootstrap (before this listener exists) and is
    // dropped — most visibly on a forced apply:"now" restart — so the push alone
    // never reliably shows the changelog. This pull is the race-proof path; the
    // guard avoids stomping a live optional-update popup if one is already up.
    void sei.getWhatsNew().then((ev) => {
      if (ev) showWhatsNew(ev);
    });
    return () => unsubs.forEach((u) => u());
  }, []);

  // ── Per-profile scope change (260603): re-bootstrap onto the new account. ──
  //    Main pushes app:scope-changed AFTER it has torn down the bot, switched
  //    the local data scope, and seeded the new profile. We reload the new
  //    profile's config + characters and re-route:
  //      • sign-out (account → local) → the scene's sign-in panel (260729,
  //        signin variant): re-auth as someone else, "I'm new here" for the
  //        full scene, or continue locally;
  //      • otherwise a profile with no mc_username is treated as a fresh install
  //        → onboarding (the signed-in onboarding flow only asks MC username +
  //        preferred name); a profile with an mc_username → home.
  //    This is what makes switching accounts "start fresh like a new install".
  //    Credits/cloud-id stores reset via their own authState-keyed effects
  //    above; this handles the local-file-backed stores + routing.
  // 260926: main has ended the outgoing account's live sessions (chess, Draw!,
  // backseat, calls, bots) and is about to switch scope. Drop our half now
  // (hang up, stop capture, leave the game screen) instead of leaving a dead
  // surface up until app:scope-changed, which can be seconds away.
  useEffect(() => {
    return sei.onScopeEnding?.(() => handleScopeEnding());
  }, []);

  // 261207 (T643a) persona moderation: main refused a cloud interaction with
  // a flagged character and ended its sessions. Show the popup and close the
  // game panels main just ended (the voice store drops it from a call, and
  // leaves the call screen when that was a solo call). Away from that
  // character's own screen (a group call, WorldLink) the popup names it.
  useEffect(() => {
    return sei.onPersonaBlocked?.((ev) => {
      const named = personaPopupNamesCharacter(
        ev,
        useUiStore.getState().view,
        useVoiceStore.getState().participants,
      );
      usePersonaModerationStore.getState().showBlocked(ev, { named });
      try {
        if (useChessStore.getState().games[ev.characterId]) void useChessStore.getState().end(ev.characterId);
      } catch { /* keep going */ }
      try {
        if (useDrawStore.getState().games[ev.characterId]) void useDrawStore.getState().end(ev.characterId);
      } catch { /* keep going */ }
    });
  }, []);

  useEffect(() => {
    return sei.onScopeChanged((ev) => {
      scopeChangesRef.current += 1;
      // T283 review: this push's generation. Every await below can straddle
      // the NEXT scope change (the profile-state read alone may take 5 s), and
      // a stale handler that routes after it would send the new account to
      // the old account's view. After each await, a newer push means stop.
      const gen = scopeChangesRef.current;
      const stale = (): boolean => scopeChangesRef.current !== gen;
      // Drop the previous account's in-memory data first (transcripts are
      // keyed by character id, and the defaults share ids across profiles).
      resetAccountScopedState();
      void (async () => {
        // Onboarding completion is keyed on preferred_name (the "Name" field);
        // the Minecraft-username step was retired from the GUI (260605).
        let onboardedName = '';
        let skinPending = false;
        try {
          const cfg = await sei.getConfig();
          if (stale()) return;
          onboardedName = (cfg.preferred_name ?? '').trim();
          skinPending = cfg.skin_setup_pending === true;
          // Default to the midnight "Summoning Terminal" theme on fresh
          // installs; legacy 'dark'/'light' values are clamped to the new names.
          const mode = clampThemeMode(cfg.theme_mode ?? 'midnight');
          setThemeMode(mode);
          applyTheme(mode);
          rememberBootTheme(mode);
          // App UI language follows the incoming profile's config (260730).
          useLangStore.getState().setLang(normalizeUiLanguage(cfg.ui_language));
          useUiStore.getState().setDevConsoleVisible(!!cfg.dev_console_visible);
          // Appearance & feel: seed the "Realistic typing" pacing toggle
          // (default ON) so useChatStore.send() reads the right value.
          useUiStore.getState().setRealisticTyping(cfg.realistic_typing !== false);
          // Appearance & feel: call captions (default OFF).
          useUiStore.getState().setCallCaptions(cfg.call_captions === true);
          // Appearance & feel: avatar overlay mode (default OFF; folds in the
          // deprecated call_overlay_enabled boolean) + per-character prefs.
          useUiStore.getState().setAvatarMode(effectiveAvatarMode(cfg));
          useUiStore.getState().setAvatarPrefs(cfg.avatar_prefs ?? {});
          // Conversation starters on quiet calls (default ON).
          useUiStore.getState().setConvoStartersEnabled(cfg.call_convo_starters !== false);
          // Per-character call backdrop mode (sparse: absent = never chosen).
          useUiStore.getState().setCallBackdropPrefs(cfg.call_backdrop ?? {});
          // Sticky chat side-panel visibility (default shown).
          useUiStore.getState().setChatPanelHidden(cfg.chat_panel_hidden === true);
          // T630: read replies aloud in text chat (default off).
          useUiStore.getState().setChatReadAloud(cfg.chat_read_aloud === true);
          // Product analytics opt-out (default OFF = analytics on).
          useUiStore.getState().setAnalyticsOptOut(cfg.analytics_opt_out === true);
          // Custom app background (Theme section, 260724).
          useUiStore.getState().setBackgroundImage(cfg.background_image ?? null);
          useUiStore.getState().setBackgroundOpacity(cfg.background_opacity ?? 0.5);
          useUiStore.getState().setBackgroundBrightness(cfg.background_brightness ?? 1);
        } catch {
          // Fall through with empty onboardedName → onboarding (fresh profile).
        }
        // Replace the previous profile's character list + library state.
        if (stale()) return;
        try { await useDataStore.getState().loadCharacters(); } catch { /* empty-state */ }
        if (stale()) return;
        try { await useLibraryStateStore.getState().refresh(); } catch { /* no hidden defaults */ }
        if (stale()) return;
        // 261029 review: the boot routing has not picked the first view yet.
        // It owns that choice (it reads the profile again when a scope change
        // landed under it), so this handler only reloads data; routing here
        // too raced it (sign-in panel vs home).
        if (useUiStore.getState().view.kind === 'loading') {
          if (ev.reason !== 'sign-out') {
            try {
              useCreditsStore.getState().reset();
              await useCreditsStore.getState().init();
            } catch { /* keep last */ }
          }
          return;
        }
        // Sign-out (account → local): straight to the scene's sign-in panel
        // (260729; replaced AuthChoice here). Same signin variant as the boot
        // route below — a signing-out user usually just wants to switch
        // accounts, so no cutscene; re-auth, "I'm new here" (full scene), and
        // continue-locally are all on the panel, covering the old "must show
        // the chooser" concern (fix 260605). This handler wins the navigation
        // race against the authState push because app:scope-changed is
        // emitted after the async scope teardown, so the sign-out routing
        // must live here.
        if (ev.reason === 'sign-out') {
          importAfterOnboardRef.current = false;
          navigate({ kind: 'onboard', signin: true });
          return;
        }
        // Re-seed the credits store now that the scope has ACTUALLY switched.
        // The authState-keyed effect above already reset()+init()'d it from the
        // SYNCHRONOUS signed_in push — which fires BEFORE this async scope switch
        // wrote the cloud-proxy billing default into the new profile's
        // config.json — so that init() read the OLD scope's
        // `ai_backend_kind: 'local'`. authState doesn't change again here, so it
        // never re-reads. reset()+init() re-seeds against the settled scope; the
        // reset() bumps the store's loadEpoch, which discards the earlier
        // in-flight creditsGet() (it would otherwise resolve late and clobber us
        // back to local). Net effect: a freshly signed-in user lands on cloud
        // mode, deterministically, regardless of which read resolves first.
        try {
          useCreditsStore.getState().reset();
          await useCreditsStore.getState().init();
        } catch { /* keep last */ }
        if (stale()) return;
        // 260728 Sui onboarding: while the first-run scene is driving (view
        // 'onboard'), it owns navigation — the sign-in that just landed came
        // from the scene's own panel, and the scene continues into setup +
        // generation itself. The data reloads above still ran. 261023: the
        // local-import offer waits for the scene's hand-off.
        const offerTiming = localImportOfferTiming(
          ev.reason,
          useUiStore.getState().view.kind === 'onboard',
          ev.restored === true,
        );
        if (offerTiming === 'after-onboarding') {
          importAfterOnboardRef.current = true;
          return;
        }
        if (useUiStore.getState().view.kind === 'onboard') return;
        // Own-key (local) companions: offer to bring them into the account,
        // new or existing (261023: existing accounts used to skip this and
        // strand them). The modal routes onward (handleImportOfferDone).
        if (offerTiming === 'now') {
          try {
            const peek = await sei.profilePeekLocal();
            if (stale()) return;
            const existingAccount = Boolean(onboardedName);
            if (shouldOfferLocalImport(peek, existingAccount)) {
              // 261116: would not fit the party: no modal (it would import
              // nothing), one line instead, then route as usual.
              if (importBlockedByParty(peek)) notePartyFull('sign_in', peek);
              else {
                setImportOffer({ peek, existingAccount, entry: 'sign_in' });
                return;
              }
            }
          } catch { /* no offer; route as usual */ }
        }
        // T283: no name, but set up before (settings recovered to defaults):
        // not a fresh account, so home rather than onboarding.
        const setUp = onboardedName ? true : (await profileSetUp(onboardedName)).setUp;
        if (stale()) return;
        // Onboarded but skin-setup still pending → resume the dedicated step.
        if (onboardedName && skinPending) { navigate({ kind: 'skin-setup' }); return; }
        // Onboarded account → home, on the HOME tab (which shows the welcome
        // message) — NOT the playtime/credits screen users reported landing on
        // after sign-in and disliked. Signing in is not a question-asking
        // moment (260802): an unanswered questionnaire used to be interposed
        // right here, and now simply waits for the player to ask for a
        // companion, where Sui asks for it herself.
        if (setUp) {
          useUiStore.getState().setHomeTab('home');
          navigate({ kind: 'home' });
          return;
        }
        // Fresh account with nothing to import (offered above) → onboarding.
        navigate({ kind: 'onboard' });
      })();
    });
  }, [navigate, setThemeMode]);

  // Resolve the import-offer modal: re-read config (the import may have copied
  // preferred_name across) + reload characters, then route home-or-onboarding.
  async function handleImportOfferDone(_didImport: boolean): Promise<void> {
    const after = importOffer?.after;
    setImportOffer(null);
    // Any answer (Bring it over, Not now, Start fresh) counts: the boot offer
    // does not ask this account again. Settings keeps a row for later.
    void sei.profileImportOffered('set').catch(() => undefined);
    if (after) {
      try { await useDataStore.getState().loadCharacters(); } catch { /* empty-state */ }
      try { await useLibraryStateStore.getState().refresh(); } catch { /* none */ }
      after();
      return;
    }
    let onboardedName = '';
    let skinPending = false;
    try {
      const cfg = await sei.getConfig();
      onboardedName = (cfg.preferred_name ?? '').trim();
      skinPending = cfg.skin_setup_pending === true;
    } catch { /* onboarding */ }
    try { await useDataStore.getState().loadCharacters(); } catch { /* empty-state */ }
    // The import can add World companions / Sui to the roster (added_world_ids).
    try { await useLibraryStateStore.getState().refresh(); } catch { /* none */ }
    if (!onboardedName) {
      // T283: set up before (settings recovered to defaults) → home, not onboarding.
      if (!(await profileSetUp(onboardedName)).setUp) { navigate({ kind: 'onboard' }); return; }
    } else if (skinPending) { navigate({ kind: 'skin-setup' }); return; }
    useUiStore.getState().setHomeTab('home');
    navigate({ kind: 'home' });
  }

  // ── Initial bootstrap: config → characters → first view (with floor) ──
  /**
   * Resume a tour the user quit mid-way (config.tutorial_state, 260730).
   * Re-arms the store at the saved step and navigates to that step's screen,
   * so a quit during the tutorial comes back to the SAME place — including
   * the otherwise one-shot unique-reveal "say hello" page. Returns false
   * (caller falls through to its normal destination) when nothing is armed.
   */
  const resumeSavedTutorial = useCallback(async (): Promise<boolean> => {
    try {
      const ts = (await sei.getConfig()).tutorial_state;
      if (!ts) return false;
      // 'tiles' resumes at 'games': the tiles step needs the games modal
      // open, and only the games click reopens it. Unknown step names (from
      // a newer client's config) degrade to the nearest safe start.
      const STEP_MAP: Record<string, TutorialStep> = {
        meet: 'meet',
        sayhi: 'sayhi',
        texting: 'texting',
        games: 'games',
        tiles: 'games',
        terminal: 'terminal',
        settings: 'settings',
        sui: 'sui',
        bye: 'bye',
      };
      let step: TutorialStep = STEP_MAP[ts.step] ?? (ts.characterId ? 'meet' : 'terminal');
      let characterId = ts.characterId;
      if (characterId && !useDataStore.getState().characters.some((c) => c.id === characterId)) {
        // The companion is gone (deleted mid-tour): degrade to the reduced tour.
        characterId = null;
      }
      if (!characterId && ['meet', 'sayhi', 'texting', 'games'].includes(step)) step = 'terminal';
      useTutorialStore.getState().resume(characterId, step);
      if ((step === 'meet' || step === 'sayhi') && characterId) {
        navigate({ kind: 'unique-reveal', characterId });
      } else if ((step === 'texting' || step === 'games') && characterId) {
        navigate({ kind: 'chat', characterId });
      } else if (step === 'settings') {
        navigate({ kind: 'settings' });
      } else {
        useUiStore.getState().setHomeTab('home');
        navigate({ kind: 'home' });
      }
      return true;
    } catch {
      return false;
    }
  }, [navigate]);

  useEffect(() => {
    let cancelled = false;
    const scopeChangesAtStart = scopeChangesRef.current;
    void (async () => {
      // Tracks whether the active profile has completed onboarding (has a
      // preferred_name). Drives the signed-in routing decision below so a
      // freshly signed-up account that hasn't onboarded yet lands on
      // onboarding rather than a home screen whose summons would fail.
      let onboardedName = '';
      // Whether the onboarding skin-setup step is still pending — drives the
      // resume-to-skin-setup routing below (set on onboarding submit, cleared
      // when the user finishes/skips the SkinSetupScreen).
      let skinPending = false;
      // T283: a profile with no name that was set up before (settings
      // recovered to defaults) is not a fresh install.
      let returning = false;
      // 261029: hydrate from the active profile. Runs again below when the
      // data scope was still moving to the signed-in account at first read.
      const hydrate = async (): Promise<boolean> => {
        // Load persisted config + theme
        try {
          const cfg = await sei.getConfig();
          markRenderer('config');
          if (cancelled) return false;
          onboardedName = (cfg.preferred_name ?? '').trim();
          skinPending = cfg.skin_setup_pending === true;
          returning = false;
          if (!onboardedName) {
            const st = await profileSetUp(onboardedName);
            if (cancelled) return false;
            returning = st.setUp;
            onboardedName = st.name;
          }
          // Default to the midnight "Summoning Terminal" theme on fresh
          // installs; legacy 'dark'/'light' values are clamped to the new names.
          const mode = clampThemeMode(cfg.theme_mode ?? 'midnight');
          setThemeMode(mode);
          applyTheme(mode);
          rememberBootTheme(mode);
          // App UI language (260730): hydrate before the first localized render.
          useLangStore.getState().setLang(normalizeUiLanguage(cfg.ui_language));
          // ui-A7: seed the developer-console visibility from persisted config
          // BEFORE the first render of any view that mounts LogsBar — the
          // gate below reads useUiStore.devConsoleVisible directly.
          if (typeof cfg.dev_console_visible === 'boolean') {
            useUiStore.getState().setDevConsoleVisible(cfg.dev_console_visible);
          }
          // Appearance & feel: seed the "Realistic typing" pacing toggle before
          // first render (default ON when the field is absent).
          useUiStore.getState().setRealisticTyping(cfg.realistic_typing !== false);
          // Appearance & feel: call captions (default OFF when absent).
          useUiStore.getState().setCallCaptions(cfg.call_captions === true);
          // Appearance & feel: avatar overlay mode (default OFF when absent;
          // folds in the deprecated call_overlay_enabled) + per-character prefs.
          useUiStore.getState().setAvatarMode(effectiveAvatarMode(cfg));
          useUiStore.getState().setAvatarPrefs(cfg.avatar_prefs ?? {});
          // Conversation starters on quiet calls (default ON when absent).
          useUiStore.getState().setConvoStartersEnabled(cfg.call_convo_starters !== false);
          // Per-character call backdrop mode (sparse: absent = never chosen).
          useUiStore.getState().setCallBackdropPrefs(cfg.call_backdrop ?? {});
          // Sticky chat side-panel visibility (default shown).
          useUiStore.getState().setChatPanelHidden(cfg.chat_panel_hidden === true);
          // T630: read replies aloud in text chat (default off).
          useUiStore.getState().setChatReadAloud(cfg.chat_read_aloud === true);
          // Product analytics opt-out (default OFF = analytics on). Without this
          // seed the store's `false` default made the Settings toggle show ON
          // even when the profile's config.json had analytics_opt_out: true
          // (the scope-changed handler hydrated it, the initial bootstrap
          // didn't) — fix 260720.
          useUiStore.getState().setAnalyticsOptOut(cfg.analytics_opt_out === true);
          // Custom app background (Theme section, 260724).
          useUiStore.getState().setBackgroundImage(cfg.background_image ?? null);
          useUiStore.getState().setBackgroundOpacity(cfg.background_opacity ?? 0.5);
          useUiStore.getState().setBackgroundBrightness(cfg.background_brightness ?? 1);
        } catch {
          // Defaults already applied (themeMode='system' from store)
        }

        // Load character list (best-effort — empty array if rejection)
        try {
          await useDataStore.getState().loadCharacters();
        } catch {
          // Stores stay empty; screens render the empty-state.
        }
        markRenderer('characters');

        // Seed the library-state store (removed_default_ids). Best-effort.
        try {
          await useLibraryStateStore.getState().refresh();
        } catch {
          // Empty Set is a safe default — no defaults hidden.
        }
        markRenderer('hydrated');
        return !cancelled;
      };
      if (!(await hydrate())) return;

      // Startup warnings (Linux basic_text safeStorage fallback). Best-effort.
      try {
        const w = await sei.getStartupWarnings();
        if (cancelled) return;
        // Phase 10: sessionDismissed seeded from UserConfig.linuxBasicTextWarnDismissed
        // so a previously-dismissed LinuxKeyringBanner stays dismissed across launches.
        const cfgForWarn = await sei.getConfig().catch(() => null);
        const sessionDismissed = cfgForWarn?.linuxBasicTextWarnDismissed ?? false;
        setWarnings({
          keychainFallbackPlaintext: w.keychainFallbackPlaintext,
          keychainDismissed: false,
          sessionFallbackPlaintext: w.sessionFallbackPlaintext,
          sessionDismissed,
        });
      } catch {
        // No warnings surfaced; default state already false.
      }
      markRenderer('warnings');

      // ── Pitfall A8 routing (Phase 10) ─────────────────────────────────
      //   session.bin OK            → kind:'home' (signed-in path)
      //   no session, api_key.bin OK → AuthChoice; Continue Locally → home
      //   no session, no api_key.bin → AuthChoice; Continue Locally → onboarding
      //
      // The auth state comes from main's snapshot below (261029). The store's
      // mirror alone was not enough: it defaults to `local` and main's first
      // push can land after this point, which routed a signed-in user to the
      // sign-in panel.
      //
      // B5: the LoadingScreen wallclock floor was removed. The renderer routes
      // straight to the initial view; the boot pulse is gone.
      if (cancelled) return;
      // 261029: route on MAIN's auth state (lib/bootRoute.ts). It waits for
      // main's first state (never routing on its unloaded `local` default)
      // and for a scope switch already under way, then reads the profile
      // again if it may have moved. The splash stays up meanwhile.
      const dest = await resolveBootRoute({
        waitForScope: () => timeAuthWait(() => waitForAuthScope({ isCancelled: () => cancelled })),
        applyAuthState: authStore.applyAuthState,
        currentAuth: () => useAuthStore.getState().state,
        rehydrate: hydrate,
        scopeChangedSinceHydrate: () => scopeChangesRef.current !== scopeChangesAtStart,
        profile: () => ({ onboardedName, skinPending, returning }),
        isCancelled: () => cancelled,
      });
      if (dest === null) return;
      markRenderer('route');
      if (dest === 'home') {
        // Signed in and onboarded: a tour quit mid-way resumes at its step,
        // else home on the Home tab.
        const resumed = await resumeSavedTutorial();
        markRenderer('navigate');
        if (!resumed) {
          useUiStore.getState().setHomeTab('home');
          navigate({ kind: 'home' });
        }
      } else if (dest === 'skin-setup') {
        markRenderer('navigate');
        navigate({ kind: 'skin-setup' });
      } else if (dest === 'signin') {
        // Signed-out profile that HAS onboarded: the scene mounted directly
        // at its sign-in panel (260729; replaced AuthChoice). No cutscene —
        // a local BYOK launch stays one "Continue locally" click.
        markRenderer('navigate');
        navigate({ kind: 'onboard', signin: true });
      } else {
        // A fresh install, or a signed-in account that has not onboarded yet
        // (260603): the Sui onboarding scene (260728), which skips its
        // sign-in step when a session is already live.
        markRenderer('navigate');
        navigate({ kind: 'onboard' });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [navigate, setThemeMode, resumeSavedTutorial]);

  // Skin setup runs the first time the Minecraft surface is opened (260725,
  // maybeOfferSkinSetup in lib/gameLaunch.ts) — onboarding no longer arms
  // skin_setup_pending. The SkinSetupScreen resume routing below is kept for
  // profiles that armed the gate under the old flow (it self-clears on
  // finish/skip); the Settings → "Re-run setup" entry remains for everyone.

  // ── Auth-state transitions driven by the Supabase auth-event push
  //    (initAuthState → onAuthState). We don't await any IPC ourselves.
  //
  //    Upward (local → signed_in): land on home from auth-choice/loading.
  //    Downward (signed_in → local): BL-04 fix — sign-out from Settings or a
  //    successful delete-account flips authState to 'local' but the user was
  //    parked on the Settings view, whose Account panel is now hidden,
  //    leaving them stranded. Route them to the Sui onboarding scene so the
  //    next step (re-sign-in, or proceed as local) is reachable.
  //
  //    ITEM 16 (quick/260523-t8d): the previous unconditional
  //    "authState.kind === 'local' && view.kind === 'settings' → auth-choice"
  //    redirect ALSO fired when a local-mode user deliberately navigated to
  //    Settings via IconRail — bouncing them straight back to AuthChoice. The
  //    redirect must ONLY fire on the DOWNWARD signed_in → local transition.
  //    We track the previous authState kind in a ref and only redirect when
  //    this render is the actual transition edge.
  const prevAuthKindRef = useRef<typeof authState.kind | null>(null);
  useEffect(() => {
    const prev = prevAuthKindRef.current;
    // On any fresh sign-in, default the Home/World tab to Home — it shows the
    // welcome message and is the intended landing surface (not the playtime/
    // credits screen). Only fire on the actual upward edge (prev was a
    // non-signed_in kind), never on initial mount.
    if (authState.kind === 'signed_in' && prev !== null && prev !== 'signed_in') {
      setHomeTab('home');
    }
    // 261029 review: not from 'loading'. The boot routing picks the first
    // view (it waits for main's state), and jumping home from here raced it:
    // a signed-in account with no profile yet belongs in onboarding.
    if (authState.kind === 'signed_in' && view.kind === 'auth-choice') {
      navigate({ kind: 'home' });
    } else if (
      authState.kind === 'local' &&
      view.kind === 'settings' &&
      prev === 'signed_in'
    ) {
      // Only bounce on the actual downward transition — direct navigation to
      // Settings from IconRail while ALREADY in local mode is allowed.
      // 260729: lands on the scene's sign-in panel, same destination as the
      // scope-changed sign-out route above.
      navigate({ kind: 'onboard', signin: true });
    }
    prevAuthKindRef.current = authState.kind;
  }, [authState, view.kind, navigate, setHomeTab]);

  const tutorialActive = useTutorialStore((s) => s.active);

  // ── Sui onboarding completion (260728): route + arm the tutorial. ─────
  const handleOnboardComplete = useCallback(
    (res: OnboardResult) => {
      void (async () => {
        // The scene saved config + possibly generated a companion; pull the
        // fresh state before landing anywhere.
        try { await useDataStore.getState().loadCharacters(); } catch { /* empty-state */ }
        try { await useLibraryStateStore.getState().refresh(); } catch { /* none */ }
        // Re-fetch ToS status: the store's cached value was read at the
        // signed_in transition, racing the signup path's fire-and-forget
        // acceptance insert, and a stale `false` mounts the blocking legal
        // modal over the tutorial (260729).
        void useAuthStore.getState().refreshTosStatus();
        // 261023: a sign-in landed inside the scene. Offer the own-key
        // companions first; the routing below runs once the player chooses.
        // The account has a profile by now, so only companions or memories
        // are worth asking about.
        if (importAfterOnboardRef.current) {
          importAfterOnboardRef.current = false;
          try {
            const peek = await sei.profilePeekLocal();
            if (useAuthStore.getState().state.kind === 'signed_in' && shouldOfferLocalImport(peek, true)) {
              if (importBlockedByParty(peek)) notePartyFull('onboarding', peek);
              else {
                setImportOffer({ peek, existingAccount: true, after: () => void routeAfterOnboard(), entry: 'onboarding' });
                return;
              }
            }
          } catch { /* no offer */ }
        }
        await routeAfterOnboard();
      })();
      async function routeAfterOnboard(): Promise<void> {
        // 261105: the SeiLink tour never follows onboarding in the same session.
        noteOnboardingThisSession({ newPlayer: res.tutorial === true });
        if (res.tutorial) {
          // The guided first moment (260926): a NEW player's tour ends in their
          // companion's chat, greeted first, with a next step to click. Only
          // this branch arms it; a returning sign-in never does.
          const fm = firstMomentCompanion(res, DEFAULT_CHARACTER_UUIDS.sui);
          if (fm) useFirstMomentStore.getState().arm(fm);
          useTutorialStore.getState().start(res.characterId);
          if (res.characterId) {
            // Land on the character reveal page (portrait + "Say hello"); the
            // tour's say-hi step spotlights that button.
            navigate({ kind: 'unique-reveal', characterId: res.characterId });
          } else {
            setHomeTab('home');
            navigate({ kind: 'home' });
          }
        } else if (await resumeSavedTutorial()) {
          // A BYOK profile boots through the sign-in scene ("Continue
          // locally"), so its mid-tour quit resumes HERE, not in the boot
          // routing above.
        } else {
          setHomeTab('home');
          navigate({ kind: 'home' });
        }
      }
    },
    [navigate, setHomeTab, resumeSavedTutorial],
  );

  // B5: LoadingScreen is gone — the renderer routes directly to the initial
  // view in the bootstrap effect above. 261029 review: 'loading' can last
  // (the boot waits for main's auth state), and an empty fragment was a blank
  // window once the startup splash had closed, so it shows the splash's look.
  if (view.kind === 'loading') return <BootSplash />;

  // 260603 / 261023: the own-key (local) import offer. Rendered on the
  // first-run scene too, because a sign-in made there is offered when the
  // scene hands off, before the routing that follows.
  const importOfferModal = importOffer ? (
    <ImportLocalProfileModal
      peek={importOffer.peek}
      existingAccount={importOffer.existingAccount}
      entry={importOffer.entry}
      onDone={(d) => void handleImportOfferDone(d)}
    />
  ) : null;

  // 260728: the Sui onboarding scene is chromeless — no MacosWindow drag
  // strip, no version tag, no rail; the mac traffic lights hide over IPC
  // while it is mounted (OnboardApp's own effect).
  if (view.kind === 'onboard') {
    // key: a signin-variant mount must not reuse a full-scene instance's
    // state (and vice versa) if the view flips between them.
    return (
      <>
        <OnboardApp
          key={view.signin ? 'signin' : 'full'}
          startAtSignIn={view.signin === true}
          onStartFresh={() => navigate({ kind: 'onboard' })}
          onComplete={handleOnboardComplete}
        />
        {importOfferModal}
      </>
    );
  }

  // 260731 — the two in-app scenes Sui also fronts. Same stage, same reasons
  // for bypassing MacosWindow: the art is the window. Unlike the first-run
  // ritual these keep the macOS traffic lights (a routine surface should not
  // take the OS chrome away mid-session) and their corner X leaves the scene
  // rather than quitting Sei.
  if (view.kind === 'sui-prefs') return <SuiPrefsScene next={view.next} />;
  if (view.kind === 'sui-meet') return <SuiMeetScene />;

  // The IconRail is suppressed on the full-page entry surfaces (onboarding /
  // sign-in / skin setup). MacosWindow needs the same signal so its top-bar
  // hairline can span the full width (including under the macOS traffic lights)
  // when there's no rail to read as continuous chrome on the left.
  const railHidden =
    view.kind === 'onboarding' ||
    view.kind === 'auth-choice' ||
    view.kind === 'skin-setup' ||
    // 260703 procgen — the unique-companion flow is a full-page ritual surface
    // (like onboarding), so the rail is hidden.
    view.kind === 'unique-reveal' ||
    // 260728 — a game surface asked for in-app fullscreen. No view test is
    // needed: the flag is set and cleared by the mounted game surface itself
    // (see useUiStore.gameFullscreen), so it cannot outlive the game.
    gameFullscreen;

  // ── Custom background (260724) ────────────────────────────────────────
  // The image (plus its brightness dim) is painted WINDOW-WIDE by
  // MacosWindow's bgLayer, under the chrome — so the IconRail, the top drag
  // strip, and chat show it too. Surfaces above it swap their opaque fills
  // for a theme-colored tint whose strength is the inverse of the opacity
  // slider ("opacity 100%" shows the image bare, "0%" is indistinguishable
  // from no background): <main> and the elbow wrapper get inline styles here;
  // the rail / drag strip / chat adapt via `:root[data-app-bg]` CSS keyed on
  // the --app-bg-tint property maintained by the effect above.
  const tintPct = Math.round((1 - backgroundOpacity) * 100);
  const mainStyle: React.CSSProperties = {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    overflow: 'auto',
    background: backgroundImage
      ? `color-mix(in srgb, var(--window) ${tintPct}%, transparent)`
      : 'var(--window)',
    borderTopLeftRadius: 'var(--radius)',
    borderTop: '1px solid var(--border)',
    borderLeft: '1px solid var(--border)',
  };
  const elbowStyle: React.CSSProperties = {
    display: 'flex',
    flexDirection: 'column',
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    background: backgroundImage
      ? `color-mix(in srgb, var(--elbow) ${tintPct}%, transparent)`
      : 'var(--elbow)',
  };

  return (
    <>
      <MacosWindow railHidden={railHidden}>
        {/*
          MacosWindow's `.body` is a flex row (IconRail | main). To place
          a top-of-window Banner above that row, we render a flex-column
          wrapper as the sole child so the Banner stacks vertically while
          the IconRail+main row keeps its original layout.
        */}
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0 }}>
          {/*
            Phase 10 (D-04, plan 10-06): VerifyEmailBanner — persistent,
            non-dismissable warn Banner shown whenever the user is signed in
            but Supabase has not yet flipped email_confirmed_at. Stacking
            order per UI-SPEC §Layout rule 7: VerifyEmailBanner FIRST (top),
            keychain warning SECOND (below). Disappears on the next render
            after Pitfall A6's USER_UPDATED event flips emailVerified true
            (T-10-06-06: condition is computed live, no stale closure).
          */}
          {authState.kind === 'signed_in' && !authState.user.emailVerified ? (
            <Banner
              kind="warn"
              // 260804: points at the Settings row that now takes a code,
              // rather than at an inbox link that no longer exists.
              message={t('Verify your email to publish companions or buy credits. Enter the code from Sei under Settings, Account.')}
            />
          ) : null}
          {/*
            Phase 10 (plan 10-07, UI-SPEC §Linux basic_text warning Banner + §Layout
            rule 7). LinuxKeyringBanner — renders ONCE on the first signed-in session
            when safeStorage backend is `basic_text` AND the user hasn't dismissed it
            before. Dismissal persists via UserConfig.linuxBasicTextWarnDismissed.
            Gated on signed_in per UI-SPEC §Q4 (no surface on AuthChoice).
          */}
          {/* LinuxKeyringBanner — gated on signed_in (Pitfall A2, UI-SPEC §Q4). */}
          {authState.kind === 'signed_in' && warnings.sessionFallbackPlaintext && !warnings.sessionDismissed ? (
            <Banner
              kind="warn"
              /* signed_in-gated by the conditional above */
              message={t('Your system has no keyring, so Sei is storing your sign-in less securely. Install gnome-keyring or kwallet for full protection.')}
              onDismiss={() => {
                // Optimistic local dismiss + best-effort persistence.
                setWarnings((w) => ({ ...w, sessionDismissed: true }));
                void (async () => {
                  try {
                    const cfg = await sei.getConfig();
                    await sei.saveConfig({ ...cfg, linuxBasicTextWarnDismissed: true });
                  } catch {
                    // In-session dismissal already applied; persistence is best-effort.
                  }
                })();
              }}
            />
          ) : null}
          {warnings.keychainFallbackPlaintext && !warnings.keychainDismissed ? (
            <Banner
              kind="warn"
              message={t(ERROR_COPY.KEYCHAIN_FALLBACK_PLAINTEXT)}
              onDismiss={() => setWarnings((w) => ({ ...w, keychainDismissed: true }))}
            />
          ) : null}
          {/* 260926: "Your free play is back", once, after the weekly reset
              lifts a credit wall this profile hit. Cloud accounts only. */}
          {authState.kind === 'signed_in' ? <FreePlayBackBanner /> : null}
          {/* 261110: the own-key monthly spend alert (one line, never blocks). */}
          <SpendAlertBanner />
          {/* 261116: own-key companions not imported, the party is full. */}
          {importPartyFull && authState.kind === 'signed_in' ? (
            <Banner
              kind="info"
              message={t(PARTY_FULL_LINE)}
              action={<FreeSlotButton surface="import_notice" />}
              onDismiss={() => setImportPartyFull(false)}
            />
          ) : null}
          <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
            {!railHidden ? <IconRail /> : null}
            {/*
              Right-side column stacks the active screen and the LogsBar.
              Wrapping the LogsBar inside this column (rather than as a
              sibling of the IconRail+main row) keeps the IconRail at full
              window height when the LogsBar expands — the expansion takes
              from the main content area, not from the rail.
            */}
            {/* Elbow backdrop so the content panel's rounded top-left corner
                reveals the rail/header junction behind it (chrome-blue in light,
                a lighter pocket in dark — see --elbow). Tinted translucent when
                a custom background is active, like the rest of the chrome. */}
            <div style={elbowStyle}>
              <main style={mainStyle}>
                {view.kind === 'auth-choice' && (
                  <AuthChoiceScreen
                    onChooseLocal={() => {
                      // Pitfall A8: api_key.bin OK → home (already onboarded);
                      // else onboarding step 0. An onboarded local user with
                      // skin setup still pending resumes the dedicated step.
                      void (async () => {
                        try {
                          const hasKey = await sei.hasApiKey();
                          if (!hasKey) { navigate({ kind: 'onboarding', isReonboard: false }); return; }
                          const cfg = await sei.getConfig();
                          if (cfg.skin_setup_pending) { navigate({ kind: 'skin-setup' }); return; }
                          navigate({ kind: 'home' });
                        } catch {
                          navigate({ kind: 'onboarding', isReonboard: false });
                        }
                      })();
                    }}
                  />
                )}
                {view.kind === 'onboarding' && (
                  <OnboardingScreen
                    isReonboard={view.isReonboard}
                    signedIn={authState.kind === 'signed_in'}
                  />
                )}
                {view.kind === 'skin-setup' && <SkinSetupScreen />}
                {view.kind === 'home' && <CharactersScreen />}
                {view.kind === 'awaken' && <AwakenScreen />}
                {view.kind === 'add-character' && (
                  <AddCharacterScreen importFirst={view.importFirst === true} />
                )}
                {/* Keyed (261124): Free a slot opens another companion's page on
                    its Danger zone, and the page reads that focus on mount. */}
                {view.kind === 'character' && <CharacterPage key={view.id} id={view.id} />}
                {view.kind === 'chat' && <ChatScreen characterId={view.characterId} />}
                {view.kind === 'voice-call' && (
                  <VoiceCallScreen characterId={view.characterId} />
                )}
                {view.kind === 'draw' && <DrawScreen characterId={view.characterId} />}
                {view.kind === 'settings' && <SettingsScreen />}
                {view.kind === 'credits' && <PlaytimeScreen />}
                {view.kind === 'receipt' && <ReceiptScreen />}
                {view.kind === 'coming-soon' && <ComingSoonScreen />}
                {view.kind === 'unique-reveal' && (
                  <UniqueRevealScreen characterId={view.characterId} />
                )}
              </main>
              {/* 260722 — the app-level call watchdog (renders nothing): the
                  auto-return-to-fullscreen-call behavior when the last game
                  surface closes. In-game call controls live in GameSurface's
                  chrome row; elsewhere the icon-rail badge is the ambient
                  call indicator. */}
              <CallMiniBar />
              {/* 260730 — bottom-right picture-in-picture tile: a live game
                  or call that is not on screen floats here (game replaces
                  call when both are away). */}
              <MiniTile />
              {/*
                LogsBar — quick task 260508-mun item 5. Hidden during
                onboarding and auth-choice (pre-app surfaces).
                ui-A7: ALSO hidden unless the user has explicitly flipped
                the Settings → Show developer console toggle.
              */}
              {devConsoleVisible &&
              view.kind !== 'onboarding' &&
              view.kind !== 'auth-choice' &&
              view.kind !== 'skin-setup' ? (
                <LogsBar />
              ) : null}
            </div>
          </div>
        </div>
      </MacosWindow>
      {/* Task 4 — drives the always-on-top call overlay window (renders nothing;
          pushes call state to main, which owns the overlay window). */}
      <CallOverlayPusher />
      {/* 261110: her voice moves her mouth in her desktop room too (renders nothing). */}
      <SeilinkVoiceRelay />
      {/* Startup popup (261027, replaced the notices inbox). Self-mounting:
          renders nothing until main reports an unshown popup, then waits for a
          calm screen and shows only once the page has really loaded. Mounted
          before every dialog (261029): same z tier, so a dialog opened over it
          comes later in the DOM and lands on top. */}
      <StartupPopup isCalm={popupCalm} />
      {modal?.kind === 'mc-setup' ? (
        <McSetupModal tab={modal.tab} searching={modal.searching} />
      ) : null}
      {modal?.kind === 'summon-conflict' ? (
        <SummonConflictModal
          attemptedName={modal.attemptedName}
          conflictName={modal.conflictName}
          username={modal.username}
        />
      ) : null}
      {/* 260709 — pre-summon disclaimer when the LAN host is modded or Lunar. */}
      {modal?.kind === 'lan-host-warning' ? (
        <LanHostWarningModal
          characterId={modal.characterId}
          warning={modal.warning}
          host={modal.host}
          fromChat={modal.fromChat}
        />
      ) : null}
      {/* 260709 — the world runs an unsupported Minecraft version; the Play
          flow previously failed with no visible feedback. */}
      {modal?.kind === 'unsupported-version' ? (
        <UnsupportedVersionModal characterId={modal.characterId} message={modal.message} />
      ) : null}
      {/* 260720 — a summon died with LAN_NOT_OPEN; numbered open-to-LAN steps. */}
      {modal?.kind === 'lan-not-open' ? <LanNotOpenModal characterId={modal.characterId} /> : null}
      {/* 260806 — the world runs Forge/NeoForge and requires its mods on the
          client, so it kicks Sei. Split out of lan-not-open: the resolution is
          a different world, not a different setting. */}
      {modal?.kind === 'modded-host' ? <ModdedHostModal characterId={modal.characterId} message={modal.message} /> : null}
      {modal?.kind === 'bot-crash' ? <BotCrashModal characterId={modal.characterId} /> : null}
      {/* Game adapters (M0, 260908) — the generic per-game setup window and
          the generic GAME_* error popup for the non-Minecraft bot games. */}
      {modal?.kind === 'game-setup' ? <GameSetupModal game={modal.game} /> : null}
      {modal?.kind === 'game-error' ? (
        <GameErrorModal game={modal.game} characterId={modal.characterId} error={modal.error} message={modal.message} />
      ) : null}
      {/* Phase 18/19 — chat "Play together" surface: the game picker grid
          (per-game info is a hover popup inside it). */}
      {modal?.kind === 'games-picker' ? (
        <GamesPickerModal characterId={modal.characterId} />
      ) : null}
      {/* 260803 — the screen-share source picker, opened from the call
          controls' share button (the games-picker tile is gone). */}
      {modal?.kind === 'share-screen' ? (
        <ShareScreenModal characterId={modal.characterId} game={modal.game} manual={modal.manual} />
      ) : null}
      {/* 260929 — a backseat game tile (Roblox): intro + pick-your-game. */}
      {modal?.kind === 'backseat-game' ? (
        <BackseatGameModal characterId={modal.characterId} gameId={modal.gameId} query={modal.query} />
      ) : null}
      {/* 260721 — launching a game while another one is active: confirm ends
          the previous session via its normal end path, then proceeds. */}
      {modal?.kind === 'cross-launch' ? (
        <CrossLaunchConfirmModal
          characterId={modal.characterId}
          fromId={modal.fromId}
          fromName={modal.fromName}
          toName={modal.toName}
        />
      ) : null}
      {/* The skin-setup onboarding page renders the wizard inline (via
          WizardStepMachine), so suppress the global modal there to avoid a
          double-render. Elsewhere (Settings "Re-run setup") it works as before. */}
      {view.kind !== 'skin-setup' ? <SetupWizardModal /> : null}
      {/* 261017 (issue #46): ChatGPT-plan welcome + usage-limit dialogs. */}
      <ChatgptPlanHost />
      {updatePopup ? (
        <UpdatePopup
          state={updatePopup}
          platform={sei.platform}
          onUpdateNow={() => {
            // Consent to download the optional update. The modal closes right
            // away and the sidebar progress bar takes over at 0%, so the user
            // is back in the app before the first progress tick arrives.
            setUpdatePopup(null);
            useUpdateStore.getState().setDownloading(0);
            void sei.downloadUpdate();
          }}
          onDismiss={() => setUpdatePopup(null)}
        />
      ) : null}
      <UpdatedToast />
      {/* 260810 — phantom-call recovery. Self-mounting: renders null until a
          scan (app mount / after a call or share ends) flags a phantom-call
          session that has not been dismissed. */}
      <RecoveryPrompt />
      {/*
        Phase 11 D-26 — BLOCKING ToS+Privacy acceptance modal. Mounts as the
        LAST modal layer so it overlays every other modal/toast at the same
        z-index when the user is signed in without a current-version
        tos_acceptance row (catch-all for Phase 10 alpha accounts, Google OAuth
        first-time users that bypassed the signup checkbox, and any user signed
        in before a TOS_VERSION bump). On accept, refreshTosStatus() flips
        tosAccepted → true and this conditional unmounts.
        260729: suppressed while Sui's tutorial runs. Onboarding already
        handled ToS (signup checkbox / the scene's own gate); this modal
        appearing there was a stale cache read racing the fire-and-forget
        acceptance insert, and it sat over the tour and froze it.
        handleOnboardComplete re-fetches the status, so a genuinely
        unaccepted user still gets the gate right after the tour.
      */}
      {authState.kind === 'signed_in' && tosAccepted === false && !tutorialActive ? (
        <AcceptToSModal
          onAccepted={() => {
            // Mirror main's privacy re-consent (tos:accept clears
            // analytics_opt_out) so the Settings toggle shows ON without a
            // reload — fix 260720.
            useUiStore.getState().setAnalyticsOptOut(false);
            void refreshTosStatus();
          }}
        />
      ) : null}
      {/*
        260610 — offline-retry notice. Mounts when the ToS status check was
        INCONCLUSIVE (couldn't reach the database) for a signed-in user, in
        place of the blocking legal modal — an already-accepted user launching
        offline used to get re-prompted and then trapped on the duplicate-key
        insert error. Mutually exclusive with AcceptToSModal: tosCheckFailed
        implies tosAccepted === null. Dismissible; auto-retries when the OS
        reports connectivity returning.
      */}
      {authState.kind === 'signed_in' && tosCheckFailed && !offlineDismissed ? (
        <OfflineRetryModal onDismiss={() => setOfflineDismissed(true)} />
      ) : null}
      {/*
        Plan 11-18 (D-20) — one-shot local→cloud migration prompt. Mounts
        only when the auto-mount effect above set autoMigrateOpen true (signed_in
        + tosAccepted + has local-only chars + flag not yet set). Mutually
        exclusive with AcceptToSModal because of the tosAccepted gate.
      */}
      {autoMigrateOpen ? (
        <MigrateLocalCharsModal onClose={() => setAutoMigrateOpen(false)} />
      ) : null}
      {/*
        260603 / 261023 — a sign-in from the anonymous local (own key)
        profile, to a new or existing account: offer to bring its companions
        (characters + memory + onboarding) into the account. onScopeChanged
        sets importOffer; the modal routes onward.
      */}
      {importOfferModal}
      {/*
        Phase 13 — Plan 13-19 (PROXY-06). HardStopModal mounts at the App
        root so the out-of-credits / rate-limited blocking overlay sits
        above every screen and modal layer. Mount is unconditional — the
        component itself reads useCreditsStore.hardStopActive and returns
        null when there's nothing to render, so we don't gate by auth /
        view / ai_backend_kind here (the credits store only emits
        hardStopActive when the cloud-proxy backend is active anyway).
      */}
      <HardStopModal />
      {/* 261207 (T643a): the persona moderation popup (save check + refused interaction). */}
      <PersonaFlaggedModal />
      {/*
        Password-reset (recovery) prompt. Mounts when a reset link has landed a
        recovery session (passwordRecovery flag, set by the auth:password-recovery
        push). Gated on signed_in because the recovery exchange always leaves the
        user signed in; on success or dismissal the modal clears the flag. Highest
        modal z-index (1200) so it sits above AcceptToSModal et al.
      */}
      {passwordRecovery && authState.kind === 'signed_in' ? (
        <SetNewPasswordModal onClose={() => setPasswordRecovery(false)} />
      ) : null}
      {/*
        260728 — Sui's post-onboarding tour. Unconditional mount: the
        component returns null unless useTutorialStore.active. Sits above
        every modal (z 4000) because the games-popup step spotlights the open
        GamesPickerModal.
      */}
      <TutorialOverlay />
      {/* 261105: SeiLink's move-in sheet, room editor and first-link intro (above the tour). */}
      <SeilinkFlowHost />
    </>
  );
}
