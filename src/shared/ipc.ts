/**
 * IPC contract between main, preload, and renderer.
 *
 * Single source of truth: every ipcMain.handle (in src/main/ipc.ts) and every
 * ipcRenderer.invoke (in src/preload/index.ts) imports channel names from
 * `IpcChannel` below. Method signatures imported as `RendererApi`.
 *
 * Sources:
 *   - CONTEXT D-17 (RendererApi shape)
 *   - CONTEXT D-19 (BotLifecycle vocabulary)
 *   - CONTEXT D-22 (LanState variants)
 *   - PATTERNS §src/shared/ipc.ts
 *   - RESEARCH §Pattern 2 (contextBridge contract)
 *   - UI-SPEC §Defaults (channel naming)
 */

import type { FaceCue, FacepackDevInfo, FacepackManifest } from './facepack';
import type { SeilinkDevInfo, SeilinkPack, SeilinkRoomPayload } from './seilinkPack';
import type { RoomState } from './seilinkRoom';
import type { SeilinkAvailability, SeilinkHostStatus, SeilinkOfferVia, SeilinkOpenEditor, SeilinkStageRequest, SeilinkStageResult } from './seilinkHost';
import type { SeilinkEditorEvent, SeilinkEditorSync } from './seilinkTogether';
import type { OpenAtLoginState, OpenAtLoginUiSurface } from './openAtLogin';
import type { RoomDisplayChoices } from './seilinkDisplay';
import type { AnimaCutout, AnimaShownKind, AnimaStatus, AnimaTrigger } from './anima';
import type { AvatarLibraryResult, AvatarLibraryView } from './avatarLibrary';
import type { Live2DParamMap, Live2DParamOverrides } from './live2dParams';
import { z } from 'zod';
import type {
  Character,
  PortraitVersion,
  PrefQuestion,
  Skin,
  SkinSource,
  UserConfig,
  UserPreferences,
  UserPreferencesPatch,
} from './characterSchema';
import type { ErrorClass } from './errorClasses';
import type { OverlayPointerSample } from './overlayPointer';
import type { UiLanguage } from './uiLanguage';
import type { ChatgptSignInResult, ChatgptSignOutResult, ChatgptStatus } from './chatgptPlan';
import type { RegionStatus } from './regionGate';
import type { UsageSummary } from './llmUsage';
import type { PopupAction } from './popupActions';
import type { BackseatEndReasonArg, BackseatStartTrigger, CallEndReason, CaptureFailDetail } from './callEndReasons';
import type { CallInterruptCounts } from './callInterrupts';
import type { CallConnectTiming } from './callConnect';
import type { PersonaAppealResult, PersonaBlockedEvent, PersonaCheckResult, PersonaLabelState } from './personaModeration';
import type { FishAudioResult, FishFailureReason, FishOverrideResult } from './fishVoices';
import type { TtsProvider } from './ttsEngine';
export type { ErrorClass } from './errorClasses';
import type { ChessGameState, ChessDownloadProgress, ChessReplayData } from './chessIpc';
export type { ChessGameState, ChessDownloadProgress, ChessReplayData } from './chessIpc';
import type {
  DrawAiStroke,
  DrawGameState,
  DrawSnapshotRequest,
  DrawStroke,
} from './drawIpc';
export type {
  DrawAiStroke,
  DrawGameState,
  DrawSnapshotRequest,
  DrawStroke,
} from './drawIpc';
import type {
  BackseatLine,
  BackseatMode,
  BackseatSource,
  BackseatState,
  BackseatTick,
  BackseatTickOutcome,
} from './backseatIpc';
export type {
  BackseatLine,
  BackseatMode,
  BackseatSource,
  BackseatState,
  BackseatTick,
} from './backseatIpc';
import type {
  BackseatGameInfo,
  BackseatGameResolveResult,
  BackseatGameSelection,
} from './backseatGames';
export type {
  BackseatGameInfo,
  BackseatGameResolveResult,
  BackseatGameSelection,
} from './backseatGames';
import type { OsPermissionKind, OsPermissionStatus, PermissionResume } from './permissionsIpc';
export type { OsPermissionKind, OsPermissionStatus, PermissionResume } from './permissionsIpc';
import type { McDashboardSnapshot, McDashboardSnapshotPush } from './mcDashboardIpc';
import type { GameId, WorldState, WorldStates, GameDashboardSnapshot } from './gameIpc';
import type { HomeNextStep } from './homeNextStep';
import type { ChatAttachmentRef, ChatAttachmentUpload } from './chatAttachments';
import { StardewIpcChannel, type StardewChooseFolderResult, type StardewGameRunning, type StardewInstallState, type StardewInstallProgressEvent, type StardewLaunchResult } from './stardewIpc';
import { GameIpcChannel } from './gameIpc';
export type { GameId, WorldState, WorldStates, GameDashboardSnapshot } from './gameIpc';
import type { GamePackProgressPush, GamePackState } from './gamePacks';
import type { DstInstallState, DstSurvivorPick } from './dstIpc';
import { DstChannel } from './dstIpc';
export type { GamePackProgressPush, GamePackState } from './gamePacks';
export type {
  McDashboardSnapshot,
  McDashboardSnapshotPush,
  McDashItem,
  McDashMap,
} from './mcDashboardIpc';

/**
 * 260725: runtime Minecraft play mode. Never persisted per character or in
 * config — every summon starts 'proactive'; the in-game control window flips
 * it live. 'reactive' follows instructions only (cheaper: 60s idle cadence +
 * the reactive directive); 'proactive' plays alongside the player (5s idle
 * cadence + the agentic directive).
 */
export type McGameMode = 'reactive' | 'proactive';

/* -------------------------------------------------------------------------- */
/*  Lifecycle / status / log domain types                                     */
/* -------------------------------------------------------------------------- */

export type Unsubscribe = () => void;

/**
 * Renderer-facing bot status surface (used by CharacterPage model row).
 *
 * EVERY variant carries `characterId`. Multiple bots can now be summoned into
 * the same world concurrently, and they all share the single `bot:status` push
 * channel — so a status update must say WHICH character it is about, otherwise
 * the renderer can't route an `idle`/`connecting` transition to the right entry
 * in its per-character `summons` map. (Before multi-summon, `idle`/`connecting`
 * omitted the id because there was only ever one session; that ambiguity is no
 * longer safe.) The renderer keys `useDataStore.summons` by this id.
 */
/**
 * Why a LIVE game session ended (260929), for the `bot_session_ended` analytics
 * event. Stamped by the supervisor on the terminal status (idle or error) when
 * it can tell; src/main/sessionEnd.ts turns a terminal status into event props.
 *   user_stop        the player pressed Stop / Disconnect in the app
 *   companion_quit   the companion called quit() (in game or from chat)
 *   app_quit         Sei was quitting
 *   account_switch   sign-out / account swap tore the session down
 *   kicked           the server kept kicking the bot (or a modded host did)
 *   world_closed     the connection dropped and the world no longer answers
 *   disconnected     the connection dropped; no finer evidence
 *   credits_depleted / rate_limited   the cloud stopped the session
 *   crash            the bot process died unexpectedly
 *   error            any other terminal error (error_class carries it)
 *   bot_exit         the bot process left cleanly with no stop and no error
 *   unknown          a terminal status with no evidence either way
 */
export type SessionEndReason =
  | 'user_stop'
  | 'companion_quit'
  | 'app_quit'
  | 'account_switch'
  | 'kicked'
  | 'world_closed'
  | 'disconnected'
  | 'credits_depleted'
  | 'rate_limited'
  // 261207 (T643a): persona moderation flagged the character on cloud.
  | 'persona_flagged'
  | 'crash'
  | 'error'
  | 'bot_exit'
  | 'unknown';

/** The subset of end reasons a caller can pass to `supervisor.stop()`. */
export type StopReason = Extract<
  SessionEndReason,
  'user_stop' | 'companion_quit' | 'app_quit' | 'account_switch' | 'persona_flagged'
>;

export type BotStatus = BotStatusBase & {
  /**
   * Game adapters (M0, 260908): which game this session is (or was) in.
   * Stamped by the supervisor on every status it emits; absent only on
   * statuses from a main older than this field (treat as 'minecraft').
   */
  game?: GameId;
};

type BotStatusBase =
  // `endReason` (260929): why the session ended, when the supervisor knows.
  // Analytics only; the renderer ignores it.
  | { kind: 'idle'; characterId: string; endReason?: SessionEndReason }
  // 260926: stage 'starting' = the bot process is booting (cold boot can take
  // 20s+ on Windows); 'joining' = booted, connecting to the world. Optional so
  // older senders and tests stay valid; absent reads as 'starting'.
  // 261130: 'waiting_world' = no open world yet (or the live world closed);
  // the companion joins as soon as one opens (src/main/worldWait.ts).
  | { kind: 'connecting'; characterId: string; stage?: 'starting' | 'joining' | 'waiting_world' }
  // `startedAtMs` is the epoch ms when this session's clock started (main and
  // renderer share the system clock). The renderer derives a LIVE uptime from
  // it (Date.now() - startedAtMs) so the status line counts up even though main
  // emits 'online' only once. `uptimeMs` is the elapsed-at-emit snapshot, kept
  // for callers that just want a number without ticking.
  | { kind: 'online'; uptimeMs: number; startedAtMs: number; characterId: string }
  | {
      kind: 'error';
      error: ErrorClass;
      message: string;
      characterId: string;
      /**
       * When set, the session is still LIVE — this error is advisory, not a
       * session end (e.g. a mid-session backend switch to local with no saved
       * key: the bot stays connected in-world and just 401s on LLM calls).
       * Receivers must NOT treat a transient error as a terminal status: do not
       * drop the character from the online/routing set and do not post a
       * "played for X" play-session row. A non-transient error is terminal (the
       * session is gone or was never live).
       */
      transient?: true;
      /**
       * 260720 crash popup: set ONLY by the supervisor's exit handler when a
       * LIVE session (past summon-ready) died spontaneously — nonzero exit
       * code with no stop requested. Pre-summon failures, structured
       * lifecycle errors, and user-initiated stops never carry it. The
       * renderer uses it to open the "Connection lost" crash popup for error
       * classes that have no dedicated surface.
       */
      midSession?: true;
      /**
       * 260929: why a LIVE session ended, when the bot could tell (a kick
       * loop, a world that closed). Analytics only; see SessionEndReason.
       */
      endReason?: SessionEndReason;
      /**
       * 260929: short code for the server's kick reason ('kicked',
       * 'name_taken', 'modded', 'other', ...). Never the raw kick text, which
       * can carry a host-typed message. See kickReasonCode in connect.js.
       */
      kickCode?: string;
    };

/**
 * Phase 15 (D-10 / VIS-03) — the active LLM provider's vision capability,
 * pushed bot→main→renderer over the dedicated `vision:capability` channel.
 *
 * The bot reads `provider.capabilities.vision` (Phase 14 descriptor) on
 * summon-ready and re-emits it on a live backend switch. The renderer holds
 * `visionCapable` in useUiStore so the Settings auto-render toggle (15-05) can
 * disable itself for a non-VLM provider with a REAL signal — not an
 * ai_backend_kind inference and not a deferral. Fail-closed: the store defaults
 * to false until a VLM-backed bot reports true.
 *
 * Deliberately a SEPARATE channel, NOT a new BotStatus variant: the
 * CharacterPage model row consumes BotStatus, so a parallel channel is cleaner
 * and lower-risk than overloading that discriminated union.
 */
export interface VisionCapability {
  visionCapable: boolean;
}

/**
 * china-compat W1 — vision capability of the ACTIVE chat backend, derived
 * from CONFIG (backend kind + provider + model through the shared
 * llmCatalog), not from a live bot session. Pushed main→renderer over
 * `llm:capability` on config changes and backend switches, seeded by the
 * `llm:capability-get` pull. Renderer holds it as useUiStore.llmVision
 * ('yes' | 'no' | 'unknown'); gating of the image surfaces (Draw! tile,
 * backseat entry points) is W9 — this is only the signal. Distinct from
 * VisionCapability above, which is the BOT-session-scoped push.
 */
export interface LlmCapability {
  vision: 'yes' | 'no' | 'unknown';
  /**
   * The active LOCAL model's display id, for the W9 gate copy ("Your current
   * model ({model}) does not support vision."). null for cloud-proxy and for
   * Anthropic BYOK (both always vision-capable, so no gate ever needs it).
   */
  model: string | null;
  /**
   * 261017 (issue #46): the active LOCAL provider kind, null on the cloud
   * backend. Lets surfaces show "Using ChatGPT plan" without reading config.
   * Optional so an older main still type-checks against a newer renderer.
   */
  provider?: string | null;
}

/** llm:list-models — live model listing with the user's own key. `error` is a
 * typed token ('no_api_key' | 'unauthorized' | 'timeout' | 'network' |
 * 'http_<status>' | 'unknown'), never a raw message. */
export interface LlmListModelsResult {
  /** `label` is the provider's display name when it has one (ChatGPT plan). */
  models: Array<{ id: string; vision: 'yes' | 'no' | 'unknown'; label?: string }>;
  error?: string;
}

/** llm:test — a 1-token probe through the main-process provider layer. */
export type LlmTestResult = { ok: true; latencyMs: number } | { ok: false; error: string };

/**
 * LAN world-detection status from the loopback watcher.
 *
 * This describes ONLY whether an open-to-LAN Minecraft world is detected on the
 * machine — NOT whether a companion has joined it. "Connected / not connected"
 * is reserved for the user-facing *companion-in-game* state (BotStatus). Keep
 * this vocabulary about world detection:
 *   - 'open'        → an open-to-LAN world is detected (port + motd known).
 *   - 'closed'      → no open world detected right now.
 *   - 'unavailable' → the OS port-listing tool itself failed (can't tell).
 */
export type LanState =
  | {
      kind: 'open';
      port: number;
      motd: string;
      lastSeenAt: number;
      host?: LanHost;
      /**
       * 260720 diagnostics: MC version name from the status ping (e.g.
       * "1.21.4"; modded servers report loader-flavored strings). Optional and
       * additive — older cached states and test fixtures omit it. Stamped
       * onto the failed-summon diagnostic as mc_version.
       */
      versionName?: string;
      /** 260720 diagnostics: MC protocol number from the status ping (null when
       *  the ping carried none). Stamped as mc_protocol. */
      protocol?: number | null;
    }
  | { kind: 'closed' }
  | { kind: 'unavailable' };

/**
 * Best-effort classification of the Minecraft client hosting the open LAN
 * world (260709). Sei only speaks the vanilla protocol, so a modded or Lunar
 * host warrants a pre-summon disclaimer:
 *   - Forge/NeoForge: the server refuses vanilla clients (260929: blocking).
 *   - Fabric/Quilt: client-side mods (minimaps etc.) are fine, but content
 *     mods make the integrated server refuse vanilla clients.
 *   - Lunar: joins fine, but Lunar loads no third-party mods, so the
 *     CustomSkinLoader pipeline can't show the companion's skin there.
 * Sources: the status-ping JSON (`forgeData` 1.13+ / `modinfo` 1.12-) and the
 * host java process command line (loader main-class / install-path markers).
 * 'unknown' means detection failed, NOT vanilla — no disclaimer is shown.
 */
export type LanHostClient =
  | 'vanilla'
  | 'fabric'
  | 'forge'
  | 'neoforge'
  | 'quilt'
  | 'lunar'
  | 'unknown';

export interface LanHost {
  client: LanHostClient;
  /**
   * Mod count from the Forge/NeoForge status-ping metadata. null = no such
   * metadata (vanilla/Fabric/Lunar pings don't carry it); 0 = metadata present
   * but the list was empty/unparseable (still a Forge-family server).
   */
  forgeModCount: number | null;
  /**
   * 260721 — Sei ships its OWN Fabric setup (the skin-setup wizard installs
   * Fabric Loader + the CustomSkinLoader jar into an isolated gameDir), so a
   * Fabric host is usually OUR OWN doing and must not trigger the modded
   * disclaimer. Main resolves the host java process's `--gameDir` from its
   * command line and scans `<gameDir>/mods/`:
   *   - seiSkinMod    → a CustomSkinLoader jar (the one mod Sei installs) is
   *                     present in the host's mods dir.
   *   - otherModCount → number of OTHER mod jars in that dir; null = the
   *                     mods dir could not be resolved/read (no evidence
   *                     either way). See src/main/hostSetup.ts.
   * Both optional so older cached states / fixtures stay valid.
   */
  seiSkinMod?: boolean;
  otherModCount?: number | null;
  /**
   * 260929 — the host command line names an explicit Forge/NeoForge launch
   * target (`--launchTarget forgeclient`, `--fml.forgeVersion`, the FML
   * tweaker, NeoForge's startup main class). Strong evidence, unlike the
   * substring markers classifyCmdline uses, which can come from an instance
   * name or install path. See hasForgeLaunchTarget in src/main/hostClient.ts.
   */
  forgeLaunchTarget?: boolean;
}

/**
 * Which pre-summon disclaimer (if any) a detected host warrants. 'forge' is
 * the one BLOCKING kind (260929): the modal offers no "Summon anyway".
 */
export type LanHostWarning = 'vanilla' | 'modded' | 'lunar' | 'forge';

/**
 * Pure decision: does this host classification warrant a pre-summon
 * disclaimer? Shared so the renderer gate and tests agree on the mapping.
 *
 * Three-way classification (260721):
 *   - 'vanilla' → host runs plain vanilla Minecraft, i.e. WITHOUT Sei's
 *     Fabric skin setup: the companion joins fine but renders with a default
 *     Minecraft skin (CustomSkinLoader never runs).
 *   - 'forge'   → Forge/NeoForge on STRONG evidence only: the ping's
 *     forgeData / modinfo, or an explicit launch target on the host command
 *     line (forgeLaunchTarget). A Forge/NeoForge classification from weaker
 *     cmdline markers falls to 'modded' so a misread never locks anyone out.
 *     BLOCKING (260929): in practice a Forge-family server rejects Sei's
 *     vanilla-protocol client whatever its mod list (live, 09-22..28: Forge
 *     1.12.2 to 1.21.11 with 0 to 4 mods, every summon kicked or timed out),
 *     so "Summon anyway" only ever bought a failure of up to 30s. The Forge handshake in
 *     src/bot/adapter/minecraft/forgeHandshake.js is an off-by-default spike.
 *   - 'modded'  → Quilt, Forge/NeoForge on weak evidence only, or Fabric
 *     with mod jars BESIDES Sei's skin mod:
 *     server-side-only mods let a vanilla client in, content mods can make
 *     the world refuse it, so this one keeps its "Summon anyway".
 *   - null      → silence. Notably: Fabric with only Sei's skin mod installed
 *     is OUR OWN skin setup, not "modded Minecraft" (the pre-260721 bug
 *     warned users about the very setup our wizard told them to install).
 *     Fabric with NO other-mod evidence (mods dir unreadable/absent) is also
 *     silent: most Sei users got Fabric FROM our wizard, so absent contrary
 *     evidence we assume it is ours.
 */
export function lanHostWarning(host: LanHost | undefined): LanHostWarning | null {
  if (!host) return null;
  if (host.client === 'lunar') return 'lunar';
  if (host.client === 'vanilla') return 'vanilla';
  if (host.client === 'forge' || host.client === 'neoforge') {
    // Hard-block only on strong evidence (260929): the ping's forgeData /
    // modinfo, or an explicit launch target on the command line. A bare
    // marker (e.g. "neoforge" in an instance path) could be a misread, so it
    // gets the soft warning, which keeps "Summon anyway".
    return hasStrongForgeEvidence(host) ? 'forge' : 'modded';
  }
  if (host.client === 'quilt') return 'modded';
  if (host.client === 'fabric') {
    // Fabric is Sei's own loader. Warn only on positive evidence of mods
    // beyond our skin mod; otherwise stay silent (see doc comment above).
    if (host.otherModCount != null && host.otherModCount > 0) return 'modded';
    return null;
  }
  // Cmdline classification failed, but the ping carried Forge metadata
  // (forgeData / modinfo, which only Forge-family servers send) or the
  // command line named a Forge launch target.
  if (hasStrongForgeEvidence(host)) return 'forge';
  return null;
}

/** Strong Forge-family evidence: the status ping or an explicit launch target. */
function hasStrongForgeEvidence(host: LanHost): boolean {
  return host.forgeModCount != null || host.forgeLaunchTarget === true;
}

/** Error class for a summon refused because the host is Forge/NeoForge. */
export const FORGE_HOST_BLOCKED = 'FORGE_HOST_BLOCKED';

/**
 * THE Forge/NeoForge hard-stop check (260929), shared by every summon entry
 * point so they cannot drift: the renderer's Summon button (via
 * lanHostWarning in summonFlow), the chat launch() tool (chatService
 * resolveLaunch) and the supervisor's pre-gate (the backstop for the voice
 * launch honors and anything else that calls summon directly). Returns the
 * loader name for the copy, or null when the host is not blocked. Weak or
 * ambiguous evidence is never blocked here; it gets the soft warning.
 */
export function forgeHostBlock(host: LanHost | undefined): { loader: 'Forge' | 'NeoForge' } | null {
  if (!host || lanHostWarning(host) !== 'forge') return null;
  return { loader: host.client === 'neoforge' ? 'NeoForge' : 'Forge' };
}

/**
 * Plain-words explanation of the Forge block, for the error status and for
 * the companion to relay to the player. No app jargon beyond the launcher
 * profile name the setup wizard creates.
 */
export function forgeHostBlockedMessage(loader: 'Forge' | 'NeoForge'): string {
  return (
    `Sei can't join ${loader} worlds. ` +
    'To play together, open the Sei profile in the Minecraft Launcher, open or create a world there, and open it to LAN.'
  );
}

/** Where a blocked summon attempt came from, for `summon_blocked`. */
export type SummonBlockedPath = 'button' | 'chat' | 'voice';

/**
 * Props for the `summon_blocked` analytics event (260929): one event per
 * summon attempt that a Forge/NeoForge host stopped before anything ran, so
 * the attempts stay visible now that they no longer fail. Built here so the
 * renderer (Summon button) and main (chat/voice launch() tool) cannot drift.
 * `reason` matches the `summon_failed` reason for the same block at the
 * supervisor pre-gate, so the two can be summed without overlap: an attempt
 * is counted by exactly one of them.
 */
export function summonBlockedProps(
  characterId: string,
  host: LanHost | undefined,
  path: SummonBlockedPath,
): Record<string, string> {
  const block = forgeHostBlock(host);
  return {
    character_id: characterId,
    game: 'minecraft',
    reason: FORGE_HOST_BLOCKED,
    loader: block?.loader ?? 'unknown',
    host_client: host?.client ?? 'unknown',
    path,
  };
}

/**
 * Is this a Forge-family host, where a summon that TIMES OUT is best
 * explained by the loader refusing a vanilla client (260929)? Forge or
 * NeoForge on any evidence (a weak-evidence host still summons, so its
 * timeouts land here), or an unclassified host whose ping or command line
 * showed Forge. Fabric with foreign mods and Quilt are NOT included: they
 * often let a vanilla client in, so their timeouts stay generic
 * BOT_START_TIMEOUTs. The supervisor uses it to report a join timeout as
 * MODDED_HOST_REJECTED.
 */
export function isForgeFamilyLanHost(host: LanHost | undefined): boolean {
  if (!host) return false;
  if (host.client === 'forge' || host.client === 'neoforge') return true;
  return lanHostWarning(host) === 'forge';
}

// ── In-app chat (Phase 18/19) ───────────────────────────────────────────────
/**
 * Whether the chat view hides this row: a call row (ChatMessage.voice) other
 * than a line the player typed, or a WorldLink desktop line. Her replies on a
 * call stay hidden even beside a typed line (they are spoken on the call), and
 * `typed` only ever unhides a `user` row. The one rule for the transcript, the
 * roster preview and main's last-message read.
 */
export function chatRowHidden(m: ChatMessage): boolean {
  return (m.voice === true && !(m.typed === true && m.role === 'user')) || m.desktop === true;
}

/**
 * 260705: max characters per outgoing chat message — single source of truth for
 * the chat:send Zod gate (main) AND the composer's maxLength (renderer). The two
 * MUST agree: an over-limit paste passes the composer, renders an optimistic
 * bubble, then dies at the IPC gate pre-persist — the user sees the retryable
 * "try again" failure copy for a rejection that no retry can fix, and the
 * bubble vanishes on reload.
 */
export const CHAT_TEXT_MAX = 4000;

/**
 * Page size for chat transcript reads, shared by main (chat:history /
 * chat:history-before handlers) and the renderer (useChatStore's "has older
 * pages" inference: a full page means there may be more, a short page means the
 * top of the transcript was reached). The on-disk JSONL is never trimmed; the
 * whole history is reachable by paging, this only bounds one read.
 */
export const CHAT_HISTORY_PAGE = 200;

/** A quoted-reply reference (the message this one is replying to). */
export interface ChatReplyRef {
  /** Role of the quoted message's author. */
  role: 'user' | 'companion';
  /** Verbatim text of the quoted message (snapshot at reply time). */
  text: string;
}

/** One persisted chat message. `companion` = the AI; `system` reserved for UI. */
export interface ChatMessage {
  id: string;
  role: 'user' | 'companion' | 'system';
  text: string;
  /** Unix ms. */
  ts: number;
  /** Set when this message is a reply that quotes an earlier one (Discord-style). */
  replyTo?: ChatReplyRef;
  /**
   * Voice calls (260705): true when this message was part of a live voice call
   * (a transcribed utterance or a spoken companion line). Persisted — the
   * model still reads it as conversation history — but HIDDEN in the chat UI:
   * the transcript shows only the "You and X called for Y" row, not a wall of
   * caption spam.
   */
  voice?: boolean;
  /**
   * 261124: a call row the player TYPED (the chat composer mid-call, Backseat
   * included). Still a call row (`voice` stays set: the call accounts for
   * it), but SHOWN in the chat. The hide rule is for captions of speech; a
   * line the player wrote is not a caption, and hiding it made every message
   * typed during a call vanish on send (in-app feedback, Backseat). Only the
   * player's rows carry it: the companion's reply is spoken on the call and
   * stays hidden like every other call line (product call (261124)). See
   * chatRowHidden.
   */
  typed?: boolean;
  /**
   * WorldLink (product call (261116)): a line she said on the desktop as a
   * speech bubble (a click on her, an idle line, a reaction to her room).
   * Persisted so she remembers saying it, but HIDDEN in the chat UI like a
   * voice row: desktop lines stay desktop bubbles.
   */
  desktop?: boolean;
  /**
   * Backseat (260728): a clip the companion saved off the screen share while
   * watching the player. `path` is an absolute path to the .webm under
   * <profileRoot>/clips/<characterId>/; `reason` is the companion's own short
   * phrase for what is in it, shown as the caption. Rendered as a playable
   * card under the line that asked for it.
   */
  clip?: { path: string; reason: string };
  /**
   * T630 (product call (261206)): images / documents the player attached to
   * this message. Only the light reference is persisted (name, kind, size, a
   * small thumbnail for images), never the payload: the content rode the one
   * turn it was sent on, and history, folds and memory see attachmentNote().
   * See shared/chatAttachments.ts.
   */
  attachments?: ChatAttachmentRef[];
  /**
   * 261003b: set on the first companion line spoken from the results of a web
   * lookup (backseat game sessions), with the queries that ran. The chat brain
   * (toMessages) shows the results arriving before that line, so a lookup the
   * companion really did reads differently in its history from a "let me
   * check" it only wrote. Not rendered in the UI.
   * sei#62: the chat and call hop loop sets it too, on the first line after
   * search()/visit() results came back; `pages` are the pages visit() opened.
   */
  lookup?: { queries: string[]; pages?: string[] };
  /**
   * Set on a `system` row that records a finished play session, so the UI can
   * render it with the game icon (Discord-style "You and X played Minecraft for
   * Y"). `text` carries the human-readable line; `event` carries the structured
   * data. Also read by the chat brain (toMessages) as shared history so the
   * companion knows you actually played, not just talked about it.
   * `call` (260705) is the same pattern for a finished voice call ("You and X
   * called for Y"), rendered with a phone icon.
   * A chess row additionally carries `chess` (the recorded moves + result), so
   * the row is clickable and opens a board replay of that game.
   * A game session's row (261113) also carries what happened in it, for the
   * model only: `recap`, the companion's own short recap from the session-end
   * call, or, when there is none, `lines`, the last few lines said in the game
   * (chat/playSummary.ts playStory). The renderer shows `text` either way.
   */
  event?:
    | {
        kind: 'play';
        game: string;
        durationMs: number;
        chess?: ChessReplayData;
        recap?: string;
        lines?: Array<{ who: 'player' | 'you' | 'other'; text: string }>;
      }
    | { kind: 'call'; durationMs: number };
}

/** Result of a chat turn. `launch` is set when the companion called launch(). */
export interface ChatSendResult {
  /**
   * The companion's reply, split into one-or-more messages on blank lines (a
   * paragraph break sends a new message, like double-tapping enter). The renderer
   * reveals them one at a time. Always at least one entry.
   */
  replies: ChatMessage[];
  /**
   * True when the character has a LIVE in-game session and this message was
   * routed INTO that session instead of the standalone chat brain (so the two
   * surfaces share one conversation). The reply then arrives asynchronously over
   * the `chat:message` push, so `replies` is empty and the renderer keeps the
   * typing indicator up until the pushed reply lands.
   */
  routed?: boolean;
  launch?: {
    game: string;
    /**
     * 'summoning' → the bot is joining a LAN world; 'lan-not-open' → could not
     * join; 'waiting' (261130) → no world yet, the bot joins once it opens.
     */
    status: 'summoning' | 'lan-not-open' | 'waiting';
  };
  /**
   * Voice calls (260705): true when the companion called end_call() this turn —
   * it wants to hang up. The renderer speaks the replies (the goodbye) first,
   * then ends the call once the TTS queue drains.
   */
  endCall?: boolean;
  /**
   * Voice calls (260706): the reply was STREAMED live over the `chat:message`
   * push, one sentence at a time, so TTS could start on the first sentence while
   * the rest generated. The renderer must NOT re-append or re-speak `replies`
   * (the push already did, deduped by id) — it uses them only for turn-taking
   * bookkeeping. Absent/false → the classic blocking path (renderer speaks them).
   */
  streamed?: boolean;
  /**
   * 261207 (T643a): the send was refused because this character's persona is
   * flagged and the player is on Sei cloud. Nothing was sent or stored; main
   * already pushed `moderation:persona-blocked` (the popup).
   */
  blocked?: 'persona_flagged';
}

/** One curated-pool voice, renderer-safe (creation-flow voice picker, 260705). */
export interface VoiceInfo {
  /** ElevenLabs voice id (what gets persisted as metadata.voiceId). */
  id: string;
  /** Human display name ("Sarah"). */
  label: string;
  gender: 'male' | 'female' | 'neutral' | string;
  age: 'young' | 'adult' | 'elder' | string;
  tags: string[];
  /** Few-word sound description ("upbeat and cheery, young British"). */
  vibe: string;
}

/**
 * Voice Library voices on Sei cloud (261119, main/voice/libraryVoices.ts):
 * why a pasted voice cannot be used. The first twelve come from the proxy;
 * `no_session` and `rate_limited` are the client's own.
 */
export type LibraryVoiceReason =
  | 'invalid_input'
  | 'not_found'
  | 'pool_voice'
  | 'custom_rate'
  | 'live_moderation'
  | 'short_notice'
  | 'delisted'
  | 'restricted_category'
  | 'daily_limit'
  | 'voice_limit'
  | 'capacity'
  | 'unavailable'
  | 'no_session'
  | 'rate_limited';

/** A Voice Library voice as the picker shows it (no owner id, no URL). */
export interface LibraryVoiceInfo {
  /** Persisted as metadata.voiceId when picked. */
  voiceId: string;
  name: string;
  gender: string | null;
  age: string | null;
  accent: string | null;
  description: string | null;
  /** ElevenLabs has a preview clip (voiceLibraryPreview plays it). */
  hasPreview: boolean;
}

export type LibraryVoiceLookupResult =
  | { ok: true; voice: LibraryVoiceInfo }
  | { ok: false; reason: LibraryVoiceReason };

export type LibraryVoiceAddResult =
  | { ok: true; voice: LibraryVoiceInfo; already: boolean }
  | { ok: false; reason: LibraryVoiceReason };

/** Whether a stored library voice still plays; 'error' = could not ask. */
export type LibraryVoiceStatusResult =
  | { status: 'active' | 'removed'; name: string; gender: string | null }
  | { status: 'pool' | 'unknown' | 'error' };

/**
 * One voice from the user's OWN ElevenLabs account (261019), listed by main
 * with the stored BYOK key (GET /v2/voices). Renderer-safe: no key, no
 * preview URL (main fetches preview bytes itself, see voiceOwnPreview).
 */
export interface OwnVoiceInfo {
  /** ElevenLabs voice id, persisted as metadata.voiceId when picked. */
  id: string;
  /** The name the user gave it in ElevenLabs. */
  name: string;
  /** ElevenLabs category: 'cloned' | 'generated' | 'professional' | ... */
  category: string;
  /** From the voice's ElevenLabs labels, when present. */
  gender?: string;
  age?: string;
  accent?: string;
  description?: string;
  /** ElevenLabs has a ready-made sample for this voice (no synthesis needed). */
  hasPreview: boolean;
}

/**
 * Result of voice:own-list (261019).
 *   - ok:          the list (may be empty).
 *   - unavailable: no ElevenLabs key stored. Since 261020 a CLOUD user's
 *                  optional key lists their own voices too (they speak
 *                  direct with it; Sei's pool stays on the proxy).
 *   - bad_key:     ElevenLabs refused the key (401: wrong key, or a scoped key
 *                  without the Voices read permission).
 *   - error:       network or upstream failure; the built-in list still works.
 */
export interface OwnVoiceList {
  status: 'ok' | 'unavailable' | 'bad_key' | 'error';
  voices: OwnVoiceInfo[];
}

/** One voice:tts-chunk push (streaming TTS, 260705). Exactly one terminal
 * field is eventually sent per stream: done:true after the last chunk, or
 * error (sentinel-prefixed message) on a mid-stream failure. */
export interface VoiceTtsChunkPush {
  streamId: string;
  /** Encoded audio/mpeg bytes (absent on terminal pushes). */
  chunk?: ArrayBuffer;
  done?: boolean;
  error?: string;
}

/** usage:spend-alert push (261110): this month's own-key spend estimate
 * reached the user's alert amount. Only a notice; nothing is blocked. */
export interface SpendAlertPush {
  limitUsd: number;
  spendMonthUsd: number;
}

/** One voice:tts-notice push (260908): local TTS spoke a line with a
 * SUBSTITUTE voice pack because the pack matching the line's language (the
 * conversation language, or the line's own script when it is predominantly
 * Chinese) is not installed. The line still plays; the call UI shows a system
 * notice naming the better-fitting download. Pack ids from
 * src/main/speech/packs.ts ('tts-en' | 'tts-zh'). */
export type VoiceTtsNoticePush =
  | {
      kind: 'substitute-pack';
      characterId: string;
      /** Pack that would fit the conversation language but is not installed. */
      missingPackId: string;
      /** Pack the line was actually spoken with. */
      spokenPackId: string;
    }
  | {
      /** 261020 (T158): a cloud line for the user's OWN ElevenLabs voice was
       * spoken with the character's stand-in Sei voice, because their key is
       * missing ('no-key') or ElevenLabs refused it for that voice. The line
       * still plays; the call UI shows a system notice. */
      kind: 'own-voice-stand-in';
      characterId: string;
      reason: 'no-key' | 'key-invalid' | 'voice-missing' | 'quota' | 'plan';
    }
  | {
      /** 261103: Fish Audio is the chosen local voice but could not speak
       * this line, so the Fast voices spoke it. The line still plays; the
       * call UI shows a system notice once per call. */
      kind: 'fish-fallback';
      characterId: string;
      reason: FishFailureReason;
    }
  | {
      /** 261120: Fish Audio is the chosen cloud voice (Playtime > Sei >
       * Advanced) but could not speak this line, so Sei's voices spoke it. */
      kind: 'fish-cloud-fallback';
      characterId: string;
      reason: FishFailureReason;
    }
  | {
      /** 261102: Kokoro is the chosen local model but could not speak this
       * line (pack not downloaded, or it would not load), so the Fast voices
       * spoke it. The line still plays; the call UI shows a system notice. */
      kind: 'kokoro-fallback';
      characterId: string;
      reason: 'pack-missing' | 'failed';
    }
  | {
      /** 261110: "Sei voices" with the ChatGPT brain could not speak this
       * line, so an on-device voice spoke it (main/voice/tts.ts). */
      kind: 'sei-voices-fallback';
      characterId: string;
      reason: 'no-credits' | 'rate-limited' | 'no-session' | 'failed';
    }
  | {
      /** 261119: the character's Voice Library voice is no longer available
       * on Sei cloud, so a close Sei voice spoke the line. */
      kind: 'library-voice-unavailable';
      characterId: string;
    };

/**
 * One speech pack's state in speech:pack-status / speech:pack-state pushes
 * (260816 local speech — sherpa-onnx model packs, src/main/speech/).
 */
export interface SpeechPackStatePush {
  state: 'absent' | 'downloading' | 'ready';
  /** Download progress in whole percents, present only while downloading. */
  pct?: number;
  /** Archive size in bytes (the download cost to show in prompts). */
  bytes: number;
}

/**
 * The closed emotion vocabulary the avatar system speaks (260804). Import maps
 * a model's expression files onto these by filename keywords; at speech time
 * the spoken line is classified into one (or null) and the overlay applies the
 * mapped expression. Closed on purpose — a model with different expressions
 * still maps INTO this set, so the classifier never has to know the model.
 */
export type AvatarEmotion = 'happy' | 'sad' | 'shy' | 'angry' | 'love' | 'excited' | 'surprised';

/** One expression an imported Live2D model offers (its exp3 display name). */
export interface AvatarExpressionInfo {
  /** Expression name as registered in the normalized model3.json. */
  name: string;
  /** Relative path of the .exp3.json inside the avatar dir. */
  file: string;
}

/** Manifest of a character's imported Live2D avatar model (260804), stored at
 * `<profileRoot>/avatars/<characterId>/manifest.json` alongside the extracted
 * model tree. Since 261106 the store is the local copy of the character's
 * playing model from the avatar library (sei-proxy /avatars/v1): the owner's
 * imports are uploaded, other users download the public ones. A character
 * without one falls back to the face set or the portrait. */
export interface AvatarManifest {
  /** Store format version (2 = ASCII-safe stored paths; v1 stores are lazily
   * re-normalized by main on read). */
  version: number;
  /** Which model format this store holds (260817). Absent = 'live2d' (every
   * store predating the field is a Cubism model). 'rig' = a simple layered
   * rig: a rig.json + aligned PNG layers, rendered by RigView instead of the
   * Cubism pipeline. */
  kind?: 'live2d' | 'rig';
  /** Display name (derived from the model3.json filename). */
  name: string;
  /** Relative path of the (normalized) .model3.json entry file. */
  entry: string;
  importedAt: string;
  /** Total extracted bytes. */
  bytes: number;
  expressions: AvatarExpressionInfo[];
  /** emotion → expression name, auto-mapped at import by filename keywords.
   * Sparse: an unmapped emotion leaves the model on its neutral face. */
  emotions: Partial<Record<AvatarEmotion, string>>;
  /**
   * Persistent accessory toggles (260806): expression name → on. The
   * emotion-UNMAPPED expressions are item toggles (hat, phone, coat...);
   * a true entry keeps that expression's parameter deltas applied every
   * frame, layered under the emotion expressions. Sparse; absent = off.
   */
  accessories?: Record<string, boolean>;
  /**
   * Avatar library link (261106, docs/agents/avatar-library.md): this local
   * model IS the server avatar `avatarId` at content tag `rev` (the row's
   * opaque `rev`, which changes when its bytes do).
   * Absent = a local import not uploaded yet (the owner's next sync uploads
   * it). A new import replaces the manifest, which drops the link.
   */
  library?: { avatarId: string; rev: string };
  /**
   * Which of the model's parameters the views drive (261122,
   * shared/live2dParams.ts): mouth, eyes, head, blink. Resolved once by main
   * at import (and on the first read of an older store). Absent on a rig.
   */
  params?: Live2DParamMap;
  /** Per-role corrections that win over `params` (null = the role is off). Nothing writes it yet. */
  paramOverrides?: Live2DParamOverrides;
  /**
   * Expressions that change nothing (no parameters, or none the model has),
   * left out of `expressions` and `emotions` so no face is a no-op (261122).
   */
  unusableExpressions?: string[];
}

/** One file of a Live2D model bundle, shipped renderer-ward over IPC so the
 * renderer can build in-memory File objects (no file:// fetches, no custom
 * protocol, arbitrary original filenames never become URLs). */
export interface AvatarModelFile {
  /** Posix-style path relative to the avatar dir (matches model3.json refs). */
  path: string;
  bytes: Uint8Array;
}

/**
 * One layer of a simple rig avatar (260817). All pixel values are in the
 * rig's own canvas coordinates; layers are full-canvas images aligned by
 * construction, except `states` patches which draw at `box`.
 */
export interface AvatarRigLayer {
  id: string;
  /** Draw order, ascending. */
  z: number;
  /** Always-drawn image path, relative to rig.json's directory. */
  src?: string;
  /** Two-state patch (blink/talk): image paths relative to rig.json. */
  states?: { open: string; closed: string };
  /** [x0, y0, x1, y1] patch placement for a `states` layer. */
  box?: [number, number, number, number];
  /** 'head' layers translate with the head sway target directly. */
  group?: string;
  /** Fraction of head motion applied to a non-head layer (default 0). */
  sway?: number;
  /** Damped spring follower toward the head target (hair): stiffness k,
   * damping c — the layer lags, overshoots, and re-converges at rest. */
  physics?: { k: number; c: number };
}

/** rig.json — the entry file of a 'rig'-kind avatar zip (260817). */
export interface AvatarRigSpec {
  version?: number;
  /** Display name for the manifest; falls back to the entry directory. */
  name?: string;
  /** [width, height] of the rig canvas every full layer matches. */
  canvas: [number, number];
  layers: AvatarRigLayer[];
}

/** One tile on the always-on-top avatar overlay (260706 as the call overlay;
 * 260804 companions only — the player's own tile is gone, the avatar is the
 * AI's presence, not a mirror). */
export interface CallOverlayParticipant {
  id: string;
  name: string;
  /** The character's `portrait_image` ref, resolved overlay-side via
   * portraitSrc. Fallback when there is no Live2D model (or it fails). */
  portrait: string | null;
  /** Lit with the speaking ring right now (and driving the Live2D mouth). */
  speaking: boolean;
  /** Tile shape from UserConfig.avatar_prefs (260804). Default 'circle'. */
  frame?: 'circle' | 'square';
  /** True disables the talking indicator: no idle dim, no speaking ring. */
  alwaysBright?: boolean;
  /** This character has an imported Live2D model; the overlay renders the
   * live tile (falling back to the portrait until the model is up). */
  live2d?: boolean;
  /** Emotion classified from the line currently being spoken (260804), null
   * when neutral/unknown. The Live2D tile maps it through the manifest's
   * emotion table; the static tile ignores it. */
  emotion?: AvatarEmotion | null;
}

/**
 * Per-character overlay camera (260806): how the character is framed WITHIN
 * its tile. `zoom` multiplies the contain-fit scale (1 = whole model visible);
 * `x`/`y` pan the model as fractions of the tile edge (0 = centered). Written
 * by MAIN into UserConfig.avatar_overlay.cameras (edit-mode wheel/drag in the
 * overlay window streams it up); enriched into the forwarded state.
 */
export interface AvatarCamera {
  zoom: number;
  x: number;
  y: number;
}

/** State of the always-on-top avatar overlay window (main window → main →
 * overlay + caption windows). `enabled` folds together the avatar mode AND
 * the mode's activity condition: the overlay shows iff enabled and there is
 * at least one participant. `cameras` and `captionsOn` are enriched by MAIN
 * from config before forwarding — the main-window pusher never sends them. */
export interface CallOverlayState {
  enabled: boolean;
  participants: CallOverlayParticipant[];
  /** A voice call is live/connecting or a backseat share is running — the
   * overlay shows its mute + captions buttons only then. */
  onCall?: boolean;
  /** Mic mute (useUiStore.callMuted), mirrored so the overlay button lights. */
  muted?: boolean;
  /** The companion line currently/last audibly spoken (caption content). */
  lastSpoken?: string | null;
  /** Which companion said `lastSpoken`. */
  lastSpokenId?: string | null;
  /** MAIN-enriched: per-character tile cameras from config. */
  cameras?: Record<string, AvatarCamera>;
  /** MAIN-enriched: the caption overlay window is enabled. */
  captionsOn?: boolean;
  /** 261031: the app's UI language, so the overlay's button tooltips follow
   * it (the overlay window never boots the App that hydrates the store). */
  lang?: UiLanguage;
}

/**
 * Where a spoken line sits inside its OWN reply (260729). Feeds ElevenLabs'
 * utterance conditioning (main/voice/tts.ts ttsContextFor), which is scoped to
 * one reply: the first line has no `prev`, the last has no `more`, so prosody
 * resets at reply boundaries instead of bleeding across turns. Mirrors the
 * renderer-side SpokenLineContext (lib/voice/voiceBridge.ts) structurally.
 */
export interface SpokenLineContext {
  /** The line of this same reply spoken immediately before this one. */
  prev?: string;
  /** Another line of this same reply is known to follow this one. */
  more?: boolean;
  /**
   * Which turn this line belongs to (260806). When a line with a NEW tag
   * reaches the audio queue while lines with an OLD tag from the same speaker
   * are still queued, the old ones are dropped: the clip already playing
   * finishes (that is the "let the current sentence end" boundary — parts are
   * sentence-sized), then playback jumps to the new turn. Backseat sets it,
   * because its turns outpace TTS playback and the spoken commentary used to
   * drift a full turn behind the screen. Never sent to TTS (renderer strips
   * it before the synthesis call); untagged lines are never dropped.
   */
  turn?: string;
  /**
   * 260925 backseat act: report back whether THIS line was heard in full.
   * Set on a control offer ("want me to ...?"): the offer only becomes
   * answerable once the renderer says the clip played to its end
   * (backseatLineHeard, completed=true). A clip cut off by a barge-in,
   * superseded, deafened, or never synthesized reports completed=false.
   * Never sent to TTS.
   */
  confirmId?: string;
  /**
   * 261010 backseat staleness gate: the capture time of the newest frame the
   * line was written from (BackseatTick.capturedAt). Set only on a backseat
   * line the companion said on her own (start, idle, jolt), never on a reply
   * to the player. The renderer drops such a line instead of playing it when
   * it is both old and the screen has moved on (staleLineVerdict). Never sent
   * to TTS.
   */
  ambientCapturedAt?: number;
  /**
   * 261123 (O5 voice latency): main's wall-clock (Date.now) stamps for the
   * send that produced this line, set on the FIRST streamed line of a voice
   * reply only: when the LLM request went out and when its first reply text
   * token arrived. The renderer's reply clock turns them into the
   * reply_latency phases (lib/voice/replyClock.ts). Never sent to TTS.
   */
  replyTiming?: { llmStartAt?: number; firstTokenAt?: number };
}

/**
 * What the guided first moment offers first (260926, 261023). Backseat (a
 * screen share) is the default; Minecraft leads when a LAN world is already
 * open, and chess when the model cannot see images.
 */
export type FirstMomentGame = 'chess' | 'minecraft' | 'backseat';

/** Options for `chatOpened` (see RendererApi.chatOpened). */
export interface ChatOpenedOptions {
  firstMoment?: { primary: FirstMomentGame };
}

/** A main → renderer chat push (bot reply while in-game, or a system line). */
export interface ChatMessagePush {
  characterId: string;
  message: ChatMessage;
  /**
   * Voice calls (260729): set on the per-sentence pushes of a STREAMED reply,
   * which is the only path a live call takes. The renderer speaks these pushes,
   * and without this it had no way to know a sentence's place in its reply (the
   * prev/more bookkeeping lives in the blocking reveal loop a streamed reply
   * skips), so every clip was synthesized context-free.
   */
  speech?: SpokenLineContext;
}

/** In-app user profile surfaced to the chat + settings. */
export interface UserProfile {
  /** Portrait path ref ('_user.png') or null. Resolve via sei-portrait://. */
  profilePicture: string | null;
  preferredName: string;
  /**
   * 260705: the user's 4-char public handle (profiles.handle, same generator
   * as characters.public_id). Null when signed out / offline / not assigned.
   */
  handle: string | null;
}

/**
 * Startup warnings reported by main on first boot (one-shot query).
 * `keychainFallbackPlaintext` is true when running on Linux with the
 * `basic_text` safeStorage backend (no kwallet/libsecret available) —
 * surfaces as a top-of-window Banner per RESEARCH §Pitfall 3.
 */
export interface StartupWarnings {
  keychainFallbackPlaintext: boolean;
  /** Phase 10: Linux basic_text safeStorage also affects session.bin (Pitfall A2). Same backend signal, different consumer Banner. */
  sessionFallbackPlaintext: boolean;
}

/** Single log line forwarded from utilityProcess stdout/stderr → main → renderer. */
export interface LogEntry {
  timestamp: string;             // ISO; main attaches this when it tees the line
  tag: string | null;            // e.g. "[chat<-]", "[haiku!]"; null when no prefix matches
  message: string;               // raw line text including any prefix
  level: 'info' | 'warn' | 'error';
}

/** Batched log delivery (Pitfall 7 — main coalesces ~50ms / 100 lines per batch). */
export interface LogBatch {
  entries: LogEntry[];
  dropped?: number;              // sentinel when backpressure clipped lines
}

/**
 * 261203 (T615): how the Minecraft bot's Fabric API registry sync went.
 * 'joined' = synced and spawned; 'accepted' = synced, the join failed later;
 * 'refused' = the mods moved vanilla ids, so the bot turned the world down;
 * 'n/a' = the server never asked (vanilla, Forge, older Fabric API).
 * `namespaces` = how many mod namespaces the server's id map named.
 */
export interface FabricSyncOutcome {
  status: 'joined' | 'accepted' | 'refused' | 'n/a';
  namespaces: number | null;
}

/**
 * Internal main↔utilityProcess MessagePort message vocabulary.
 * Renderer never sees these directly — main translates to BotStatus.
 */
export type BotLifecycle =
  | { type: 'init-ack' }
  | { type: 'connected' }
  | { type: 'disconnected'; reason?: string }
  | {
      type: 'error';
      error: ErrorClass;
      message: string;
      retryAfterSeconds?: number;
      /** 260929: set by the Minecraft runtime on a post-spawn terminal drop. */
      endReason?: SessionEndReason;
      kickCode?: string;
      /** 261203: Minecraft Fabric registry sync outcome (summon_failed). */
      fabricSync?: FabricSyncOutcome;
    }
  | { type: 'chat'; from: string; text: string }
  /**
   * Current world action (Party redesign §2/§5): emitted when the brain
   * dispatches a world-acting tool; `name: null` clears it (loop ended). The
   * renderer maps name+args to a verb line ("gathering wood…").
   */
  | { type: 'action'; name: string | null; args?: Record<string, unknown> }
  | { type: 'summon-ready'; fabricSync?: FabricSyncOutcome }
  // 260929: `reason` 'quit' = the companion called quit() and left on its own.
  // 261008: `nextStepHook` = that quit's goodbye carried a next_time hook.
  // 261014: `nextStepLine` = that hook written to the player (Home card).
  // 261020: `nextStepGame` = the game that plan is for (a bot game id or 'none').
  | { type: 'summon-stopped'; reason?: 'quit' | 'stop' | 'error'; nextStepHook?: boolean; nextStepLine?: string; nextStepGame?: string }
  | { type: 'exit'; code: number | null };

/** A main → renderer current-action push (bot:action). */
export interface BotActionPush {
  characterId: string;
  /** Tool name, or null when the action finished/cleared. */
  name: string | null;
  args?: Record<string, unknown>;
  /** Unix ms when main forwarded it. */
  ts: number;
}

/** Last chat line per character for roster previews (chat:previews). */
export interface ChatPreview {
  role: 'user' | 'companion' | 'system';
  text: string;
  ts: number;
}

/* -------------------------------------------------------------------------- */
/*  Skin pipeline + setup-wizard domain types                                  */
/* -------------------------------------------------------------------------- */

/**
 * Outcome of a Minecraft skin generation (261027 lazy skins, main/skinGeneration.ts).
 *  - generated             the Gemini skin came back and is now the character's skin
 *  - insufficient_credits  the proxy refused (402): not enough allowance or credits
 *  - daily_limit           the proxy's per-day skin cap (429)
 *  - failed                anything else (network, Gemini error, unusable image)
 *  - not_signed_in / no_portrait / not_allowed   nothing was attempted
 *  - skipped               ensure only: nothing to do (not pending, or already tried this run)
 * Every outcome but 'generated' leaves the existing skin in place; a character
 * that had none gets the free painted skin.
 */
export type SkinGenOutcome =
  | 'generated'
  | 'insufficient_credits'
  | 'daily_limit'
  | 'failed'
  | 'not_signed_in'
  | 'no_portrait'
  | 'not_allowed'
  | 'skipped';

export interface SkinGenResult {
  outcome: SkinGenOutcome;
  /** The character's skin after the attempt (null when the character is gone). */
  skin: Skin | null;
}

/**
 * A detected Minecraft installation surfaced to the wizard.
 * Source: CONTEXT.md §decisions "Cross-platform paths" + "First-launch wizard scope".
 *
 * Zod-schema asymmetry (260518-o1k T2): the `kind` and `compatibility`
 * fields below ride the main→renderer push channel as plain TS objects;
 * inbound IPC zod-validation in `src/main/ipc.ts` only gates
 * `runWizardInstall` args (sessionId/installIds/skinServerBaseUrl) and
 * `wizardCancel` args (sessionId). The widened McInstall / Wizard*Event
 * unions therefore require NO zod schema changes — they are pure TS
 * contracts. Documented here so a future security pass doesn't conclude
 * the validation step was skipped.
 */
export interface McInstall {
  /** Stable hash of `${kind}:${absolutePath}` — durable across re-detects on the same machine. */
  id: string;
  kind: 'vanilla' | 'curseforge' | 'lunar';
  /** e.g. "Vanilla Launcher" or "Pixelmon · 1.20.1" or "Lunar Client" */
  label: string;
  /** Absolute on-disk path — game dir for vanilla, instance dir for CurseForge. */
  path: string;
  mc_version: string | null;
  loader: 'fabric' | 'forge' | null;
  loader_version: string | null;
  /**
   * Every Minecraft version a `versions/fabric-loader-<loader>-<mc>` profile
   * exists for (260909). Vanilla installs only; CurseForge instances carry
   * one loader per instance and report []. Optional so a renderer can read
   * records from an older main; see shared/mcSetup.ts for the readiness rule.
   */
  fabric_mc_versions?: string[];
  /**
   * Versions whose launcher profile (`fabric-loader-<loader>-<mc>`) has the
   * skin mod in ITS OWN mods folder (260916). The wizard builds one
   * "Sei <version>" profile per version at `<.minecraft>/sei/<version>/`, so
   * readiness is per profile; see shared/mcSetup.ts. Absent when
   * launcher_profiles.json could not be read.
   */
  sei_ready_versions?: string[];
  csl_installed: boolean;
  csl_version: string | null;
  /** True when persisted wizard state previously enabled Sei here. */
  sei_enabled: boolean;
  /**
   * Functional compatibility marker (260518-o1k D3).
   *   - `full`    — wizard can install Fabric + CSL here (vanilla, curseforge).
   *   - `limited` — read-only listing; wizard does NOT install (Lunar Client
   *                 has no user-accessible mods/ — surfaced for UX
   *                 transparency only).
   * Required field; scanners set it on every emission.
   */
  compatibility: 'full' | 'limited';
}

/** Third-party Java launchers the scan detects but cannot set up (261104). */
export type McOtherLauncher = 'prism' | 'multimc' | 'modrinth' | 'atlauncher';

/** One instance of a third-party launcher (detection only; src/main/mcOtherInstalls.ts). */
export interface McOtherInstance {
  launcher: McOtherLauncher;
  /** The instance's folder name, shown in the setup step only (never sent). */
  label: string;
  mc_version: string | null;
  loader: 'vanilla' | 'fabric' | 'quilt' | 'forge' | 'neoforge' | null;
}

/**
 * What the install scan found besides usable installs (261104): third-party
 * launcher instances, a Bedrock install, and whether the official launcher
 * is installed at all. Rides on wizard:detect-installs next to `installs`.
 */
export interface McScanExtras {
  others: McOtherInstance[];
  bedrock: boolean;
  launcherInstalled: boolean;
}

/** openMinecraftLauncher's answer (261104). */
export type OpenLauncherResult = { ok: true; launcher: MinecraftLauncherKind } | { ok: false; reason: 'no_launcher' | 'launch_failed' };

/** Which Minecraft Launcher build Start Minecraft opened. */
export type MinecraftLauncherKind = 'mac' | 'windows' | 'windows-store';

/**
 * Result of startMinecraft (260929): the Sei profile was selected in the
 * launcher (lastUsed = now) and the launcher was opened. The player still
 * presses Play. `alreadyOpen`: the launcher was running, so it keeps its own
 * selection and the player has to pick the profile next to Play.
 */
export type StartMinecraftResult =
  | {
      ok: true;
      profileName: string;
      mcVersion: string;
      launcher: MinecraftLauncherKind;
      alreadyOpen: boolean;
    }
  | {
      ok: false;
      /** no_profile: no Sei-ready profile. no_launcher / launch_failed: the profile is selected but the launcher did not open. */
      reason: 'no_profile' | 'no_launcher' | 'launch_failed';
      profileName?: string;
      detail?: string;
    };

/** Per-install install result returned from runWizardInstall. */
export interface WizardInstallResult {
  installId: string;
  ok: boolean;
  error?: ErrorClass;
  message?: string;
  installedFabricVersion?: string;
  installedCslVersion?: string;
  /** Vanilla-only (260916): the Minecraft version the "Sei <version>" profile was built for. */
  installedMcVersion?: string;
  /**
   * Vanilla-only (260518-o1k T6). Summary of the mod-link pass that ran
   * between the Fabric install and the CSL config write. Absent for
   * curseforge / lunar installs.
   */
  modLinkSummary?: {
    linked: number;
    excluded: number;
    linkedJars: { sourceName: string; strategy: 'link' | 'symlink' | 'copy' }[];
    excludedJars: {
      name: string;
      reason: 'mc-version-mismatch' | 'unparseable' | 'no-metadata' | 'read-error';
      declaredMc?: string;
    }[];
  };
}

/** Persisted wizard state at <userData>/skin-setup-state.json. */
export interface WizardState {
  version: 1;
  hasRunOnce: boolean;
  enabledInstallIds: string[];
  lastRunAt: string | null;
  lastSkinServerPort: number | null;
}

/** Push events emitted while runWizardInstall is in flight. */
export type WizardProgressEvent =
  | { installId: string; stage: 'queued' }
  | { installId: string; stage: 'fabric-downloading'; pct: number }
  | { installId: string; stage: 'fabric-installing' }
  /**
   * 260518-o1k T2: vanilla-only stage that runs between Fabric install and
   * CSL download. `totalEstimate` is null until the orchestrator has
   * `readdir`'d the source mods/ directory; after that it's the count of
   * candidate JARs. `scanned/linked/excluded` are monotonic running counts.
   */
  | {
      installId: string;
      stage: 'mods-linking';
      scanned: number;
      linked: number;
      excluded: number;
      totalEstimate: number | null;
    }
  | { installId: string; stage: 'mod-downloading'; pct: number }
  | { installId: string; stage: 'mod-placing' }
  | { installId: string; stage: 'config-writing' }
  | { installId: string; stage: 'done' }
  | { installId: string; stage: 'failed'; error: ErrorClass; message: string }
  | { installId: string; stage: 'cancelled' };

/**
 * Push events emitted while a persona-expansion LLM call streams during
 * `chars:save` (new-character creation or Edit-modal regeneration).
 *
 * `requestId` correlates the stream to the renderer-side saveCharacter call
 * that started it — mirrors the wizard's `sessionId` routing so two flows (or
 * a stale unmounted screen) can't cross their progress bars. `fraction` is a
 * 0..1 estimate the renderer scales to a 0..100 PercentBar; `section` is a
 * short human label of what the model is currently writing.
 */
export interface ExpansionProgressEvent {
  requestId: string;
  fraction: number;
  section: string;
}

/* -------------------------------------------------------------------------- */
/*  Knowledge (260725)                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Per-character Knowledge: user-provided reference files (imported memories
 * from other platforms, facts about the player) injected into every AI
 * surface — chat, voice, chess, Minecraft bot. Stored under
 * <profileRoot>/knowledge/<characterId>/ (outside the memory dir, so "Reset
 * memory" never wipes it). Content is sanitized plain text only; the manifest
 * meta below is what list/read/add/update return.
 */
export interface KnowledgeEntryMeta {
  id: string;
  title: string;
  /** UTF-8 byte size of the stored content. */
  bytes: number;
  /** ISO timestamp when the entry was added. */
  added: string;
  source: 'upload' | 'text' | 'compacted';
}

/**
 * Total knowledge bytes above which the create flow suggests compaction
 * ("can slow down the AI's responses on calls and in games"). Lives here
 * (not in src/main/knowledge) because both sides need it: the renderer's
 * create-flow gate and main's store import this single definition.
 */
export const KNOWLEDGE_COMPACT_SUGGEST_BYTES = 32 * 1024;

/* -------------------------------------------------------------------------- */
/*  Unique-companion generation (260703 procgen)                              */
/* -------------------------------------------------------------------------- */

/** The single per-slot question asked before generating a unique companion. */
export type UniqueGender = 'male' | 'female' | 'other';

export interface GenerateUniqueInput {
  /** Correlates gen:progress pushes to this invocation (renderer-minted UUID),
   *  mirroring the expansionRequestId pattern on chars:save. */
  requestId: string;
  gender: UniqueGender;
}

/**
 * Result of the full generation pipeline (soulcaster-1 sheet → parallel
 * portrait/skin + persona expansion → save). Resolves only when the character
 * is saved locally (cloud mirror is the standard async syncQueue path).
 */
export type GenerateUniqueResult =
  | { ok: true; characterId: string }
  | {
      ok: false;
      code: 'not_signed_in' | 'slot_limit' | 'daily_limit' | 'generation_failed' | 'network';
      message: string;
    };

/* ── Portrait versions + regeneration (260909) ──────────────────────────── */

/**
 * Snapshot of a character's stored card-image versions. `versions` are the
 * sidecar files `<uuid>-v<n>.png` recorded in metadata.portrait_versions (an
 * unversioned canonical portrait is surfaced as a single virtual 'original'
 * entry whose file is the canonical '<uuid>.png'); `active` is the file whose
 * bytes currently sit on the canonical portrait (the only bytes that are
 * mirrored to the cloud). `regenCount` / `regenLimit` drive the remaining
 * regenerations copy (MAX_PORTRAIT_REGENS).
 */
export interface PortraitVersionsState {
  versions: PortraitVersion[];
  active: string | null;
  regenCount: number;
  regenLimit: number;
}

/**
 * Result of chars:portrait-regenerate. Never throws for expected failures:
 *  - not_signed_in     image generation rides the proxy (JWT-authed) in every
 *                      backend mode, so a signed-out user cannot regenerate
 *  - limit             MAX_PORTRAIT_REGENS reached for this character
 *  - not_found         no such character
 *  - busy              a regeneration for this character is already running
 *  - network / generation_failed   the KusArt round trip failed
 */
export type PortraitRegenResult =
  | { ok: true; state: PortraitVersionsState }
  | {
      ok: false;
      /** 'content_blocked' = the image failed the proxy's content check twice (261130). */
      code: 'not_signed_in' | 'limit' | 'not_found' | 'generation_failed' | 'network' | 'content_blocked';
      message: string;
    };

/**
 * Pipeline stages, in rough order. 'portrait' and 'persona' run in parallel;
 * 'skin' follows 'portrait' (img2skin). Renderer shows these as ritual copy
 * on the generation progress screen.
 */
export type GenStage = 'sheet' | 'portrait' | 'skin' | 'persona' | 'saving';

export interface GenProgressEvent {
  requestId: string;
  stage: GenStage;
  status: 'start' | 'done' | 'error';
  /** Optional human-readable detail (e.g. the error summary for status 'error'). */
  message?: string;
}

/** Result of prefs:get — the questionnaire gates read `needed` / `missing`. */
export interface PrefsGetResult {
  profile: UserPreferences | null;
  /**
   * True when the signed-in user should be shown the first-sign-in
   * questionnaire: either no completed profile anywhere (local or cloud) OR the
   * effective profile still has unfilled answer fields (a brand-new account, a
   * run abandoned partway, or a profile completed before a newer question
   * shipped). Always false when signed out.
   */
  needed: boolean;
  /**
   * 260706: questions the effective profile has no answer for, in ask order.
   * Non-empty even when `needed` is false — a questionnaire completed before
   * a new question shipped (or abandoned partway) reports its gaps here. The
   * "Meet my companion" gate asks these before casting; the App-level Home
   * gate keys on `needed` alone so completed users are never nagged at Home.
   */
  missing: PrefQuestion[];
}

/* -------------------------------------------------------------------------- */
/*  Auth domain types (Phase 10)                                              */
/* -------------------------------------------------------------------------- */

/** Renderer-facing user shape; subset of Supabase's User. */
export interface AuthUser {
  id: string;
  email: string;
  emailVerified: boolean;
  createdAt: string; // ISO 8601
}

/**
 * Top-level auth state. Two-state model per CONTEXT D-06:
 * there is no separate 'signed_out' — the onboarding sign-in card gates the app
 * so 'local' is the resting-state when no session is loaded.
 */
export type AuthState =
  | { kind: 'local' }
  | { kind: 'signed_in'; user: AuthUser };

/** T283: `config:profile-state`, see RendererApi.configProfileState. */
export interface ProfileSetupState {
  returning: boolean;
  preferredName: string;
}

/**
 * 261029 (login lock on restart): main's auth state read on demand, for a
 * renderer that must route before main's first `auth:state` push can be relied
 * on. `scopeReady` is true when the data scope already matches `state` and no
 * switch is pending, so no `app:scope-changed` push is still owed for it.
 * Main answers only after it has loaded the persisted session.
 */
export interface AuthSnapshot {
  state: AuthState;
  scopeReady: boolean;
  /** Main has finished loading the persisted session (false = answered on its time bound). */
  loaded: boolean;
  /**
   * The active profile scope: the account's lowercased user id, or 'local'.
   * Lets a caller check the profile is the account it expects, not just that
   * the scope agrees with whatever main's state is right now.
   */
  scope: string;
}

/**
 * `needsVerification` (260804, PIN migration): Supabase refused the sign-in with
 * `email_not_confirmed`. Per D-04 this is NOT an error — the account exists and
 * the password was right — so it stays on the `ok: true` side. But under the
 * old link flow it was a silent dead end: main returned a bare `{ ok: true }`,
 * no session was issued, and the renderer sat on the form waiting for an
 * auth-state push that could only ever come from clicking the emailed link.
 * With codes there is somewhere to send the user, so main re-sends a code and
 * the renderer opens the verification panel on the typed address.
 */
export type SignInResult =
  | { ok: true; needsVerification?: boolean }
  // 260816 W7 region gate — `region_blocked` is returned BEFORE any Supabase
  // call when the detected IP region is unsupported by Anthropic or Polar
  // (see src/shared/regionGate.ts). Detection fails open: unknown = allowed.
  | { ok: false; code: 'invalid_credentials' | 'invalid_email' | 'network' | 'rate_limited' | 'region_blocked'; message: string };

export type SignUpResult =
  | { ok: true; requiresVerification: boolean }
  // SECURITY (T-10-04 — enumeration resistance): no `email_in_use` variant.
  // Already-registered emails return { ok: true, requiresVerification: true }
  // so an attacker probing signup cannot tell registered from new addresses.
  // See authHandlers.signUpWithPassword for the two detection branches.
  //
  // F-10 (quick/260525-usc) — COPPA DOB age gate. `under_13` is returned
  // BEFORE any Supabase call when the user's self-attested date of birth
  // implies they're younger than 13. The DOB itself is NEVER persisted —
  // we only retain the derived boolean fact `age >= 13`. The renderer's
  // SignInModal shows the message inline via the existing error path.
  //
  // 260603 anti-abuse — `cooldown` is returned BEFORE any Supabase call when
  // the escalating per-device signup cooldown is still in effect (too many
  // signups from this machine recently). `retryAfterMs` lets the renderer show
  // a live countdown. This is friction, not a hard lock — a human spacing
  // signups never hits it.
  | { ok: false; code: 'weak_password' | 'invalid_email' | 'network' | 'under_13'; message: string }
  | { ok: false; code: 'cooldown'; message: string; retryAfterMs: number }
  // 260816 W7 region gate — returned BEFORE any Supabase call (before even the
  // COPPA/cooldown pre-checks) when the detected IP region is unsupported.
  | { ok: false; code: 'region_blocked'; message: string }
  // 260729: NO LONGER PRODUCED. The 260605 honest already-registered surface
  // leaked account existence to anyone typing an address into signup, so an
  // already-registered email now silently sends a password-reset link and
  // returns the same neutral `{ ok: true, requiresVerification: true }` a new
  // signup gets (see alreadyRegisteredResult in authHandlers.ts). The variant
  // stays in the union so renderer branches keep compiling; they are dead.
  | { ok: false; code: 'already_registered'; message: string; provider?: string };

export type OAuthResult =
  | { ok: true }
  // 260816 W7 region gate — `region_blocked` is returned BEFORE the browser
  // opens when the detected IP region is unsupported (fail open on unknown).
  | { ok: false; reason: 'user_cancelled' | 'timeout' | 'browser_closed' | 'google_rejected' | 'exchange_failed' | 'port_collision' | 'network' | 'region_blocked'; message: string };

/**
 * 261023 "Continue with ChatGPT" as a Sei account login
 * (src/main/auth/chatgptAccountLogin.ts). Only these shapes cross IPC: no
 * tokens, no ticket, no code.
 */
export type ChatgptLoginCodeReason = 'existing_account' | 'new_device' | 'unverified_email';

export type ChatgptLoginFailure =
  // The Sei cloud region gate: login() checks it before the browser opens,
  // since this login creates a Sei cloud session (261103, T303).
  | 'region_blocked'
  // 261103 (T303): OpenAI itself refused the caller's region.
  | 'provider_region'
  | 'cancelled'
  | 'denied'
  | 'timeout'
  | 'browser_failed'
  | 'network'
  | 'unavailable'
  | 'no_email'
  | 'account_conflict'
  | 'linked_elsewhere'
  | 'rate_limited'
  | 'token_rejected'
  | 'sign_in_failed'
  | 'invalid_code'
  | 'code_expired'
  | 'not_signed_in';

export type ChatgptLoginResult =
  | { ok: true; kind: 'signed_in'; created: boolean; planEnabled: boolean }
  /** A one-time code went to the account email; redeem it with chatgptLoginVerifyCode. */
  | { ok: true; kind: 'email_code'; emailHint: string; reason: ChatgptLoginCodeReason }
  | { ok: false; reason: ChatgptLoginFailure; message: string };

export type ChatgptLinkResult =
  | { ok: true; planEnabled: boolean; email: string | null }
  | { ok: false; reason: ChatgptLoginFailure; message: string };

/**
 * Settings "Unlink" (261023). `removed` is false when the server had no link
 * (still a success). An older proxy without the route reports 'unavailable'.
 */
export type ChatgptUnlinkResult =
  | { ok: true; removed: boolean }
  | { ok: false; reason: ChatgptLoginFailure; message: string };

export interface ChatgptLoginStatus {
  /** This device knows the signed-in account is linked to a ChatGPT identity. */
  linked: boolean;
  email: string | null;
  /** A login is waiting on its email code. */
  awaitingCode: boolean;
}

export type DeleteAccountResult =
  | { ok: true }
  | { ok: false; code: 'network' | 'edge_function_error'; message: string };

export type ExportDataResult =
  | { ok: true; savedPath: string }
  | { ok: false; code: 'cancelled' | 'network' | 'write_failed'; message: string };

export type ResendVerificationResult =
  | { ok: true }
  | { ok: false; code: 'rate_limited' | 'network'; message: string };

/**
 * Result of redeeming a 6-digit email code (260804).
 *
 * ONE result type covers both kinds of code, because the surface that asks for
 * one cannot know which kind is in the user's inbox. A brand-new signup gets a
 * `signup` code; an address that is ALREADY registered gets a `recovery` code
 * (the silent forgot-password treatment in authHandlers.alreadyRegisteredResult),
 * and the panel shown for the two is deliberately identical — telling them apart
 * in the UI is exactly the account-enumeration leak T-10-04 closed. Main tries
 * both token types and reports which one landed.
 *
 * `recovery: true` means the redeemed code was a recovery token, so the user now
 * holds a recovery session and must choose a new password. Main pushes
 * `auth:password-recovery` for this case as well, so the flag is advisory: the
 * renderer can skip its own "signed in!" chrome, but SetNewPasswordModal is
 * raised by App.tsx's existing subscriber either way.
 *
 * `invalid_code` merges wrong-code and expired-code on purpose: Supabase returns
 * one message ("Token has expired or is invalid") for both, and splitting them
 * would require guessing.
 */
export type VerifyEmailCodeResult =
  | { ok: true; recovery: boolean }
  | { ok: false; code: 'invalid_code' | 'rate_limited' | 'network'; message: string };

/**
 * 261206 email + code login (one flow for sign-up and sign-in). Step 1 asks
 * for a code with `requestEmailCode`; the address may or may not have an
 * account, and nothing here says which (T-10-04 enumeration resistance: a new
 * address and a registered one get the same answer).
 *
 * `cooldownSeconds` is how long the renderer keeps "Send a new code" disabled
 * (Supabase refuses a second email to one address inside smtp_max_frequency,
 * 60 s). `alreadySent` means a code went to this address moments ago and is
 * still good, so the panel moves on to the code step without sending another.
 */
export type EmailCodeRequestResult =
  | { ok: true; cooldownSeconds: number; alreadySent: boolean }
  | {
      ok: false;
      code: 'invalid_email' | 'cooldown' | 'rate_limited' | 'network' | 'region_blocked';
      message: string;
      retryAfterSeconds?: number;
    };

/**
 * Redeeming the code. `needsProfile` means the account is new (it has never
 * accepted the Terms): main holds the session and signs in only after
 * `completeEmailSignup` (date of birth + Terms). Otherwise the session is
 * already live and the auth-state push routes onward.
 *
 * Supabase answers a wrong and an expired code the same way; main calls it
 * `expired_code` only when the code it sent is older than its lifetime.
 */
export type EmailLoginVerifyResult =
  | { ok: true; needsProfile: boolean; isNewUser: boolean }
  | { ok: false; code: 'invalid_code' | 'expired_code' | 'rate_limited' | 'network'; message: string };

export type EmailSignupCompleteResult =
  | { ok: true }
  | { ok: false; code: 'under_13' | 'expired' | 'network'; message: string };

/**
 * Password-reset request result. Neutral by design (T-10-04 enumeration
 * resistance): a valid and an unknown address both return { ok: true }, so the
 * renderer cannot reveal whether an email is registered. `rate_limited` maps the
 * Supabase 429 (email-send rate limit); `network` is the catch-all.
 *
 * `oauth_only` (260605): the address belongs to an OAuth-only account (e.g.
 * Google) with no password identity. Sending a reset link would let the user
 * graft a password onto an account that never had one — so we refuse and point
 * them at their provider instead. `provider` names it (e.g. 'Google').
 */
export type PasswordResetResult =
  | { ok: true }
  | { ok: false; code: 'rate_limited' | 'network'; message: string }
  | { ok: false; code: 'oauth_only'; message: string; provider?: string };

/**
 * Result of setting a new password from SetNewPasswordModal (post-recovery).
 * `not_signed_in` covers the expired-recovery-session case (the user must
 * request a fresh reset link); `weak_password` mirrors the signup classifier.
 */
export type UpdatePasswordResult =
  | { ok: true }
  | { ok: false; code: 'weak_password' | 'not_signed_in' | 'network'; message: string };

/**
 * Phase 11 plan 12 — ToS status returned by IpcChannel.tos.status.
 *
 * `accepted` is tri-state (260610 offline-misfire fix):
 *   - true  → a row matches the active TOS_VERSION + PRIVACY_VERSION
 *   - false → DEFINITIVELY no matching row (query succeeded; user must
 *             accept — App.tsx mounts the blocking AcceptToSModal), or the
 *             user is not signed in
 *   - null  → the check could not reach the database (offline / DNS / timeout);
 *             App.tsx shows the dismissible offline-retry notice instead of
 *             the legal modal
 *
 * `tosVersion` / `privacyVersion` are the ACTIVE constants (not whatever the
 * user accepted) — the blocking modal shows these in its footer.
 */
export interface TosStatus {
  accepted: boolean | null;
  tosVersion: string;
  privacyVersion: string;
}

export type TosAcceptResult =
  | { ok: true }
  | { ok: false; message: string };

/* -------------------------------------------------------------------------- */
/*  Sync queue domain types (Phase 11)                                         */
/* -------------------------------------------------------------------------- */

/**
 * Renderer-facing cloud-sync queue status. Drives the per-card pill (syncing /
 * failed / synced) plus a future global header indicator.
 *
 * `pending` is the count of ops in the queue that have not exceeded
 * MAX_ATTEMPTS yet (still being retried with backoff).
 * `failed` lists ops that have run out of retries — the renderer surfaces a
 * "retry" affordance keyed off `uuid`.
 * `pendingByUuid` maps character.id → 'syncing' | 'failed' so a card can do
 * an O(1) lookup; 'failed' wins over 'syncing' when both somehow exist.
 */
export interface SyncStatus {
  pending: number;
  failed: Array<{ uuid: string; kind: 'upsert' | 'delete'; attempts: number; lastError?: string }>;
  pendingByUuid: Record<string, 'syncing' | 'failed'>;
}

/** Push payload for IpcChannel.sync.statusUpdate (a slim subset of SyncStatus). */
export interface SyncStatusPushEvent {
  pending: number;
  pendingByUuid: Record<string, 'syncing' | 'failed'>;
}

/* -------------------------------------------------------------------------- */
/*  Phase 12 — Browse + moderation + reports domain types                     */
/* -------------------------------------------------------------------------- */

/**
 * A single Browse-tab card payload — main pre-joins everything the renderer
 * needs so the grid renders in one pass without crossing two stores. The
 * `inMyLibrary` predicate is precomputed in the main handler (Researcher
 * correction #4: predicate is "is this in useDataStore.characters", i.e. on
 * local disk) so a fresh-machine user who has signed in but downloaded
 * nothing yet sees no false "Already in My Library" badges.
 */
export interface BrowseEntry {
  id: string;
  name: string;
  /** First ~120 chars of persona_source with ellipsis (D-31d). */
  personaSnippet: string;
  /** "by anonymous" or "by user-<short uuid frag>" per CONTEXT §specifics. */
  creatorLabel: string;
  /** 4-char share code shown beside the name (null for pre-260703 rows). */
  publicId: string | null;
  /**
   * Public Storage URL of the full portrait (Pitfall 11: never round-trip to
   * Mojang here), versioned `?v=<updated_at>` (shared/portraitUrls.ts).
   */
  portraitUrl: string | null;
  /**
   * The small World-grid copy (`<owner>/<id>.thumb.webp`, versioned like
   * portraitUrl). It may not exist yet for an older share: the card falls
   * back to portraitUrl (browseArtSources). Null when there is no portrait.
   */
  thumbUrl: string | null;
  skinUrl: string | null;
  /** ISO timestamp. */
  updatedAt: string;
  /** Precomputed by main handler — true when the character JSON exists on local disk. */
  inMyLibrary: boolean;
  /**
   * How many accounts have this character in their library (cloud
   * `character_library`, aggregate only; product call 261110). 0 when nobody
   * added it, null when unknown (counts RPC not deployed, offline, error).
   */
  addCount: number | null;
}

/**
 * The cloud facts behind a profile's Overview (product call 261110), from
 * chars:overview-info (main/cloud/characterOverview.ts). Every field is
 * best-effort: null = unknown, and the Overview leaves it out.
 */
export interface CharacterOverviewInfo {
  /** The author's public display name; null for your own, built-ins and unnamed authors. */
  creatorName: string | null;
  /** Accounts with it in their library (the World card's number); null when unknown. */
  addCount: number | null;
  /**
   * The curated-pool voice its sample plays (bundled clip, no TTS call).
   * Null for "no voice", or an own ElevenLabs voice you can hear (that one
   * is synthesized through voicePreview with the character id).
   */
  sampleVoiceId: string | null;
}

/**
 * World tab sort (product call 261110). 'popular' (library adds desc) is the
 * default. Applied server-side by `search_public_characters_sorted`; when that
 * RPC is missing main falls back to the old newest-first RPC and reports
 * `sorted: false`, so the renderer sorts the loaded pages itself.
 */
export const BROWSE_SORTS = ['popular', 'recent', 'alpha'] as const;
export type BrowseSort = (typeof BROWSE_SORTS)[number];
export const DEFAULT_BROWSE_SORT: BrowseSort = 'popular';

/** One World page as main returns it. */
export interface BrowsePage {
  entries: BrowseEntry[];
  hasMore: boolean;
  /** True when the server applied `sort`; false = server order is newest first. */
  sorted: boolean;
  /**
   * Shape-only failure class for analytics. 'rpc_failed' = the listing RPC
   * errored (entries is empty). Absent on success.
   */
  failure?: 'rpc_failed';
}

/**
 * Sentinel error codes mirrored from src/main/cloud/cloudErrors.ts. The
 * publish-with-moderation IPC surface exposes only these three to the
 * renderer (raw provider categories never cross the boundary —
 * T-12-07-03). The renderer ERROR_COPY map in Plan 12-10/11 routes by
 * exact match.
 */
export const PUBLISH_MODERATION_CODES = [
  'CLOUD_MODERATION_IMAGE_FLAGGED',
  'CLOUD_MODERATION_PROMPT_FLAGGED',
  'CLOUD_MODERATION_PROVIDER_UNAVAILABLE',
] as const;
export type PublishModerationCode = (typeof PUBLISH_MODERATION_CODES)[number];

/* -------------------------------------------------------------------------- */
/*  Phase 13 — Proxy + billing + credits domain types                          */
/* -------------------------------------------------------------------------- */

/**
 * Subscription tier (260724 weekly-subscription model).
 *
 * Every account is on `free` unless an active subscription says otherwise.
 * Ranked free < quest < party; the rank guard for upgrade resets lives
 * server-side (`usage_periods.max_tier_rank`).
 */
export type PlanTier = 'free' | 'quest' | 'party';

/**
 * Renderer-facing plan + usage snapshot. Read on demand via `creditsGet()`
 * (which reads the `my_plan` view) and pushed via `credits:status:update`
 * after every proxied Anthropic response.
 *
 * A "credit" is a display unit only: 1 credit = 5,000 µ$ = $0.005. The backend
 * meters micro-dollars throughout; credits exist so the UI never shows money.
 *
 *   - `usage_pct`           — weekly ALLOWANCE consumption, 0..100, clamped.
 *                              100 renders red.
 *   - `over_limit`          — allowance exhausted AND no extra credits left.
 *                              Drives the hard stop and the summon gate.
 *   - `resets_at`           — ISO timestamp the weekly allowance rolls over.
 *                              Derived from the account's signup day; a usage
 *                              reset never moves it.
 *   - `extra_credits_*`     — the non-expiring top up bucket, in credits.
 *                              Both 0 when the account never topped up.
 *   - `ai_backend_kind`     — mirrors `apiKeyStore.getAiBackendKind()`; the
 *                              plan UI hides itself when this is 'local'.
 */
export interface CreditsStatus {
  plan: PlanTier;
  /** 0..100, weekly allowance only, clamped. 100 renders red. */
  usage_pct: number;
  /** Allowance exhausted AND no extra credits left. Drives the hard stop. */
  over_limit: boolean;
  /** ISO timestamp the weekly allowance rolls over. */
  resets_at: string;
  /** Top up bucket, in credits (not µ$). Both 0 when never topped up. */
  extra_credits_used: number;
  extra_credits_total: number;
  /** Billing, subscribers only. */
  renews_at: string | null;
  /**
   * ISO date a subscription will END. Set only when the subscription has been
   * cancelled but is still inside its paid period ("to be cancelled") — the
   * user keeps the tier until this date. null for auto-renewing subscribers
   * and non-subscribers.
   */
  ends_at: string | null;
  subscription_status_raw: 'active' | 'cancelled' | 'expired' | 'past_due' | null;
  ai_backend_kind: 'local' | 'cloud-proxy';
  /**
   * 261028: this period's weekly allowance and the usage counted against it,
   * in µ$ (my_plan.allowance_micro / allowance_used_micro, the exact figures
   * behind usage_pct). The allowance is the account's EFFECTIVE one: a change
   * to plan_config applies from each account's next weekly period, so on the
   * 261027 free cut ($0.50 -> $0.15) an account mid-week keeps 500000 until
   * its reset while the pricing catalog already says $0.15. Absent when
   * signed out or when the view predates the columns.
   */
  allowance_micro?: number;
  allowance_used_micro?: number;
  /**
   * Whether the once-per-account feedback reward is still claimable, read from
   * `usage_periods.feedback_reset_at` (null there = unclaimed). `null` here
   * means UNKNOWN: signed out, or the read failed.
   *
   * 260726: the feedback banner used to be gated only on the local
   * `feedback_reward_claimed` mirror in config.json, which is per profile. A
   * fresh profile (or a re-onboard, which writes the flag false) re-offered a
   * reward the SERVER had already recorded as claimed, so the user wrote
   * feedback and only then learned it was spent. The server is the authority;
   * the local mirror now only covers the unknown case.
   */
  feedback_reward_available: boolean | null;
}

/**
 * Subscription state read from the `subscription_status` table (D-46 / D-47).
 * `active` is the derived predicate the UI uses to gate the Unlimited tile
 * cancel/portal-link surface; `status` is the raw enum mirrored from Polar
 * webhook events so settings copy can disambiguate 'cancelled' vs 'expired'
 * vs 'past_due'.
 */
export interface SubscriptionStatusInfo {
  active: boolean;
  // quick/260525-sbo Task 8: 'paused' + 'refunded' added so the renderer
  // can route on the raw LS status (past-due banner, paused banner, etc.)
  // without losing fidelity at the IPC boundary. 'none' is the sentinel
  // for "no row in subscription_status" (never subscribed).
  status: 'active' | 'cancelled' | 'expired' | 'past_due' | 'refunded' | 'paused' | 'none';
  renews_at: string | null;
  ends_at: string | null;
}

/**
 * Push payload for `credits:hard-stop`. Fires when the proxy returns 402: the
 * weekly allowance is spent AND no extra credits remain (`over_limit`). The
 * renderer surfaces the HardStopModal off this event.
 *
 * `reason` is retained for logging fidelity; the modal renders a single state
 * either way (260724 — the daily-dollar rate bucket that produced
 * 'rate_limited' is gone; a 429 can still arrive from the IP gates).
 */
export interface CreditsHardStopEvent {
  reason: 'depleted' | 'rate_limited';
  retry_after_seconds?: number;
}

/**
 * 260725 — server-driven pricing catalog.
 *
 * Read from the proxy's world-readable `plan_config` / `topup_config` tables
 * (the same rows /billing/checkout mints sessions against), so a price,
 * name, blurb or a whole new top up package can be retuned server-side and
 * every up-to-date client repaints without a release. The renderer keeps a
 * bundled copy of the launch catalog (`planCatalog.ts`) as the offline /
 * failure fallback.
 *
 * All prices are integer cents; `*_credits` are display credits
 * (µ$ / 5,000, converted in main). `blurb` null = the renderer derives its
 * default line from the numbers.
 */
export interface CatalogPlan {
  tier: PlanTier;
  name: string;
  price_cents: number;
  weekly_credits: number;
  blurb: string | null;
}
export interface CatalogTopUp {
  /** topup_config row id — passed back verbatim as the checkout `kind`. */
  kind: string;
  name: string;
  price_cents: number;
  credits: number;
  blurb: string | null;
}
export interface PricingCatalog {
  plans: CatalogPlan[];
  topups: CatalogTopUp[];
}

/**
 * Zod-validated argument shapes for the billing IPC channels. Validation
 * lives at the main-process trust boundary (every ipcMain.handle runs
 * `.parse(args)` before dispatch) — see PATTERNS §"Zod validation at every
 * external boundary".
 */
export const ProxyConfigureArgsSchema = z.object({
  kind: z.enum(['local', 'cloud-proxy']),
});
/**
 * 260724: `quest` / `party` are the monthly subscriptions; `topup_small` /
 * `topup_large` are one-time extra-credit packages. Grant amounts live in the
 * proxy's `topup_config` table, never in client code.
 *
 * 260725: an open string (bounded like the proxy's own shape guard) rather
 * than a closed enum — the sellable SKUs are DB rows now, and the top up
 * surface paints packages from the server catalog, so a package added after
 * this client shipped must still pass the boundary. The proxy remains the
 * authority on what is actually purchasable (unknown kinds get 400).
 */
export const CreditsCheckoutArgsSchema = z.object({
  kind: z.string().min(1).max(64),
  /**
   * 261122: the app surface the purchase started from (CheckoutSource), sent
   * to the proxy (Polar checkout metadata) and on checkout_opened /
   * checkout_open_failed. A short slug; optional so older callers still parse.
   */
  source: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/).optional(),
});

/**
 * 261122: where a checkout started, i.e. how the user reached the plan page
 * (or its top up packages): the usage-limit popup, Settings, the rail, or
 * anything else ('pricing_page').
 */
export type CheckoutSource = 'cap_popup' | 'settings' | 'nav' | 'pricing_page';
/**
 * 260724: change the tier of an EXISTING subscription (a Polar subscription
 * update, not a fresh checkout). Upgrades additionally reset weekly usage
 * server-side, guarded by `max_tier_rank` so a downgrade/re-upgrade round trip
 * inside one window grants no second reset.
 */
export const CreditsChangePlanArgsSchema = z.object({
  tier: z.enum(['free', 'quest', 'party']),
});
/**
 * quick/260525-sbo Task 3 — auto-renewal consent gate.
 *
 * The renderer hands main a consent_version (= TOS_VERSION at click-time) so
 * the Edge Function can stamp it on the immutable subscription_consents row.
 * Bounded at 64 chars to match the Edge Function's defensive shape gate.
 */
export const RecordConsentArgsSchema = z.object({
  consent_version: z.string().min(1).max(64),
});

/**
 * 260706 — in-app feedback submission. `email` is optional; blank/omitted
 * means the user chose to stay anonymous (the proxy then stores user_id NULL).
 * `claimReward` marks the one-time reward submission; the proxy resets the
 * account's weekly usage at most once per account (260724 — it used to be a
 * credit grant).
 */
export const FeedbackSubmitArgsSchema = z.object({
  body: z.string().min(1).max(4000),
  email: z.string().max(320).optional(),
  claimReward: z.boolean().optional(),
  /** 261109: analytics only, never sent to the proxy. Which form sent it, and
   *  (Suggest a game) whether the "already works in Sei" hint showed. */
  form: z.enum(['suggest_game']).optional(),
  gameHintShown: z.boolean().optional(),
});

/**
 * 260706 — in-app companion report. `reasons` carries keys from the proxy's
 * REPORT_REASONS allowlist (the proxy re-validates; unknown keys are a 400).
 */
export const ReportSubmitArgsSchema = z.object({
  reasons: z.array(z.string().min(1).max(64)).min(1).max(8),
  comment: z.string().max(2000).optional(),
  characterPublicId: z.string().max(64).optional(),
  characterName: z.string().max(120).optional(),
});

/* -------------------------------------------------------------------------- */
/*  Preload-exposed RendererApi                                                */
/* -------------------------------------------------------------------------- */

/**
 * The shape of `window.sei` in renderer code.
 * Preload (src/preload/index.ts) uses `contextBridge.exposeInMainWorld('sei', api)`
 * with `api: RendererApi`. Main registers ipcMain.handle for every request/response method.
 */
export interface RendererApi {
  // Bot supervision (request/response with timeouts — main enforces).
  // `stop(id)` stops one summoned character; `stop()` (no id) stops every
  // active session (used by sign-out / account-swap teardown).
  summon(characterId: string, game?: GameId): Promise<void>;
  stop(characterId?: string): Promise<void>;

  // Game adapters (M0, 260908) — the game-neutral world + dashboard surface.
  // See src/shared/gameIpc.ts. Minecraft keeps onLan/getLanState/lanCheckNow
  // and the mcDashboard* members; these carry the per-game unions.
  onWorldState(cb: (state: WorldState) => void): Unsubscribe;
  getWorldStates(): Promise<WorldStates>;
  worldCheckNow(game: GameId): Promise<WorldState>;
  gameDashboardGet(characterId: string): Promise<GameDashboardSnapshot | null>;
  gameDashboardSetWatching(characterId: string, watching: boolean): Promise<void>;
  onGameDashboardSnapshot(cb: (s: GameDashboardSnapshot) => void): Unsubscribe;
  gameSetPaused(characterId: string, paused: boolean): Promise<boolean>;
  gameSetMode(characterId: string, mode: McGameMode): Promise<boolean>;

  // Don't Starve Together (game-adapters M2, 260908) — see src/shared/dstIpc.ts.
  /** Detect the game + helper mod (re-applies modsettings.lua when found). */
  dstInstallState(): Promise<DstInstallState>;
  /** Copy the helper mod from the game pack into the game and force-enable it. */
  dstInstall(): Promise<DstInstallState>;
  /** Open steam://rungameid/322330 (after re-applying the enable). */
  dstLaunch(): Promise<void>;
  /** macOS only: open System Settings > Privacy & Security > App Management (260909). */
  dstOpenAppManagement(): Promise<void>;
  /** The character's survivor, derived by the character on first use. */
  dstSurvivorGet(characterId: string): Promise<DstSurvivorPick>;
  /** Override (prefab) or forget (null) the survivor pick. */
  dstSurvivorSet(characterId: string, prefab: string | null): Promise<DstSurvivorPick>;
  /** Push: install progress while dstInstall runs. */
  onDstInstallProgress(cb: (state: DstInstallState) => void): Unsubscribe;

  // Character CRUD
  listCharacters(): Promise<Character[]>;
  getCharacter(id: string): Promise<Character | null>;
  // 260516-0yw: saveCharacter now returns the persisted Character so the
  // renderer can pick up the LLM-generated persona.expanded after main
  // ran the expansion call.
  // 260517-frz: optional { skipExpansion } lets the renderer hand main a
  // manually-edited persona.expanded and skip the LLM regeneration. When
  // omitted/false, main regenerates expanded from persona.source as before.
  // `expansionRequestId`: opaque renderer-generated id (e.g. crypto.randomUUID())
  // that tags the streaming ExpansionProgressEvent ticks so the caller can
  // filter progress for THIS save. Ignored when skipExpansion is true (no LLM
  // call runs). When omitted, expansion still runs/streams but emits no ticks.
  // `expandOnly` (261120): expand and return the result WITHOUT saving it (the
  // caller writes the persona onto the then-current row itself).
  saveCharacter(
    character: Character,
    options?: { skipExpansion?: boolean; expansionRequestId?: string; expandOnly?: boolean },
  ): Promise<Character>;
  deleteCharacter(id: string): Promise<void>;
  resetMemory(id: string): Promise<void>;

  // 260725 Knowledge — user-provided reference files injected into every AI
  // surface (chat / voice / chess / Minecraft bot). All parsing + sanitizing
  // happens in main (knowledgeExtract); the renderer only ships raw bytes and
  // renders plain text. Errors carry user-facing messages.
  /** Validate + extract text from an uploaded file (.md/.txt/.text/.docx). */
  knowledgeExtract(args: { name: string; bytesBase64: string }): Promise<{ title: string; content: string }>;
  knowledgeList(characterId: string): Promise<KnowledgeEntryMeta[]>;
  knowledgeRead(characterId: string, entryId: string): Promise<{ meta: KnowledgeEntryMeta; content: string } | null>;
  knowledgeAdd(
    characterId: string,
    entry: { title: string; content: string; source?: 'upload' | 'text' },
  ): Promise<KnowledgeEntryMeta>;
  knowledgeUpdate(
    characterId: string,
    entryId: string,
    patch: { title?: string; content?: string },
  ): Promise<KnowledgeEntryMeta>;
  knowledgeDelete(characterId: string, entryId: string): Promise<void>;
  /** LLM-compact ALL entries into one (replaces the stored set; copies only, originals untouched). */
  knowledgeCompact(characterId: string): Promise<KnowledgeEntryMeta>;

  // Phase 11 D-28 — portrait pipeline (file-on-disk, not inline data URL).
  /** Write portrait bytes for a character and return the path reference ('<uuid>.png'). */
  charsApplyPortrait(args: { characterId: string; bytesBase64: string; format: 'png' | 'jpeg' | 'webp' }): Promise<string>;
  /** Clear portrait_image and delete the on-disk file (ENOENT-tolerant). */
  charsRemovePortrait(characterId: string): Promise<void>;

  // 260909 — card-image versions + regeneration (owned characters only).
  /** List the stored portrait versions + which one is active. */
  charsPortraitVersions(characterId: string): Promise<PortraitVersionsState>;
  /**
   * Generate a new portrait from the character's sheet / persona, store it as
   * the next sidecar version and make it active (copied onto the canonical
   * portrait, which triggers the cloud mirror). ~10-60s. Single-flight per
   * character in main; never throws for expected failures.
   */
  charsPortraitRegenerate(characterId: string): Promise<PortraitRegenResult>;
  /** Make a stored version the active portrait (copies its bytes onto the canonical file). */
  charsPortraitSelect(args: { characterId: string; file: string }): Promise<PortraitVersionsState>;
  /** 261110: creator name, library add count and game looks for the profile Overview. Never throws. */
  charsOverviewInfo(characterId: string): Promise<CharacterOverviewInfo>;

  // Phase 11 D-16 — toggle public/private visibility of a character. Refuses
  // when the character is a bundled default. Triggers the standard cloud-mirror
  // upsert via saveCharacter under the hood.
  charsSetShared(args: { id: string; shared: boolean }): Promise<void>;

  /**
   * 260729 — save the character's full portrait art to disk. Opens a native
   * save dialog; resolves the written path, or null when the user cancels or
   * the character has no portrait art.
   */
  charsExportPortrait(characterId: string): Promise<string | null>;

  /**
   * Pre-flight daily character-creation quota check (MAX_CREATIONS_PER_DAY,
   * local rolling-24h log — all backends, BYOK included). Called before
   * entering the new-character flow so a maxed-out user sees a "come back
   * tomorrow" modal instead of failing mid-flow. Best-effort — returns
   * { blocked:false } on any error; the chars:save create path enforces.
   */
  checkCreateQuota(): Promise<{ blocked: boolean; resetsAt: string | null }>;

  // Phase 11 plan 17 — fetch the UUID set of the signed-in user's cloud
  // characters. Used by useCloudCharactersStore to drive the "LOCAL ONLY"
  // chip on CharacterCard. Returns { ids: [], ok: true } when signed-out;
  // { ids: [], ok: false } on a listMyCharacters failure so the renderer
  // can preserve its prior cloudIds set instead of flashing every char as
  // LOCAL ONLY during a transient outage (HR-01).
  charsListCloud(): Promise<{ ids: string[]; ok: boolean }>;

  // Phase 11 plan 19 (D-19) — cache-on-demand sync surface. openPrepare
  // ensures a character is hydrated to local disk BEFORE the renderer
  // navigates into it; listMerged returns the local + cloud union with a
  // per-row source annotation so HomeScreen can render cloud-only entries.
  charsOpenPrepare(uuid: string): Promise<void>;
  charsListMerged(): Promise<{
    characters: Array<{ id: string; name: string; is_default: boolean; source: 'local' | 'cloud' | 'both' }>;
  }>;
  /** Re-add a bundled default to the library (clears it from removed_default_ids). */
  charsRestoreDefault(id: string): Promise<void>;
  /**
   * Add a non-default World character to the user's library: download +
   * cache locally (cacheOnDemand) AND add the id to
   * UserConfig.added_world_ids so HomeGrid / IconRail surface it on Home
   * even though the character's owner !== currentUserId.
   */
  charsAddToLibrary(id: string): Promise<void>;
  /**
   * Remove a foreign-owned World character from the user's library: drop the
   * id from UserConfig.added_world_ids AND wipe the local cache (JSON +
   * portrait + skin + memory dir). Does NOT touch the cloud row — the user
   * doesn't own it. Use chars:delete for self-owned characters.
   */
  charsRemoveFromLibrary(id: string): Promise<void>;

  // Phase 11 — cloud-sync queue surface for the per-card pill driver.
  /** Snapshot of pending + failed cloud ops. */
  syncStatus(): Promise<SyncStatus>;
  /** Force a retry of a single op (resets attempts, schedules nextAttemptAt=now). */
  syncRetry(uuid: string): Promise<void>;
  /** Subscribe to sync:status:update pushes — returns the unsubscribe fn. */
  onSyncStatusUpdate(cb: (status: SyncStatusPushEvent) => void): Unsubscribe;

  // User config + secret
  getConfig(): Promise<UserConfig>;
  /**
   * T283: whether the active profile was set up before. `returning` is true
   * when the config names the player, or when it has no name but the profile
   * shows earlier setup (a recovered config, quarantined copies, a backup
   * with a name, chat transcripts or memories). `preferredName` is the name
   * after main's cloud read-back for an account profile ('' when none).
   */
  configProfileState(): Promise<ProfileSetupState>;
  saveConfig(config: UserConfig): Promise<void>;
  saveApiKey(plaintext: string): Promise<void>;
  hasApiKey(): Promise<boolean>;

  // --- Product analytics (260707) ---
  /**
   * Fire-and-forget product-analytics event. No-op in main when the user has
   * opted out or no ingestion key is baked in. Props must be scalar
   * (string/number/boolean/null) — main sanitizes and drops anything else, so
   * NEVER pass chat/persona text or other free-form content.
   */
  track(event: string, props?: Record<string, string | number | boolean | null>): void;
  /** Read the persisted analytics opt-out flag (Settings toggle state). */
  getAnalyticsOptOut(): Promise<boolean>;
  /** Persist the analytics opt-out flag; takes effect immediately. */
  setAnalyticsOptOut(optOut: boolean): Promise<void>;

  // --- In-app chat (Phase 18/19) ---
  /** Load a character's persisted chat transcript (most recent CHAT_HISTORY_PAGE rows). */
  chatHistory(characterId: string): Promise<ChatMessage[]>;
  /**
   * Load the page of up to CHAT_HISTORY_PAGE transcript rows immediately BEFORE
   * the message with id `beforeId` (infinite scrollback). Returns [] when
   * `beforeId` is the oldest row or is not found (e.g. transcript was reset).
   */
  chatHistoryBefore(characterId: string, beforeId: string): Promise<ChatMessage[]>;
  /** Send a chat message; returns the companion reply (+ launch signal if the companion launched a game).
   * `voicePeers` (multi-companion voice, 260706): names of the OTHER companions
   * on the same call, so the reply is framed for a group call. Absent = solo.
   * `interrupted` (261112): this voice line cut the companion off; `line` is
   * what she was saying. Only an in-game companion uses it (deliverSeiChat). */
  chatSend(args: {
    characterId: string;
    text: string;
    replyTo?: ChatReplyRef;
    voicePeers?: string[];
    interrupted?: { line: string };
    /** 261124: typed in the chat composer (not a transcribed utterance). On a
     *  call the player's line stays visible (ChatMessage.typed); the reply is
     *  spoken and hidden. */
    typed?: boolean;
    /** T630: images / docs attached in the composer (shared/chatAttachments.ts).
     *  Typed chat only; main drops them on a call or a routed game turn. */
    attachments?: ChatAttachmentUpload[];
  }): Promise<ChatSendResult>;
  /**
   * Multi-companion voice (260706): silently record a line spoken on the call
   * into `characterId`'s transcript WITHOUT generating a reply, so a companion
   * that is not the one responding still has the context when its turn comes.
   * `from` is 'player' (recorded verbatim) or a companion name (recorded as
   * "(Name, on the call): ..."). Voice-flagged, so hidden from the chat view.
   */
  voiceObserve(args: { characterId: string; from: string; text: string }): Promise<void>;
  /**
   * Always-on-top call overlay (260706). The main window pushes the overlay's
   * desired state on every change (call membership, who is speaking, the
   * settings toggle); main spawns/positions/tears down the overlay window and
   * forwards the state to it. No-op when disabled with no participants.
   */
  voiceOverlaySet(state: CallOverlayState): Promise<void>;
  /** Subscribe (overlay window only) to overlay-state pushes from main. */
  onVoiceOverlayState(cb: (state: CallOverlayState) => void): Unsubscribe;
  /**
   * Pull the current overlay state (overlay window only, on mount). The seed
   * push can land before the overlay page subscribes; pulling right after
   * subscribing closes that race so the overlay never stays blank.
   */
  voiceOverlayGetState(): Promise<CallOverlayState | null>;
  /**
   * Import a Live2D model zip for a character (260804). Main extracts,
   * validates, normalizes (expression registration + EyeBlink group) and
   * stores it under the profile's avatars dir; returns the manifest.
   */
  avatarImport(characterId: string, zipBytes: ArrayBuffer): Promise<AvatarManifest>;
  /**
   * Download the character's CLOUD-hosted avatar zip (metadata.avatar, see
   * cloudAvatarOf in characterSchema) and import it into the local store —
   * same pipeline as avatarImport, but main resolves the URL itself from the
   * character row (the renderer never picks what main fetches). Throws when
   * the character has no cloud avatar or the download/import fails.
   */
  avatarDownload(characterId: string): Promise<AvatarManifest>;
  /** The character's imported avatar manifest, or null. */
  avatarGet(characterId: string): Promise<AvatarManifest | null>;
  /** Delete the character's imported Live2D model. */
  avatarRemove(characterId: string): Promise<void>;
  /** The model bundle files, for building in-memory File objects. */
  avatarModelFiles(characterId: string): Promise<AvatarModelFile[]>;
  /** Flip a persistent accessory expression toggle (260806). Returns the
   * updated manifest (also broadcast on onAvatarManifest), or null when the
   * character has no imported model. */
  avatarSetAccessory(
    characterId: string,
    name: string,
    on: boolean,
  ): Promise<AvatarManifest | null>;
  /**
   * Avatar library (261106, docs/agents/avatar-library.md): the character's
   * server-stored avatars with their public locks and default. `sync` (the
   * owner's card image and local model go up, a public model comes down)
   * runs when the edit modal or the Avatar tab opens; plain reads use the
   * main-side cache. Never throws: state 'none' when there is no library.
   */
  avatarLibraryList(characterId: string, opts?: { sync?: boolean; fresh?: boolean }): Promise<AvatarLibraryView>;
  /** Owner: add an image (png/jpeg/webp bytes) as a portrait avatar. */
  avatarLibraryAddImage(characterId: string, bytes: ArrayBuffer, name: string | null): Promise<AvatarLibraryResult>;
  /** Owner: add a Live2D/rig zip as an avatar (imports it locally first, then uploads it). */
  avatarLibraryAddModel(characterId: string, zipBytes: ArrayBuffer): Promise<AvatarLibraryResult>;
  /** Owner: flip an avatar's public lock and/or make it the default. 409s come back as an error code. */
  avatarLibrarySetFlags(
    characterId: string,
    avatarId: string,
    flags: { is_public?: boolean; is_default?: boolean },
  ): Promise<AvatarLibraryResult>;
  /** Owner: delete an avatar. */
  avatarLibraryRemove(characterId: string, avatarId: string): Promise<AvatarLibraryResult>;
  /** Anyone: their own pick of which avatar plays (null = the owner's default). */
  avatarLibraryPick(characterId: string, avatarId: string | null): Promise<AvatarLibraryResult>;
  /** Push: a character's library view changed (any window). */
  onAvatarLibrary(cb: (update: { characterId: string; view: AvatarLibraryView }) => void): Unsubscribe;
  /** Subscribe to avatar manifest changes (any window). Live Live2D views use
   * it to re-apply accessory toggles without reloading the model. */
  onAvatarManifest(
    cb: (update: { characterId: string; manifest: AvatarManifest | null }) => void,
  ): Unsubscribe;
  /** Mouth-level sample for the audible companion (main window → overlay). */
  avatarOverlayLevel(characterId: string, level: number): Promise<void>;
  /** Subscribe (overlay window only) to relayed mouth-level samples. */
  onAvatarOverlayLevel(cb: (sample: { id: string; level: number }) => void): Unsubscribe;
  /** Overlay window only: pointer entered/left overlay chrome — make the
   * window clickable / restore click-through. */
  avatarOverlayInteractive(interactive: boolean): Promise<void>;
  /**
   * Overlay window only: WINDOW resize. Streams the desired tile HEIGHT
   * (`size`) and WIDTH (`width` — free-form since 260807, absent keeps the
   * current width) while dragging a corner handle (anchor = the corner that
   * stays fixed; 'center' kept for programmatic use); `commit` persists the
   * final geometry. The wheel does NOT come here anymore — it zooms the
   * character within the tile (avatarOverlayCamera, 260806).
   */
  avatarOverlayResize(args: {
    size: number;
    width?: number;
    anchor: 'tl' | 'tr' | 'bl' | 'br' | 'center';
    commit?: boolean;
  }): Promise<void>;
  /** Overlay window only: hold-to-drag WINDOW move stream (screen-space
   * deltas from the pointer-down; mirrors avatarCaptionMove). Available in
   * view mode too since 260806 — the drag button is ordinary chrome, not an
   * app-region (an app-region swallows pointer events, which broke the
   * per-region interactivity tracking). */
  avatarOverlayMove(args: {
    phase: 'start' | 'move' | 'end';
    dx?: number;
    dy?: number;
  }): Promise<void>;
  /** Overlay window only: subscribe to the polled cursor position, normalized
   * to [-1, 1] around the overlay window's center (x right, y UP — the
   * focusController's frame). Main polls only while a Live2D tile shows; the
   * gaze cursor-follow mode treats a stale feed as "wander instead". */
  onAvatarOverlayCursor(cb: (pt: { x: number; y: number }) => void): Unsubscribe;
  /** Overlay window only (261029): subscribe to the polled pointer in
   * window-local DIPs ({inside, x, y}; see shared/overlayPointer.ts). Main
   * polls whenever the overlay is up, for every tile kind, so hover chrome
   * (the edit pencil) works even where the OS does not forward mouse moves
   * into the click-through window. Pushed every tick while inside, once on
   * leaving. */
  onAvatarOverlayPointer?(cb: (sample: OverlayPointerSample) => void): Unsubscribe;
  // ── Facepack pilot (261028, dev flag only; see src/main/facepack/) ──
  facepackInfo?(): Promise<FacepackDevInfo>;
  facepackManifest?(id: string): Promise<FacepackManifest | null>;
  facepackFile?(id: string, path: string): Promise<Uint8Array | null>;
  facepackForCharacter?(characterId: string): Promise<string | null>;
  facepackOpenPreview?(): Promise<boolean>;
  onFaceCue?(cb: (cue: FaceCue) => void): Unsubscribe;
  // ── SeiLink room (261104; see src/main/seilink/) ──
  seilinkDevInfo?(): Promise<SeilinkDevInfo>;
  seilinkPacks?(): Promise<SeilinkPack[]>;
  seilinkRoomGet?(characterId: string): Promise<SeilinkRoomPayload>;
  seilinkRoomSet?(characterId: string, state: RoomState): Promise<SeilinkRoomPayload>;
  onSeilinkRoomChanged?(cb: (characterId: string) => void): Unsubscribe;
  seilinkOpenPreview?(): Promise<boolean>;
  /** Desktop host: she moves in, her room becomes the wallpaper (SeiLink available: a supported install or the dev flag). */
  /** M4: `firstRoom` = the move-in sheet just set up her first room (analytics only). */
  /** 261119: `entrance: 'first_link'` when the first-link intro plays with this start (it shows her coming in). */
  seilinkHostStart?(characterId: string, opts?: { firstRoom?: boolean; entrance?: 'first_link' }): Promise<SeilinkHostStatus>;
  seilinkHostStop?(opts?: { reason?: 'link_failed' }): Promise<SeilinkHostStatus>;
  seilinkHostStatus?(): Promise<SeilinkHostStatus>;
  /** 261107: the profile's Idle lines toggle; writes seilink_deafened (inverted). Resolves with the new state. */
  seilinkSetIdleLines?(on: boolean): Promise<boolean>;
  onSeilinkHostStatus?(cb: (status: SeilinkHostStatus) => void): Unsubscribe;
  /** She was clicked on the desktop: open her chat (characterId). */
  onSeilinkOpenChat?(cb: (characterId: string) => void): Unsubscribe;
  /** M4: whether this install can run the desktop host. */
  seilinkAvailability?(): Promise<SeilinkAvailability>;
  onSeilinkAvailability?(cb: (a: SeilinkAvailability) => void): Unsubscribe;
  /** M4: the dock's edit button: open her room editor. 261106: also the offer's "Decorate together"; `desktop` = on the desktop stage. */
  onSeilinkOpenRoomEditor?(cb: (req: SeilinkOpenEditor) => void): Unsubscribe;
  /** 261106: the desktop stage (the first-link intro, the room editor on the desktop). Main window only. */
  seilinkStage?(req: SeilinkStageRequest): Promise<SeilinkStageResult>;
  /** 261106: the desktop shows her new blank room: offer to decorate it together. */
  seilinkOffer?(characterId: string, via: SeilinkOfferVia): Promise<{ shown: boolean }>;
  /** 261105 Anima: SeiLink opened for her; bake/download her face set in the background (src/main/anima/). */
  seilinkAnimaPrepare?(characterId: string, trigger: AnimaTrigger): Promise<AnimaStatus>;
  seilinkAnimaStatus?(characterId: string): Promise<AnimaStatus>;
  onSeilinkAnima?(cb: (status: AnimaStatus) => void): Unsubscribe;
  /** What a RoomAvatar ended up showing for her (analytics only). */
  seilinkAnimaShown?(characterId: string, kind: AnimaShownKind): void;
  /** 261118: the cloud's clean cut-out of her picture (no face to animate), or null. Any build, like facepackForCharacter. */
  seilinkAnimaCutout?(characterId: string): Promise<AnimaCutout | null>;
  /** 261110: a companion's voice (TTS) started or stopped here; main relays it to her desktop room when she is the one there. */
  seilinkVoice?(characterId: string, speaking: boolean): void;
  /** 261105: the companion room editor opened or closed (one token per session); she may react to the edits. */
  seilinkEditorSession?(phase: 'open' | 'close', token: string, characterId: string): void;
  /** 261105 (T336): decorating together. The editor's unsaved room, and main's events for it. */
  seilinkEditorSync?(sync: SeilinkEditorSync): void;
  onSeilinkEditorEvent?(cb: (ev: SeilinkEditorEvent) => void): Unsubscribe;
  /** 261107: "Open on login" (packaged macOS / Windows with WorldLink; `supported` false elsewhere). */
  seilinkLoginItemGet?(): Promise<OpenAtLoginState>;
  seilinkLoginItemSet?(enabled: boolean, surface: OpenAtLoginUiSurface): Promise<OpenAtLoginState>;
  /** 261206 (T631): the room display picker's rows and preselection (shared/seilinkDisplay.ts). */
  seilinkDisplayChoices?(): Promise<RoomDisplayChoices>;
  /** 261206: remember the picked display (`null` = dismissed). False for a key that is not connected. */
  seilinkDisplayChoose?(key: string | null): Promise<boolean>;
  /** 261206: the picker came up (analytics). */
  seilinkDisplayPickerShown?(): void;
  /**
   * Overlay window only (260806): stream a character's tile camera (zoom +
   * pan within the tile) while edit-mode wheel/drag adjusts it; `commit`
   * persists it to config (avatar_overlay.cameras, main-owned).
   */
  avatarOverlayCamera(args: {
    id: string;
    zoom: number;
    x: number;
    y: number;
    commit?: boolean;
  }): Promise<void>;
  /** Overlay window only: edit mode entered/left (forwarded to the caption
   * window so its edit chrome follows the avatar's pencil). */
  avatarOverlayEditing(editing: boolean): Promise<void>;
  /** Overlay window only: the mute button — main relays to the main window,
   * which flips useUiStore.callMuted (the mic's single source of truth). */
  avatarOverlayMuteToggle(): Promise<void>;
  /** Main window: subscribe to overlay mute presses relayed by main. */
  onAvatarMuteRequest(cb: () => void): Unsubscribe;
  /** Overlay window only (261030): the interrupt button — main relays to the
   * main window, which runs useVoiceStore.interrupt (the barge-in cut). */
  avatarOverlayInterrupt(): Promise<void>;
  /** Main window: subscribe to overlay interrupt presses relayed by main. */
  onAvatarInterruptRequest(cb: () => void): Unsubscribe;
  /** Overlay window only: toggle the caption overlay window → new enabled. */
  avatarOverlayCaptionsToggle(): Promise<boolean>;
  /** Caption window only: corner-resize stream/commit (anchor = the corner
   * that stays fixed, mirroring avatarOverlayResize). */
  avatarCaptionResize(args: {
    width: number;
    height: number;
    anchor: 'tl' | 'tr' | 'bl' | 'br';
    commit?: boolean;
  }): Promise<void>;
  /** Caption window only: edit-mode drag-anywhere move stream. */
  avatarCaptionMove(args: {
    phase: 'start' | 'move' | 'end';
    dx?: number;
    dy?: number;
  }): Promise<void>;
  /** Caption window only: bump the fixed caption font size → the new px. */
  avatarCaptionFont(delta: 1 | -1): Promise<number>;
  /** Caption window only: subscribe to the avatar overlay's edit-mode flag. */
  onAvatarCaptionEditState(cb: (editing: boolean) => void): Unsubscribe;
  /** Caption window only: initial {editing, fontSize} pull on mount. */
  avatarCaptionGet(): Promise<{ editing: boolean; fontSize: number }>;
  /**
   * Signal that the chat surface was opened for a character. Main decides whether
   * a first-meeting greeting fires (any companion kind, empty transcript, never
   * chatted) and returns any greeting replies to append; returns [] otherwise.
   * Safe to call on every empty-history open — main no-ops when ineligible.
   *
   * `opts.firstMoment` (260926): this open is the guided first moment right
   * after onboarding, so the greeting also ends by inviting the player to the
   * given game (the renderer shows the matching buttons under it). Ignored
   * when the greeting itself is ineligible.
   */
  chatOpened(characterId: string, opts?: ChatOpenedOptions): Promise<ChatMessage[]>;
  /**
   * Last chat line per character (Party redesign §2) — the roster "lastline"
   * preview without loading full transcripts. Keys are character ids; missing
   * key = no messages yet.
   */
  chatPreviews(): Promise<Record<string, ChatPreview>>;
  /**
   * Subscribe to chat messages pushed OUTSIDE a send() round-trip: the live
   * game bot replying to a routed message, and "joined/left your world" system
   * lines. The renderer appends them to the transcript (deduped by id).
   */
  onChatMessage(cb: (push: ChatMessagePush) => void): Unsubscribe;
  /**
   * 261013 (T119): the Home "up next" card. For each given character id, its
   * latest unexpired, unconsumed "Plan for next time" (or else its newest
   * active goal). Ids with nothing to show are missing from the map.
   */
  homeNextSteps(characterIds: string[]): Promise<Record<string, HomeNextStep>>;
  /** Push: a character's card may have changed (plan saved, tagged or used up). */
  onHomeNextStepChanged(cb: (push: { characterId: string }) => void): Unsubscribe;

  // --- Chess minigame (260710) --- see src/shared/chessIpc.ts for the state
  // model + reveal/interrupt protocol. All methods are character-scoped (one
  // game per character at a time).
  /** Start (or resume) a game. Rejects with CHESS_ERR_MC_ACTIVE while summoned. */
  chessStart(characterId: string, opts?: { playerColor?: 'w' | 'b' | 'random' }): Promise<ChessGameState>;
  chessGetState(characterId: string): Promise<ChessGameState | null>;
  /** Player move in UCI. ok:false = rejected (not your turn / illegal). */
  chessMove(characterId: string, uci: string): Promise<{ ok: boolean; error?: string; state: ChessGameState }>;
  chessResign(characterId: string): Promise<ChessGameState>;
  chessOfferDraw(characterId: string): Promise<ChessGameState>;
  chessRespondDraw(characterId: string, accept: boolean): Promise<ChessGameState>;
  chessRematch(characterId: string): Promise<ChessGameState>;
  /** Close the game (panel dismissed). Unfinished games end 'abandoned'. */
  chessEnd(characterId: string): Promise<void>;
  /** The pending AI move finished presenting (text printed / TTS drained). */
  chessAckReveal(characterId: string, uci: string): Promise<ChessGameState>;
  /** Full-state pushes on every game change (AI thinking, moves, offers, end). */
  onChessState(cb: (state: ChessGameState) => void): Unsubscribe;
  /** First-run engine model download progress (status 'preparing'). */
  onChessDownload(cb: (p: ChessDownloadProgress) => void): Unsubscribe;

  // --- Draw! minigame (260727) --- see src/shared/drawIpc.ts for the state
  // model, the word-visibility rule and the AI stroke playback protocol.
  /** Open the surface at the setup screen. Rejects with DRAW_ERR_MC_ACTIVE while summoned. */
  drawOpen(characterId: string): Promise<DrawGameState>;
  /** Start a game with the chosen round count (1-5). */
  drawStart(characterId: string, rounds: number): Promise<DrawGameState>;
  /** Back to the setup screen, keeping the last round count preselected. */
  drawNewGame(characterId: string): Promise<DrawGameState>;
  /** Choose one of `wordChoices` and begin the player's drawing turn. */
  drawPickWord(characterId: string, word: string): Promise<DrawGameState>;
  drawGetState(characterId: string): Promise<DrawGameState | null>;
  /** The player lifted the pen. Ignored unless it is their turn to draw. */
  drawStroke(characterId: string, stroke: DrawStroke): Promise<void>;
  /** Stroke eraser: remove one whole stroke. */
  drawErase(characterId: string, strokeId: string): Promise<void>;
  /** A chat line. Also the guess channel while the character is drawing. */
  drawChat(characterId: string, text: string): Promise<void>;
  /** Answer to a draw:snapshot-request. */
  drawSnapshot(requestId: string, dataUrl: string): Promise<void>;
  /** Write the gallery PNG to Downloads; resolves with the saved path. */
  drawSaveGallery(characterId: string, pngDataUrl: string): Promise<string>;
  /** Close the game. Unfinished games are recorded 'abandoned'. */
  drawEnd(characterId: string): Promise<void>;
  /** Resume a game paused by a usage limit (260730): re-arms the turn clock. */
  drawResume(characterId: string): Promise<void>;
  /**
   * End a game paused on the credit wall (260926): straight to the gallery
   * with the drawings so far, recorded as reason 'credit_wall'.
   */
  drawFinish(characterId: string): Promise<DrawGameState | null>;
  onDrawState(cb: (state: DrawGameState) => void): Unsubscribe;
  onDrawAiStroke(cb: (s: DrawAiStroke) => void): Unsubscribe;
  onDrawSnapshotRequest(cb: (r: DrawSnapshotRequest) => void): Unsubscribe;

  // --- OS permission flows (260929) --- see src/shared/permissionsIpc.ts.
  /** Current OS access status for the microphone or (macOS) Screen Recording. */
  permissionsStatus(kind: OsPermissionKind): Promise<OsPermissionStatus>;
  /** macOS: show the system mic prompt if never answered. True when granted. */
  permissionsRequestMic(): Promise<boolean>;
  /** Open the OS Settings page for this permission. False when there is none. */
  permissionsOpenSettings(kind: OsPermissionKind): Promise<boolean>;
  /** macOS: re-list sources to see whether Screen Recording is on now. */
  permissionsProbeScreen(): Promise<boolean>;
  /**
   * Remember to reopen the share picker if Sei restarts in the next few
   * minutes. Main refuses kind 'call' here: a call resume dials on boot, so
   * only permissionsRelaunch (the player's restart click) may write one.
   */
  permissionsArmResume(resume: PermissionResume): Promise<void>;
  permissionsClearResume(): Promise<void>;
  /** One-shot read of the resume flag at boot (null when none or expired). */
  permissionsTakeResume(): Promise<PermissionResume | null>;
  /** "Restart Sei and continue": arm the resume flag, then relaunch. */
  permissionsRelaunch(resume: PermissionResume): Promise<void>;

  // --- Backseat (260728) --- see src/shared/backseatIpc.ts for the tick
  // model, the image-grid geometry and the authority split. The renderer owns
  // capture; every model call happens in main.
  /** Shareable windows and screens for the source picker. `thumbnails:
   *  false` (261004) skips the bitmaps, for the auto-share watch, which only
   *  needs the titles and asks every few seconds. */
  backseatSources(opts?: { thumbnails?: boolean }): Promise<BackseatSource[]>;
  /** Begin watching. Rejects with BACKSEAT_ERR_MC_ACTIVE while summoned.
   *  `game` (260929): set when the share came from a backseat game tile;
   *  main looks the game up itself and adds it to the prompt. */
  backseatStart(
    characterId: string,
    sourceId: string,
    sourceName: string,
    mode: BackseatMode,
    game?: BackseatGameSelection,
    /** 261023 (analytics): what started the share. */
    trigger?: BackseatStartTrigger,
  ): Promise<BackseatState>;
  /** 260929: a pasted game link (one game) or a search (a list). Never rejects
   *  for a lookup failure; that is a typed result. */
  backseatGameResolve(gameId: string, input: string): Promise<BackseatGameResolveResult>;
  /** 260929: popular experiences for the pick step (live, cached). */
  backseatGamePopular(gameId: string): Promise<BackseatGameInfo[]>;
  /** 260929: full details for one experience, or null. */
  backseatGameDetails(gameId: string, universeId: number): Promise<BackseatGameInfo | null>;
  backseatGetState(characterId: string): Promise<BackseatState | null>;
  /** Raise a tick. Main decides whether it becomes a spoken line. */
  /** Resolves at once for every tick but the opening look ('start'), which
   *  resolves with its outcome when its turn is over (261023). */
  backseatTick(tick: BackseatTick): Promise<BackseatTickOutcome | undefined>;
  /** macOS only: start the bundled system-audio tap; PCM arrives on
   *  onBackseatPcm. Null when the tap cannot run on this machine. */
  backseatAudioStart(): Promise<{ sampleRate: number; channels: number } | null>;
  backseatAudioStop(): Promise<void>;
  /** One short line naming what is on the shared surface right now (260804):
   *  the window's current title, or for a whole-screen share the title of
   *  whatever is frontmost. Null when it cannot be read. */
  backseatShareLabel(sourceId: string): Promise<string | null>;
  /** 261123: whether a window source is minimized right now (Windows only;
   *  null anywhere it cannot be read). Asked only after capture refused it. */
  backseatWindowMinimized(sourceId: string): Promise<boolean | null>;
  /** Abort the in-flight backseat turn (the player barged in over it). */
  backseatInterrupt(characterId: string): Promise<void>;
  /** 260925 act: whether the line pushed with SpokenLineContext.confirmId played to its end. */
  backseatLineHeard(args: { characterId: string; confirmId: string; completed: boolean }): Promise<void>;
  backseatSetPaused(characterId: string, paused: boolean): Promise<void>;
  /** Answer to a backseat:clip-request; null when no segment was available. */
  backseatSaveClip(characterId: string, requestId: string, webmBase64: string | null): Promise<void>;
  /** Open a saved clip in the OS player (the chat clip card's click action). */
  backseatRevealClip(clipPath: string): Promise<void>;
  /** `reason` (261023): why the share ended, for backseat_ended. Main
   *  validates it (callEndReasons.ts); a missing one is 'unspecified'. */
  backseatEnd(characterId: string, reason?: BackseatEndReasonArg, captureDetail?: CaptureFailDetail): Promise<void>;
  onBackseatState(cb: (state: BackseatState) => void): Unsubscribe;
  onBackseatLine(cb: (l: BackseatLine & { characterId: string }) => void): Unsubscribe;
  onBackseatClipRequest(cb: (r: { characterId: string; requestId: string }) => void): Unsubscribe;
  /** Tap PCM relay (macOS): raw interleaved Float32 LE, whole frames. */
  onBackseatPcm(cb: (chunk: ArrayBuffer) => void): Unsubscribe;

  // --- Minecraft dashboard (260721) --- see src/shared/mcDashboardIpc.ts for
  // the snapshot model. Character-scoped; live only while summoned.
  /** Latest telemetry snapshot, or null when there is no live session. */
  mcDashboardGet(characterId: string): Promise<McDashboardSnapshot | null>;
  /** Visibility hint: the bot samples the minimap only while true. */
  mcDashboardSetWatching(characterId: string, watching: boolean): Promise<void>;
  /** Telemetry pushes (~every 2s while watching, plus on action change). */
  onMcDashboardSnapshot(cb: (s: McDashboardSnapshotPush) => void): Unsubscribe;

  // --- Game packs (260908) --- see src/shared/gamePacks.ts for the contract
  // and src/main/games/packs.ts for the store. A game adapter's runtime
  // (Minecraft: mineflayer, minecraft-data, prismarine-viewer, gl, ...) is a
  // download on first use, not part of the installer.
  /** Current state of one game's pack (never touches the network). */
  gamePackState(game: GameId): Promise<GamePackState>;
  /**
   * Start (or join) the download + install of one game's pack. Resolves with
   * the state once the job settles (`ready`, or `error` carrying
   * GAME_PACK_DOWNLOAD_FAILED); never rejects on a download failure so the
   * card can render the retry from the returned state. Progress arrives on
   * onGamePackProgress while it runs.
   */
  gamePackEnsure(game: GameId): Promise<GamePackState>;
  /** Push: every state change of any game's pack (downloading ticks, ready, error). */
  onGamePackProgress(cb: (push: GamePackProgressPush) => void): Unsubscribe;

  // --- Stardew Valley (game-adapters M1, 260908) --- src/shared/stardewIpc.ts
  /** Fresh detection: game folder, SMAPI, the Sei companion mod, its config. */
  stardewInstallState(): Promise<StardewInstallState>;
  /**
   * Install SMAPI (downloaded from its GitHub release at install time) and
   * place the companion mod; progress arrives on onStardewInstallProgress.
   * Rejects with an Error whose message starts with the ErrorClass
   * (GAME_NOT_INSTALLED / SMAPI_INSTALL_FAILED / GAME_INSTALL_FAILED).
   */
  stardewInstall(): Promise<StardewInstallState>;
  /** Start the game through SMAPI (no-op with a message when it is already running). */
  stardewLaunch(): Promise<StardewLaunchResult>;
  /**
   * 261104: pick the game folder when the scan found none. Validated by the
   * game files being present (an Xbox `XboxGames\Stardew Valley` pick
   * resolves to its Content folder), saved, then a fresh detection.
   */
  stardewChooseFolder?(): Promise<StardewChooseFolderResult>;
  /** 261104: is the game running, and through SMAPI? (the "mod never answered" hint). */
  stardewGameRunning?(): Promise<StardewGameRunning>;
  onStardewInstallProgress(cb: (ev: StardewInstallProgressEvent) => void): Unsubscribe;
  /**
   * 260725 play/pause: freeze/resume the in-game brain. Paused: no game LLM
   * calls, in-flight actions abort-frozen; on a live voice call only voice
   * lines reach the model, carrying a short paused notice instead of any
   * Minecraft context. Runtime-only (never persisted). Resolves false when
   * there is no live session.
   */
  mcSetPaused(characterId: string, paused: boolean): Promise<boolean>;
  /**
   * 260725 runtime game mode. 'proactive' (default at every summon): the AI
   * plays alongside you. 'reactive': follows instructions only, cheaper.
   * Runtime-only (never persisted). Resolves false when there is no live
   * session.
   */
  mcSetMode(characterId: string, mode: McGameMode): Promise<boolean>;

  // --- Voice calls (260705) ---
  /**
   * Synthesize a companion's spoken line in its assigned ElevenLabs voice.
   * Resolves to encoded audio bytes (audio/mpeg) for renderer playback. Main
   * resolves the character's voice (metadata.voiceId, with a deterministic
   * fallback assignment for pre-voice characters) and routes through the Sei
   * proxy with the Supabase JWT — the ElevenLabs key never reaches the client.
   * Rejects with sentinel-prefixed messages: VOICE_NO_SESSION (signed out),
   * VOICE_RATE_LIMITED (daily voice allowance), VOICE_NOT_CONFIGURED,
   * VOICE_TTS_FAILED.
   */
  voiceTts(args: { characterId: string; text: string; more?: boolean; prev?: string }): Promise<ArrayBuffer>;
  /**
   * Text-chat "Read replies aloud" (T630): one line, synthesized like voiceTts
   * but never with Sei's cloud voices (main refuses that route with
   * VOICE_CLOUD_BLOCKED until the proxy meters TTS). Resolves, never rejects,
   * with the provider main actually used.
   */
  voiceChatTts(args: { characterId: string; text: string; more?: boolean; prev?: string }): Promise<
    { ok: true; audio: ArrayBuffer; provider: TtsProvider } | { ok: false; error: string; provider: TtsProvider }
  >;
  /**
   * Can read-aloud speak for this companion without Sei's cloud voices?
   * `wanted`: the toggle is on, so a refusal is reported once per run
   * (chat_read_aloud_suppressed).
   */
  voiceChatReadAloudRoute(args: { characterId: string; wanted?: boolean }): Promise<{
    allowed: boolean;
    provider: TtsProvider;
    reason: 'cloud_tts' | null;
  }>;
  /**
   * Streaming variant (260705): main starts the same synthesis but resolves
   * as soon as the upstream responds, with a stream id; the audio then
   * arrives as ordered onVoiceTtsChunk pushes ({chunk}* then {done:true}, or
   * {error} on a mid-stream failure). First audio reaches the speaker as soon
   * as the first mp3 chunk lands instead of after the full clip downloads.
   * Rejects with the same sentinel-prefixed messages as voiceTts when the
   * request fails before any audio flows.
   */
  voiceTtsStream(args: { characterId: string; text: string; more?: boolean; prev?: string }): Promise<{ streamId: string }>;
  /** Chunks/completions for voiceTtsStream (one subscription, ids multiplex). */
  onVoiceTtsChunk(cb: (push: VoiceTtsChunkPush) => void): Unsubscribe;
  /** Local TTS spoke with a substitute voice pack (260908) — see VoiceTtsNoticePush. */
  onVoiceTtsNotice(cb: (push: VoiceTtsNoticePush) => void): Unsubscribe;
  /**
   * Cloud speech-to-text (260724): transcribe one call utterance via
   * ElevenLabs Scribe (a resolved ElevenLabs key direct — dev env key or the
   * BYOK user's stored key — or the Sei proxy with the Supabase JWT; same
   * routing as voiceTts). `pcm` is raw Float32 mono audio at 16kHz, exactly
   * what the dictation VAD captures. Resolves { text } on success (may be
   * empty for non-speech), or { unavailable: true } when cloud STT cannot run
   * at all right now — the caller should stop probing for the rest of the
   * call. `reason` (260725, optional for back-compat) says why:
   *   'no-credentials' — nothing configured client-side (BYOK with no stored
   *     ElevenLabs key, or cloud with no session); turn Scribe off for the
   *     call rather than prompting a Whisper install.
   *   'upstream' — credentials exist but the upstream refused terminally
   *     (auth, balance, cap, unconfigured service); surface the local
   *     Whisper fallback prompt.
   * Rejects on transient failures (network, upstream 5xx); the renderer
   * falls back to the local Whisper result either way, so this surface never
   * blocks an utterance.
   *
   * 260725: no language argument — Scribe auto-detects the language per
   * utterance, and main persists a confident repeated detection into
   * UserConfig.chat_language (voice/languageAutoSwitch.ts). The renderer
   * only ever receives the transcript text.
   *
   * 261101: plus `minWordLogprob`, Scribe's confidence in its least sure word,
   * when the upstream reports it (direct ElevenLabs always; the proxy once it
   * relays `min_word_logprob`). The barge check reads it on a burst.
   *
   * 261127: plus `audioEvent: 'laugh'` when Scribe heard nothing but a
   * laughter tag (main voice/stt.ts laughEventOnly). The renderer keeps that
   * "haha" only when the clip had a voice in it (dictation.ts laughHasVoice).
   */
  voiceStt(args: { pcm: ArrayBuffer }): Promise<
    | { text: string; minWordLogprob?: number; audioEvent?: 'laugh' }
    | { unavailable: true; reason?: 'no-credentials' | 'upstream' }
  >;
  /**
   * Local speech packs (260816, china-compat W3+W4) — sherpa-onnx models for
   * local TTS (en+zh voice packs) and SenseVoice STT, downloaded on demand
   * into <userData>/speech-models/. Contract doc: src/main/speech/index.ts.
   * States: 'absent' | 'downloading' (pct present) | 'ready'; `bytes` is the
   * archive download size for the "Download? (XX MB)" prompt.
   */
  speechPackStatus(): Promise<{ packs: Record<string, SpeechPackStatePush> }>;
  /** Download one pack (single-flight; mirror-first). Resolves when READY;
   * rejects with SPEECH_DOWNLOAD_FAILED on failure. Progress arrives on
   * onSpeechPackState pushes. */
  speechPackDownload(args: { packId: string }): Promise<void>;
  /** Remove one downloaded pack from disk. */
  speechPackRemove(args: { packId: string }): Promise<void>;
  /** Push: full pack-state snapshot, fired on every state/progress change. */
  onSpeechPackState(cb: (push: { packs: Record<string, SpeechPackStatePush> }) => void): Unsubscribe;
  /**
   * Local SenseVoice STT (260816): transcribe one dictation utterance in main.
   * `pcm` is raw Float32 mono audio at `sampleRate` (the dictation pipeline
   * produces 16kHz). Rejects with VOICE_PACK_MISSING:stt-sensevoice when the
   * model is not downloaded — the caller falls back to Whisper behavior.
   */
  speechSttTranscribe(args: {
    pcm: ArrayBuffer;
    sampleRate: number;
  }): Promise<{ text: string; language?: string }>;
  /**
   * Fire-and-forget connection prewarm for the voice upstreams (260724).
   * Called the moment the player's mic speech OPENS so the TCP+TLS handshake
   * to the proxy/ElevenLabs origin overlaps the utterance itself, and the
   * STT request that follows utterance-end reuses a warm pooled connection.
   */
  voiceSttPrewarm(): Promise<void>;
  /**
   * 261125 (O5): fire-and-forget connection prewarm for typed chat, called
   * while the player types in the composer so the send's LLM request reuses a
   * warm pooled connection to the proxy (cloud backend), or finds the ChatGPT
   * plan's model catalog cached. Throttled in main.
   */
  chatPrewarm(): Promise<void>;
  /**
   * Mark a voice call open (active:true) or hung up (active:false) for a
   * character. Main records it (voice/callState) so idle-chat prompts carry
   * the voice-call primer, and forwards {type:'voice-call'} into a live game
   * session so say() reroutes to the call instead of in-game chat. The
   * supervisor re-applies the state on summon-ready, so a companion that
   * launch()es into the world mid-call keeps speaking to the call.
   *
   * `connectedMs` (hang-up only): how long the call was LIVE (audio flowing),
   * renderer-measured. When present and >0, main posts the "You and X called
   * for Y" system row to the chat transcript. Omitted when the call never
   * connected (error before live) so a failed dial never logs a call.
   *
   * `live` (active:true only, 260926): the call just CONNECTED, the moment
   * the renderer's stopwatch starts. Main stamps it so it can close the call
   * itself on an account switch with the same duration the renderer would
   * have reported. A group join reports active+live in one call.
   */
  voiceCallSetActive(args: {
    characterId: string;
    active: boolean;
    connectedMs?: number;
    live?: boolean;
    /** Hang-up only (261023): why the call ended, for voice_call_ended. */
    reason?: CallEndReason;
    /** Hang-up only (261030): this companion's interrupt counts for
     *  voice_call_ended (shared/callInterrupts.ts). */
    interrupts?: CallInterruptCounts;
    /** Hang-up only (261127): the dialed companion's connect timing for
     *  voice_call_ended (shared/callConnect.ts). */
    connect?: CallConnectTiming;
  }): Promise<void>;
  /**
   * The call pipeline just went LIVE — ask the companion to speak first (like
   * greeting on spawn). In-game sessions get a {type:'voice-call-greet'} port
   * event; idle characters run a standalone chat-brain greeting turn whose
   * replies arrive over the chat:message push (and are spoken via TTS).
   *
   * `peers` (multi-companion, 260706): names of the OTHER companions already on
   * the call. When non-empty the companion greets the group (it is joining a
   * call in progress); empty/absent = a solo call greeting.
   */
  voiceGreet(characterId: string, peers?: string[]): Promise<void>;
  /**
   * Multi-companion voice (260706): hand companion `characterId` a line another
   * companion (`speakerName`) just spoke on the call, so it can react in
   * character. Returns the reaction lines (empty when it chose to stay silent);
   * the renderer speaks them through the shared TTS queue. `peers` names every
   * other companion on the call for the group-call prompt framing.
   */
  voiceCompanionTurn(args: {
    characterId: string;
    speakerName: string;
    text: string;
    peers: string[];
    /** How many companion turns deep this reaction is (0 = first reaction to the
     * player's responder). Lets the turn nudge itself toward a natural wind-down
     * as an exchange runs long, so ongoing banter still ends by tapering off
     * rather than being cut at a hard cap. */
    depth?: number;
  }): Promise<ChatMessage[]>;
  /**
   * Idle conversation starter (260707): the live call has been quiet for about
   * `quietSeconds` — give `characterId` a chance to start a topic. Returns the
   * spoken lines in `messages`; empty when it chose silence, when the call had
   * already ended, or when a real turn was in flight (the nudge never preempts
   * one). `endCall: true` means the model hung up on this nudge: speak
   * `messages` (the goodbye) first, then run the companion-hang-up path.
   */
  voiceIdleNudge(args: {
    characterId: string;
    quietSeconds: number;
    peers: string[];
    /**
     * 260730: the companion's last spoken line ended in a question and the
     * player has not answered. The renderer fires these on a much tighter
     * 5-15s window and main swaps the start-a-topic note for a gentle
     * follow-up. At most one per question.
     */
    awaitingAnswer?: boolean;
  }): Promise<{ messages: ChatMessage[]; endCall?: boolean }>;
  /**
   * Subscribe to main-initiated call hang-ups: the companion called
   * end_call() (from in-game or from the idle chat brain). The renderer
   * finishes speaking whatever is queued (the goodbye), then ends the call.
   */
  onVoiceCallEnded(cb: (push: { characterId: string }) => void): Unsubscribe;
  /** The curated voice pool (labels + vibe blurbs) for the creation picker. */
  voiceListVoices(): Promise<VoiceInfo[]>;
  /**
   * Voices in the user's own ElevenLabs account (261019), fetched in main with
   * the stored key (briefly cached; `refresh` bypasses the cache). Never
   * throws for upstream reasons: failures come back as a status.
   */
  voiceListOwnVoices(args?: { refresh?: boolean }): Promise<OwnVoiceList>;
  /**
   * Sample bytes for one of the user's own ElevenLabs voices: ElevenLabs'
   * ready-made preview when the voice has one (fetched in main), else the
   * picker's sample line synthesized through the user's key.
   */
  voiceOwnPreview(args: { voiceId: string }): Promise<ArrayBuffer>;
  /**
   * Voice Library voices on Sei cloud (261119). Lookup resolves a pasted
   * link or id through the proxy (no writes); add is the pick (the proxy
   * validates again and adds it to Sei's ElevenLabs account); status says
   * whether a stored one still plays; preview plays the ElevenLabs preview
   * of a voice looked up this session. Lookup, add and status never throw.
   */
  voiceLibraryLookup(args: { input: string }): Promise<LibraryVoiceLookupResult>;
  voiceLibraryAdd(args: { input: string }): Promise<LibraryVoiceAddResult>;
  voiceLibraryStatus(args: { voiceId: string }): Promise<LibraryVoiceStatusResult>;
  voiceLibraryPreview(args: { voiceId: string }): Promise<ArrayBuffer>;
  /**
   * The close Sei pool voice that others hear for this character when its
   * voice is the author's own ElevenLabs voice and no voice for others was
   * chosen (261019, voiceAssign closeSharedVoiceId). Deterministic from the
   * character, so it matches what every adopter's app rolls. `ownGender`
   * stands in for the stored marker's gender (an own voice picked in the
   * editor but not saved yet).
   */
  voiceSharedDefault(args: { characterId: string; ownGender?: string }): Promise<{ voiceId: string }>;
  /**
   * Speak the canned preview line in an arbitrary pool voice (picker).
   * `calmness` is ElevenLabs stability (clamped 0..1); omitting it keeps the
   * request byte-identical to the pre-playground shape, so existing disk-cache
   * entries stay valid.
   *
   * The playground's OTHER slider, pitch, is deliberately not here (260731):
   * it is applied locally at playback (renderer lib/voice/pitchBus.ts) and
   * changes nothing about the synthesized bytes, so sending it would only
   * fragment the preview cache.
   *
   * Local TTS (260915): under `tts_engine: 'local'` the sample is a WAV from
   * the local voice pack. `characterId` lets main pick the SAME local voice a
   * call would (gender from the companion's resolved voiceId), so the pitch
   * slider in Edit companion has something to play; `voiceId` may be omitted.
   */
  voicePreview(args: { voiceId?: string; calmness?: number; characterId?: string }): Promise<ArrayBuffer>;
  /**
   * Whether voice samples can synthesize right now (signed-in session, a dev
   * TTS key, or a stored BYOK ElevenLabs key). The picker disables sample
   * playback with a quiet hint when false; voice selection itself always
   * works (260720).
   */
  voicePreviewAvailable(): Promise<boolean>;
  /**
   * BYOK voice (260725): store (or clear) the user's own ElevenLabs API key
   * so 'local'-backend users get voice without the cloud proxy. `key` is
   * trimmed and encrypted at rest via safeStorage in main (same handling as
   * the Anthropic BYOK key); pass null to clear. The plaintext key is
   * write-only from the renderer's perspective: it is NEVER returned to the
   * renderer — use voiceElevenKeyStatus for presence.
   */
  voiceElevenKeySet(args: { key: string | null }): Promise<void>;
  /**
   * BYOK voice (260725): whether an ElevenLabs key is stored for the active
   * profile. Presence only — the full key is NEVER returned to the renderer.
   */
  voiceElevenKeyStatus(): Promise<{ present: boolean }>;
  /**
   * Fish Audio (261103): store (or clear, with null) the user's own Fish API
   * key. Encrypted in main like the ElevenLabs key and never returned.
   */
  voiceFishKeySet(args: { key: string | null }): Promise<void>;
  /** Fish Audio: whether a key is stored. Presence only. */
  voiceFishKeyStatus(): Promise<{ present: boolean }>;
  /** Fish Audio: synthesize one sample line with the stored key (the Settings
   * Test button), or say why it failed. */
  voiceFishTest(): Promise<FishAudioResult>;
  /** Fish Audio: set a character's own voice from a fish.audio link or id
   * (checked with the user's key), or clear it with `input: null`. */
  voiceFishOverrideSet(args: { characterId: string; input: string | null }): Promise<FishOverrideResult>;
  /** Fish Audio: the sample line in one voice (the voice-pick Preview). */
  voiceFishVoicePreview(args: { voiceId: string }): Promise<FishAudioResult>;

  // --- User profile (Phase 19) ---
  /** The in-app user profile (avatar ref + preferred name). */
  userGetProfile(): Promise<UserProfile>;
  /** Apply user profile-picture bytes; returns the path ref ('_user.png'). */
  userApplyProfilePicture(args: { bytesBase64: string; format: 'png' | 'jpeg' | 'webp' }): Promise<string>;
  /** Clear the user profile picture and delete the on-disk file. */
  userRemoveProfilePicture(): Promise<void>;
  /** 260724: apply custom app-background bytes; returns the path ref ('_bg.png'). */
  userApplyBackground(args: { bytesBase64: string; format: 'png' | 'jpeg' | 'webp' }): Promise<string>;
  /** Clear the custom app background and delete the on-disk file. */
  userRemoveBackground(): Promise<void>;

  // App-level one-shot queries
  getStartupWarnings(): Promise<StartupWarnings>;

  // --- Skin pipeline ---
  /**
   * Apply an already-validated PNG (from upload or Mojang search) as the persona's skin, AND
   * update the persona's per-persona MC username, atomically (single saveCharacter call).
   * `username` is the per-persona MC in-game name; pass null/undefined to leave the existing value untouched.
   * Pass an empty string to clear it (falls back to sanitized persona name).
   * The main process writes the PNG to <userData>/skins/<id>.png and updates the character's skin descriptor + username in one saveCharacter call.
   */
  applySkin(args: { characterId: string; pngBase64: string; source: SkinSource; mojangUsername?: string | null; username?: string | null }): Promise<{ skin: Skin; username: string | null }>;
  /** Reset the persona to its bundled default skin (or 'none' for user-created personas). */
  removeSkin(characterId: string): Promise<{ skin: Skin }>;
  /** Open native file dialog, validate dimensions (64×64), and return base64 + sha256 for renderer-side preview + applySkin. */
  uploadSkinPng(): Promise<{ pngBase64: string; sha256: string } | null>;
  /** Resolve Mojang username -> UUID -> texture URL -> PNG bytes. 15s timeout. Normalizes legacy 64×32 skins to 64×64 before returning. */
  searchMojangSkin(username: string): Promise<{ pngBase64: string; sha256: string; resolvedUsername: string }>;
  /** Returns the loopback URL prefix that CustomSkinLoader is configured against (e.g. 'http://127.0.0.1:54321'). */
  getSkinServerUrl(): Promise<{ baseUrl: string }>;
  /**
   * 261027: make the character's Minecraft skin from its portrait now (the
   * profile's skin button). One billed proxy call; joins a generation already
   * running for this character.
   */
  generateSkin(characterId: string): Promise<SkinGenResult>;
  /**
   * 261027: make the skin only if the character still has its creation-time
   * placeholder (metadata.skin_pending) and this app run has not tried yet.
   * The Minecraft launch panel calls it on open. Joins a running generation.
   */
  ensureSkin(characterId: string): Promise<SkinGenResult>;

  // --- Setup wizard ---
  /** Scan known Minecraft launcher + CurseForge paths on the current platform. */
  detectMcInstalls(): Promise<{ installs: McInstall[]; extras?: McScanExtras | null }>;
  /**
   * Install Fabric Loader (vanilla) and/or drop CustomSkinLoader into each selected install. Emits progress via onWizardProgress.
   * `sessionId` is a renderer-generated opaque id (e.g. crypto.randomUUID()) that lets a subsequent wizardCancel(sessionId) abort THIS install run.
   */
  runWizardInstall(args: {
    sessionId: string;
    installIds: string[];
    skinServerBaseUrl: string;
    /**
     * installId → Minecraft version the player picked for that vanilla
     * launcher (260916). Absent or unjoinable → the newest supported version
     * (shared/mcSetup.ts selectTargetMcVersion). Ignored for CurseForge.
     */
    mcVersions?: Record<string, string>;
  }): Promise<{ results: WizardInstallResult[] }>;
  /**
   * Abort an in-flight runWizardInstall by sessionId. Main holds a Map<sessionId, AbortController>;
   * this resolves immediately after firing .abort() — the in-flight runWizardInstall promise then rejects.
   */
  wizardCancel(sessionId: string): Promise<void>;
  /**
   * Select the Sei profile in the Minecraft Launcher and open the launcher
   * (260929). `mcVersion` picks that version's Sei profile; absent = the
   * newest supported one. Never throws; see StartMinecraftResult.
   */
  startMinecraft(args?: { mcVersion?: string }): Promise<StartMinecraftResult>;
  /**
   * Is the Minecraft Launcher, or a game it started, running (260929)? null
   * when the probe cannot tell. Asked a few times after a Start Minecraft
   * press so the hint can change when the launcher quit (e.g. its own
   * "Unable to update the launcher" error). Never throws.
   */
  minecraftRunning(): Promise<boolean | null>;
  /**
   * 261104: open the official Minecraft Launcher without selecting a profile
   * (the Bedrock-only and never-played-Java notes). Never throws.
   */
  openMinecraftLauncher?(): Promise<OpenLauncherResult>;
  /** Returns the persisted wizard state (which installs are enabled, last setup timestamp, last skin server port). */
  getWizardState(): Promise<WizardState>;
  /**
   * Read ('get') or persist ('set') the one-time "run skin setup" nudge flag.
   * Fired when a user first tries to summon a character: if they have never
   * completed skin setup (WizardState.hasRunOnce === false) AND this flag is
   * unset, the renderer shows a one-time prompt and then sets the flag.
   * Profile-scoped — mirrors migrationShown.
   */
  wizardPromptShown(action: 'get' | 'set'): Promise<{ shown: boolean }>;

  // --- Auth (Phase 10) ---
  signInPassword(args: { email: string; password: string }): Promise<SignInResult>;
  /**
   * F-10 (quick/260525-usc) — COPPA age gate at signup. The renderer collects
   * a date of birth via three dropdowns (month / day / year); main computes
   * age from {dobYear, dobMonth, dobDay} via wall-clock today. If age < 13
   * we return `{ ok:false, code:'under_13' }` BEFORE any Supabase call.
   *
   * The DOB itself is never persisted to Supabase — we only retain the
   * derived boolean fact `age >= 13` (the signup timestamp itself, combined
   * with a successful signUp, is the boolean record).
   */
  signUpPassword(args: {
    email: string;
    password: string;
    dobYear: number;
    dobMonth: number;
    dobDay: number;
  }): Promise<SignUpResult>;
  signInGoogle(): Promise<OAuthResult>;
  cancelGoogle(): Promise<void>;
  /**
   * 261023 "Continue with ChatGPT": sign in (or sign up) to Sei with a
   * ChatGPT account. Opens the browser; may answer `email_code`, in which
   * case the code from the account email goes to chatgptLoginVerifyCode.
   */
  signInChatgpt(): Promise<ChatgptLoginResult>;
  chatgptLoginVerifyCode(code: string): Promise<ChatgptLoginResult>;
  chatgptLoginResendCode(): Promise<{ ok: true } | { ok: false; reason: ChatgptLoginFailure; message: string }>;
  cancelChatgptLogin(): Promise<void>;
  /** Settings: link a ChatGPT account to the signed-in Sei account. */
  linkChatgptAccount(): Promise<ChatgptLinkResult>;
  /** Settings: unlink the signed-in Sei account's ChatGPT identity (and forget this device's registration). */
  unlinkChatgptAccount(): Promise<ChatgptUnlinkResult>;
  chatgptLoginStatus(): Promise<ChatgptLoginStatus>;
  /** True once after a ChatGPT login/link that enabled plan usage. */
  takeChatgptPlanOffer(): Promise<boolean>;
  /**
   * 260816 W7 region gate — cached region verdict for the renderer's
   * pre-check, so the AuthPanel / SignInModal blocking popup can appear
   * immediately instead of after a failed submit. Purely advisory: the
   * MAIN-side check inside the auth handlers remains the authoritative gate.
   * Fails open — a detection failure reports { loc: null, blocked: false }.
   */
  regionStatus(): Promise<RegionStatus>;
  signOut(): Promise<void>;
  deleteAccount(): Promise<DeleteAccountResult>;
  exportData(): Promise<ExportDataResult>;
  /**
   * Resend the signup verification email. Pass `email` when the caller is NOT
   * signed in (a fresh unverified signup has no session): the onboarding
   * verify panel sends the address it just signed up with. Without it, falls
   * back to the signed-in user's address (the Settings Banner path).
   */
  resendVerification(args?: { email?: string }): Promise<ResendVerificationResult>;
  /**
   * Redeem the 6-digit code from a Sei email (260804). Accepts BOTH the signup
   * confirmation code and the password-recovery code, because the panel that
   * collects one cannot tell which is in the inbox without leaking whether the
   * address is registered. See VerifyEmailCodeResult.
   */
  verifyEmailCode(args: { email: string; code: string }): Promise<VerifyEmailCodeResult>;
  /** 261206 email + code login, step 1: email a sign-in code (creates the account if new). */
  requestEmailCode(args: { email: string; resend?: boolean }): Promise<EmailCodeRequestResult>;
  /** Step 2: redeem the code. See EmailLoginVerifyResult. */
  verifyEmailLogin(args: { email: string; code: string }): Promise<EmailLoginVerifyResult>;
  /** Step 3, new accounts only: date of birth (COPPA) + Terms, then sign in. */
  completeEmailSignup(args: { dobYear: number; dobMonth: number; dobDay: number }): Promise<EmailSignupCompleteResult>;
  /** The new-account step was abandoned (back / different email / closed): drop the held session. */
  cancelEmailSignup(): Promise<void>;
  /**
   * Send a password-reset email. Neutral success (anti-enumeration): returns
   * { ok:true } whether or not the address is registered. The email carries a
   * 6-digit recovery code, redeemed in-app via verifyEmailCode — no link, so the
   * inbox can be opened on any device.
   */
  sendPasswordReset(args: { email: string }): Promise<PasswordResetResult>;
  /**
   * Set a new password for the recovery-session signed-in user. Reached from
   * SetNewPasswordModal after a reset link lands; the user IS signed in at that
   * point (recovery sessions satisfy signed_in).
   */
  updatePassword(args: { password: string }): Promise<UpdatePasswordResult>;
  /**
   * Fired once after a password-reset link lands a recovery session. App.tsx
   * mounts SetNewPasswordModal so the user can choose a new password.
   */
  onPasswordRecovery(cb: () => void): Unsubscribe;
  /**
   * 260603 anti-abuse — hand a solved Cloudflare Turnstile / hCaptcha token to
   * main, to be forwarded as `options.captchaToken` on the NEXT signup. Tokens
   * are single-use; main read-and-clears. Inert until bot-protection is enabled
   * (operator USER-ACTION). See captcha.ts + ABUSE-GUARD-PLAN.md §4c.
   */
  setCaptchaToken(token: string | null): Promise<void>;
  onAuthState(cb: (state: AuthState) => void): Unsubscribe;
  /**
   * 261029: main's current auth state and whether the data scope already
   * follows it. Resolves once main has loaded the persisted session (bounded).
   * The boot routing reads this instead of trusting the store's default.
   */
  authSnapshot(): Promise<AuthSnapshot>;

  // --- ToS / Privacy gate (Phase 11 plan 12) ---
  /** Whether the signed-in user has accepted the current TOS_VERSION + PRIVACY_VERSION. */
  tosStatus(): Promise<TosStatus>;
  /** Record ToS + Privacy acceptance for the currently-signed-in user. */
  tosAccept(): Promise<TosAcceptResult>;

  // --- Migration prompt (Phase 11 plan 18, D-20) ---
  /**
   * List local-only characters eligible for one-shot migration to the user's
   * cloud library. `cloudListOk` is false when the underlying Supabase listing
   * call failed (MR-01) — in that case `characters` falls back to every
   * non-default local character (we can't filter by cloud presence), and the
   * modal should surface a "Couldn't verify which of these are already in
   * cloud" banner so the user understands why already-uploaded chars might
   * appear in the list. ok=true means the filter is authoritative.
   */
  migrationListLocal(): Promise<{ characters: Array<{ id: string; name: string; slug: string | null; created: string }>; cloudListOk: boolean }>;
  /** Sequentially upload selected local characters; returns per-uuid result. */
  migrationUpload(uuids: string[]): Promise<{ results: Array<{ id: string; ok: boolean; message?: string }> }>;
  /** Read ('get') or persist ('set') the migration-modal-shown flag. */
  migrationShown(action: 'get' | 'set'): Promise<{ shown: boolean }>;
  /**
   * 260603: inspect the anonymous `local` profile for data importable into the
   * just-signed-in account (companions, their memories, onboarding answers).
   */
  profilePeekLocal(): Promise<PeekLocalProfileResult>;
  /**
   * Move the `local` profile's companions (+ memory/skins/portraits) and
   * onboarding answers into the active account profile, merging into what the
   * account already has without replacing it. Idempotent. Optional id subset.
   */
  profileImportFromLocal(characterIds?: string[]): Promise<ImportLocalProfileResult>;
  /**
   * 261023: whether the own-key import was already offered to the signed-in
   * account on this device ('get'), or record that it was ('set'). Device
   * global, keyed by account, so "Not now" is not asked again every launch.
   */
  profileImportOffered(action: 'get' | 'set'): Promise<{ offered: boolean }>;
  /**
   * Open a URL in the user's default browser. Any https site is allowed (the
   * host allowlist was removed 260725); main still gates the PROTOCOL to
   * https/mailto, so `javascript:` / `file:` / OS-handler URIs are rejected as
   * a throw (T-11-12-01). The renderer treats the throw as a silent no-op.
   */
  openExternal(url: string): Promise<void>;

  // --- Browse + moderation (Phase 12) ---
  /**
   * Paged listing of public, moderation-clean characters. NOT gated on
   * cloud writes — Browse is read-public per LIB-04. Empty array when
   * the RPC fails or there are no rows; `hasMore` is true when the
   * returned page is full (renderer can request the next offset).
   */
  browseList(args: { query: string; limit: number; offset: number; sort?: BrowseSort }): Promise<BrowsePage>;
  // The legacy publish-with-moderation IPC method was removed in 260525-qy0
  // — moderation now runs inline inside chars.save / chars.setShared so the
  // renderer's existing calls to charsSave + charsSetShared trigger the gate.
  // Renderer error surfaces use the catch-and-toast pattern; the gate's
  // friendlyMessage is thrown as an Error and surfaced via err.message.
  //
  // B4: getCapabilities + the BROWSE_ENABLED capability gate were removed —
  // the World (formerly Browse) tab is always available.

  // --- Phase 13 — Proxy + billing + credits (stub contract) ---
  /**
   * Persist the AI backend kind (D-57). On 'cloud-proxy', the renderer
   * surfaces the pricing icon + credits UI. The main-process setter writes
   * config.json via apiKeyStore.setAiBackendKind. Returns `{ok:true}` on
   * success; the code variants are reserved for Wave 3 (e.g. refusing the
   * 'cloud-proxy' switch when not signed in).
   */
  proxyConfigure: (
    kind: 'local' | 'cloud-proxy',
  ) => Promise<{ ok: true } | { ok: false; code: string }>;
  /**
   * One-shot snapshot of the user's plan + weekly usage, read from the proxy's
   * `my_plan` view. Refreshed on the `credits:status:update` push channel after
   * every proxied Anthropic call.
   */
  creditsGet: () => Promise<CreditsStatus>;
  /**
   * 261110 Playtime: this profile's own count of off-cloud LLM use (ChatGPT
   * plan replies, own-key tokens and estimated spend) for the last 7 days and
   * this month. Never throws to the caller beyond IPC failure.
   */
  usageSummary?: () => Promise<UsageSummary>;
  /** 261110: the "Alert me at $N a month" notice fired (once a month). */
  onSpendAlert?: (cb: (e: SpendAlertPush) => void) => Unsubscribe;
  /**
   * 261120: the spend alert main still holds because no one dismissed it yet
   * (it may have fired while no window was open). null when none.
   */
  usageSpendAlertPending?: () => Promise<SpendAlertPush | null>;
  /** 261120: the banner was dismissed or clicked; main stops replaying it. */
  usageSpendAlertAck?: () => Promise<void>;
  /**
   * 260725 — read the server-driven pricing catalog (plan cards + top up
   * packages) from the proxy's world-readable config tables. Cached in main;
   * null when the read fails and no cached copy exists (the renderer then
   * keeps its bundled fallback copy).
   */
  creditsCatalog: () => Promise<PricingCatalog | null>;
  /**
   * Open the Polar checkout for the requested product: a new subscription
   * ('quest' / 'party') or a one-time extra-credits package (any
   * `topup_config` row id from the pricing catalog, e.g. 'topup_small'). The
   * proxy mints the checkout session server-side (user_id in metadata) and
   * returns the hosted URL, which is dispatched via shell.openExternal after
   * an allowlist check. The proxy 400s unknown kinds.
   */
  creditsOpenCheckout: (
    kind: string,
    source?: CheckoutSource,
  ) => Promise<{ ok: true } | { ok: false; code: string }>;
  /**
   * Change the tier of an EXISTING subscription (Polar subscription update, not
   * a fresh checkout). Use `creditsOpenCheckout` when the account has no active
   * subscription yet, and the customer portal to cancel outright.
   */
  creditsChangePlan: (
    tier: PlanTier,
  ) => Promise<{ ok: true } | { ok: false; code: string }>;
  /** Read the user's subscription state (active/cancelled/expired/past_due/none). */
  subscriptionStatus: () => Promise<SubscriptionStatusInfo>;
  /**
   * Open the Polar customer portal so the user can cancel their subscription.
   * The proxy mints a Polar customer session and returns the signed
   * customer_portal_url, dispatched via shell.openExternal.
   */
  subscriptionCancel: () => Promise<{ ok: true; portalUrl: string } | { ok: false; code: string }>;
  /**
   * quick/260525-sbo Task 3 — record an immutable affirmative consent before
   * opening the LS subscription checkout. Required by CA Bus & Prof Code
   * §17602(b) recordkeeping. The renderer passes the active TOS_VERSION as
   * consent_version; main forwards to the record-consent Edge Function.
   *
   * Non-blocking: callers proceed with the checkout or the tier change
   * even if this returns `ok: false` — the legal anchor is the user's
   * affirmative checkbox click which the renderer cannot lose. A failed
   * INSERT is logged in main; the operator can backfill from console logs
   * if a dispute requires the audit trail.
   */
  recordSubscriptionConsent: (args: { consent_version: string }) => Promise<
    { ok: true } | { ok: false; code: string }
  >;
  /**
   * 260706 — submit in-app feedback to the proxy (POST /feedback, 20/day per
   * user). With claimReward, the proxy also attempts the once-per-account
   * weekly-usage reset: usage_reset=true on first claim, already_claimed=true
   * when this account claimed before (the renderer retires the banner either
   * way). Error codes: PROXY_NO_SESSION | PROXY_RATE_LIMITED | PROXY_NETWORK.
   */
  feedbackSubmit: (args: {
    body: string;
    email?: string;
    claimReward?: boolean;
    form?: 'suggest_game';
    gameHintShown?: boolean;
  }) => Promise<
    | { ok: true; usage_reset: boolean; already_claimed: boolean }
    | { ok: false; code: string; status?: number; reason?: string }
  >;
  /**
   * 260706 — report a companion (POST /report, 20/day per user). Reasons are
   * keys from the report-reason allowlist; a comment is required with 'other'.
   */
  reportSubmit: (args: {
    reasons: string[];
    comment?: string;
    characterPublicId?: string;
    characterName?: string;
  }) => Promise<{ ok: true } | { ok: false; code: string }>;
  /**
   * Subscribe to `credits:status:update` pushes. Fires after every proxied
   * Anthropic call (the proxy emits the new % via X-Sei-Remaining-Pct).
   * Returns the unsubscribe fn.
   */
  onCreditsStatusUpdate: (cb: (status: CreditsStatus) => void) => Unsubscribe;
  /**
   * Subscribe to `credits:hard-stop` pushes. Fires on 402 from the proxy, i.e.
   * the weekly allowance is spent and no extra credits remain.
   * Returns the unsubscribe fn.
   */
  onCreditsHardStop: (cb: (info: CreditsHardStopEvent) => void) => Unsubscribe;
  /**
   * 261207 (T643a) persona moderation: check a character draft before it is
   * saved. Never throws; `flagged: false` when not on cloud or the check could
   * not run (fail open). The draft's text goes only to the Sei proxy.
   */
  checkPersonaDraft?: (draft: {
    id: string;
    name: string;
    description?: string | null;
    persona: { source: string; expanded: string };
  }) => Promise<PersonaCheckResult>;
  /** 261207 (T643a): an interaction with a flagged character was refused on cloud. */
  onPersonaBlocked?: (cb: (ev: PersonaBlockedEvent) => void) => Unsubscribe;
  /**
   * 261207: the profile header's NSFW label for a character (its cloud row's
   * verdict; for the owner also this device's). Never throws: no label on any
   * error.
   */
  personaLabelState?: (characterId: string) => Promise<PersonaLabelState>;
  /** 261207: the owner's "I believe there's a mistake" for a labelled character. Never throws. */
  personaAppeal?: (characterId: string) => Promise<PersonaAppealResult>;
  /**
   * 261120: a depleted-credit wall main still holds because the modal was not
   * closed yet (it may have hit while no window was open). null when none.
   */
  creditsHardStopPending?: () => Promise<CreditsHardStopEvent | null>;
  /** 261120: the wall modal was closed (or lifted); main stops replaying it. */
  creditsHardStopAck?: () => Promise<void>;
  /**
   * Subscribe to `proxy:kind-changed` pushes — the effective ai_backend_kind,
   * emitted by main on every persisted change and at the end of every
   * profile-scope switch. The single live feed for the mode the UI displays;
   * see IpcChannel.proxy.kindChanged.
   */
  onAiBackendKindChanged: (
    cb: (ev: { kind: CreditsStatus['ai_backend_kind'] }) => void,
  ) => Unsubscribe;

  // Push subscriptions — return Unsubscribe (renderer cleans up on unmount)
  onStatus(cb: (status: BotStatus) => void): Unsubscribe;
  /** Pull the current per-character bot statuses (snapshot). Used to seed a
   * freshly-(re)subscribed renderer, since onStatus pushes only fire on
   * TRANSITIONS — a subscriber that attaches after 'online' would otherwise
   * never learn a session is live (260703: chat-launched Sui session invisible
   * to the GUI after a dev HMR re-created the store). Mirrors getLanState. */
  getBotStatuses(): Promise<BotStatus[]>;
  /**
   * Subscribe to `bot:action` pushes (Party redesign §2) — the companion's
   * current world action (tool name + args; name null = cleared). Drives the
   * "gathering wood…" presence lines.
   */
  onBotAction(cb: (push: BotActionPush) => void): Unsubscribe;
  /**
   * Phase 15 (D-10/VIS-03): subscribe to `vision:capability` pushes. Fires on
   * summon-ready and on every live backend switch with the active provider's
   * `capabilities.vision`. The renderer feeds it into useUiStore.visionCapable
   * so the 15-05 Settings auto-render toggle can gate its disabled state.
   */
  onVisionCapability(cb: (cap: VisionCapability) => void): Unsubscribe;
  /**
   * china-compat W1 — list the selected provider's models with the user's own
   * key (typed error token on failure, never a throw) and probe a
   * provider+model with a 1-token completion through the main LLM layer.
   */
  llmListModels(provider: string): Promise<LlmListModelsResult>;
  llmTest(provider: string, model: string): Promise<LlmTestResult>;
  /**
   * 261017 (issue #46): "Continue with ChatGPT" (the ChatGPT plan provider).
   * Tokens never reach the renderer: these calls see account summaries only.
   * `chatgptSignIn` opens the system browser and resolves when the loopback
   * callback lands (or fails/cancels). `enablePlan` re-asks consent for plan
   * usage on an account that signed in without it.
   */
  chatgptStatus(): Promise<ChatgptStatus>;
  chatgptSignIn(opts?: { accountId?: string | null; enablePlan?: boolean }): Promise<ChatgptSignInResult>;
  chatgptCancelSignIn(): Promise<void>;
  chatgptSignOut(accountId?: string): Promise<ChatgptSignOutResult>;
  chatgptSwitchAccount(accountId: string): Promise<ChatgptStatus>;
  chatgptDismissWelcome(): Promise<ChatgptStatus>;
  /** "Try again" after a usage limit: lifts the pause (the next call probes). */
  chatgptClearLimit(): Promise<ChatgptStatus>;
  onChatgptStatus(cb: (s: ChatgptStatus) => void): Unsubscribe;
  /** Pull the current config-derived LLM vision capability (seed; the
   * llm:capability push keeps it current afterwards). */
  getLlmCapability(): Promise<LlmCapability>;
  /** Subscribe to `llm:capability` pushes (config/backends changes). */
  onLlmCapability(cb: (cap: LlmCapability) => void): Unsubscribe;
  onLog(cb: (batch: LogBatch) => void): Unsubscribe;
  onLan(cb: (state: LanState) => void): Unsubscribe;
  /** Pull the current LAN state (snapshot). Used to seed a freshly-loaded
   * renderer, since the onLan push only fires on change. */
  getLanState(): Promise<LanState>;
  /**
   * Force ONE fresh LAN detection pass right now and return its result (260703).
   * Unlike {@link getLanState} (a cached snapshot that can lag up to ~4s behind
   * reality because the background poll damps open→closed transitions), this
   * reads live ground truth. The summon click awaits it so a world that JUST
   * closed shows the "open your world" modal instead of summoning into a dead
   * port. As a side effect it also refreshes main's cached LAN state (so the
   * getLanPort() the actual summon reads is fresh too).
   */
  lanCheckNow(): Promise<LanState>;
  /** Subscribe to per-install progress events during runWizardInstall. */
  onWizardProgress(cb: (ev: WizardProgressEvent) => void): Unsubscribe;
  /** Subscribe to streaming progress for an in-flight persona expansion
   *  (chars:save). Filter events by the `expansionRequestId` you passed. */
  onExpansionProgress(cb: (ev: ExpansionProgressEvent) => void): Unsubscribe;
  /**
   * Fires when an OPTIONAL update (minor/major bump) is detected — at startup
   * (delayed) or after a manual "Check for updates". The renderer shows the
   * up-front changelog popup; download happens only on consent. Mandatory
   * (patch-only) updates download silently and never push this.
   */
  onUpdateAvailable(cb: (info: UpdateAvailableEvent) => void): Unsubscribe;
  /**
   * 261031 (T277): tell main the app UI mounted (boot safety: a start counts
   * as good a few seconds later, and held updater pushes are delivered).
   * Optional so stubs and older bridges need not provide it.
   */
  rendererReady?(): void;
  /** Fires when a manual update check starts (Settings → Checking…). */
  onUpdateChecking(cb: () => void): Unsubscribe;
  /** Fires when an update check completes with no newer version (Up to date). */
  onUpdateNotAvailable(cb: () => void): Unsubscribe;
  /** Download-progress ticks while an accepted/mandatory update downloads. */
  onUpdateProgress(cb: (ev: UpdateProgressEvent) => void): Unsubscribe;
  /** Fires when a download completed and the app is ready to install. */
  onUpdateDownloaded(cb: (ev: UpdateDownloadedEvent) => void): Unsubscribe;
  /** Fires when an update check or download errored (best-effort surface). */
  onUpdateError(cb: (message: string) => void): Unsubscribe;
  /** Fires on launch when there's a post-update changelog to show. */
  onWhatsNew(cb: (ev: WhatsNewEvent) => void): Unsubscribe;
  /**
   * Pull any pending post-update changelog on mount. The `onWhatsNew` push
   * fires during early main bootstrap and races the renderer attaching its
   * listener (it has no buffering), so a forced restart could swallow it. The
   * renderer also calls this once on mount; returns the event (and consumes it)
   * or null. Mirrors the `lan:get` snapshot-pull that guards the same race.
   */
  getWhatsNew(): Promise<WhatsNewEvent | null>;
  /** Manually trigger an update check (Settings "Check for updates"). */
  checkForUpdates(): Promise<void>;
  /**
   * Switch the update channel (Settings "Experimental updates" toggle). `advanced`
   * true tracks beta (pre-releases included); false tracks stable only. The
   * renderer persists `advanced_updates` in config; this applies it to the live
   * updater and, when enabling, re-checks so a waiting beta surfaces at once.
   */
  setUpdateChannel(advanced: boolean): Promise<void>;
  /** Consent to download an available optional update (popup "Update now"). */
  downloadUpdate(): Promise<void>;
  /** Quit and install a downloaded update (optional flow, after "restarting…"). */
  installUpdate(): Promise<void>;
  /** Current app version string (Settings → current version display). */
  getVersion(): Promise<string>;

  // ── Startup popup (261027, replaced the notices inbox) ────────────────────
  /**
   * Fires when a feed refresh changes the popup this install still owes:
   * a new one (show it once the screen is calm) or null (taken down, or
   * already shown). Same cadence as the update check.
   */
  onStartupPopup(cb: (popup: StartupPopupInfo | null) => void): Unsubscribe;
  /**
   * Pull the owed popup on mount. Race-proof counterpart to `onStartupPopup`:
   * the startup refresh can land before the renderer attaches its listener.
   * No network.
   */
  getStartupPopup(): Promise<StartupPopupInfo | null>;
  /**
   * The popup's iframe fired `load`. Main answers whether the frame really
   * committed a 2xx page (an error page or a 404 also fires `load`) and, when
   * it did, records the id as shown so it never shows again. Reveal only on
   * true.
   */
  startupPopupLoaded(id: string): Promise<boolean>;
  /**
   * Esc pressed while keyboard focus is inside the popup page. A key typed in
   * a cross-origin frame never reaches this window's listeners, so main
   * watches the input and relays it.
   */
  onStartupPopupEscape(cb: () => void): Unsubscribe;
  /**
   * An action link (https://sei.gg/popup/_action/<name>) was clicked in the
   * popup page (261029). Main has already cancelled the navigation and
   * checked the name against POPUP_ACTIONS (src/shared/popupActions.ts); the
   * renderer re-checks it, closes the popup and runs the action.
   */
  onStartupPopupAction(cb: (action: PopupAction) => void): Unsubscribe;
  /**
   * Host OS platform (`process.platform`), read once in preload and exposed as
   * a plain value so the renderer can branch its window chrome WITHOUT an async
   * round-trip. Used by MacosWindow to render custom min/max/close controls on
   * Windows/Linux (frameless) and keep the native traffic-light layout on macOS.
   * Typed `string` (not `NodeJS.Platform`) because this contract is also compiled
   * in the web/renderer tsconfig where the NodeJS namespace isn't available; the
   * renderer only ever compares it against `'darwin'`.
   */
  platform: string;
  /**
   * 261123: when main's process started (epoch ms), passed to the main window
   * as `--sei-process-start=` (windowChrome.ts). The boot splash fades its mark
   * in on that clock (renderer lib/bootMark.ts). Absent in other windows.
   */
  launchStartedAt?: number;
  /** Frameless window controls (Windows/Linux custom titlebar). */
  windowMinimize(): Promise<void>;
  /** Toggle maximize/restore for the focused window. */
  windowMaximizeToggle(): Promise<void>;
  /** Close the window (quits the app on the last window). */
  windowClose(): Promise<void>;
  /**
   * Quit the entire app (260730). The onboarding X uses this instead of
   * windowClose: on macOS closing the last window leaves the app running in
   * the dock, which reads as a broken exit during first-run.
   */
  appQuit(): Promise<void>;
  /** Current maximized state — seeds the restore/maximize icon on mount. */
  windowIsMaximized(): Promise<boolean>;
  /** Fires on every maximize/unmaximize so the icon can swap live. */
  onWindowMaximizedChanged(cb: (isMaximized: boolean) => void): Unsubscribe;
  /**
   * Toggle OS fullscreen for the app window (game-surface fullscreen button,
   * 260721). Resolves with the state the window is entering, so the caller can
   * swap its enter/exit icon without a second round-trip.
   */
  windowFullscreenToggle(): Promise<boolean>;
  /** Current fullscreen state — seeds the fullscreen button icon on mount. */
  windowIsFullscreen(): Promise<boolean>;
  /**
   * Show/hide the native macOS traffic lights (260728). The first-run Sui
   * onboarding scene hides them (it renders no window chrome at all) and
   * restores them when the ritual completes. No-op on Windows/Linux — the
   * renderer simply doesn't mount its custom controls on that surface.
   */
  windowSetButtonsVisible(visible: boolean): Promise<void>;
  /**
   * Factory reset (260728): stops every bot/session, deletes ALL local state
   * (profiles incl. configs/characters/memories/keys, session, caches) except
   * the anti-abuse device-id/signup trackers, then relaunches the app fresh.
   * The renderer never sees this resolve on success — the app restarts.
   */
  factoryReset(): Promise<void>;
  /**
   * Fires when the active account profile scope changes at runtime (sign-in,
   * sign-out, or account swap) once main has torn down the old bot, switched
   * the data scope, and initialized the new profile. The renderer re-bootstraps
   * its stores + routing in response (260603 per-profile partitioning).
   */
  onScopeChanged(cb: (ev: ScopeChangedEvent) => void): Unsubscribe;
  /**
   * Fires at the START of an account scope change (260926), once main has
   * ended the outgoing account's live sessions (chess, Draw!, backseat, calls,
   * game bots) and before it switches the data scope. The renderer drops its
   * half of those surfaces at once (hangs up the call without speaking,
   * stops screen capture, clears the game mirrors) rather than leaving them
   * live until app:scope-changed, which can be seconds later.
   */
  onScopeEnding(cb: () => void): Unsubscribe;
  /* ── Unique-companion generation (260703 procgen) ─────────────────────── */
  /**
   * Run the full unique-companion pipeline (cloud mode + signed-in only):
   * soulcaster-1 character sheet → parallel { portrait via proxy image gen →
   * img2skin skin } + persona expansion → save (kind 'unique', shared false).
   * Long-running (~30–90s); subscribe to onGenProgress with the same
   * requestId for stage ticks. Never throws for expected failures — returns
   * the discriminated GenerateUniqueResult instead.
   */
  generateUnique(input: GenerateUniqueInput): Promise<GenerateUniqueResult>;
  /** Subscribe to generation pipeline stage ticks (filter by requestId). */
  onGenProgress(cb: (ev: GenProgressEvent) => void): Unsubscribe;
  /**
   * Read the user-profile questionnaire state: local config.user_profile
   * merged with the cloud user_preferences row (cloud wins). `needed` drives
   * the first-sign-in questionnaire gate.
   */
  prefsGet(): Promise<PrefsGetResult>;
  /**
   * Persist questionnaire answers locally + upsert to cloud user_preferences.
   * 260706: takes a PARTIAL patch — omitted answers keep their stored value
   * (main merges under the config file lock and stamps completed_at), so
   * "ask only the missing questions" and full retakes share one channel.
   */
  prefsSave(patch: UserPreferencesPatch): Promise<void>;

  /* ── Phantom-call recovery (260810) ──────────────────────────────────── */
  /**
   * Scan the active profile's transcripts for phantom-call sessions (a voice
   * call left running while other audio fed the mic). Read-only, local, and
   * shape-only: candidates carry counts and windows, never message text.
   * Already-dismissed windows are filtered out in main.
   */
  recoveryScan(): Promise<RecoveryCandidate[]>;
  /**
   * Quarantine the given windows for one character: full memory-dir backup +
   * quarantine sidecars first, then atomic rewrites of chat.jsonl/MEMORY.md
   * and a bridge.json reset (rebuilt from the cleaned transcript on the next
   * fold). Nothing is ever deleted outright.
   */
  recoveryRepair(characterId: string, windows: RecoveryWindow[]): Promise<RecoveryRepairResult>;
  /** Persist "don't ask again" for session keys (`characterId:startTs`). */
  recoveryDismiss(keys: string[]): Promise<void>;
}

/** Payload pushed by main when the active profile scope switches. */
export interface ScopeChangedEvent {
  /** The new active scope: `'local'` (signed out) or a Supabase user UUID. */
  scope: string;
  /** Why the scope changed — drives renderer copy/telemetry only. */
  reason: 'sign-in' | 'sign-out' | 'switch';
  /**
   * 261029: the session was already signed in (restored at launch, or brought
   * back by a token refresh after the boot read missed it). The scope still
   * moves and the renderer still reloads, but nobody just signed in, so no
   * sign-in prompts (the local-import offer) follow it.
   */
  restored?: boolean;
}

/** Result of inspecting the `local` profile for importable data (260603). */
export interface PeekLocalProfileResult {
  /**
   * Companions in the local profile's roster that the import brings across:
   * the player's own (made without an account) plus World companions and the
   * former defaults (Sui, Lyra, Marv) they had added (261023).
   */
  migratableCharacterIds: string[];
  /**
   * Companions that are not in the local roster but still have memories
   * there (removed from the library, memories kept). Their memories are
   * merged too; they are not added back to the roster (261023).
   */
  memoryOnlyCharacterIds: string[];
  mcUsername: string | null;
  preferredName: string | null;
  /** True when there is anything worth offering to import. */
  hasData: boolean;
  /** True when there are companions or memories to bring (not only the onboarding answers). */
  hasCompanionData: boolean;
  /**
   * Of the ids above: the Sui the first-run scene seeded that the player never
   * chatted or played with (no memory entry, no transcript row of theirs).
   * She alone does not earn the boot offer or the Settings row (261023).
   */
  untouchedSeedIds: string[];
  /**
   * 261116: whether bringing the local roster over fits the signed-in
   * account's party (MAX_COMPANION_SLOTS). Absent when signed out (no account
   * to fit into). `incoming` counts only companions the account's party does
   * not already hold; memory-only companions take no slot.
   */
  party?: LocalImportPartyFit;
}

/** 261116: the party room an own-key import needs, in the signed-in account. */
export interface LocalImportPartyFit {
  /** Party members the account has now. */
  count: number;
  /** Local companions the import would add to the party. */
  incoming: number;
  /** The party limit (MAX_COMPANION_SLOTS). */
  limit: number;
  /** count + incoming stays within the limit (or nothing new comes in). */
  fits: boolean;
}

/** Result of importing the `local` profile into the signed-in account (260603). */
export interface ImportLocalProfileResult {
  imported: string[];
  failed: string[];
  /** Whether mc_username / preferred_name were copied into the account profile. */
  copiedOnboarding: boolean;
  /**
   * 261116: 'party_full' = nothing was imported because the companions would
   * not fit in the account's party; everything stays in the local profile,
   * untouched, for a later import once a slot is free.
   */
  skipped?: 'party_full';
}

/** Payload pushed by main when an update is detected (quick/260604-uoy). */
export interface UpdateAvailableEvent {
  latestVersion: string;
  currentVersion: string;
  downloadUrl: string;
  /** Legacy field — kept for backward-compat; superseded by `changelog`. */
  notes?: string;
  /**
   * Policy level derived from semver (see main/updatePolicy.deriveLevel).
   * Only `optional` reaches the renderer as `app:update-available` (mandatory
   * downloads silently); included so the popup can render the optional flow.
   */
  level: 'optional' | 'mandatory';
  /** Mandatory-update apply timing from version.json (optional updates omit). */
  apply?: 'on-restart' | 'now';
  /** Human changelog (markdown-ish) for the up-front optional-update popup. */
  changelog?: string;
}

/** Download-progress tick while an update is downloading (Flow C). */
export interface UpdateProgressEvent {
  /** 0..100 download percentage. */
  percent: number;
}

/** Pushed when an update finished downloading and is ready to install. */
export interface UpdateDownloadedEvent {
  /**
   * True for a `apply: 'now'` mandatory update — the renderer shows a
   * non-dismissable "Critical update — restarting…" overlay and main restarts
   * automatically. False for the optional flow — the renderer shows a brief
   * "restarting…" then invokes `app:update-install`.
   */
  forced: boolean;
  /**
   * True for a mandatory `apply: 'on-restart'` (patch-only) update. The renderer
   * shows a DISMISSABLE "Update ready — restart to apply" popup (with a
   * "Restart now" button) instead of leaving the download bar stuck at 100%.
   * The update still installs on the next quit via `autoInstallOnAppQuit`; the
   * button just lets the user restart immediately. Mutually exclusive with
   * `forced`; absent/false on the optional consented flow.
   */
  onRestart?: boolean;
  /** The downloaded version (from electron-updater's UpdateInfo), when known. */
  version?: string;
}

/** Post-update "what's new" changelog shown on the next launch (Flow D). */
export interface WhatsNewEvent {
  version: string;
  changelog: string;
  /**
   * True when the user already read this changelog before accepting the
   * update (optional flow). The renderer shows a small "Updated to vX" toast
   * with the top changelog line instead of the full what's-new modal.
   */
  brief?: boolean;
}

/**
 * One operator announcement from https://sei.gg/notices.json (260725). `body`
 * is markdown (headings, bold/italic, links, images, lists, code, quotes,
 * rules); the renderer parses it to React nodes with an explicit allowlist and
 * never injects HTML.
 */
export interface Notice {
  /** Stable unique id, never reused — identity for announced/read tracking. */
  id: string;
  title: string;
  /** ISO date string (`2026-07-25`); may be empty when the feed omits it. */
  date: string;
  /** Markdown body. */
  body: string;
}

/**
 * The operator's startup popup (261027): one https://sei.gg/popup/ page shown
 * once per install in a sandboxed frame. Rules in src/main/startupPopup.ts.
 */
export interface StartupPopupInfo {
  /** Unique id; shown at most once per install. */
  id: string;
  /** Allow-listed page URL. */
  url: string;
  /** The page's intended size in CSS px (both or neither); scaled to fit. */
  width?: number;
  height?: number;
}

/* ── Phantom-call recovery (260810) ─────────────────────────────────────── */

/** One transcript time window selected for repair (a flagged session's span). */
export interface RecoveryWindow {
  /** Epoch ms of the session's first voice row. */
  start: number;
  /** Epoch ms of the session's last voice row. */
  end: number;
}

/**
 * One flagged phantom-call session from recovery:scan. SHAPE ONLY by
 * contract: counts, cadence and the window, never message text.
 */
export interface RecoveryCandidate {
  characterId: string;
  /** Display name for the session list row; falls back in main. */
  characterName: string;
  startTs: number;
  endTs: number;
  /** How many "user" voice rows the session holds (the cadence numerator). */
  userRows: number;
  /** Total voice rows in the session (what a repair would quarantine). */
  totalRows: number;
  /** Median gap between consecutive user rows, seconds (rounded to 0.1). */
  medianGapS: number;
}

/** What one recovery:repair call removed (all of it quarantined, none deleted). */
export interface RecoveryRepairResult {
  rowsQuarantined: number;
  memoryLinesRemoved: number;
}

/* -------------------------------------------------------------------------- */
/*  IPC channel string constants — single source of truth for both sides       */
/* -------------------------------------------------------------------------- */

export const IpcChannel = {
  // Game adapters (M0, 260908): world:* + gamedash:* (src/shared/gameIpc.ts).
  world: GameIpcChannel.world,
  gamedash: GameIpcChannel.gamedash,
  bot: {
    /** Invoke: {characterId, game?} (a bare characterId string is still accepted). */
    summon: 'bot:summon',
    stop: 'bot:stop',
    status: 'bot:status',
    // Snapshot pull of the current per-character statuses (see
    // RendererApi.getBotStatuses) — pushes only fire on transitions.
    getStatuses: 'bot:get-statuses',
    logBatch: 'bot:log:batch',
    /** Push (main → renderer): current world action for presence verb lines
     * (BotActionPush; name null clears). Party redesign §2/§5. */
    action: 'bot:action',
  },
  /**
   * Phase 15 (D-10/VIS-03): dedicated bot→main→renderer push for the active
   * provider's vision capability. A separate top-level namespace (NOT folded
   * into bot.status) so the BotStatus discriminated union the CharacterPage row
   * consumes stays unchanged. Payload: VisionCapability { visionCapable }.
   */
  vision: {
    capability: 'vision:capability',
  },
  /**
   * china-compat W1 — the main-process multi-provider LLM layer's renderer
   * surface: live model listing + 1-token test for the Settings picker, and
   * the config-derived vision capability of the active chat backend
   * (push on change + pull to seed, the lan.state/lan.get pattern).
   */
  /** 261017 (issue #46): ChatGPT plan sign-in + status. */
  chatgpt: {
    status: 'chatgpt:status',
    signIn: 'chatgpt:sign-in',
    cancelSignIn: 'chatgpt:cancel-sign-in',
    signOut: 'chatgpt:sign-out',
    switchAccount: 'chatgpt:switch-account',
    dismissWelcome: 'chatgpt:dismiss-welcome',
    clearLimit: 'chatgpt:clear-limit',
    /** main -> renderer push (CHATGPT_STATUS_CHANNEL in main/chatgptPlan). */
    statusChanged: 'chatgpt:status-changed',
  },
  llm: {
    listModels: 'llm:list-models',
    test: 'llm:test',
    capability: 'llm:capability',
    capabilityGet: 'llm:capability-get',
  },
  lan: {
    state: 'lan:state',
    // Pull the current LAN state on demand. The `state` push only fires on
    // CHANGE, so a freshly-(re)loaded renderer must request the snapshot —
    // relying on a replay-push races the renderer attaching its listener.
    get: 'lan:get',
    // Force ONE fresh detection pass right now and return its result (260703).
    // Unlike `get` (a cached snapshot that can be up to ~4s stale under the
    // poll's open→closed hysteresis), this reads live ground truth — the summon
    // click uses it so a world that just closed doesn't summon into a dead port.
    checkNow: 'lan:check-now',
  },
  chars: {
    list: 'chars:list',
    get: 'chars:get',
    save: 'chars:save',
    // Push channel (main → renderer): streaming persona-expansion progress
    // emitted while chars:save runs the LLM call. Tagged with the caller's
    // expansionRequestId so the renderer can filter to its own save.
    expansionProgress: 'chars:expansion-progress',
    delete: 'chars:delete',
    resetMemory: 'chars:reset-memory',
    // Phase 11 D-28 — portrait pipeline moves from inline base64 to a file
    // keyed by UUID. The renderer canvas-resizes + re-encodes to PNG (≤1024²,
    // ≤500KB) and hands the bytes here; main validatePortrait re-checks +
    // atomic-writes to <userData>/portraits/<uuid>.png.
    applyPortrait: 'chars:apply-portrait',
    removePortrait: 'chars:remove-portrait',
    // 260909 — card-image versions: sidecars <uuid>-v<n>.png next to the
    // canonical <uuid>.png; select copies a sidecar onto the canonical file.
    portraitVersions: 'chars:portrait-versions',
    portraitRegenerate: 'chars:portrait-regenerate',
    portraitSelect: 'chars:portrait-select',
    // 261110 — the profile Overview's cloud facts (creator, add count, game looks).
    overviewInfo: 'chars:overview-info',
    // Phase 11 D-16 — toggle a character's `shared` flag (public listing
    // visibility). Defaults are rejected by the handler. Triggers the
    // standard cloud-mirror upsert via saveCharacter.
    setShared: 'chars:set-shared',
    // 260729 — save a copy of the character's full portrait art to disk via a
    // native save dialog (the profile page's expand-art popup).
    exportPortrait: 'chars:export-portrait',
    // Pre-flight daily character-creation quota check (MAX_CREATIONS_PER_DAY).
    // Renderer calls this before entering the new-character flow.
    checkCreateQuota: 'chars:check-create-quota',
    // Phase 11 plan 17 — list the UUIDs of the signed-in user's cloud
    // characters. Drives the renderer's "LOCAL ONLY" chip on legacy local
    // chars (chars present locally but absent from the cloud row set).
    // Signed-out → returns { ids: [] }; failure → returns { ids: [] } so
    // the chip never flickers on transient network issues.
    listCloud: 'chars:list-cloud',
    // Phase 11 plan 19 (D-19, LIB-04) — cache-on-demand sync.
    //   openPrepare — invoked by HomeScreen / CharacterPage just before
    //                 navigating into a character. If the character is not
    //                 yet on local disk, downloads the row + skin + portrait
    //                 and writes them via saveCharacterRaw + atomic-write.
    //                 No-op when the local JSON already exists.
    //   listMerged  — returns local + cloud rows deduped by id with a
    //                 `source: 'local' | 'cloud' | 'both'` annotation so
    //                 HomeScreen can render cloud-only entries with a
    //                 CLOUD chip alongside fully-cached characters.
    openPrepare: 'chars:open-prepare',
    listMerged: 'chars:list-merged',
    // Re-add a bundled default (sui/lyra/clawd) to the user's library after
    // they removed it via the gear menu. Clears the id from
    // UserConfig.removed_default_ids; the on-disk file was never deleted.
    restoreDefault: 'chars:restore-default',
    // Add a non-default foreign-owned character (from the World tab) to
    // the signed-in user's library. Downloads + caches locally and writes
    // the id into UserConfig.added_world_ids so the Home grid surfaces it.
    addToLibrary: 'chars:add-to-library',
    // Remove a foreign-owned World character from the user's library:
    // strip from added_world_ids + wipe the local cache. NEVER touches the
    // cloud row (the user doesn't own it).
    removeFromLibrary: 'chars:remove-from-library',
  },
  // 260725 Knowledge — per-character user-provided reference files. See the
  // KnowledgeEntryMeta docblock and src/main/knowledge/knowledgeStore.ts.
  knowledge: {
    extract: 'knowledge:extract',
    list: 'knowledge:list',
    read: 'knowledge:read',
    add: 'knowledge:add',
    update: 'knowledge:update',
    delete: 'knowledge:delete',
    compact: 'knowledge:compact',
  },
  config: {
    get: 'config:get',
    save: 'config:save',
    saveApiKey: 'config:save-api-key',
    hasApiKey: 'config:has-api-key',
    // T283: whether a profile with no name was set up before (not a new user).
    profileState: 'config:profile-state',
  },
  // 260707 — PostHog product analytics. `track` is fire-and-forget one-way
  // (renderer → main via ipcRenderer.send); getOptOut/setOptOut are the
  // request/response pair backing the Settings "Usage analytics" toggle.
  analytics: {
    track: 'analytics:track',
    getOptOut: 'analytics:get-opt-out',
    setOptOut: 'analytics:set-opt-out',
  },
  // 260703 procgen — unique-companion generation pipeline + user-profile
  // questionnaire (see GenerateUniqueInput / GenProgressEvent / PrefsGetResult).
  gen: {
    start: 'gen:start',
    // Push channel (main → renderer): pipeline stage ticks, tagged with the
    // caller's requestId (same filtering pattern as chars:expansion-progress).
    progress: 'gen:progress',
  },
  prefs: {
    get: 'prefs:get',
    save: 'prefs:save',
  },
  chat: {
    history: 'chat:history',
    /** Pull: the page of rows before a given message id (infinite scrollback). */
    historyBefore: 'chat:history-before',
    send: 'chat:send',
    /** Invoke, fire-and-forget (261125): the player is typing; warm the chat
     * upstream connection so the send does not pay TCP+TLS setup. */
    prewarm: 'chat:prewarm',
    /** Pull: the chat surface was opened. Main decides (kind 'unique', empty
     * transcript, never chatted) whether the companion speaks first and returns
     * any greeting replies; a no-op returns []. */
    opened: 'chat:opened',
    /** Push (main → renderer): a companion/system message authored outside a
     * send() round-trip — the live game bot replying to a routed message, or a
     * deterministic "joined/left your world" system line. */
    message: 'chat:message',
    /** Pull: last chat line per character for roster previews (ChatPreview). */
    previews: 'chat:previews',
  },
  // 261013 (T119): the Home "up next" card (src/main/homeNextStep.ts).
  home: {
    /** Invoke: characterIds string[] -> Record<id, HomeNextStep>. */
    nextSteps: 'home:next-steps',
    /** Push (main -> renderer): {characterId}, the card may have changed. */
    nextStepChanged: 'home:next-step-changed',
  },
  // Chess minigame (260710) — request/response pairs are character-scoped;
  // `state` and `download` are pushes (main → renderer). Protocol details in
  // src/shared/chessIpc.ts.
  chess: {
    start: 'chess:start',
    getState: 'chess:get-state',
    move: 'chess:move',
    resign: 'chess:resign',
    offerDraw: 'chess:offer-draw',
    respondDraw: 'chess:respond-draw',
    rematch: 'chess:rematch',
    end: 'chess:end',
    ackReveal: 'chess:ack-reveal',
    /** Push: full ChessGameState on every change. */
    state: 'chess:state',
    /** Push: ChessDownloadProgress during the one-time model download. */
    download: 'chess:download',
  },
  // Draw! minigame (260727) — sketch guessing. Protocol details in
  // src/shared/drawIpc.ts. `snapshot` is the renderer ANSWERING the
  // snapshotRequest push, which is why it is an invoke and not a push.
  draw: {
    open: 'draw:open',
    start: 'draw:start',
    newGame: 'draw:new-game',
    pickWord: 'draw:pick-word',
    getState: 'draw:get-state',
    stroke: 'draw:stroke',
    erase: 'draw:erase',
    chat: 'draw:chat',
    snapshot: 'draw:snapshot',
    saveGallery: 'draw:save-gallery',
    end: 'draw:end',
    /** Invoke: resume after a usage-limit pause (260730). */
    resume: 'draw:resume',
    /** Invoke: end a credit-wall-paused game into the gallery (260926). */
    finish: 'draw:finish',
    /** Push: full DrawGameState on every change. */
    state: 'draw:state',
    /** Push: DrawAiStroke, one per stroke the character draws. */
    aiStroke: 'draw:ai-stroke',
    /** Push: DrawSnapshotRequest — rasterize the canvas and answer. */
    snapshotRequest: 'draw:snapshot-request',
  },
  // Backseat (260728) — the companion watches a shared window and comments.
  // Protocol details in src/shared/backseatIpc.ts. `tick`, `gate` and
  // `saveClip` all flow renderer -> main because the renderer owns capture and
  // main owns every model call.
  backseat: {
    sources: 'backseat:sources',
    start: 'backseat:start',
    getState: 'backseat:get-state',
    tick: 'backseat:tick',
    setPaused: 'backseat:set-paused',
    saveClip: 'backseat:save-clip',
    revealClip: 'backseat:reveal-clip',
    end: 'backseat:end',
    /** macOS system-audio tap lifecycle (main spawns the bundled helper). */
    audioStart: 'backseat:audio-start',
    audioStop: 'backseat:audio-stop',
    /** What is on the shared surface right now, as one short line (260804). */
    shareLabel: 'backseat:share-label',
    /** 261123: is this window source minimized (Windows, after a busy refusal). */
    windowMinimized: 'backseat:window-minimized',
    /** Abort the in-flight turn: the player started talking over it. */
    interrupt: 'backseat:interrupt',
    /** 260925 act: a confirmId line finished playing (or was cut off). */
    lineHeard: 'backseat:line-heard',
    /** Push: raw tap PCM to the overlay renderer (ArrayBuffer payload). */
    pcm: 'backseat:pcm',
    /** Push: full BackseatState on every change. */
    state: 'backseat:state',
    /** Push: BackseatLine as the companion says it (the overlay mini chat). */
    line: 'backseat:line',
    /** Push: main asking the renderer to harvest the rolling clip buffer. */
    clipRequest: 'backseat:clip-request',
    /** 260929 backseat games: the "which game are you playing?" step. */
    gameResolve: 'backseat:game-resolve',
    gamePopular: 'backseat:game-popular',
    gameDetails: 'backseat:game-details',
  },
  // OS permission flows (260929) — microphone for calls, Screen Recording for
  // screen share on macOS. See src/shared/permissionsIpc.ts.
  permissions: {
    status: 'permissions:status',
    requestMic: 'permissions:request-mic',
    /** Opens a System Settings / ms-settings page from a fixed allowlist. */
    openSettings: 'permissions:open-settings',
    probeScreen: 'permissions:probe-screen',
    armResume: 'permissions:arm-resume',
    clearResume: 'permissions:clear-resume',
    takeResume: 'permissions:take-resume',
    relaunch: 'permissions:relaunch',
  },
  // Minecraft dashboard (260721) — bot telemetry surfaced while summoned.
  // Protocol details in src/shared/mcDashboardIpc.ts.
  mcdash: {
    get: 'mcdash:get',
    setWatching: 'mcdash:set-watching',
    /** Push: McDashboardSnapshotPush (~every 2s while watching). */
    snapshot: 'mcdash:snapshot',
    /** Invoke: 260725 play/pause ({characterId, paused} → boolean). */
    setPaused: 'mcdash:set-paused',
    /** Invoke: 260725 runtime game mode ({characterId, mode} → boolean). */
    setMode: 'mcdash:set-mode',
  },
  /** Stardew Valley install / launch (game-adapters M1, src/main/games/stardew). */
  stardew: StardewIpcChannel,
  /** Game packs (260908, src/main/games/packs.ts). */
  game: {
    /** Invoke: {game} → GamePackState (disk + live state only, no network). */
    packState: 'game:pack-state',
    /** Invoke: {game} → GamePackState once the download/install job settles. */
    packEnsure: 'game:pack-ensure',
    /** Push (main → renderer): GamePackProgressPush on every state change. */
    packProgress: 'game:pack-progress',
  },
  /** Don't Starve Together (game-adapters M2, 260908; src/shared/dstIpc.ts). */
  dst: DstChannel,
  voice: {
    /** Invoke: synthesize a spoken line ({characterId, text} → ArrayBuffer of audio/mpeg). */
    tts: 'voice:tts',
    /** Invoke: one read-aloud line, never Sei's cloud voices ({characterId, text} → {ok, audio?, provider}). */
    chatTts: 'voice:chat-tts',
    /** Invoke: may read-aloud speak for this companion ({characterId, wanted?} → {allowed, provider, reason}). */
    chatReadAloudRoute: 'voice:chat-read-aloud-route',
    /** Invoke: streaming synthesis ({characterId, text} → {streamId}); audio follows on ttsChunk. */
    ttsStream: 'voice:tts-stream',
    /** Push (main → renderer): VoiceTtsChunkPush — ordered audio chunks for a ttsStream. */
    ttsChunk: 'voice:tts-chunk',
    /** Push (main → renderer): VoiceTtsNoticePush — local TTS substitute-pack notice (260908). */
    ttsNotice: 'voice:tts-notice',
    /** Invoke: cloud STT for one call utterance ({pcm, language?} → {text} | {unavailable}). */
    stt: 'voice:stt',
    /** Invoke: prewarm the voice upstream connection (fired at mic speech open). */
    sttPrewarm: 'voice:stt-prewarm',
    /** Invoke: open/hang-up a voice call ({characterId, active, connectedMs?}). */
    callState: 'voice:call-state',
    /** Invoke: the call went live — companion should greet first (characterId). */
    greet: 'voice:greet',
    /** Invoke: on a group call, one companion reacts to another's spoken line. */
    companionTurn: 'voice:companion-turn',
    /** Invoke: the call has been quiet a while — one companion may start a topic. */
    idleNudge: 'voice:idle-nudge',
    /** Invoke: record a call line into a companion's transcript without a reply. */
    observe: 'voice:observe',
    /** Invoke (main window → main): push the always-on-top overlay's state. */
    overlaySet: 'voice:overlay-set',
    /** Push (main → overlay window): the overlay's participants + speaking state. */
    overlayState: 'voice:overlay-state',
    /** Invoke (overlay window → main): pull the current overlay state on mount. */
    overlayGet: 'voice:overlay-get',
    /** Push (main → renderer): companion hung up via end_call() ({characterId}). */
    callEnded: 'voice:call-ended',
    /** Invoke: curated voice pool for the creation picker → VoiceInfo[]. */
    list: 'voice:list',
    /** Invoke: the user's own ElevenLabs voices → OwnVoiceList (261019). */
    ownList: 'voice:own-list',
    /** Invoke: sample bytes for one own voice ({voiceId}) → ArrayBuffer (261019). */
    ownPreview: 'voice:own-preview',
    /** Invoke: Voice Library voice lookup ({input}) → LibraryVoiceLookupResult (261119). */
    libraryLookup: 'voice:library-lookup',
    /** Invoke: add a Voice Library voice ({input}) → LibraryVoiceAddResult (261119). */
    libraryAdd: 'voice:library-add',
    /** Invoke: does a stored library voice still play ({voiceId}) → LibraryVoiceStatusResult (261119). */
    libraryStatus: 'voice:library-status',
    /** Invoke: preview clip of a looked-up library voice ({voiceId}) → ArrayBuffer (261119). */
    libraryPreview: 'voice:library-preview',
    /** Invoke: default voice for others on an own-voice character ({characterId, ownGender?}) → {voiceId} (261019). */
    sharedDefault: 'voice:shared-default',
    /** Invoke: preview an arbitrary pool voice ({voiceId}) → ArrayBuffer. */
    preview: 'voice:preview',
    /** Invoke: can voice samples synthesize right now? → boolean (260720). */
    previewAvailable: 'voice:preview-available',
    /** Invoke: store/clear the BYOK ElevenLabs key ({key: string | null}) (260725). */
    elevenKeySet: 'voice:eleven-key-set',
    /** Invoke: is a BYOK ElevenLabs key stored? → {present} (260725). */
    elevenKeyStatus: 'voice:eleven-key-status',
    /** Invoke: store/clear the user's Fish Audio key ({key: string | null}) (261103). */
    fishKeySet: 'voice:fish-key-set',
    /** Invoke: is a Fish Audio key stored? → {present} (261103). */
    fishKeyStatus: 'voice:fish-key-status',
    /** Invoke: Fish Audio test line → FishAudioResult (261103). */
    fishTest: 'voice:fish-test',
    /** Invoke: set/clear a character's own Fish voice ({characterId, input}) → FishOverrideResult (261103). */
    fishOverrideSet: 'voice:fish-override-set',
    /** Invoke: sample line in one Fish voice ({voiceId}) → FishAudioResult (261103). */
    fishVoicePreview: 'voice:fish-voice-preview',
  },
  /** Local speech packs + SenseVoice STT (260816, src/main/speech/). */
  speech: {
    /** Invoke: current pack states → { packs: Record<packId, SpeechPackStatePush> }. */
    packStatus: 'speech:pack-status',
    /** Invoke: download one pack ({packId}); resolves when ready. */
    packDownload: 'speech:pack-download',
    /** Invoke: remove one downloaded pack ({packId}). */
    packRemove: 'speech:pack-remove',
    /** Push (main → renderer): full pack-state snapshot on every change. */
    packState: 'speech:pack-state',
    /** Invoke: SenseVoice transcription ({pcm, sampleRate} → {text, language?}). */
    sttTranscribe: 'speech:stt-transcribe',
  },
  /** Avatar library (261106): server-stored avatars, public locks, default. */
  avatarLibrary: {
    /** Invoke: ({characterId, sync?, fresh?}) → AvatarLibraryView. */
    list: 'avatar-library:list',
    /** Invoke: ({characterId, bytes, name}) → AvatarLibraryResult. */
    addImage: 'avatar-library:add-image',
    /** Invoke: ({characterId, zip}) → AvatarLibraryResult. */
    addModel: 'avatar-library:add-model',
    /** Invoke: ({characterId, avatarId, is_public?, is_default?}) → AvatarLibraryResult. */
    setFlags: 'avatar-library:set-flags',
    /** Invoke: ({characterId, avatarId}) → AvatarLibraryResult. */
    remove: 'avatar-library:remove',
    /** Invoke: ({characterId, avatarId | null}) → AvatarLibraryResult. */
    pick: 'avatar-library:pick',
    /** Push (main → every window): {characterId, view}. */
    changed: 'avatar-library:changed',
  },
  avatar: {
    /** Invoke: import a Live2D model zip for a character → AvatarManifest. */
    import: 'avatar:import',
    /** Invoke: fetch + import the character's cloud-hosted avatar zip
     * (metadata.avatar) → AvatarManifest. */
    download: 'avatar:download',
    /** Invoke: the character's avatar manifest → AvatarManifest | null. */
    get: 'avatar:get',
    /** Invoke: delete the character's imported Live2D model. */
    remove: 'avatar:remove',
    /** Invoke: the model bundle files for in-memory loading → AvatarModelFile[]. */
    modelFiles: 'avatar:model-files',
    /** Invoke: flip an accessory expression toggle ({characterId, name, on})
     * → the updated AvatarManifest (260806). */
    setAccessory: 'avatar:set-accessory',
    /** Push (main → every window): a character's avatar manifest changed
     * ({characterId, manifest}) — live Live2D views re-apply accessories. */
    manifestState: 'avatar:manifest-state',
    /** Invoke (main window → main): mouth-level sample for the speaking
     * companion ({id, level 0..1}), relayed to the overlay window. */
    overlayLevel: 'avatar:overlay-level',
    /** Push (main → overlay window): the relayed {id, level} samples. */
    overlayLevelState: 'avatar:overlay-level-state',
    /** Invoke (overlay window → main): pointer is over overlay chrome — stop
     * ignoring mouse events (and back). */
    overlayInteractive: 'avatar:overlay-interactive',
    /** Invoke (overlay window → main): corner-resize stream/commit
     * ({size, anchor, commit?}). */
    overlayResize: 'avatar:overlay-resize',
    /** Invoke (overlay window → main): hold-to-drag window move stream
     * ({phase, dx?, dy?}). */
    overlayMove: 'avatar:overlay-move',
    /** Push (main → overlay window): polled cursor position normalized to
     * [-1, 1] around the window center, for gaze cursor-follow. */
    overlayCursorState: 'avatar:overlay-cursor-state',
    /** Push (main → overlay window): polled pointer in window-local DIPs
     * ({inside, x, y}), the OS-independent hover source for the chrome. */
    overlayPointerState: 'avatar:overlay-pointer-state',
    /** Invoke (overlay window → main): per-character camera (character zoom +
     * pan WITHIN the tile) stream/commit ({id, zoom, x, y, commit?}). */
    overlayCamera: 'avatar:overlay-camera',
    /** Invoke (overlay window → main): edit mode entered/left — forwarded to
     * the caption window so its edit chrome tracks the avatar's pencil. */
    overlayEditing: 'avatar:overlay-editing',
    /** Invoke (overlay window → main): the overlay mute button was pressed. */
    overlayMute: 'avatar:overlay-mute',
    /** Push (main → main window): relay of the overlay mute press; the main
     * window flips useUiStore.callMuted (the mic's single source of truth). */
    muteRequest: 'avatar:mute-request',
    /** Invoke (overlay window → main, 261030): the interrupt button. */
    overlayInterrupt: 'avatar:overlay-interrupt',
    /** Push (main → main window): relay of the overlay interrupt press; the
     * main window runs useVoiceStore.interrupt. */
    interruptRequest: 'avatar:interrupt-request',
    /** Invoke (overlay window → main): toggle the caption overlay → enabled. */
    overlayCaptions: 'avatar:overlay-captions',
    /** Invoke (caption window → main): corner-resize stream/commit
     * ({width, height, anchor, commit?}). */
    captionResize: 'avatar:caption-resize',
    /** Invoke (caption window → main): drag-anywhere move stream. */
    captionMove: 'avatar:caption-move',
    /** Invoke (caption window → main): bump the caption font size → new px. */
    captionFont: 'avatar:caption-font',
    /** Push (main → caption window): the avatar overlay's edit-mode flag. */
    captionEditState: 'avatar:caption-edit-state',
    /** Invoke (caption window → main): initial {editing, fontSize} pull. */
    captionGet: 'avatar:caption-get',
  },
  user: {
    getProfile: 'user:get-profile',
    applyProfilePicture: 'user:apply-profile-picture',
    removeProfilePicture: 'user:remove-profile-picture',
    // 260724: custom app background (same _-slot portraits-dir pattern).
    applyBackground: 'user:apply-background',
    removeBackground: 'user:remove-background',
  },
  app: {
    ready: 'app:ready',
    warnings: 'app:warnings',
    // 261031 (T277): the main window's React tree mounted (send, renderer →
    // main). The boot guard counts a start as good a few seconds after it.
    rendererReady: 'app:renderer-ready',
    // 261123 launch speed: invoke, renderer → main. Answers once main has
    // registered its IPC handlers; the preload holds every call until then
    // (src/preload/mainReadyGate.ts), so the window can load before they exist.
    ipcReady: 'app:ipc-ready',
    // ── In-app updater (quick/260604-uoy) ────────────────────────────────────
    // Push (main → renderer):
    updateAvailable: 'app:update-available',       // optional update detected
    updateChecking: 'app:update-checking',         // a check started (Settings)
    updateNotAvailable: 'app:update-not-available', // check completed, up to date
    updateProgress: 'app:update-progress',         // download-progress {percent}
    updateDownloaded: 'app:update-downloaded',      // ready to install {forced}
    updateError: 'app:update-error',               // check/download failed
    whatsNew: 'app:whats-new',                     // post-update changelog
    // Invoke (renderer → main):
    updateCheck: 'app:update-check',               // manual "Check for updates"
    updateSetChannel: 'app:update-set-channel',    // advanced-updates toggle (stable vs beta)
    updateDownload: 'app:update-download',         // optional-accept download
    updateInstall: 'app:update-install',           // quitAndInstall
    whatsNewGet: 'app:whats-new-get',               // pull pending post-update changelog (race-proof)
    version: 'app:version',                         // app.getVersion()
    // ── Startup popup (261027) — refreshed on the update check's cadence ─────
    startupPopup: 'app:startup-popup',              // push: owed popup changed (or null)
    startupPopupGet: 'app:startup-popup-get',       // pull owed popup (race-proof)
    startupPopupLoaded: 'app:startup-popup-loaded', // frame loaded: verify + record shown
    startupPopupEscape: 'app:startup-popup-escape', // push: Esc pressed inside the popup frame
    startupPopupAction: 'app:startup-popup-action', // push: an allow-listed action link was clicked
    // 260603 per-profile partitioning: main pushes this AFTER the active
    // account scope has switched (sign-in / sign-out / account swap) and the
    // new profile is initialized + bot stopped. The renderer re-bootstraps
    // (reloads config + characters, re-routes to onboarding-or-home) on it.
    scopeChanged: 'app:scope-changed',
    // 260926: main pushes this at the START of a scope change, after it has
    // ended the outgoing account's live sessions, so the renderer tears down
    // its call / capture / game UI at once instead of at scope-changed.
    scopeEnding: 'app:scope-ending',
    // Phase 11 plan 12 — main-side validated launcher of OS browser for
    // ToS / Privacy links from the renderer. The renderer can't call
    // shell.openExternal directly (contextIsolation), and we don't want to
    // let it pass arbitrary URIs through — the handler gates the protocol to
    // https/mailto before dispatching to shell.openExternal (T-11-12-01). The
    // host allowlist was removed 260725; see externalUrlValidator.ts.
    openExternal: 'app:open-external',
    // 260728: wipe all local state back to a fresh install + relaunch.
    factoryReset: 'app:factory-reset',
    // 260730: quit the whole app (onboarding's X). window:close alone leaves
    // the app alive in the macOS dock with no window.
    quit: 'app:quit',
  },
  // Frameless window controls (custom titlebar on Windows/Linux). macOS keeps
  // its native traffic lights and never calls these, but the channels are
  // platform-agnostic so the renderer can wire them unconditionally.
  window: {
    minimize: 'window:minimize',
    maximizeToggle: 'window:maximize-toggle',
    close: 'window:close',
    isMaximized: 'window:is-maximized',
    maximizedChanged: 'window:maximized-changed', // push: main → renderer
    fullscreenToggle: 'window:fullscreen-toggle', // game-surface fullscreen button
    isFullscreen: 'window:is-fullscreen',
    // 260728 onboarding: hide/show the mac traffic lights around the Sui scene.
    setButtonsVisible: 'window:set-buttons-visible',
  },
  // Skin pipeline.
  skin: {
    apply: 'skin:apply',
    remove: 'skin:remove',
    uploadPng: 'skin:upload-png',
    searchMojang: 'skin:search-mojang',
    getServerUrl: 'skin:get-server-url',
    generate: 'skin:generate',
    ensure: 'skin:ensure',
  },
  // Setup wizard. `cancel` crosses the IPC boundary to abort an in-flight
  // install — a renderer-local AbortController cannot reach the main-process
  // child running `java -jar fabric-installer`.
  // `progress` is a push channel (main → renderer) for per-install progress events.
  wizard: {
    detectInstalls: 'wizard:detect-installs',
    install: 'wizard:install',
    cancel: 'wizard:cancel',
    getState: 'wizard:get-state',
    progress: 'wizard:progress',
    // One-time "run skin setup" nudge shown on first summon attempt. Read
    // ('get') / persist ('set') a profile-scoped flag so the prompt fires at
    // most once per account.
    promptShown: 'wizard:prompt-shown',
    // 260929: select the Sei profile + open the Minecraft Launcher.
    startMinecraft: 'wizard:start-minecraft',
    // 260929: is the launcher (or a game it started) still running?
    minecraftRunning: 'wizard:minecraft-running',
    // 261104: open the official launcher with no Sei profile (no-Java notes).
    openLauncher: 'wizard:open-launcher',
  },
  auth: {
    state: 'auth:state',
    // 261029: request/response read of the auth state + scope readiness.
    snapshot: 'auth:snapshot',
    signinPassword: 'auth:signin-password',
    signupPassword: 'auth:signup-password',
    signinGoogle: 'auth:signin-google',
    cancelGoogle: 'auth:cancel-google',
    // 261023 "Continue with ChatGPT" account login.
    signinChatgpt: 'auth:signin-chatgpt',
    chatgptVerifyCode: 'auth:chatgpt-verify-code',
    chatgptResendCode: 'auth:chatgpt-resend-code',
    cancelChatgpt: 'auth:cancel-chatgpt',
    linkChatgpt: 'auth:link-chatgpt',
    unlinkChatgpt: 'auth:unlink-chatgpt',
    chatgptLoginStatus: 'auth:chatgpt-login-status',
    chatgptTakePlanOffer: 'auth:chatgpt-take-plan-offer',
    signout: 'auth:signout',
    deleteAccount: 'auth:delete-account',
    exportData: 'auth:export-data',
    resendVerification: 'auth:resend-verification',
    // 260804 — redeem a 6-digit email code (signup confirmation OR password
    // recovery; main tries both). Replaced the emailed-link round trip so the
    // inbox can be opened on a different device from the app.
    verifyEmailCode: 'auth:verify-email-code',
    // 261206 email + code login: request, redeem, finish a new account.
    emailCodeRequest: 'auth:email-code-request',
    emailCodeVerify: 'auth:email-code-verify',
    emailSignupComplete: 'auth:email-signup-complete',
    emailSignupCancel: 'auth:email-signup-cancel',
    sendPasswordReset: 'auth:send-password-reset',
    updatePassword: 'auth:update-password',
    passwordRecovery: 'auth:password-recovery',
    // 260603 anti-abuse — renderer hands a solved Turnstile/hCaptcha token to
    // main before signup (inert until bot-protection is enabled). See captcha.ts.
    setCaptchaToken: 'auth:set-captcha-token',
  },
  // 260816 W7 region gate — renderer pre-check of the cached region verdict.
  // {} -> { loc: string|null, blocked: boolean } (see shared/regionGate.ts).
  region: {
    status: 'region:status',
  },
  // Phase 11 — cloud-sync queue surface. status is request/response; retry is
  // request/response (force-retry a failed op); statusUpdate is a one-way
  // push channel (main → renderer) fired whenever the queue mutates.
  sync: {
    status: 'sync:status',
    retry: 'sync:retry',
    statusUpdate: 'sync:status:update',
  },
  // Phase 11 plan 12 — ToS / Privacy acceptance gate.
  // `status` returns whether the current signed-in user has an accepted row
  // matching the active TOS_VERSION + PRIVACY_VERSION (used by Plan 11-13's
  // launch-time blocking modal); `accept` records acceptance for the current
  // user. Both go through tosGate.{isTosAccepted, recordAcceptance}.
  tos: {
    status: 'tos:status',
    accept: 'tos:accept',
  },
  // Phase 11 plan 18 (D-20) — one-shot local→cloud migration modal IPC.
  //   listLocal — returns the signed-in user's "LOCAL ONLY" character set
  //               (chars present on this machine but not in the cloud row
  //               set). Excludes is_default characters. Returns [] for
  //               signed-out users and on listMyCharacters failure.
  //   upload    — sequentially uploads the selected uuids via
  //               cloudCharacterClient.upsertCharacter + uploadSkin +
  //               uploadPortrait. Gated on isCloudWriteAllowed; partial
  //               failures returned per-uuid so the modal can show row
  //               results.
  //   shown     — read or set the "already-prompted" flag persisted at
  //               <userData>/migration-modal-shown.json. The auto-mount
  //               on sign-in consults this; Settings re-open bypasses it.
  migration: {
    listLocal: 'migration:list-local',
    upload: 'migration:upload',
    shown: 'migration:shown',
  },
  // 260603 per-profile partitioning — on-device anonymous(local)→account import.
  profile: {
    peekLocal: 'profile:peek-local',
    importFromLocal: 'profile:import-from-local',
    importOffered: 'profile:import-offered',
  },
  // Phase 12 — Browse + moderation + reports.
  //   list                  — paged listing of public moderation-clean
  //                           characters. NOT gated on cloud writes — Browse
  //                           is read-public per LIB-04 (signed-out users see
  //                           the same listing as signed-in users).
  browse: {
    list: 'browse:list',
  },
  // B4: the capabilities channel + BROWSE_ENABLED flag were removed — the
  // World (formerly Browse) tab is always available. If future feature flags
  // are needed, a new channel can be re-introduced here.
  // Phase 13 — proxy + billing + credits (PROXY-11 + D-57).
  //
  // Stub-handler surface registered today; Wave 2/3 swap the placeholder
  // returns for real proxy-client / Edge Function calls without changing
  // the channel names or argument shapes. Renderer plans 13-16+ build
  // against this contract.
  //
  //   proxy:configure        — persist aiBackendKind ('local' | 'cloud-proxy').
  //                             Wave 3: refuses 'cloud-proxy' for signed-out
  //                             users.
  //   credits:get            — snapshot of CreditsStatus (the `my_plan` view).
  //                             Refreshed by the credits:status:update push
  //                             channel below.
  //   credits:openCheckout   — open the Polar checkout (proxy-minted session)
  //                             for the requested product.
  //   credits:change-plan    — 260724: change the tier of an EXISTING
  //                             subscription (Polar subscription update).
  //   subscription:status    — read SubscriptionStatusInfo from
  //                             `subscription_status` table (D-46/47).
  //   subscription:cancel    — open the Polar customer portal
  //                             so the user can cancel.
  //   credits:status:update  — PUSH (main → renderer). Fires after every
  //                             proxied Anthropic response.
  //   credits:hard-stop      — PUSH (main → renderer). Fires on 402, i.e. the
  //                             weekly allowance is spent and no extras remain.
  proxy: {
    configure: 'proxy:configure',
    // 260725 main→renderer push: the EFFECTIVE ai_backend_kind, emitted on
    // every persisted change (apiKeyStore.onAiBackendKindChanged) and at the
    // end of every profile-scope switch. The renderer's mode display MUST
    // track this (and start as unknown) rather than assume a default — a
    // renderer that guessed 'local' while main ran cloud-proxy billed the
    // user under a BYOK-looking UI (recurring incident, last on 260725).
    kindChanged: 'proxy:kind-changed',
  },
  // 261207 (T643a): character persona moderation (main/cloud/personaModeration.ts).
  moderation: {
    checkPersona: 'moderation:check-persona',
    personaBlocked: 'moderation:persona-blocked',
    // 261207: the World NSFW label and the owner's appeal.
    labelState: 'persona:label-state',
    appeal: 'persona:appeal',
  },
  credits: {
    get: 'credits:get',
    // 260725: server-driven pricing catalog (plan_config/topup_config read).
    catalog: 'credits:catalog',
    openCheckout: 'credits:openCheckout',
    changePlan: 'credits:change-plan',
    statusUpdate: 'credits:status:update',
    hardStop: 'credits:hard-stop',
    hardStopPending: 'credits:hard-stop-pending',
    hardStopAck: 'credits:hard-stop-ack',
  },
  // 261110 Playtime: own-key / ChatGPT-plan usage ledger (main/usage/).
  usage: {
    summary: 'usage:summary',
    spendAlert: 'usage:spend-alert',
    spendAlertPending: 'usage:spend-alert-pending',
    spendAlertAck: 'usage:spend-alert-ack',
  },
  subscription: {
    status: 'subscription:status',
    cancel: 'subscription:cancel',
    // quick/260525-sbo Task 3 — auto-renewal consent record.
    recordConsent: 'subscription:record-consent',
  },
  // 260706 — in-app feedback + companion reports (proxy POST /feedback and
  // POST /report; 20/user/day server-side, rows reviewed via the dashboard).
  feedback: {
    submit: 'feedback:submit',
    report: 'feedback:report',
  },
  // 260810 — in-app phantom-call recovery (see RecoveryCandidate above and
  // src/main/recovery/). scan is read-only; repair quarantines, never deletes.
  recovery: {
    scan: 'recovery:scan',
    repair: 'recovery:repair',
    dismiss: 'recovery:dismiss',
  },
  // 261028 — desktop companion facepack pilot (src/main/facepack/). Every
  // handler answers "disabled" unless unpackaged + SEI_FACEPACK_DIR.
  facepack: {
    /** Invoke: FacepackDevInfo (dev flag + the packs in the dev dir). */
    info: 'facepack:info',
    /** Invoke: a pack's facepack.json (id) → FacepackManifest | null. */
    manifest: 'facepack:manifest',
    /** Invoke: one pack file ({id, path}) → Uint8Array | null. */
    file: 'facepack:file',
    /** Invoke: the pack id for a character (by name) → string | null. */
    forCharacter: 'facepack:for-character',
    /** Invoke: open the dev preview window → boolean. */
    openPreview: 'facepack:open-preview',
    /** Push (main → every window): a FaceCue. */
    cue: 'facepack:cue',
  },
  // 261104 SeiLink room (src/main/seilink/): packs served over sei-room://,
  // a RoomState per companion. See shared/seilinkPack.ts.
  seilink: {
    /** Invoke: SeilinkDevInfo (dev flag: unpackaged + SEI_SEILINK_PACKS). */
    devInfo: 'seilink:dev-info',
    /** Invoke: every usable pack → SeilinkPack[]. */
    packs: 'seilink:packs',
    /** Invoke: a companion's room (characterId) → SeilinkRoomPayload. */
    roomGet: 'seilink:room-get',
    /** Invoke: save a companion's room ({characterId, state}) → SeilinkRoomPayload (sanitized). */
    roomSet: 'seilink:room-set',
    /** Push (main → every window): characterId whose room was saved. */
    roomChanged: 'seilink:room-changed',
    /** Invoke: open the dev preview window (dev flag only) → boolean. */
    openPreview: 'seilink:open-preview',
    /** Invoke: she moves in (characterId) → SeilinkHostStatus. SEILINK_DISABLED while SeiLink is off. */
    hostStart: 'seilink:host-start',
    /** Invoke: she moves out → SeilinkHostStatus. */
    hostStop: 'seilink:host-stop',
    /** Invoke: → SeilinkHostStatus. */
    hostStatus: 'seilink:host-status',
    /** Invoke (261107): (on: boolean) → boolean. The profile's Idle lines toggle (config seilink_deafened, inverted). */
    setIdleLines: 'seilink:set-idle-lines',
    /** Push (main → main window): SeilinkHostStatus on every change. */
    hostStatusChanged: 'seilink:host-status-changed',
    /** Push (main → main window): characterId she was clicked on the desktop; open her chat. */
    openChat: 'seilink:open-chat',
    /** Invoke: → SeilinkAvailability (M4: whether this install can run the host). */
    availability: 'seilink:availability',
    /** Push (main → main window): SeilinkAvailability after the setting changes or the profile switches. */
    availabilityChanged: 'seilink:availability-changed',
    /** Push (main → main window): SeilinkOpenEditor; the dock's edit button or the offer, open her room editor (261106: on the desktop when `desktop`). */
    openRoomEditor: 'seilink:open-room-editor',
    /** Invoke (261106): SeilinkStageRequest → SeilinkStageResult. The main window steps out over the desktop and back (desktopStage.ts). */
    stage: 'seilink:stage',
    /** Invoke (261106): ({characterId, via}) → whether the decorate-together offer showed (decorateOffer.ts). */
    offer: 'seilink:offer',
    /** Invoke: SeiLink opened for her ({characterId, trigger}) → AnimaStatus. Starts her face-set bake/download in the background. */
    animaPrepare: 'seilink:anima-prepare',
    /** Invoke: characterId → AnimaStatus. */
    animaStatus: 'seilink:anima-status',
    /** Push (main → every window): AnimaStatus when it changes. */
    animaChanged: 'seilink:anima-changed',
    /** Send: what a RoomAvatar ended up showing ({characterId, kind}), analytics only. */
    animaShown: 'seilink:anima-shown',
    /** Invoke (261118): characterId → AnimaCutout | null, her cloud cut-out PNG while it matches her picture. */
    animaCutout: 'seilink:anima-cutout',
    /** Send (261110): a companion's voice started or stopped in this window ({characterId, speaking}); her mouth moves on the desktop. */
    voice: 'seilink:voice',
    /** Send: the companion editor opened or closed ({phase, token, characterId}); main diffs her room for her reaction line (roomReaction.ts). */
    editorSession: 'seilink:editor-session',
    /** Send (261105, T336): the editor's unsaved room ({token, characterId, state}), debounced (decorateTogether.ts). */
    editorSync: 'seilink:editor-sync',
    /** Push (261105, T336): her edits and the session counters for an open editor (SeilinkEditorEvent). */
    editorEvent: 'seilink:editor-event',
    /** Invoke (261107): "Open on login" (OpenAtLoginState). */
    loginItemGet: 'seilink:login-item-get',
    /** Invoke (261107): turn it on or off ({enabled, surface: setup|settings}) -> OpenAtLoginState after the OS read-back. */
    loginItemSet: 'seilink:login-item-set',
    /** Invoke (261206): the room display picker's choices (RoomDisplayChoices). */
    displayChoices: 'seilink:display-choices',
    /** Invoke (261206): remember a picked display key, or null for dismissed -> boolean. */
    displayChoose: 'seilink:display-choose',
    /** Send (261206): the display picker came up (analytics). */
    displayPickerShown: 'seilink:display-picker-shown',
  },
} as const;

export type IpcChannelName =
  | typeof IpcChannel.bot[keyof typeof IpcChannel.bot]
  | typeof IpcChannel.lan[keyof typeof IpcChannel.lan]
  | typeof IpcChannel.chars[keyof typeof IpcChannel.chars]
  | typeof IpcChannel.config[keyof typeof IpcChannel.config]
  | typeof IpcChannel.app[keyof typeof IpcChannel.app]
  | typeof IpcChannel.skin[keyof typeof IpcChannel.skin]
  | typeof IpcChannel.wizard[keyof typeof IpcChannel.wizard]
  | typeof IpcChannel.auth[keyof typeof IpcChannel.auth]
  | typeof IpcChannel.sync[keyof typeof IpcChannel.sync]
  | typeof IpcChannel.tos[keyof typeof IpcChannel.tos]
  | typeof IpcChannel.migration[keyof typeof IpcChannel.migration]
  | typeof IpcChannel.browse[keyof typeof IpcChannel.browse]
  | typeof IpcChannel.proxy[keyof typeof IpcChannel.proxy]
  | typeof IpcChannel.credits[keyof typeof IpcChannel.credits]
  | typeof IpcChannel.subscription[keyof typeof IpcChannel.subscription]
  | typeof IpcChannel.feedback[keyof typeof IpcChannel.feedback];
