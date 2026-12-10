/**
 * IPC handler registrations. Wires every IpcChannel.<request-response> to
 * its main-process module. Push channels (status / log / lan) are emitted
 * directly by main/index.ts via webContents.send.
 *
 * Sources:
 *   - shared/ipc.ts (IpcChannel, RendererApi)
 *   - PATTERNS §"Zod validation at every external boundary"
 */
import { ipcMain, BrowserWindow, app } from 'electron';
import { z } from 'zod';
import {
  IpcChannel,
  CHAT_TEXT_MAX,
  CHAT_HISTORY_PAGE,
  ProxyConfigureArgsSchema,
  CreditsCheckoutArgsSchema,
  CreditsChangePlanArgsSchema,
  FeedbackSubmitArgsSchema,
  ReportSubmitArgsSchema,
  RecordConsentArgsSchema,
  type WizardProgressEvent,
  type ExpansionProgressEvent,
  type GenProgressEvent,
  type GenerateUniqueResult,
  type PortraitRegenResult,
  type SkinGenResult,
  type PortraitVersionsState,
  type CharacterOverviewInfo,
  type PrefsGetResult,
  type BrowseEntry,
  type BrowsePage,
  BROWSE_SORTS,
  type CreditsStatus,
  type SubscriptionStatusInfo,
  type CreditsHardStopEvent,
  type LanState,
  type BotStatus,
  type ChatPreview,
  type ChatMessage,
  type SpokenLineContext,
} from '../shared/ipc';
import { GAME_IDS, isGameId, type GameId, type WorldState, type WorldStates } from '../shared/gameIpc';
import type { HomeNextStep } from '../shared/homeNextStep';
import { UI_LANGUAGES, normalizeUiLanguage, uiLocaleTag } from '../shared/uiLanguage';
import { localTtsModel } from '../shared/ttsEngine';
import { BACKSEAT_START_TRIGGERS, CALL_END_REASONS } from '../shared/callEndReasons';
import type { CallInterruptCounts } from '../shared/callInterrupts';
import { sanitizeCallConnect, type CallConnectTiming } from '../shared/callConnect';
import type { FishAudioResult, FishOverrideResult } from '../shared/fishVoices';
import { CharacterSchema, UserConfigSchema, UserPreferencesSchema, MAX_COMPANION_SLOTS, type Character, type UserConfig } from '../shared/characterSchema';
import { SHOWN_PROVIDERS, GRANDFATHERED_PROVIDERS, type ProviderKind } from '../shared/llmCatalog';
import { loadConfig } from './configStore';
import { DEFAULT_CHARACTER_UUIDS } from './defaultCharacters';
import { listCharacters, getCharacter, expandAndSaveCharacter, saveCharacter, deleteCharacter, resetMemoryForCharacter, checkCreateQuota, recordCreation } from './characterStore';
import {
  addKnowledgeEntry,
  compactKnowledge,
  deleteKnowledgeEntry,
  listKnowledge,
  readKnowledgeEntry,
  updateKnowledgeEntry,
} from './knowledge/knowledgeStore';
import { extractKnowledgeText, KNOWLEDGE_ENTRY_MAX_BYTES } from './knowledge/extractText';
import { scanRecovery, repairRecovery, dismissRecovery } from './recovery/recoveryService';
import { libraryCharacterCount } from './uniqueGeneration';
import { paths } from './paths';
import {
  CHAT_ATTACH_MAX_COUNT,
  CHAT_ATTACH_MAX_DATA_CHARS,
  CHAT_ATTACH_MAX_TOTAL_BYTES,
  CHAT_ATTACH_NAME_MAX,
  CHAT_THUMB_MAX_CHARS,
  attachmentNote,
} from '../shared/chatAttachments';
import {
  saveApiKey,
  hasApiKey,
  safeStorageBackendKind,
  onAiBackendKindChanged,
} from './apiKeyStore';
import { capture as trackAnalytics, getAnalyticsOptOut, setAnalyticsOptOut } from './analytics';
import {
  checkPersonaDraft,
  checkSavedPersonaInBackground,
  personaCloudAllowed,
  personaFlaggedError,
  personaKnownFlagged,
  personaLabelState,
  sendPersonaAppeal,
  setPersonaBlockedHandler,
} from './cloud/personaModeration';
import { NO_PERSONA_LABEL, type PersonaAppealResult, type PersonaBlockedEvent, type PersonaLabelState } from '../shared/personaModeration';
import { FIRST_VIEW_EVENT, firstViewProps } from './startupMarks';
import { ciMark } from './velopackBoot';
import {
  REPLY_LATENCY_EVENT,
  recordReplyLatency,
  sanitizeRendererReplyLatency,
  startChatReplyClock,
  type ChatReplyClock,
} from './replyLatency';
import { BACKSEAT_PERF_EVENT } from '../shared/backseatPerf';
import { blockedAutoSummon, clearSummonBlock } from './summonGuard';
import { noteCreditWall, type CreditWallContext } from './creditWall';
import {
  ackPendingHardStop,
  ackPendingSpendAlert,
  capNoticeHardStop,
  capNoticeSpendAlert,
  peekPendingHardStop,
  peekPendingSpendAlert,
} from './capNotices';
import { observeOnboardingEvent } from './onboardingFunnel';
import { getLanDiagnosis } from './lanSources';
import { sanitizeRendererSetupProps, trackMcScan, trackOpenLauncher, trackStardewScan, trackStartMinecraft } from './setupTelemetry';
import { GAME_SETUP_EVENT } from '../shared/setupTelemetry';
import { isSeilinkRendererEvent, sanitizeSeilinkTrack } from '../shared/seilinkTelemetry';
import { isSeilinkIntroEvent, sanitizeSeilinkIntroTrack } from '../shared/seilinkIntroTelemetry';
import { isSeilinkSetupEvent, sanitizeSeilinkSetupTrack } from '../shared/seilinkSetupTelemetry';
import { registerPermissionHandlers } from './permissions/permissionsService';
import { setSupervisor as setAuthSupervisor } from './auth/authHandlers';
import type { BotSupervisor } from './botSupervisor';
import { noteSeilinkAvatarChanged } from './seilink/host/hostSignals';

// ── Moderation kill-switch ─────────────────────────────────────────────────
// When false, publishing a shared character SKIPS the image/prompt moderation
// gate entirely: runModerationGate marks the row clean directly instead of
// calling the moderate-character-images / moderate-character-prompt Edge
// Functions. Turned OFF 260707 because the prompt moderation was
// false-positive-rejecting legitimate combat-flavored personas (e.g. the
// bundled Sui), blocking users from publishing valid characters to World.
// Re-enable (set true) once the proxy's moderation thresholds are tuned.
// NOTE: client-side, so it reaches users on their next app update — it does not
// retroactively change already-installed apps (those still moderate until they
// update). To disable moderation for existing installs immediately you'd neuter
// the Edge Functions in the private proxy instead.
const MODERATION_ENABLED = false;

// ── Auto-remoderate-on-reset (260707) ──────────────────────────────────────
// When moderation is ENABLED, the reset_moderation_on_portrait_change DB
// trigger nulls moderation_status whenever a shared character's portrait bytes
// change. The user-initiated share/save paths re-run the gate immediately, but
// a background portrait re-upload (sync queue), an owner-change storage
// relocation, or a fresh-device first-save can null a shared character WITHOUT
// a following moderation pass — leaving it stuck out of World
// (search_public_characters requires moderation_status='clean').
//
// This sweep re-runs the gate for the signed-in user's OWN shared characters
// whose moderation_status is null, restoring them to World once they pass. It
// is invoked from authState on sign-in (fire-and-forget).
//
// Dormant under the all-green exemption: while MODERATION_ENABLED === false the
// reset trigger writes 'clean' (never null), so the sweep query below matches
// zero rows and this is a complete no-op. Even if a null row somehow existed,
// runModerationGate honors the kill-switch and writes 'clean' (it never calls
// the Edge Functions and never flags), so this can never hide an all-green or
// first-party-exempt character.
//
// Wired as a module-level delegate assigned by registerIpcHandlers so the sweep
// can reuse the in-closure runModerationGate as the single moderation entry
// point (rather than duplicating its adapter wiring).
let _runResetRemoderationSweep: ((userId: string) => Promise<void>) | null = null;

/**
 * Re-moderate the signed-in user's shared characters whose moderation_status was
 * reset to null (see the note above). Best-effort and non-blocking; a no-op
 * until registerIpcHandlers has wired the delegate and while moderation is off.
 */
export function remoderateResetSharedCharactersOnSignIn(userId: string): Promise<void> {
  return _runResetRemoderationSweep?.(userId) ?? Promise.resolve();
}

export interface IpcHandlerDeps {
  supervisor: BotSupervisor;
  /**
   * Returns the loopback skin server's baseUrl, or null if
   * the server failed to bind on boot. Used by the skin:get-server-url IPC
   * handler to surface the URL to the renderer + wizard. Closure-via-
   * getter so a future restart of the skin server is observable.
   */
  getSkinServerBaseUrl: () => string | null;
  /**
   * Per-step progress sink for the wizard install flow.
   * The orchestrator's `onProgress` callback funnels through here so the IPC
   * handler can push the event onto the `wizard:progress` channel via
   * `webContents.send`. Injected from main/index.ts where `mainWindow` lives.
   */
  sendWizardProgress: (ev: WizardProgressEvent) => void;
  /**
   * Streaming progress sink for the persona-expansion LLM call inside
   * chars:save. The expandAndSaveCharacter `onProgress` callback funnels
   * through here so the IPC handler can push each tick onto the
   * `chars:expansion-progress` channel. Injected from main/index.ts.
   */
  sendExpansionProgress: (ev: ExpansionProgressEvent) => void;
  /**
   * 260703 procgen — stage-progress sink for the unique-companion generation
   * pipeline (gen:start). The generateUnique `emit` callback funnels through
   * here so the IPC handler can push each GenProgressEvent tick onto the
   * gen:progress channel; the renderer filters by requestId. Injected from
   * main/index.ts (mirrors sendExpansionProgress).
   */
  sendGenProgress: (ev: GenProgressEvent) => void;
  /**
   * Returns the current LAN state snapshot. The `lan:state` channel only
   * PUSHES on change, so a freshly-(re)loaded renderer pulls this on mount to
   * seed its store — otherwise a reload while a world is open shows
   * "not connected" until the LAN state next happens to change. Closure-via-
   * getter so it always reflects main's latest `latestLanState`.
   */
  getLanState: () => LanState;
  /**
   * 260703: force one LAN detection pass right now, refreshing the state that
   * getLanState reads. Awaited at the top of chat:send so the companion's
   * world-open answer reflects live truth instead of an up-to-2s-stale poll
   * (the player often messages seconds after clicking "Open to LAN").
   * Optional — absent means chat answers from the cached poll.
   */
  refreshLanState?: () => Promise<void>;
  /**
   * 260703: like {@link refreshLanState} but RETURNS the fresh LanState. Backs
   * the `lan:check-now` invoke channel — the renderer's summon click awaits it
   * so it gates on live ground truth rather than the possibly-damped snapshot
   * (a world that just closed must not summon into a dead port). Falls back to
   * the cached `getLanState()` on any error. Optional for older wiring.
   */
  checkLanNow?: () => Promise<LanState>;
  /**
   * Game adapters (M0, 260908): every registered game's world state (the
   * world:get snapshot) and a fresh per-game detection pass (world:check-now).
   * Optional for older wiring; absent means only Minecraft (via getLanState).
   */
  getWorldStates?: () => WorldStates;
  worldCheckNow?: (game: GameId) => Promise<WorldState>;
  /**
   * Current per-character bot statuses (snapshot). The `bot:status` channel
   * only PUSHES on transitions, so a freshly-(re)subscribed renderer pulls
   * this to seed its summons map — otherwise a session that went online
   * before the subscription attached stays invisible (no popup, profile stuck
   * on "Play together"). Wired in index.ts to the currentStatuses map.
   */
  getBotStatuses: () => BotStatus[];
  /**
   * A chat-launched join (fired non-blocking so the chat turn doesn't hang)
   * failed. Post a short notice into the transcript so the player isn't left
   * with the companion's "hopping in" and then silence. Wired in index.ts.
   */
  notifyLaunchFailed: (characterId: string, reason: string) => void;
  /** Task 4 — true only when the character's bot is fully spawned in-world. */
  isSessionOnline: (characterId: string) => boolean;
  /** 261020: the game of the character's live play session, or null (chat quit_game plan label). */
  sessionGame?: (characterId: string) => GameId | null;
  /**
   * Voice streaming (260706): push ONE already-persisted companion message to the
   * renderer (the `chat:message` channel, no re-persist). Backs the streaming
   * voice turn's per-sentence emit. Wired in index.ts to pushChatMessage.
   */
  pushChatMessage?: (characterId: string, message: ChatMessage, speech?: SpokenLineContext) => void;
  /**
   * Voice calls (260705): a call that was actually LIVE just ended (renderer
   * reports how long audio flowed). Posts the "You and X called for Y" system
   * row to the transcript. Wired in index.ts to emitCallSession.
   */
  notifyCallEnded?: (
    characterId: string,
    connectedMs: number,
    reason: string,
    interrupts?: CallInterruptCounts,
    connect?: CallConnectTiming,
  ) => void;
  /**
   * Voice calls (260705): the call pipeline went live — make the companion
   * speak first. In-game → supervisor.greetVoiceCall port event; idle → a
   * standalone chat-brain greeting turn (replies pushed + spoken). Wired in
   * index.ts.
   */
  greetVoiceCall?: (characterId: string, peers?: string[]) => void;
}

/**
 * Canonical persona-id validator. Used by every IPC handler that accepts a
 * characterId — chars.* AND skin.*.
 *
 * Phase 11 D-23 — UUID v4 is canonical id. The previous kebab-case slug
 * regex was retired after runUuidRenameMigration rewrote any pre-existing
 * slug-keyed files (characters/<slug>.json, skins/<slug>.png, memory/<slug>/)
 * to UUID-keyed paths. The IdSchema is the defense-in-depth gate at the IPC
 * boundary: skinStore.applyPng / portraitStore.applyPortrait / paths.* build
 * filesystem path components from this id, so anything that isn't a UUID
 * (hyphens at wrong positions, slashes, dots, null bytes) is rejected here
 * BEFORE main builds the path.
 */
const IdSchema = z.string().regex(
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  { message: 'characterId must be a UUID' },
);

/** 260929: a backseat game id (the registry in shared/backseatGames.ts). */
/** T630: chat:send attachments (limits in shared/chatAttachments.ts). */
const ChatAttachmentUploadsSchema = z
  .array(
    z.object({
      id: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/),
      kind: z.enum(['image', 'text', 'pdf']),
      name: z.string().min(1).max(CHAT_ATTACH_NAME_MAX),
      mime: z.string().min(1).max(100),
      size: z.number().int().nonnegative().max(CHAT_ATTACH_MAX_TOTAL_BYTES),
      data: z.string().min(1).max(CHAT_ATTACH_MAX_DATA_CHARS),
      thumb: z
        .string()
        .max(CHAT_THUMB_MAX_CHARS)
        .regex(/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/)
        .optional(),
      truncated: z.boolean().optional(),
    }),
  )
  .max(CHAT_ATTACH_MAX_COUNT)
  // The image payload is what main forwards as the media type: only the
  // re-encoded JPEG the composer makes is accepted.
  .refine((list) => list.every((a) => a.kind !== 'image' || a.mime === 'image/jpeg'), { message: 'image must be jpeg' })
  .refine((list) => list.every((a) => a.kind !== 'pdf' || a.mime === 'application/pdf'), { message: 'pdf mime' })
  .refine((list) => list.reduce((n, a) => n + a.size, 0) <= CHAT_ATTACH_MAX_TOTAL_BYTES, { message: 'too large' });

const BackseatGameIdSchema = z.string().max(40).regex(/^[a-z0-9_-]+$/);
const BackseatGameSelectionSchema = z.object({
  gameId: BackseatGameIdSchema,
  universeId: z.number().int().positive().optional(),
});

/**
 * 260703 procgen — thrown when a CREATE (chars:save of a new id) or a
 * library-add (chars:add-to-library / chars:restore-default) would push the
 * Home companion count past MAX_COMPANION_SLOTS. Plain human-readable text:
 * these handlers surface failures via `err.message` directly (the renderer
 * pre-checks slots in the UI, so this backstop message IS the user copy).
 */
const SLOT_LIMIT_REACHED_MESSAGE =
  `You can only have ${MAX_COMPANION_SLOTS} companions. Remove one to make room.`;


/** Current Home companion count ≥ the slot cap (see libraryCharacterCount). */
async function libraryIsFull(): Promise<boolean> {
  const [cfg, chars] = await Promise.all([loadConfig(), listCharacters()]);
  // Foreign World characters cached by mere browsing must not count — mirror
  // the renderer's library filter (libraryCharacterCount does the same).
  const { getCurrentAuthState } = await import('./auth/authState');
  const auth = getCurrentAuthState();
  const currentUserId = auth.kind === 'signed_in' ? auth.user.id : null;
  return libraryCharacterCount(chars, cfg, currentUserId) >= MAX_COMPANION_SLOTS;
}

/**
 * Auth channel Zod gates (Phase 10). signin allows any non-empty password
 * (the user might be retrying a typo against an existing account whose
 * stored password predates a future min-length policy bump); signup enforces
 * >= 8 chars to match the Supabase project setting in plan 04.
 */
const SignInPasswordSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});
const SendPasswordResetSchema = z.object({
  email: z.string().email(),
});
/**
 * 260804 — 6-digit email code redemption. Length is a RANGE, not 6: Supabase's
 * token length is a dashboard setting (6-10 digits) that can be raised without
 * a client release, and the renderer strips separators before sending, so
 * pinning 6 here would turn a config change into a validation failure. The
 * lower bound just rejects an empty submit; main normalizes and Supabase is the
 * authority on whether the token is real.
 */
const VerifyEmailCodeSchema = z.object({
  email: z.string().email(),
  code: z.string().min(4).max(16),
});
/**
 * 261206 email + code login. The address is validated in main (a malformed one
 * comes back as an `invalid_email` result the panel can show, not an IPC
 * throw). The code is a range for the same reason as VerifyEmailCodeSchema.
 */
const EmailCodeRequestSchema = z.object({
  email: z.string().max(320),
  resend: z.boolean().optional(),
});
const EmailLoginVerifySchema = z.object({
  email: z.string().max(320),
  code: z.string().min(1).max(32),
});
const EmailSignupCompleteSchema = z.object({
  dobYear: z.number().int().min(1900).max(new Date().getFullYear()),
  dobMonth: z.number().int().min(1).max(12),
  dobDay: z.number().int().min(1).max(31),
});
// Mirrors the signup password floor (8 chars) so a reset can't set a password
// weaker than signup would allow. Supabase enforces its own minimum too.
const UpdatePasswordSchema = z.object({
  password: z.string().min(8),
});
/**
 * Signup schema includes the COPPA DOB triple (F-10, quick/260525-usc).
 *
 * Year range: 1900 .. (new Date().getFullYear()) — anything outside this
 * window is rejected as a malformed dropdown selection. Month 1..12, day
 * 1..31. We deliberately do NOT validate "day is valid for month/year"
 * here (Feb 30, Apr 31, etc.) — age comparison via the wall-clock
 * derivation in signUpWithPassword is the load-bearing check; an
 * impossible date that happens to clear the 13-year threshold just lets
 * the user proceed, and an impossible date that fails it correctly
 * rejects them.
 *
 * Privacy minimization: the DOB itself is never persisted; main computes
 * the age and stores only the derived boolean fact `age >= 13` (via the
 * existence of a successful auth.signUp call).
 */
const SignUpPasswordSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  dobYear: z.number().int().min(1900).max(new Date().getFullYear()),
  dobMonth: z.number().int().min(1).max(12),
  dobDay: z.number().int().min(1).max(31),
});

/**
 * skin:apply request shape.
 *
 * `characterId` MUST go through IdSchema — the persona id becomes a
 * filesystem path component inside skinStore.applyPng. The renderer's
 * preload bindings never validate; main is the trust boundary.
 *
 * `username` is the per-persona MC in-game name (atomic skin+username
 * write). Validation is delegated to CharacterSchema.parse()
 * inside saveCharacter — that's where the `^[A-Za-z0-9_]+$` length 1-16
 * regex lives. Empty string after trim = clear (null). Undefined/null = no change.
 */
const ApplySkinArgsSchema = z.object({
  characterId: IdSchema,
  pngBase64: z.string().min(1),
  source: z.enum(['upload', 'username']),
  mojangUsername: z.string().nullable().optional(),
  username: z.string().nullable().optional(),
});

// 260725: guard so a macOS re-bootstrap (registerIpcHandlers can run again on
// dock-icon reopen) doesn't stack duplicate kind-change listeners.
let kindPushWired = false;

export function registerIpcHandlers(deps: IpcHandlerDeps): void {
  // Live-feed every persisted ai_backend_kind flip to the renderer's mode
  // display (see emitAiBackendKindChanged). Scope switches emit separately
  // from profileScope.
  if (!kindPushWired) {
    kindPushWired = true;
    onAiBackendKindChanged((kind) => emitAiBackendKindChanged(kind));
    // A backend flip changes the active LLM's vision verdict (cloud-proxy is
    // always 'yes'); keep the llm:capability mirror current alongside.
    onAiBackendKindChanged(() => {
      void (async () => {
        const { pushLlmCapability } = await import('./llm/capability');
        await pushLlmCapability();
      })();
    });
  }
  /**
   * Ensure the cloud row + portrait Storage object exist for `characterId`
   * BEFORE the moderation gate runs. Without this, the moderation Edge
   * Function's ownership-check SELECT (moderate-character-images line 124)
   * returns 404 (`character_not_found`) and our callEdgeFunction wrapper
   * throws, which publishWithModeration catches and surfaces as the generic
   * "Moderation service is temporarily unavailable" copy — confusing because
   * the provider was never actually called.
   *
   * Race in plain terms: saveCharacter enqueues a cloud-mirror upsert
   * fire-and-forget (characterStore.ts ~130); chars:save's willShare branch
   * and chars:set-shared(true) then immediately invoke runModerationGate,
   * which hits the Edge Function before the queue drained. Solution: do the
   * upsert synchronously here (shared = whatever the local row says — likely
   * false; the gate's own upsertCharacter call later flips to shared=true on
   * a clean verdict).
   *
   * Portrait: if portrait_image is set, also upload the bytes synchronously
   * so SightEngine's URL fetch succeeds. portrait_image=null short-circuits
   * to a 'no-portrait' clean verdict inside the Edge Function (lines 156-158
   * + 205-207), so we can skip the upload in that case.
   *
   * Skin is best-effort — the gate doesn't read skin bytes, so async sync
   * via the regular queue is fine.
   */
  async function ensureCloudRowForModeration(
    characterId: string,
    ownerUuid: string,
    accessToken: string,
  ): Promise<void> {
    const { getCharacter: getLocal } = await import('./characterStore');
    const char = await getLocal(characterId);
    if (!char) throw new Error(`character ${characterId} not found locally`);

    console.log(
      `[sei] ensureCloudRowForModeration: upserting ${characterId} (owner=${ownerUuid}, local.owner=${char.owner ?? 'null'}, shared=${char.shared}, portrait=${char.portrait_image ?? 'null'})`,
    );

    // Use an explicitly JWT-authed client for EVERY call below — upsert, verify
    // SELECT, and the portrait Storage upload. The singleton getClient()'s
    // ambient session is not reliably applied to outgoing requests in the main
    // process (see supabaseClient.ts getAuthedClient): when auth.getSession()
    // doesn't resolve, supabase-js's fetchWithAuth falls back to the anon key,
    // so RLS sees auth.uid()=null. PostgREST tolerates this intermittently, but
    // the Storage INSERT then trips "portraits new row violates row-level
    // security policy" → the moderation Edge Function 502s → the user sees the
    // misleading "Moderation service is temporarily unavailable." Passing the
    // JWT in global.headers.Authorization makes auth.uid() deterministic.
    const { getAuthedClient } = await import('./auth/supabaseClient');
    const authed = getAuthedClient(accessToken);

    const { upsertCharacter, uploadPortrait } = await import('./cloud/cloudCharacterClient');
    await upsertCharacter({ ...char, owner: ownerUuid }, ownerUuid, authed);

    // Verify the row landed before handing off to the moderation gate. The
    // Edge Function uses adminClient (service_role, RLS-bypassing) for its
    // SELECT, so if a row visible to service_role doesn't exist, the upsert
    // silently no-op'd — usually because the JWT didn't carry auth.uid()
    // through to the INSERT's WITH CHECK clause. Surfacing this explicitly
    // beats the misleading "Moderation service is temporarily unavailable"
    // copy downstream.
    const { data: verifyRow, error: verifyErr } = await authed
      .from('characters')
      .select('id, owner, portrait_image, shared')
      .eq('id', characterId)
      .maybeSingle();
    if (verifyErr) {
      console.warn(
        `[sei] ensureCloudRowForModeration: verify SELECT failed for ${characterId}: ${verifyErr.message}`,
      );
    } else if (!verifyRow) {
      console.warn(
        `[sei] ensureCloudRowForModeration: row ${characterId} NOT visible after upsert — RLS likely rejected INSERT (auth.uid() vs ${ownerUuid})`,
      );
    } else {
      console.log(
        `[sei] ensureCloudRowForModeration: verified row ${characterId} (owner=${verifyRow.owner}, portrait_image=${verifyRow.portrait_image ?? 'null'}, shared=${verifyRow.shared})`,
      );
    }

    if (char.portrait_image) {
      try {
        const { readFile } = await import('node:fs/promises');
        const bytes = await readFile(paths.portraitPath(characterId));
        // Server-side signed-URL upload (asymmetric-JWT bridge): storage-api
        // can't verify our ES256 token, so uploadPortrait routes through the
        // sign-character-asset-upload Edge Function. Pass the access token, not
        // the authed client — the client no longer touches storage directly.
        await uploadPortrait(characterId, bytes, 'png', accessToken);
        console.log(
          `[sei] ensureCloudRowForModeration: uploaded portrait for ${characterId} (${bytes.byteLength} bytes)`,
        );
      } catch (err) {
        // Non-fatal: if the portrait file is missing on disk (legacy install,
        // partial write), the Edge Function will still find row.portrait_image
        // set and SightEngine will 404 → 502. The user retries; meanwhile the
        // upsert above succeeded so the moderation gate doesn't hit the row-
        // missing 404 path. Logging only.
        console.warn(
          `[sei] ensureCloudRowForModeration: portrait upload for ${characterId} failed: ${(err as Error).message}`,
        );
      }
    }
  }

  // 260525-qy0 Task 4 — moderation gate runner shared by:
  //   - the new chars.save shared=true branch
  //   - the new chars.setShared(true) branch
  //
  // Returns the PublishResult tagged union from moderationGate. Caller decides
  // how to surface ok:false to the renderer (chars.save throws with friendlyMessage;
  // chars.setShared throws with friendlyMessage — same shape as the existing
  // CharacterPage.tsx catch).
  //
  // All adapter logic lifted verbatim from the previous browse.publishWithModeration
  // IPC handler so behavior is identical to what the dead-code path would have done.
  async function runModerationGate(
    characterId: string,
  ): Promise<import('./cloud/moderationGate').PublishResult> {
    const result = await runModerationGateInner(characterId);
    // 261111: a published character gets its World grid thumbnail made by the
    // proxy from the stored (now clean) portrait. Fire-and-forget; the grid
    // falls back to the full portrait until it exists.
    if (result.ok) {
      void import('./cloud/portraitThumb')
        .then((m) => m.requestPortraitThumb(characterId))
        .catch(() => {});
    }
    return result;
  }

  async function runModerationGateInner(
    characterId: string,
  ): Promise<import('./cloud/moderationGate').PublishResult> {
    const { isCloudWriteAllowed } = await import('./auth/authState');
    if (!(await isCloudWriteAllowed())) {
      return {
        ok: false,
        code: 'CLOUD_MODERATION_PROVIDER_UNAVAILABLE',
        friendlyMessage: 'Please sign in and accept the Terms of Service before publishing.',
      } as const;
    }
    const { getClient } = await import('./auth/supabaseClient');
    const { data: { session } } = await getClient().auth.getSession();
    if (!session?.access_token) {
      return {
        ok: false,
        code: 'CLOUD_MODERATION_PROVIDER_UNAVAILABLE',
        friendlyMessage: 'Please sign in before publishing.',
      } as const;
    }
    const accessToken = session.access_token;

    // Moderation bypass. Two reasons to skip the image/prompt Edge Functions and
    // mark the row clean directly:
    //   1. MODERATION_ENABLED === false — the global kill-switch (see above).
    //   2. First-party defaults (sui/lyra/marv) — curated dev content, always
    //      exempt even when moderation is re-enabled. Re-running the gate on
    //      every edit was landing moderation_status=null on these rows and
    //      silently dropping them out of World (search_public_characters only
    //      returns moderation_status='clean').
    // The write is a targeted UPDATE (no Edge Function, and no full-row upsert
    // that could clobber the uploaded portrait_image with a bundle path). It runs
    // AFTER ensureCloudRowForModeration's portrait upload in both chars.save and
    // chars.setShared, so it overrides the reset_moderation_on_portrait_change
    // trigger's null. Best-effort — publishing must never be blocked by it.
    //
    // 261207 World NSFW label (product call, msgs 3848/3850): the persona check
    // decides the status instead of a blind 'clean'. Flagged = 'soft_flagged'
    // (the profile's NSFW label; the character stays public, publishing is
    // never refused), clean = 'clean', both with the persona:v1 stamp; a check
    // that could not run writes no status (the row keeps its value and the
    // proxy's World sweep checks it). So an edit that cleans the text clears
    // the label, and one that makes it explicit adds it. An admin 'flagged'
    // (hidden) row is never overwritten: that write is filtered on it
    // (main/cloud/publishModerationStatus.ts).
    const isFirstPartyDefault = (Object.values(DEFAULT_CHARACTER_UUIDS) as string[]).includes(characterId);
    if (!MODERATION_ENABLED || isFirstPartyDefault) {
      const provider = MODERATION_ENABLED ? 'first-party-exempt' : 'moderation-disabled';
      try {
        const { getAuthedClient } = await import('./auth/supabaseClient');
        const client = getAuthedClient(accessToken);
        const { error } = await client
          .from('characters')
          .update({
            shared: true,
            moderation_checked_at: new Date().toISOString(),
            moderation_provider: provider,
          })
          .eq('id', characterId);
        if (error) {
          console.warn(`[sei] moderation-bypass (${provider}) write failed for ${characterId}: ${error.message}`);
        }
        const { publishModerationStatus, writePublishModerationStatus } = await import('./cloud/publishModerationStatus');
        const { personaPublishStamp } = await import('./cloud/personaModeration');
        const status = await publishModerationStatus(characterId, isFirstPartyDefault, {
          getCharacter,
          stamp: personaPublishStamp,
        });
        await writePublishModerationStatus(client as never, characterId, status);
      } catch (err) {
        console.warn(`[sei] moderation-bypass (${provider}) write threw for ${characterId}: ${(err as Error).message}`);
      }
      return { ok: true, moderationProvider: provider, textProvider: provider };
    }

    const [
      { publishWithModeration },
      { callEdgeFunction },
      { upsertCharacter, downloadCharacter },
      { getSupabaseUrl },
    ] = await Promise.all([
      import('./cloud/moderationGate'),
      import('./auth/edgeFunctionClient'),
      import('./cloud/cloudCharacterClient'),
      import('./env'),
    ]);

    // Adapter bag is identical to the one in the old browse.publishWithModeration
    // handler (pre-260525-qy0). Copy is verbatim.
    return await publishWithModeration(characterId, {
      callEdgeFunction: async <T,>(name: string, opts: { jwt: string; body: unknown; timeoutMs?: number }) => {
        const res = await callEdgeFunction(name, {
          jwt: opts.jwt,
          body: opts.body,
          timeoutMs: opts.timeoutMs,
        });
        if (!res.ok) {
          throw new Error(`edge-${name}-failed: status=${res.status} ${res.message}`);
        }
        return res.json as T;
      },
      upsertCharacter: async (char, ownerUuid) => {
        const characterShape = {
          id: char.id,
          kind: ((char.kind as string | null) ?? 'custom') as Character['kind'],
          public_id: (char.public_id as string | null) ?? null,
          name: char.name,
          slug: (char.slug as string | null) ?? null,
          persona: {
            source: char.persona_source,
            expanded: char.persona_expanded,
          },
          is_default: false,
          shared: (char.shared as boolean) ?? true,
          created: (char.created as string | null) ?? new Date().toISOString(),
          last_launched: (char.last_launched as string | null) ?? null,
          playtime_ms: Number(char.playtime_ms ?? 0),
          portrait_image: (char.portrait_image as string | null) ?? null,
          skin: {
            source: (char.skin_source as 'bundled' | 'upload' | 'username' | 'none') ?? 'none',
            mojang_username: (char.mojang_username as string | null) ?? null,
            png_sha256: (char.skin_png_sha256 as string | null) ?? null,
            applied_at: (char.skin_applied_at as string | null) ?? null,
          },
          username: (char.username as string | null) ?? null,
          metadata: (char.metadata as Record<string, unknown>) ?? {},
        };
        await upsertCharacter(characterShape, ownerUuid);
      },
      reExpandPersona: async (id) => {
        const cloudChar = await downloadCharacter(id);
        return cloudChar?.persona.expanded ?? '';
      },
      getCharacter: async (id) => {
        // Read from the LOCAL store, not cloud. The chars.save (and
        // chars.setShared) flow writes the row locally BEFORE invoking the
        // moderation gate, and the cloud mirror is fire-and-forget — so the
        // cloud row may not yet exist when this runs. Previously this called
        // downloadCharacter(id) and threw "character X not found in cloud",
        // surfacing as the chars:save error users saw on new-character save.
        // Local data is the source of truth at gate time; the gate only needs
        // name + persona text + owner to call the moderation Edge Functions,
        // all of which are populated locally.
        const { getCharacter: getLocal } = await import('./characterStore');
        const c = await getLocal(id);
        if (!c) throw new Error(`character ${id} not found`);
        return {
          id: c.id,
          owner: c.owner ?? session.user.id,
          name: c.name,
          persona_source: c.persona.source,
          persona_expanded: c.persona.expanded,
          slug: c.slug,
          shared: c.shared,
          created: c.created,
          last_launched: c.last_launched,
          playtime_ms: c.playtime_ms,
          portrait_image: c.portrait_image,
          skin_source: c.skin.source,
          mojang_username: c.skin.mojang_username,
          skin_png_sha256: c.skin.png_sha256,
          skin_applied_at: c.skin.applied_at,
          username: c.username,
          // Fold the human-facing description into metadata.description. The
          // local Character keeps it as a TOP-LEVEL field, but the cloud row
          // (and every cloud upsert path — see cloudCharacterClient.upsertCharacter
          // / rowToCharacter) carries it inside metadata.description. Without
          // this fold, publishWithModeration spreads this row straight into its
          // final upsertCharacter call with metadata:{}, CLOBBERING the
          // description that the earlier ensureCloudRowForModeration / sync-queue
          // upserts wrote — so every character published through the gate lost
          // its description in cloud and other users saw "No description provided".
          metadata:
            c.description != null
              ? { ...c.metadata, description: c.description }
              : c.metadata,
        };
      },
      getJwt: async () => accessToken,
      supabaseUrl: getSupabaseUrl(),
    });
  }

  // Auto-remoderate-on-reset delegate (see module-level note near
  // MODERATION_ENABLED). Assigned once here so the exported entry point can
  // reuse runModerationGate. registerIpcHandlers runs at app init, before any
  // sign-in event fires, so the delegate is always set before it's called.
  _runResetRemoderationSweep = async (userId: string): Promise<void> => {
    const MAX_RESET_SWEEP = 25;
    try {
      const { isCloudWriteAllowed } = await import('./auth/authState');
      if (!(await isCloudWriteAllowed())) return;

      const { getClient, getAuthedClient } = await import('./auth/supabaseClient');
      const {
        data: { session },
      } = await getClient().auth.getSession();
      const accessToken = session?.access_token;
      if (!accessToken) return;

      // Only the caller's OWN shared rows whose moderation was reset to null.
      // RLS + owner=userId keep this scoped to the signed-in user; the null
      // filter is what makes this dormant while moderation is disabled.
      const { data, error } = await getAuthedClient(accessToken)
        .from('characters')
        .select('id')
        .eq('owner', userId)
        .eq('shared', true)
        .is('moderation_status', null)
        .limit(MAX_RESET_SWEEP);
      if (error) {
        console.warn(`[sei] remoderate-on-reset: query failed: ${error.message}`);
        return;
      }
      const ids = (data ?? []).map((r) => (r as { id: string }).id);
      if (ids.length === 0) return; // no reset rows — dormant under all-green

      console.log(
        `[sei] remoderate-on-reset: re-running gate for ${ids.length} reset shared character(s)`,
      );
      for (const id of ids) {
        try {
          const res = await runModerationGate(id);
          console.log(
            `[sei] remoderate-on-reset: ${id} → ${
              res.ok ? `restored (${res.moderationProvider})` : `left hidden (${res.code})`
            }`,
          );
        } catch (err) {
          console.warn(`[sei] remoderate-on-reset: ${id} failed: ${(err as Error).message}`);
        }
      }
    } catch (err) {
      console.warn(`[sei] remoderate-on-reset: sweep threw: ${(err as Error).message}`);
    }
  };

  // Bot supervision
  // Game adapters (M0): the payload is {characterId, game?}; a bare id string
  // (older preload) is still accepted and means Minecraft.
  const SummonArgSchema = z.union([
    IdSchema,
    z.object({ characterId: IdSchema, game: z.enum(GAME_IDS as unknown as [GameId, ...GameId[]]).optional() }),
  ]);
  ipcMain.handle(IpcChannel.bot.summon, async (_event, argRaw: unknown) => {
    const arg = SummonArgSchema.parse(argRaw);
    const id = typeof arg === 'string' ? arg : arg.characterId;
    const game: GameId = typeof arg === 'string' ? 'minecraft' : (arg.game ?? 'minecraft');
    // 260828: this handler is the USER-ACTION summon path (the renderer's
    // Summon button and every popup retry go through it). A manual attempt is
    // never blocked — it clears any pre-gate auto-retry block so the automatic
    // paths (launch() tool, voice launch honors) get a fresh chance too.
    clearSummonBlock(id);
    await deps.supervisor.summon(id, game);
  });
  ipcMain.handle(IpcChannel.bot.stop, async (_event, idArg: unknown) => {
    // Multi-summon: `stop(id)` drains one session; `stop()` (no id) drains all.
    const id = idArg == null ? undefined : IdSchema.parse(idArg);
    await deps.supervisor.stop(id);
  });
  // Bot-status snapshot (pull). Seeds a freshly-(re)subscribed renderer's
  // summons map; the bot:status channel only pushes on transitions.
  ipcMain.handle(IpcChannel.bot.getStatuses, async (): Promise<BotStatus[]> => {
    return deps.getBotStatuses();
  });

  // LAN state snapshot (pull). Seeds a freshly-(re)loaded renderer; the
  // lan:state channel only pushes on change.
  ipcMain.handle(IpcChannel.lan.get, async (): Promise<LanState> => {
    return deps.getLanState();
  });

  // Fresh, undamped LAN detection pass (pull). Backs the summon click's
  // live-truth gate so a just-closed world isn't summoned into. Falls back to
  // the cached snapshot if the on-demand check is unwired or throws.
  ipcMain.handle(IpcChannel.lan.checkNow, async (): Promise<LanState> => {
    try {
      return (await deps.checkLanNow?.()) ?? deps.getLanState();
    } catch {
      return deps.getLanState();
    }
  });

  // Game adapters (M0): the per-game world union. world:get seeds a freshly
  // loaded renderer (world:state only pushes on change); world:check-now is
  // the generic summon flow's live-truth gate. With no world wiring (older
  // main) Minecraft's state is derived from getLanState.
  ipcMain.handle(IpcChannel.world.get, async (): Promise<WorldStates> => {
    return deps.getWorldStates?.() ?? { minecraft: { game: 'minecraft', ...deps.getLanState() } };
  });
  ipcMain.handle(IpcChannel.world.checkNow, async (_event, gameArg: unknown): Promise<WorldState> => {
    const game: GameId = isGameId(gameArg) ? gameArg : 'minecraft';
    try {
      if (deps.worldCheckNow) return await deps.worldCheckNow(game);
      if (game === 'minecraft') return { game, ...((await deps.checkLanNow?.()) ?? deps.getLanState()) };
    } catch {
      /* fall through to the cached snapshot */
    }
    const cached = deps.getWorldStates?.()[game];
    return cached ?? (game === 'minecraft' ? { game, ...deps.getLanState() } : { game, kind: 'unavailable' });
  });

  // Character CRUD
  ipcMain.handle(IpcChannel.chars.list, async (): Promise<Character[]> => {
    return await listCharacters();
  });
  ipcMain.handle(IpcChannel.chars.get, async (_event, idArg: unknown): Promise<Character | null> => {
    const id = IdSchema.parse(idArg);
    return await getCharacter(id);
  });
  // Pre-flight daily-creation quota check (MAX_CREATIONS_PER_DAY, local
  // rolling-24h log). Best-effort UX gate; the chars:save create path is the
  // enforcing backstop. See characterStore.checkCreateQuota.
  ipcMain.handle(
    IpcChannel.chars.checkCreateQuota,
    async (): Promise<{ blocked: boolean; resetsAt: string | null }> => {
      return await checkCreateQuota();
    },
  );
  // 260516-0yw: chars.save runs the LLM expansion call (main owns the
  // Anthropic API key) and returns the persisted Character so the renderer
  // can update its store with the new persona.expanded.
  // 260517-frz: when the renderer passes `{ skipExpansion: true }`, main
  // writes `character.persona.expanded` verbatim and skips the LLM call.
  // This is how the Edit modal supports manual editing of the long-form
  // prompt — the user's edits win, no regeneration is triggered.
  ipcMain.handle(IpcChannel.chars.save, async (_event, charArg: unknown, optsArg: unknown): Promise<Character> => {
    const parsedCharacter = CharacterSchema.parse(charArg);

    // 261120 `expandOnly`: run the persona expansion and return the expanded
    // character WITHOUT writing it. The profile Regenerate uses it so the
    // write happens afterwards on the row as it is THEN (the renderer's
    // character save queue re-reads it and applies only the persona fields):
    // a whole-row write at the end of a ~30 s expansion reverted any edit
    // saved meanwhile. No write means no create, quota, owner or moderation
    // step here; the renderer's follow-up save runs those as usual.
    if (
      optsArg != null &&
      typeof optsArg === 'object' &&
      (optsArg as { expandOnly?: unknown }).expandOnly === true
    ) {
      const requestId = (optsArg as { expansionRequestId?: unknown }).expansionRequestId;
      // 261207 (T643a): never expand a flagged persona with the cloud LLM
      // (the editor asks first; this is the backstop).
      if ((await checkPersonaDraft(parsedCharacter)).flagged) {
        const source = parsedCharacter.persona.source ?? '';
        return { ...parsedCharacter, persona: { ...parsedCharacter.persona, expanded: source } };
      }
      return await expandAndSaveCharacter({
        character: parsedCharacter,
        persist: false,
        onProgress:
          typeof requestId === 'string'
            ? (p: { fraction: number; section: string }): void =>
                deps.sendExpansionProgress({ requestId, ...p })
            : undefined,
      });
    }

    // 260703 procgen slot backstop — a CREATE (id not yet on disk) may not push
    // the Home library past MAX_COMPANION_SLOTS. Updates to an existing
    // character are always allowed (they don't add a slot). Defaults are never
    // saved through this path. This is defense-in-depth behind the renderer's
    // pre-check and the generateUnique guard.
    //
    // 260705: a CREATE is also subject to the daily creation cap
    // (MAX_CREATIONS_PER_DAY, rolling 24h — checkCreateQuota). The renderer
    // pre-checks and shows CreationLimitModal before entering the wizard;
    // this is the backstop for the mid-flow race, and the thrown sentinel
    // contains 'daily_limit_reached' — the string AddCharacterScreen already
    // pattern-matches to land on the same modal.
    const isCreate = (await getCharacter(parsedCharacter.id).catch(() => null)) === null;
    if (isCreate) {
      if (await libraryIsFull()) {
        throw new Error(SLOT_LIMIT_REACHED_MESSAGE);
      }
      const quota = await checkCreateQuota();
      if (quota.blocked) {
        throw new Error('character creation failed: daily_limit_reached');
      }
    }

    const skipExpansion =
      optsArg != null &&
      typeof optsArg === 'object' &&
      (optsArg as { skipExpansion?: unknown }).skipExpansion === true;
    let skipExpansionForced = false;

    // Streaming-progress routing key. When present, build an onProgress bridge
    // that stamps each expansion tick with this id and pushes it onto the
    // chars:expansion-progress channel; the renderer filters by the same id.
    // Absent → expansion still streams internally, it just emits no ticks.
    const expansionRequestId =
      optsArg != null &&
      typeof optsArg === 'object' &&
      typeof (optsArg as { expansionRequestId?: unknown }).expansionRequestId === 'string'
        ? (optsArg as { expansionRequestId: string }).expansionRequestId
        : undefined;
    const onProgress = expansionRequestId
      ? (p: { fraction: number; section: string }): void =>
          deps.sendExpansionProgress({ requestId: expansionRequestId, ...p })
      : undefined;

    // Stamp owner on local-only characters at save time so the renderer can
    // filter by current account on sign-in. Without this, characters created
    // while signed in as A had a null owner and would later leak into B's
    // Home grid (the legacy `c.owner == null → show` fallback). Defaults are
    // never owned (D-22). For everything else, copy from the live session.
    let character = parsedCharacter;
    if (!parsedCharacter.is_default) {
      try {
        const { getClient } = await import('./auth/supabaseClient');
        const session = (await getClient().auth.getSession()).data.session;
        if (session?.user.id) {
          character = { ...parsedCharacter, owner: session.user.id };
        }
      } catch {
        // No session / supabase init failure: leave owner unset, character is
        // local-only and visible only when signed-out per HomeGrid filter.
      }
    }

    // 260525-qy0 Task 4 — gate every shared=true transition through the
    // moderation pipeline BEFORE the cloud upsert. Defaults (D-22) can never
    // be shared, so willShare implicitly excludes them.
    const willShare = character.shared === true && !character.is_default;

    // Analytics (260707): a create (not an edit). `source` distinguishes a
    // wizard/prompt-expander companion from an advanced full-custom one
    // (skipExpansion). No persona/name content is sent.
    if (isCreate) {
      trackAnalytics('character_created', {
        source: skipExpansion ? 'custom' : 'expander',
        shared: willShare,
      });
    }

    // 261207 (T643a): a persona flagged on cloud is never expanded by the
    // cloud LLM. The editor pre-checks and asks first; this is the backstop
    // (the same text, so the stored verdict answers it). The player's text
    // is kept verbatim as the prompt, like a create with expansion off.
    if (!skipExpansion && (await checkPersonaDraft(character)).flagged) {
      const source = character.persona.source ?? '';
      character = { ...character, persona: { ...character.persona, expanded: character.persona.expanded || source } };
      skipExpansionForced = true;
    }
    const skipExpand = skipExpansion || skipExpansionForced;

    if (!willShare) {
      // Fast path — private save (or default-with-shared=false). Existing
      // behavior preserved exactly.
      if (skipExpand) {
        await saveCharacter(character);
        if (isCreate) await recordCreation();
        checkSavedPersonaInBackground(character);
        return character;
      }
      const persisted = await expandAndSaveCharacter({ character, onProgress });
      if (isCreate) await recordCreation();
      checkSavedPersonaInBackground(persisted);
      return persisted;
    }

    // Phase 1 — local persist as PRIVATE first. This defuses the sync-queue
    // race where saveCharacter's fire-and-forget mirror could enqueue
    // shared=true to cloud BEFORE moderation runs. The cloud row lands as
    // private; moderation's own upsertCharacter adapter does the shared=true
    // flip on clean.
    const draftPrivate: Character = { ...character, shared: false };
    let persistedPrivate: Character;
    if (skipExpand) {
      await saveCharacter(draftPrivate);
      persistedPrivate = draftPrivate;
    } else {
      persistedPrivate = await expandAndSaveCharacter({ character: draftPrivate, onProgress });
    }
    // The character is on disk from here on — count the creation now, before
    // the (long, failure-prone) moderation + cloud-sync tail.
    if (isCreate) await recordCreation();

    // Phase 2 — run moderation gate. On clean, the gate's upsertCharacter
    // adapter has already written shared=true to cloud; re-sync the local
    // row via saveCharacterRaw (no mirror) so we don't double-queue.
    //
    // Sync-upsert the cloud row + portrait FIRST. saveCharacter above only
    // enqueued a fire-and-forget mirror; if the queue hasn't drained, the
    // moderation Edge Function's row lookup 404s and the friendly "moderation
    // service unavailable" copy fires even though the provider was never
    // actually called.
    try {
      const { getClient } = await import('./auth/supabaseClient');
      const session = (await getClient().auth.getSession()).data.session;
      if (session?.user?.id && session.access_token) {
        await ensureCloudRowForModeration(persistedPrivate.id, session.user.id, session.access_token);
      }
    } catch (err) {
      console.warn(`[sei] pre-moderation sync upsert for ${persistedPrivate.id}: ${(err as Error).message}`);
    }
    const result = await runModerationGate(persistedPrivate.id);
    if (!result.ok) {
      // Local row stays at shared=false. Renderer surfaces friendlyMessage.
      throw new Error(result.friendlyMessage);
    }
    const { saveCharacterRaw } = await import('./characterStore');
    const persistedShared: Character = { ...persistedPrivate, shared: true };
    await saveCharacterRaw(persistedShared);
    return persistedShared;
  });
  // ── Persona moderation (261207, T643a) ───────────────────────────────────
  // main/cloud/personaModeration.ts. A refused cloud interaction pushes the
  // popup to the renderer and ends that character's live sessions here (the
  // renderer drops it from a call and closes its game panels).
  setPersonaBlockedHandler((ev) => {
    emitPersonaBlocked(ev);
    void endPersonaFlaggedSessions(deps, ev.characterId);
  });
  ipcMain.handle(IpcChannel.moderation.checkPersona, async (_event, draftRaw: unknown) => {
    const draft = z
      .object({
        id: IdSchema,
        name: z.string().max(200),
        description: z.string().max(20_000).nullable().optional(),
        persona: z.object({ source: z.string().max(100_000), expanded: z.string().max(100_000) }),
      })
      .parse(draftRaw);
    return await checkPersonaDraft({ ...draft, is_default: false });
  });
  // 261207: World NSFW label + appeal (main/cloud/personaModeration.ts).
  ipcMain.handle(IpcChannel.moderation.labelState, async (_event, idArg: unknown): Promise<PersonaLabelState> => {
    const id = z.string().uuid().safeParse(idArg);
    if (!id.success) return NO_PERSONA_LABEL;
    return await personaLabelState(id.data);
  });
  ipcMain.handle(IpcChannel.moderation.appeal, async (_event, idArg: unknown): Promise<PersonaAppealResult> => {
    const id = z.string().uuid().parse(idArg);
    return await sendPersonaAppeal(id);
  });
  ipcMain.handle(IpcChannel.chars.delete, async (_event, idArg: unknown): Promise<void> => {
    const id = IdSchema.parse(idArg);
    const char = await getCharacter(id);
    if (!char) throw new Error('Character not found.');
    // Refuse to delete the active character — UI should never request this.
    if (deps.supervisor.isActive(id)) {
      throw new Error('Cannot delete the currently summoned character. Stop first.');
    }
    if (char.is_default) {
      // Defaults are bundled (D-22) and never actually leave the disk —
      // 260703 procgen: Home visibility for defaults is OPT-IN via
      // UserConfig.added_default_ids (they live in the World tab otherwise),
      // so "remove from library" strips the id from that list. The legacy
      // removed_default_ids field is no longer consulted anywhere.
      const { updateConfig } = await import('./configStore');
      let removed = false;
      await updateConfig((cfg) => {
        const added = (cfg.added_default_ids ?? []).filter((x) => x !== id);
        removed = added.length !== (cfg.added_default_ids ?? []).length;
        return removed ? { ...cfg, added_default_ids: added } : cfg;
      });
      if (removed) void (await import('./cloud/librarySync')).syncLibraryRoster('default-removed');
      // 261104 SeiLink M4: a removed default that had moved in moves out.
      if (removed) void (await import('./seilink/host/seilinkHost')).onSeilinkCharacterRemoved(id);
      return;
    }
    await deleteCharacter(id);
  });
  ipcMain.handle(IpcChannel.chars.restoreDefault, async (_event, idArg: unknown): Promise<void> => {
    const id = IdSchema.parse(idArg);
    const char = await getCharacter(id);
    if (!char) throw new Error('Character not found.');
    if (!char.is_default) {
      throw new Error('Only default characters can be restored.');
    }
    const { loadConfig, updateConfig } = await import('./configStore');
    const cfg = await loadConfig();
    // 260703 procgen slot backstop — re-adding a default to Home occupies a
    // slot; refuse when the library is already full UNLESS this default is
    // already counted (a no-op re-add must not falsely block).
    const alreadyOnHome = (cfg.added_default_ids ?? []).includes(id);
    if (!alreadyOnHome && (await libraryIsFull())) {
      throw new Error(SLOT_LIMIT_REACHED_MESSAGE);
    }
    // 260703 procgen: Home visibility for defaults is OPT-IN — inviting a
    // default writes it into added_default_ids (the set HomeGrid/IconRail and
    // the slot guard above actually read).
    if (!alreadyOnHome) {
      await updateConfig((cur) =>
        (cur.added_default_ids ?? []).includes(id)
          ? cur
          : { ...cur, added_default_ids: [...(cur.added_default_ids ?? []), id] },
      );
      void (await import('./cloud/librarySync')).syncLibraryRoster('default-invited');
    }
  });

  // Add a non-default foreign-owned (World) character to the user's library.
  // Step 1: cache-on-demand pulls the cloud row + skin + portrait onto local
  //          disk so the bot can run it offline.
  // Step 2: write the id into UserConfig.added_world_ids so HomeGrid and
  //          IconRail surface the character on Home despite its owner being
  //          someone else. Defaults follow the restoreDefault path above.
  ipcMain.handle(IpcChannel.chars.addToLibrary, async (_event, idArg: unknown): Promise<void> => {
    const id = IdSchema.parse(idArg);
    const { getActiveScope } = await import('./paths');
    const scope = getActiveScope();
    // 260703 procgen slot backstop — adding a World character occupies a Home
    // slot; refuse when the library is already full UNLESS it ALREADY occupies a
    // slot. "Already counted" must mirror the exact membership rule
    // libraryCharacterCount uses, NOT merely "cached locally and not default":
    // opening/hovering a World card runs charsOpenPrepare → ensureLocallyCached,
    // which caches the foreign row on disk, so a bare `!is_default` check treats
    // every browsed-but-not-invited character as counted and skips the backstop —
    // letting a full 4/4 user invite a 5th and silently drop an existing one. A
    // foreign row occupies a slot ONLY when it is actually invited
    // (config.added_world_ids); a merely-cached row does not.
    {
      const { loadConfig: loadCfg } = await import('./configStore');
      const preCfg = await loadCfg();
      const { getCurrentAuthState } = await import('./auth/authState');
      const auth = getCurrentAuthState();
      const currentUserId = auth.kind === 'signed_in' ? auth.user.id : null;
      const localExisting = await getCharacter(id).catch(() => null);
      let alreadyCounted: boolean;
      if (localExisting?.is_default) {
        // Bundled default → occupies a slot only when invited to Home.
        alreadyCounted = (preCfg.added_default_ids ?? []).includes(id);
      } else if (
        localExisting != null &&
        currentUserId != null &&
        localExisting.owner != null &&
        localExisting.owner !== currentUserId
      ) {
        // Foreign-owned (World) row → counts only when explicitly invited;
        // merely cached by browsing does NOT count.
        alreadyCounted = (preCfg.added_world_ids ?? []).includes(id);
      } else if (localExisting != null) {
        // Own or legacy null-owner local char → always occupies a slot.
        alreadyCounted = true;
      } else {
        // Not cached locally yet → count it only if already invited.
        alreadyCounted = (preCfg.added_world_ids ?? []).includes(id);
      }
      if (!alreadyCounted && (await libraryIsFull())) {
        throw new Error(SLOT_LIMIT_REACHED_MESSAGE);
      }
    }
    const { ensureLocallyCached } = await import('./cloud/cacheOnDemand');
    await ensureLocallyCached(id);
    // The slot check and the cache ran against `scope`; an account switch
    // during the download must not add the character to the next account.
    if (getActiveScope() !== scope) {
      const { accountSwitchingError } = await import('./profile/scopeBarrier');
      throw accountSwitchingError();
    }
    const { updateConfig } = await import('./configStore');
    let wasAdded = false;
    await updateConfig(
      (cfg) => {
        const added = new Set(cfg.added_world_ids ?? []);
        if (added.has(id)) return cfg;
        added.add(id);
        wasAdded = true;
        return { ...cfg, added_world_ids: Array.from(added) };
      },
      { scope },
    );
    if (wasAdded) void (await import('./cloud/librarySync')).syncLibraryRoster('world-added');
  });

  // Remove a foreign-owned World character from the user's library. Two
  // steps: strip the id from UserConfig.added_world_ids so HomeGrid +
  // IconRail re-filter, then wipe the local cache files (JSON + portrait +
  // skin + memory). DOES NOT enqueue any cloud delete — the user doesn't own
  // the row, RLS would reject it, and we'd burn a sync-queue retry slot.
  // Refuses to act while the character is summoned.
  ipcMain.handle(IpcChannel.chars.removeFromLibrary, async (_event, idArg: unknown): Promise<void> => {
    const id = IdSchema.parse(idArg);
    if (deps.supervisor.isActive(id)) {
      throw new Error('Cannot remove the currently summoned character. Stop first.');
    }
    const { updateConfig } = await import('./configStore');
    let removed = false;
    await updateConfig((cfg) => {
      const added = (cfg.added_world_ids ?? []).filter((x) => x !== id);
      removed = added.length !== (cfg.added_world_ids ?? []).length;
      return removed ? { ...cfg, added_world_ids: added } : cfg;
    });
    if (removed) void (await import('./cloud/librarySync')).syncLibraryRoster('world-removed');
    // Wipe local cache files via the same hand-rolled deletion the reconcile
    // sweep uses (skips the cloud-mirror enqueue inside characterStore.
    // deleteCharacter that would 403 against RLS for a foreign-owned row).
    const { unlink, rm } = await import('node:fs/promises');
    const targets = [
      paths.characterPath(id),
      paths.characterPortraitPath(id),
      paths.skinPngPath(id),
    ];
    for (const target of targets) {
      try {
        await unlink(target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.warn(`[sei] removeFromLibrary unlink ${target}: ${(err as Error).message}`);
        }
      }
    }
    // D-28 canonical portrait + stored version sidecars (260909).
    await (await import('./portraitFiles')).deletePortraitFiles(id);
    try {
      await rm(paths.memoryDir(id), { recursive: true, force: true });
    } catch (err) {
      console.warn(`[sei] removeFromLibrary memory dir ${id}: ${(err as Error).message}`);
    }
    try {
      await rm(paths.knowledgeDir(id), { recursive: true, force: true });
    } catch (err) {
      console.warn(`[sei] removeFromLibrary knowledge dir ${id}: ${(err as Error).message}`);
    }
    try {
      await rm(paths.avatarsDir(id), { recursive: true, force: true });
    } catch (err) {
      console.warn(`[sei] removeFromLibrary avatar dir ${id}: ${(err as Error).message}`);
    }
    try {
      await rm(paths.seilinkRoomPath(id), { force: true });
    } catch (err) {
      console.warn(`[sei] removeFromLibrary seilink room ${id}: ${(err as Error).message}`);
    }
    // Drop from the character index so chars.list doesn't re-surface it.
    try {
      const { readFile, writeFile, mkdir } = await import('node:fs/promises');
      const idxPath = paths.indexPath();
      const raw = await readFile(idxPath, 'utf8').catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return null;
        throw err;
      });
      if (raw == null) return;
      const parsed = JSON.parse(raw) as { version?: number; order?: unknown };
      if (!Array.isArray(parsed.order)) return;
      const next = parsed.order.filter((x) => x !== id);
      if (next.length === parsed.order.length) return;
      await mkdir(paths.charactersDir(), { recursive: true });
      await writeFile(idxPath, JSON.stringify({ version: 1, order: next }, null, 2) + '\n');
    } catch (err) {
      console.warn(`[sei] removeFromLibrary index for ${id}: ${(err as Error).message}`);
    }
    // 261104 SeiLink M4: if she moved in, she moves out.
    void import('./seilink/host/seilinkHost').then((m) => m.onSeilinkCharacterRemoved(id)).catch(() => {});
  });
  ipcMain.handle(IpcChannel.chars.resetMemory, async (_event, idArg: unknown): Promise<void> => {
    const id = IdSchema.parse(idArg);
    // Refuse while bot is reading/writing memory at runtime.
    if (deps.supervisor.isActive(id)) {
      throw new Error('Cannot reset memory of the currently summoned character. Stop first.');
    }
    await resetMemoryForCharacter(id);
  });

  // ── 260725 Knowledge — per-character user-provided reference files ────────
  // All parsing/sanitizing lives in main (knowledge/extractText.ts); character
  // and entry ids are UUID-gated because both become path components under
  // paths.knowledgeDir. Uploads arrive as base64 with a pre-decode length cap
  // (512 KB raw ≈ 700 KB base64) so a hostile renderer can't balloon memory.
  const KnowledgeCharId = z.string().uuid();
  const KnowledgeEntryId = z.string().uuid();
  ipcMain.handle(IpcChannel.knowledge.extract, async (_event, argsRaw: unknown) => {
    const args = z
      .object({ name: z.string().min(1).max(300), bytesBase64: z.string().min(1).max(720_000) })
      .parse(argsRaw);
    const bytes = Buffer.from(args.bytesBase64, 'base64');
    return extractKnowledgeText(args.name, bytes);
  });
  ipcMain.handle(IpcChannel.knowledge.list, async (_event, idArg: unknown) => {
    return listKnowledge(KnowledgeCharId.parse(idArg));
  });
  ipcMain.handle(IpcChannel.knowledge.read, async (_event, idArg: unknown, entryArg: unknown) => {
    return readKnowledgeEntry(KnowledgeCharId.parse(idArg), KnowledgeEntryId.parse(entryArg));
  });
  ipcMain.handle(IpcChannel.knowledge.add, async (_event, idArg: unknown, entryRaw: unknown) => {
    const id = KnowledgeCharId.parse(idArg);
    const entry = z
      .object({
        title: z.string().min(1).max(200),
        content: z.string().min(1).max(KNOWLEDGE_ENTRY_MAX_BYTES * 2),
        source: z.enum(['upload', 'text']).optional(),
      })
      .parse(entryRaw);
    return addKnowledgeEntry(id, entry);
  });
  ipcMain.handle(
    IpcChannel.knowledge.update,
    async (_event, idArg: unknown, entryArg: unknown, patchRaw: unknown) => {
      const patch = z
        .object({
          title: z.string().min(1).max(200).optional(),
          content: z.string().min(1).max(KNOWLEDGE_ENTRY_MAX_BYTES * 2).optional(),
        })
        .parse(patchRaw);
      return updateKnowledgeEntry(KnowledgeCharId.parse(idArg), KnowledgeEntryId.parse(entryArg), patch);
    },
  );
  ipcMain.handle(IpcChannel.knowledge.delete, async (_event, idArg: unknown, entryArg: unknown) => {
    await deleteKnowledgeEntry(KnowledgeCharId.parse(idArg), KnowledgeEntryId.parse(entryArg));
  });
  ipcMain.handle(IpcChannel.knowledge.compact, async (_event, idArg: unknown) => {
    return compactKnowledge(KnowledgeCharId.parse(idArg));
  });

  // ── 260810 Phantom-call recovery ──────────────────────────────────────────
  // scan is read-only + shape-only; repair quarantines (backup + sidecars
  // before any original is touched, see recovery/recoveryService.ts). The
  // characterId becomes a path component under paths.memoryDir, so it is
  // format-gated here (memory dirs are UUIDs post-11-03, legacy slugs before;
  // both fit the charset, and neither can carry a separator or dot).
  const RecoveryCharId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
  ipcMain.handle(IpcChannel.recovery.scan, async () => scanRecovery());
  ipcMain.handle(
    IpcChannel.recovery.repair,
    async (_event, idArg: unknown, windowsRaw: unknown) => {
      const id = RecoveryCharId.parse(idArg);
      const windows = z
        .array(z.object({ start: z.number().finite(), end: z.number().finite() }))
        .min(1)
        .max(50)
        .parse(windowsRaw);
      // Refuse while the bot holds this character's memory dir at runtime —
      // same guard as chars:reset-memory. (Voice/backseat sessions are ended
      // renderer-side before the modal offers a repair.)
      if (deps.supervisor.isActive(id)) {
        throw new Error('Cannot clean up while the character is summoned. Stop first.');
      }
      return repairRecovery(id, windows);
    },
  );
  ipcMain.handle(IpcChannel.recovery.dismiss, async (_event, keysRaw: unknown) => {
    const keys = z.array(z.string().min(1).max(120)).max(500).parse(keysRaw);
    await dismissRecovery(keys);
  });

  // Phase 11 D-28 — portrait pipeline. Renderer canvas-resizes + re-encodes
  // bytes (≤1024², ≤500KB) and hands them here as base64. We re-validate
  // (magic + size + PNG dim) in portraitStore.applyPortrait before writing.
  //
  // characterId is gated through z.string().uuid() — the post-11-03 schema
  // requires UUID v4 for `Character.id`, and `paths.portraitPath(uuid)` builds
  // a filesystem path component, so UUID format is the path-traversal defense.
  // The kebab-case IdSchema above is for legacy slug callers; portrait IPC
  // is UUID-only from day one (T-11-06-03).
  ipcMain.handle(IpcChannel.chars.applyPortrait, async (_event, argsRaw: unknown): Promise<string> => {
    const args = z.object({
      characterId: z.string().uuid(),
      bytesBase64: z.string().min(1),
      format: z.enum(['png', 'jpeg', 'webp']),
    }).parse(argsRaw);
    const bytes = Buffer.from(args.bytesBase64, 'base64');
    const { applyPortrait } = await import('./portraitStore');
    return await applyPortrait({ characterId: args.characterId, bytes });
  });

  ipcMain.handle(IpcChannel.chars.removePortrait, async (_event, idArg: unknown): Promise<void> => {
    const id = z.string().uuid().parse(idArg);
    const { removePortrait } = await import('./portraitStore');
    await removePortrait(id);
  });

  // 260909 — card-image versions + regeneration. characterId is UUID-gated
  // (path-traversal defense, same as applyPortrait); the version `file` is
  // additionally pinned to `<that uuid>-v<n>.png` before it touches a path.
  ipcMain.handle(IpcChannel.chars.portraitVersions, async (_event, idArg: unknown): Promise<PortraitVersionsState> => {
    const id = z.string().uuid().parse(idArg);
    const { getPortraitVersions } = await import('./portraitStore');
    return await getPortraitVersions(id);
  });
  // 261110 — the profile Overview's cloud facts. Never throws past parsing.
  ipcMain.handle(IpcChannel.chars.overviewInfo, async (_event, idArg: unknown): Promise<CharacterOverviewInfo> => {
    const id = z.string().uuid().parse(idArg);
    const { characterOverviewInfo } = await import('./cloud/characterOverview');
    const { getProfileNames } = await import('./cloud/cloudCharacterClient');
    const { fetchAddCounts } = await import('./cloud/browseQuery');
    const { getCurrentAuthState } = await import('./auth/authState');
    const { getClient } = await import('./auth/supabaseClient');
    const { previewVoiceIdFor } = await import('./voice/voiceAssign');
    const { isPoolVoiceId } = await import('../shared/poolVoiceIds');
    const { NO_VOICE_ID } = await import('../shared/voiceIds');
    const { SHOW_ADD_COUNTS } = await import('../shared/addCounts');
    return await characterOverviewInfo(id, {
      getCharacter,
      currentUserId: () => {
        const auth = getCurrentAuthState();
        return auth.kind === 'signed_in' ? auth.user.id : null;
      },
      profileNames: getProfileNames,
      // Nothing shows the count while it is hidden, so it is not read.
      addCounts: SHOW_ADD_COUNTS ? (ids) => fetchAddCounts(getClient(), ids) : null,
      sampleVoiceId: (c) => {
        if (c.metadata?.voiceId === NO_VOICE_ID) return null;
        const voice = previewVoiceIdFor(c);
        return isPoolVoiceId(voice) ? voice : null;
      },
    });
  });
  ipcMain.handle(IpcChannel.chars.portraitSelect, async (_event, argsRaw: unknown): Promise<PortraitVersionsState> => {
    const args = z.object({
      characterId: z.string().uuid(),
      file: z.string().min(1).max(80),
    }).parse(argsRaw);
    const allowed = new RegExp(`^${args.characterId}(?:-v\\d+)?\\.png$`, 'i');
    if (!allowed.test(args.file)) throw new Error('Unknown portrait version.');
    const { selectPortraitVersion } = await import('./portraitStore');
    return await selectPortraitVersion(args);
  });
  // SINGLE-FLIGHT per character: a double click (or StrictMode double effect)
  // must not burn two of the three lifetime regenerations. A second call while
  // one is running joins the in-flight promise.
  const portraitRegenInflight = new Map<string, Promise<PortraitRegenResult>>();
  ipcMain.handle(IpcChannel.chars.portraitRegenerate, (_event, idArg: unknown): Promise<PortraitRegenResult> => {
    const id = z.string().uuid().parse(idArg);
    const running = portraitRegenInflight.get(id);
    if (running) return running;
    const promise = (async (): Promise<PortraitRegenResult> => {
      try {
        const { regeneratePortrait } = await import('./uniqueGeneration');
        return await regeneratePortrait({ characterId: id });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[sei] chars:portrait-regenerate unexpected throw: ${message}`);
        return { ok: false, code: 'generation_failed', message };
      } finally {
        portraitRegenInflight.delete(id);
      }
    })();
    portraitRegenInflight.set(id, promise);
    return promise;
  });

  // ── In-app chat (Phase 18/19) ─────────────────────────────────────────────
  // The chat LLM call runs entirely in main (mirrors personaExpansion) — no
  // forked bot. `chat:send` may run the launch tool, which consults the live
  // LAN state and summons the bot when a world is open.
  // On-disk the transcript is append-only and never trimmed (260705), but the
  // UI hot path must NOT ship the whole file: a heavy user's chat.jsonl grows to
  // thousands of rows (including hidden voice rows), and reading+parsing+shipping
  // all of it froze the chat screen on open. The open ships only the most recent
  // CHAT_HISTORY_PAGE rows; the FULL transcript stays reachable via
  // chat:history-before, which the renderer calls page by page as the user
  // scrolls toward the top (infinite scrollback, 260721). The model's own
  // context is bounded separately by continuity (rolling summary + recent
  // window); these reads are UI-only.
  ipcMain.handle(IpcChannel.chat.history, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const { readRecent } = await import('./chat/chatStore');
    return await readRecent(id, CHAT_HISTORY_PAGE);
  });

  ipcMain.handle(IpcChannel.chat.historyBefore, async (_event, argsRaw: unknown) => {
    const args = z
      .object({
        characterId: IdSchema,
        // Cursor: the id of the renderer's oldest loaded row. Free-form (ids are
        // main-minted or legacy), just bounded so junk can't ship a novel.
        beforeId: z.string().min(1).max(256),
      })
      .parse(argsRaw);
    const { readBefore } = await import('./chat/chatStore');
    return await readBefore(args.characterId, args.beforeId, CHAT_HISTORY_PAGE);
  });

  // 261125 (O5 chat latency): the player is typing. Warm the proxy connection
  // so the send's LLM request does not open a fresh TCP+TLS connection (fetch
  // drops idle ones after 4s); on the ChatGPT plan, prefetch the model
  // catalog the turn would otherwise fetch first. proxyPrewarm.ts throttles.
  ipcMain.handle(IpcChannel.chat.prewarm, async (): Promise<void> => {
    const { prewarmChatUpstream } = await import('./proxyPrewarm');
    await prewarmChatUpstream();
  });

  ipcMain.handle(IpcChannel.chat.send, async (_event, argsRaw: unknown) => {
    // 261106 reply_latency: the player's wait starts when the send arrives
    // (the world-detection pass below is part of it). replyLatency.ts.
    const sentAt = Date.now();
    const args = z
      .object({
        characterId: IdSchema,
        text: z.string().max(CHAT_TEXT_MAX),
        // Quoted-reply reference (chat #1) — was previously dropped here, so the
        // companion never saw what the user was replying to.
        replyTo: z
          .object({ role: z.enum(['user', 'companion']), text: z.string() })
          .optional(),
        // Multi-companion voice (260706): names of the other companions on the call.
        voicePeers: z.array(z.string()).optional(),
        // 261112: the voice line cut the companion off mid-line (bargeCut.ts).
        interrupted: z.object({ line: z.string().max(CHAT_TEXT_MAX).catch('') }).optional(),
        // 261124: typed in the composer; on a call the player's row stays visible (the reply stays hidden).
        typed: z.boolean().optional(),
        // T630: composer attachments (shared/chatAttachments.ts). Bounded here
        // so a hostile or buggy renderer cannot push an unbounded payload.
        attachments: ChatAttachmentUploadsSchema.optional(),
      })
      .refine((a) => a.text.length > 0 || (a.attachments?.length ?? 0) > 0, { message: 'empty message' })
      .parse(argsRaw);
    const { sendChatMessage } = await import('./chat/chatService');
    const { isCallActive } = await import('./voice/callState');
    const inCall = isCallActive(args.characterId);
    // 261207 (T643a): a flagged persona never reaches Sei cloud. Refused
    // before anything is stored or routed (chess / Draw! / an in-game bot
    // included); main already pushed the popup.
    if (!(await personaCloudAllowed(args.characterId, inCall ? 'call' : 'chat'))) {
      return { replies: [], blocked: 'persona_flagged' as const };
    }
    // T630: a game turn takes text only. An attachment-only message reaches it
    // as the attachment note (the composer disables attaching while a game is
    // open, so this is the rare race).
    const routedText = args.text.trim() ? args.text : attachmentNote(args.attachments);
    // 260724 latency: a mid-call send means a spoken reply is coming — warm
    // the TTS connection now so its handshake overlaps the LLM turn (chess
    // replies in a call speak too, so this runs before the chess branch).
    if (inCall) void import('./voice/tts').then((m) => m.prewarmTts()).catch(() => {});
    // Chess (260710): while a game is open, chat goes through the chess turn
    // runner instead — the reply knows the board, and a message during the
    // character's turn interrupts it (the turn reruns with an [interrupted]
    // memo). Returns null when no active game, falling through as usual.
    {
      const chess = await import('./chess/chessService');
      if (chess.isChessActive(args.characterId)) {
        const handled = await chess.handlePlayerChat({
          characterId: args.characterId,
          text: routedText,
          replyTo: args.replyTo,
          voiceCall: inCall,
        });
        if (handled) return handled;
      }
    }
    // Draw! (260729): same routing while a Draw! game is live — a chat-screen
    // message or a line dictated on a live voice call lands in the game as a
    // guess/table talk. The character's side comes back over the draw:state
    // push (and as spoken voice pushes on a call), so `replies` stays empty.
    {
      const draw = await import('./draw/drawService');
      const handled = await draw.handlePlayerChat({
        characterId: args.characterId,
        text: routedText,
      });
      if (handled) return handled;
    }
    // Fresh world-detection pass before the prompt is built (260703): the
    // "is my world open?" answer must not come from a stale poll. ~60-100ms.
    // Skipped mid-call — a live voice call cannot be opening a world, and this
    // ran on the latency-critical path before every spoken reply (260706).
    // 261125 (O5 chat latency): started here, awaited inside the turn
    // (ChatDeps.lanReady) right before the prompt reads getLanState(), so it
    // overlaps the transcript write, the prompt reads and the provider build
    // instead of running in front of them. A routed (in-game) send never
    // reads it, so it no longer waits for it either.
    const lanReady = inCall
      ? undefined
      : (async () => {
          try { await deps.refreshLanState?.(); } catch { /* chat proceeds on cache */ }
        })();
    // Analytics (260801): the ONLY chat-session choke point. Everything routed
    // above this line belongs to another surface that emits its own timed
    // event — chess and Draw! have already declined, and a mid-call line is
    // covered by voice_call_ended — so counting here can never double-bill
    // playtime. See chat/chatSession.ts for the session model.
    // 261106: same choke point for reply_latency (surface chat): a mid-call
    // line is timed by the renderer's voice clock instead.
    let replyClock: ChatReplyClock | null = null;
    if (!inCall) {
      const { noteChatMessage } = await import('./chat/chatSession');
      const turn = noteChatMessage(args.characterId);
      if (turn > 0) replyClock = startChatReplyClock({ turn, startedAt: sentAt });
    }
    const turnPromise = sendChatMessage(
      // voiceCall (260705): while a call is open the reply is spoken aloud, so
      // the prompt leads with the voice-call primer (spoken register).
      {
        characterId: args.characterId,
        text: args.text,
        replyTo: args.replyTo,
        voiceCall: inCall,
        voicePeers: args.voicePeers,
        interrupted: args.interrupted,
        typed: args.typed,
        ...(args.attachments?.length ? { attachments: args.attachments } : {}),
      },
      {
        getLanState: deps.getLanState,
        getWorldStates: deps.getWorldStates,
        summon: (id, game) => deps.supervisor.summon(id, game),
        // 260828 retry-loop guard: launch() refuses (and tells the model not
        // to retry) while a summon pre-gate refusal is still standing.
        blockedAutoLaunch: (id) => blockedAutoSummon(id),
        ...(lanReady ? { lanReady } : {}),
        // 261125: reply_latency phases for this turn's clock (replyLatency.ts).
        ...(replyClock ? { markPhase: replyClock.mark } : {}),
        // Task 4 — when the character is already in-game (spawned), route this
        // message into that live session instead of the standalone chat brain.
        isInGame: (id) => deps.isSessionOnline(id),
        // 261130: the summon is waiting for the player's world to open.
        waitingForWorld: (id) => deps.supervisor.isWaitingForWorld?.(id) === true,
        liveGame: (id) => deps.sessionGame?.(id) ?? null,
        routeToBot: (id, payload) => deps.supervisor.sendSeiChat(id, payload),
        onLaunchFailed: (id, reason) => deps.notifyLaunchFailed(id, reason),
        // Task 5 — the companion called quit() from chat: end the live session.
        leaveGame: (id) => {
          void deps.supervisor.stop(id, 'companion_quit');
        },
        // Voice streaming (260706): push each streamed sentence to the renderer
        // the instant it completes, so TTS starts on sentence 1.
        // `speech` carries the sentence's place in its reply, which is what
        // TTS conditions the clip's opening and closing contour on (260729).
        // 261106: a pushed companion line (the early line before a web
        // lookup) is the first thing the player sees, so it stops the clock.
        emitReply: (id, message, speech) => {
          if (message.role === 'companion') replyClock?.replied();
          deps.pushChatMessage?.(id, message, speech);
        },
      },
    );
    if (replyClock) {
      const clock = replyClock;
      turnPromise.then((r) => clock.settle(r), (err) => clock.settle(null, err));
    }
    return await turnPromise;
  });

  // ── Chess minigame (260710) ──────────────────────────────────────────────
  // Thin wrappers over src/main/chess/chessService (module state initialized
  // from index.ts via initChessService). All character-scoped.
  ipcMain.handle(IpcChannel.chess.start, async (_event, argsRaw: unknown) => {
    const args = z
      .object({
        characterId: IdSchema,
        playerColor: z.enum(['w', 'b', 'random']).optional(),
      })
      .parse(argsRaw);
    if (!(await personaCloudAllowed(args.characterId, 'minigame'))) throw personaFlaggedError();
    const chess = await import('./chess/chessService');
    return await chess.startChess(args.characterId, { playerColor: args.playerColor });
  });
  ipcMain.handle(IpcChannel.chess.getState, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const chess = await import('./chess/chessService');
    return chess.getChessState(id);
  });
  ipcMain.handle(IpcChannel.chess.move, async (_event, argsRaw: unknown) => {
    const args = z
      .object({ characterId: IdSchema, uci: z.string().min(4).max(5) })
      .parse(argsRaw);
    const chess = await import('./chess/chessService');
    return await chess.playerMove(args.characterId, args.uci);
  });
  ipcMain.handle(IpcChannel.chess.resign, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const chess = await import('./chess/chessService');
    return await chess.resign(id);
  });
  ipcMain.handle(IpcChannel.chess.offerDraw, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const chess = await import('./chess/chessService');
    return await chess.offerDraw(id);
  });
  ipcMain.handle(IpcChannel.chess.respondDraw, async (_event, argsRaw: unknown) => {
    const args = z.object({ characterId: IdSchema, accept: z.boolean() }).parse(argsRaw);
    const chess = await import('./chess/chessService');
    return await chess.respondDraw(args.characterId, args.accept);
  });
  ipcMain.handle(IpcChannel.chess.rematch, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const chess = await import('./chess/chessService');
    return await chess.rematch(id);
  });
  ipcMain.handle(IpcChannel.chess.end, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const chess = await import('./chess/chessService');
    await chess.endChess(id);
  });
  ipcMain.handle(IpcChannel.chess.ackReveal, async (_event, argsRaw: unknown) => {
    const args = z.object({ characterId: IdSchema, uci: z.string().min(4).max(5) }).parse(argsRaw);
    const chess = await import('./chess/chessService');
    return await chess.ackReveal(args.characterId, args.uci);
  });

  // ── Draw! minigame (260727) ───────────────────────────────────────────────
  // Thin wrappers over src/main/draw/drawService (module state initialized
  // from index.ts via initDrawService). All character-scoped except `snapshot`,
  // which is keyed by the requestId main handed out.
  const PointSchema = z.object({ x: z.number().finite(), y: z.number().finite() });
  const StrokeSchema = z.object({
    id: z.string().min(1).max(64),
    // Bounded so a runaway pointer handler cannot post an unbounded array
    // across the bridge; the renderer decimates before sending.
    points: z.array(PointSchema).min(2).max(4000),
  });

  ipcMain.handle(IpcChannel.draw.open, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const draw = await import('./draw/drawService');
    return await draw.openDraw(id);
  });
  ipcMain.handle(IpcChannel.draw.start, async (_event, argsRaw: unknown) => {
    const args = z
      .object({ characterId: IdSchema, rounds: z.number().int().min(1).max(5) })
      .parse(argsRaw);
    if (!(await personaCloudAllowed(args.characterId, 'minigame'))) throw personaFlaggedError();
    const draw = await import('./draw/drawService');
    return await draw.startDraw(args.characterId, args.rounds);
  });
  ipcMain.handle(IpcChannel.draw.newGame, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const draw = await import('./draw/drawService');
    return await draw.newDrawGame(id);
  });
  ipcMain.handle(IpcChannel.draw.pickWord, async (_event, argsRaw: unknown) => {
    const args = z
      .object({ characterId: IdSchema, word: z.string().min(1).max(64) })
      .parse(argsRaw);
    const draw = await import('./draw/drawService');
    return draw.pickDrawWord(args.characterId, args.word);
  });
  ipcMain.handle(IpcChannel.draw.getState, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const draw = await import('./draw/drawService');
    return draw.getDrawState(id);
  });
  ipcMain.handle(IpcChannel.draw.stroke, async (_event, argsRaw: unknown) => {
    const args = z.object({ characterId: IdSchema, stroke: StrokeSchema }).parse(argsRaw);
    const draw = await import('./draw/drawService');
    draw.playerStroke(args.characterId, args.stroke);
  });
  ipcMain.handle(IpcChannel.draw.erase, async (_event, argsRaw: unknown) => {
    const args = z
      .object({ characterId: IdSchema, strokeId: z.string().min(1).max(64) })
      .parse(argsRaw);
    const draw = await import('./draw/drawService');
    draw.playerErase(args.characterId, args.strokeId);
  });
  ipcMain.handle(IpcChannel.draw.chat, async (_event, argsRaw: unknown) => {
    const args = z
      .object({ characterId: IdSchema, text: z.string().min(1).max(2000) })
      .parse(argsRaw);
    const draw = await import('./draw/drawService');
    await draw.playerChat(args.characterId, args.text);
  });
  ipcMain.handle(IpcChannel.draw.snapshot, async (_event, argsRaw: unknown) => {
    const args = z
      .object({
        requestId: z.string().min(1).max(64),
        // A 1000x700 black-on-white doodle PNG is a few KB; the ceiling is a
        // sanity bound, not a target.
        dataUrl: z.string().max(8_000_000),
      })
      .parse(argsRaw);
    const draw = await import('./draw/drawService');
    draw.receiveSnapshot(args.requestId, args.dataUrl);
  });
  ipcMain.handle(IpcChannel.draw.saveGallery, async (_event, argsRaw: unknown) => {
    const args = z
      .object({ characterId: IdSchema, pngDataUrl: z.string().max(64_000_000) })
      .parse(argsRaw);
    const draw = await import('./draw/drawService');
    return await draw.saveGallery(args.characterId, args.pngDataUrl);
  });
  ipcMain.handle(IpcChannel.draw.resume, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const draw = await import('./draw/drawService');
    draw.resumeDraw(id);
  });
  ipcMain.handle(IpcChannel.draw.finish, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const draw = await import('./draw/drawService');
    return draw.finishDrawEarly(id);
  });
  ipcMain.handle(IpcChannel.draw.end, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const draw = await import('./draw/drawService');
    await draw.endDraw(id);
  });

  // ── OS permission flows (260929) ──────────────────────────────────────────
  // Mic on first Call press, macOS Screen Recording before the share picker,
  // Settings deep links from a fixed allowlist. See permissions/*.
  registerPermissionHandlers();

  // ── Backseat (260728) ─────────────────────────────────────────────────────
  // Thin wrappers over src/main/backseat/backseatService (module state
  // initialized in main/index.ts). The grid payloads are large but bounded:
  // a 1204x1008 JPEG is ~150 KB, ~200 KB as a base64 data URL.
  ipcMain.handle(IpcChannel.backseat.sources, async (_event, optsRaw: unknown) => {
    // 261004: the auto-share watch polls this for titles only, so it asks for
    // no bitmaps (zero-size thumbnails cost nothing, see shareLabel.ts).
    const opts = z.object({ thumbnails: z.boolean().optional() }).optional().parse(optsRaw);
    const thumbs = opts?.thumbnails !== false;
    const { desktopCapturer } = await import('electron');
    const sources = await desktopCapturer.getSources({
      types: ['window', 'screen'],
      thumbnailSize: thumbs ? { width: 320, height: 180 } : { width: 0, height: 0 },
      fetchWindowIcons: thumbs,
    });
    return sources
      // Sei's own windows are never useful to share and sharing the picker
      // itself produces an infinite hall of mirrors.
      .filter((s) => !/^Sei($| [-—|])/.test(s.name))
      .map((s) => ({
        id: s.id,
        name: s.name,
        kind: s.id.startsWith('screen:') ? ('screen' as const) : ('window' as const),
        thumbnail: thumbs ? s.thumbnail.toDataURL() : '',
        ...(thumbs && s.appIcon ? { appIcon: s.appIcon.toDataURL() } : {}),
      }));
  });
  ipcMain.handle(IpcChannel.backseat.start, async (_event, argsRaw: unknown) => {
    const args = z
      .object({
        characterId: IdSchema,
        sourceId: z.string().max(300),
        sourceName: z.string().max(200),
        mode: z.enum(['voice', 'text']),
        // 260929 backseat games: ids only; main looks the game up itself.
        game: BackseatGameSelectionSchema.optional(),
        // 261023 (analytics): what started the share.
        trigger: z.enum(BACKSEAT_START_TRIGGERS).optional(),
      })
      .parse(argsRaw);
    const { BACKSEAT_ERR_MC_ACTIVE } = await import('../shared/backseatIpc');
    if (deps.supervisor.isActive(args.characterId)) throw new Error(BACKSEAT_ERR_MC_ACTIVE);
    if (!(await personaCloudAllowed(args.characterId, 'backseat'))) throw personaFlaggedError();
    const backseat = await import('./backseat/backseatService');
    return await backseat.startBackseat(
      args.characterId,
      args.sourceId,
      args.sourceName,
      args.mode,
      args.game,
      args.trigger,
    );
  });
  // 260929 backseat games: the "which game are you playing?" step. Lookups
  // run in main (the renderer has no network of its own for this) and never
  // throw for a Roblox-side failure; a missing provider answers empty.
  ipcMain.handle(IpcChannel.backseat.gameResolve, async (_event, argsRaw: unknown) => {
    const args = z
      .object({ gameId: BackseatGameIdSchema, input: z.string().max(500) })
      .parse(argsRaw);
    const { lookupFor } = await import('./backseat/games');
    const lookup = lookupFor(args.gameId);
    if (!lookup) return { kind: 'error', code: 'network' } as const;
    return await lookup.resolve(args.input.slice(0, 200));
  });
  ipcMain.handle(IpcChannel.backseat.gamePopular, async (_event, idArg: unknown) => {
    const gameId = BackseatGameIdSchema.parse(idArg);
    const { lookupFor } = await import('./backseat/games');
    return (await lookupFor(gameId)?.popular()) ?? [];
  });
  ipcMain.handle(IpcChannel.backseat.gameDetails, async (_event, argsRaw: unknown) => {
    const args = z
      .object({ gameId: BackseatGameIdSchema, universeId: z.number().int().positive() })
      .parse(argsRaw);
    const { lookupFor } = await import('./backseat/games');
    return (await lookupFor(args.gameId)?.details(args.universeId)) ?? null;
  });
  ipcMain.handle(IpcChannel.backseat.getState, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const backseat = await import('./backseat/backseatService');
    return backseat.getBackseatState(id);
  });
  ipcMain.handle(IpcChannel.backseat.tick, async (_event, tickRaw: unknown) => {
    const tick = z
      .object({
        characterId: IdSchema,
        kind: z.enum(['user', 'start', 'jolt', 'idle']),
        grid: z.string().max(8_000_000),
        // 260804: this was MISSING, and zod strips what it does not declare, so
        // the previous-grid memory added on 260802 never reached the service —
        // every look was the companion's first. The absence was invisible
        // because a null prevGrid is a legal state (the first tick of every
        // session). Anything the service reads off a tick must be declared here.
        gridSmall: z.string().max(4_000_000).optional(),
        capturedAt: z.number(),
        frameAges: z.array(z.number()).max(16).default([]),
        text: z.string().max(4000).optional(),
        joltReason: z.enum(['gain', 'color', 'switch']).optional(),
        sinceSwitchS: z.number().min(0).max(3600).optional(),
        transcript: z.string().max(4000).optional(),
        shareLabel: z.string().max(200).optional(),
        // 260925 act: the line came from the mic; how close companion audio was.
        mic: z
          .object({
            ttsGapMs: z.number().min(0).max(86_400_000).nullable(),
            shareVoice: z.boolean().nullable().optional(),
          })
          .optional(),
        // 261124: a typed line's renderer-minted row id (BackseatTick.lineId).
        lineId: z.string().uuid().optional(),
      })
      .parse(tickRaw);
    const backseat = await import('./backseat/backseatService');
    // 261023: the opening look waits for its turn and says how it went, so
    // the renderer can take a failed or empty one again (shouldRetryOpening).
    // The renderer sends it from a detached task, never its capture loop.
    if (tick.kind === 'start') return await backseat.handleTick(tick).catch(() => 'failed' as const);
    // Fire and forget: the renderer must not block its capture loop on a turn
    // that takes a second or more.
    void backseat.handleTick(tick).catch(() => {});
    return undefined;
  });
  // macOS system-audio tap (260728): the overlay renderer cannot hear the
  // system on macOS (Chromium loopback is Windows-only, measured), so main
  // spawns the bundled ScreenCaptureKit helper and relays PCM back to it.
  ipcMain.handle(IpcChannel.backseat.audioStart, async (event) => {
    const { startAudioTap } = await import('./backseat/audioTap');
    // PCM goes back to the renderer that asked, which is by definition the one
    // running capture (260803, replacing a send to the removed overlay window).
    return await startAudioTap(event.sender);
  });
  ipcMain.handle(IpcChannel.backseat.audioStop, async () => {
    const { stopAudioTap } = await import('./backseat/audioTap');
    stopAudioTap();
  });
  // What is on the shared surface right now (260804), read from the window
  // list because only main can see it. Polled by the capture controller, so the
  // handler stays cheap: zero-size thumbnails, no state.
  ipcMain.handle(IpcChannel.backseat.shareLabel, async (_event, idRaw: unknown) => {
    const sourceId = z.string().max(300).parse(idRaw);
    const { readShareLabel } = await import('./backseat/shareLabel');
    return await readShareLabel(sourceId);
  });
  // The player started talking over a line that is still generating. Killing it
  // here is what stops the companion answering the question they interrupted
  // her to ask AND finishing the thought they cut off.
  ipcMain.handle(IpcChannel.backseat.interrupt, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const backseat = await import('./backseat/backseatService');
    backseat.interruptBackseat(id);
  });
  ipcMain.handle(IpcChannel.backseat.lineHeard, async (_event, argsRaw: unknown) => {
    const args = z.object({ characterId: IdSchema, confirmId: z.string().max(100), completed: z.boolean() }).parse(argsRaw);
    const backseat = await import('./backseat/backseatService');
    backseat.backseatLineHeard(args.characterId, args.confirmId, args.completed);
  });
  ipcMain.handle(IpcChannel.backseat.setPaused, async (_event, argsRaw: unknown) => {
    const args = z.object({ characterId: IdSchema, paused: z.boolean() }).parse(argsRaw);
    const backseat = await import('./backseat/backseatService');
    backseat.setBackseatPaused(args.characterId, args.paused);
  });
  ipcMain.handle(IpcChannel.backseat.saveClip, async (_event, argsRaw: unknown) => {
    const args = z
      .object({
        characterId: IdSchema,
        requestId: z.string().max(100),
        webmBase64: z.string().max(200_000_000).nullable(),
      })
      .parse(argsRaw);
    const backseat = await import('./backseat/backseatService');
    backseat.receiveClip(args.characterId, args.requestId, args.webmBase64);
  });
  ipcMain.handle(IpcChannel.backseat.revealClip, async (_event, pathArg: unknown) => {
    const clipPath = z.string().max(4096).parse(pathArg);
    const { paths } = await import('./paths');
    const { shell } = await import('electron');
    const nodePath = await import('node:path');
    // Only ever open files we wrote: the renderer hands back a path that came
    // from a pushed message, but a compromised or buggy caller must not be
    // able to turn this into "open anything on disk".
    const root = nodePath.join(paths.profileRoot(), 'clips');
    const resolved = nodePath.resolve(clipPath);
    if (!resolved.startsWith(nodePath.resolve(root) + nodePath.sep)) return;
    shell.showItemInFolder(resolved);
  });
  // 261123: after a busy capture refusal, is the picked window minimized?
  // Shape only (a boolean), Windows only; see backseat/windowState.ts.
  ipcMain.handle(IpcChannel.backseat.windowMinimized, async (_event, idRaw: unknown) => {
    const sourceId = z.string().max(300).parse(idRaw);
    const { isWindowSourceMinimized } = await import('./backseat/windowState');
    return await isWindowSourceMinimized(sourceId);
  });
  ipcMain.handle(IpcChannel.backseat.end, async (_event, idArg: unknown, reasonArg: unknown, detailArg?: unknown) => {
    const id = IdSchema.parse(idArg);
    // 261023: why it ended, validated against a fixed vocabulary (an unknown
    // or missing reason becomes 'unspecified'). Only a stop the player chose
    // runs the player-end "next time" check; a lost window or a failed
    // capture is not the player leaving.
    const { normalizeBackseatEndReason, isPlayerEndedReason, normalizeCaptureFailDetail } = await import(
      '../shared/callEndReasons'
    );
    const reason = normalizeBackseatEndReason(reasonArg);
    // A failed capture start also says how it failed (shape only, validated).
    const extraProps = reason.startsWith('capture_failed:') ? normalizeCaptureFailDetail(detailArg) : {};
    const backseat = await import('./backseat/backseatService');
    await backseat.endBackseat(id, reason, { playerEnded: isPlayerEndedReason(reason), extraProps });
  });

  // ── Minecraft dashboard (260721) ──────────────────────────────────────────
  // Thin wrappers over src/main/mcDashboard/mcDashboardService (module state
  // initialized in main/index.ts) + the supervisor's watch-flag port message.
  ipcMain.handle(IpcChannel.mcdash.get, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    // No live session → null, even if a stale cache entry survived teardown.
    if (!deps.supervisor.isActive(id)) return null;
    const { getMcDashboardSnapshot } = await import('./mcDashboard/mcDashboardService');
    return getMcDashboardSnapshot(id);
  });
  ipcMain.handle(IpcChannel.mcdash.setWatching, async (_event, argsRaw: unknown) => {
    const args = z.object({ characterId: IdSchema, watching: z.boolean() }).parse(argsRaw);
    // No-op (false) when the character has no live session — the tile only
    // renders while summoned, but a stop can race the unmount cleanup call.
    deps.supervisor.setDashboardWatch(args.characterId, args.watching);
  });
  // 260725 play/pause + runtime game mode — both runtime-only, never persisted.
  ipcMain.handle(IpcChannel.mcdash.setPaused, async (_event, argsRaw: unknown) => {
    const args = z.object({ characterId: IdSchema, paused: z.boolean() }).parse(argsRaw);
    return deps.supervisor.setGamePaused(args.characterId, args.paused);
  });
  ipcMain.handle(IpcChannel.mcdash.setMode, async (_event, argsRaw: unknown) => {
    const args = z
      .object({ characterId: IdSchema, mode: z.enum(['reactive', 'proactive']) })
      .parse(argsRaw);
    return deps.supervisor.setGameMode(args.characterId, args.mode);
  });

  // ── Generic game dashboard (game adapters M0, 260908) ─────────────────────
  // The gamedash:* set the two new games use. Same supervisor port messages
  // as mcdash:* (dashboard-watch / game-pause / game-mode are game-agnostic);
  // only the snapshot store differs (src/main/games/gameDashboardService).
  ipcMain.handle(IpcChannel.gamedash.get, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    if (!deps.supervisor.isActive(id)) return null;
    const { getGameDashboardSnapshot } = await import('./games/gameDashboardService');
    return getGameDashboardSnapshot(id);
  });
  ipcMain.handle(IpcChannel.gamedash.setWatching, async (_event, argsRaw: unknown) => {
    const args = z.object({ characterId: IdSchema, watching: z.boolean() }).parse(argsRaw);
    deps.supervisor.setDashboardWatch(args.characterId, args.watching);
  });
  ipcMain.handle(IpcChannel.gamedash.setPaused, async (_event, argsRaw: unknown) => {
    const args = z.object({ characterId: IdSchema, paused: z.boolean() }).parse(argsRaw);
    return deps.supervisor.setGamePaused(args.characterId, args.paused);
  });
  ipcMain.handle(IpcChannel.gamedash.setMode, async (_event, argsRaw: unknown) => {
    const args = z
      .object({ characterId: IdSchema, mode: z.enum(['reactive', 'proactive']) })
      .parse(argsRaw);
    return deps.supervisor.setGameMode(args.characterId, args.mode);
  });

  // ── Voice calls (260705) ──────────────────────────────────────────────────
  // TTS synthesis (proxy passthrough; the ElevenLabs key never reaches the
  // renderer or the repo) + the call open/hang-up toggle. The toggle records
  // main-side state (idle-chat prompts read it) and forwards the mode into a
  // live game session so say() reroutes to the call.
  // Substitute-pack notices (260908): local TTS spoke a line with a voice
  // pack that does not match the conversation language (the matching one is
  // not downloaded). Forwarded to every window so the call UI can show a
  // system notice naming the better-fitting download. Wired lazily like the
  // speech pack push below.
  let ttsNoticeWired = false;
  const wireTtsNotice = async (): Promise<void> => {
    if (ttsNoticeWired) return;
    ttsNoticeWired = true;
    const { onTtsNotice } = await import('./voice/tts');
    onTtsNotice((notice) => {
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) w.webContents.send(IpcChannel.voice.ttsNotice, notice);
      }
    });
  };
  ipcMain.handle(IpcChannel.voice.tts, async (_event, argsRaw: unknown): Promise<ArrayBuffer> => {
    const args = z
      .object({
        characterId: IdSchema,
        text: z.string().min(1).max(4000),
        more: z.boolean().optional(),
        prev: z.string().max(4000).optional(),
      })
      .parse(argsRaw);
    // 261207 (T643a follow-up): defense in depth. The text comes from a turn
    // that was already gated, but a character known to be flagged is never
    // voiced by Sei on cloud (local verdict store only, no network).
    if (await personaKnownFlagged(args.characterId)) throw personaFlaggedError();
    await wireTtsNotice();
    const { voiceTts } = await import('./voice/tts');
    return await voiceTts(args);
  });

  // Text-chat read-aloud (T630): same synthesis, never Sei's cloud voices
  // (VOICE_CLOUD_BLOCKED, see chatReadAloudTts), and the provider main used.
  ipcMain.handle(IpcChannel.voice.chatTts, async (_event, argsRaw: unknown) => {
    const args = z
      .object({
        characterId: IdSchema,
        text: z.string().min(1).max(4000),
        more: z.boolean().optional(),
        prev: z.string().max(4000).optional(),
      })
      .parse(argsRaw);
    const { chatReadAloudTts } = await import('./voice/tts');
    return await chatReadAloudTts(args);
  });
  ipcMain.handle(IpcChannel.voice.chatReadAloudRoute, async (_event, argsRaw: unknown) => {
    const args = z.object({ characterId: IdSchema, wanted: z.boolean().optional() }).parse(argsRaw);
    const { chatReadAloudRoute, noteChatReadAloudSuppressed } = await import('./voice/tts');
    const route = await chatReadAloudRoute(args.characterId);
    if (args.wanted && !route.allowed) noteChatReadAloudSuppressed('toggle', route.provider);
    return route;
  });

  // Streaming TTS (260705): resolves {streamId} on upstream 200, then pushes
  // ordered audio chunks on voice:tts-chunk until {done} / {error}. Pre-flight
  // failures reject with the same VOICE_* sentinels as voice:tts.
  ipcMain.handle(IpcChannel.voice.ttsStream, async (event, argsRaw: unknown): Promise<{ streamId: string }> => {
    const args = z
      .object({
        characterId: IdSchema,
        text: z.string().min(1).max(4000),
        more: z.boolean().optional(),
        prev: z.string().max(4000).optional(),
      })
      .parse(argsRaw);
    // 261207 (T643a follow-up): same defense in depth as voice:tts.
    if (await personaKnownFlagged(args.characterId)) throw personaFlaggedError();
    await wireTtsNotice();
    const { voiceTtsStream } = await import('./voice/tts');
    const sender = event.sender;
    return await voiceTtsStream(args, (ev) => {
      if (!sender.isDestroyed()) sender.send(IpcChannel.voice.ttsChunk, ev);
    });
  });

  // Cloud STT (260724): transcribe one call utterance via ElevenLabs Scribe
  // (dev key direct, or the proxy with the Supabase JWT). The renderer races
  // this against the local Whisper worker and falls back to local on any
  // rejection, so failures here cost accuracy, never an utterance. Scribe's
  // per-utterance language detection feeds the auto-switch (260725,
  // voice/languageAutoSwitch.ts) — the renderer only ever sees the text.
  ipcMain.handle(
    IpcChannel.voice.stt,
    async (
      _event,
      argsRaw: unknown,
    ): Promise<
      | { text: string; minWordLogprob?: number; audioEvent?: 'laugh' }
      | { unavailable: true; reason?: 'no-credentials' | 'upstream' }
    > => {
      const args = z
        .object({
          // 16kHz mono Float32 PCM; 15s max utterance ≈ 960KB, 2MB is headroom.
          pcm: z.instanceof(ArrayBuffer).refine((b) => b.byteLength > 0 && b.byteLength <= 2_000_000),
        })
        .parse(argsRaw);
      const { voiceStt } = await import('./voice/stt');
      // 261202: pin the decode language to the player's when it has its own
      // script (sttPinLanguage). Read per pass, so an auto-switch mid-call
      // applies from the next utterance. A failed read means auto-detect.
      let pinned: string | null = null;
      try {
        const { sttPinLanguage } = await import('../shared/chatLanguage');
        pinned = sttPinLanguage(await loadConfig());
      } catch {
        /* auto-detect */
      }
      const res = await voiceStt({ ...args, language: pinned });
      if ('text' in res) {
        const { noteDetectedLanguage } = await import('./voice/languageAutoSwitch');
        void noteDetectedLanguage(pinned ? { ...res, pinned } : res);
        return {
          text: res.text,
          ...(res.minWordLogprob !== undefined ? { minWordLogprob: res.minWordLogprob } : {}),
          ...(res.audioEvent ? { audioEvent: res.audioEvent } : {}),
        };
      }
      return res;
    },
  );

  // Prewarm the voice upstream connection when mic speech OPENS, so the STT
  // request at utterance-end (and the TTS shortly after) reuses a warm pooled
  // connection instead of paying TCP+TLS setup. Same origin for both surfaces;
  // prewarmTts owns the throttle.
  ipcMain.handle(IpcChannel.voice.sttPrewarm, async (): Promise<void> => {
    const { prewarmTts } = await import('./voice/tts');
    prewarmTts();
  });

  // ── Game packs (260908) ───────────────────────────────────────────────────
  // A game adapter's runtime node_modules, downloaded on first use into
  // <userData>/game-packs/<game>/. Contract: src/shared/gamePacks.ts; store:
  // src/main/games/packs.ts. The push carries the whole state object, and the
  // renderer reads every field of it, so keep the zod schema below in step
  // with GamePackState (zod strips undeclared keys silently).
  // Every game with a pack (src/shared/gamePacks.ts); the renderer's pack
  // card asks for each GAME_ID at boot.
  const GameIdSchema = z.enum(['minecraft', 'stardew', 'dontstarve']);
  let gamePackPushWired = false;
  const wireGamePackPush = async (): Promise<void> => {
    if (gamePackPushWired) return;
    gamePackPushWired = true;
    const { onGamePackState } = await import('./games/packs');
    onGamePackState((game, state) => {
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) w.webContents.send(IpcChannel.game.packProgress, { game, state });
      }
    });
  };
  ipcMain.handle(IpcChannel.game.packState, async (_event, argsRaw: unknown) => {
    const args = z.object({ game: GameIdSchema }).parse(argsRaw);
    await wireGamePackPush();
    const { getPackState } = await import('./games/packs');
    return getPackState(args.game);
  });
  ipcMain.handle(IpcChannel.game.packEnsure, async (_event, argsRaw: unknown) => {
    const args = z.object({ game: GameIdSchema }).parse(argsRaw);
    await wireGamePackPush();
    const { ensurePack, getPackState } = await import('./games/packs');
    try {
      const root = await ensurePack(args.game);
      return { kind: 'ready', root };
    } catch {
      // The store already published the error state; hand it back so the
      // card renders the retry without a second round trip.
      return getPackState(args.game);
    }
  });

  // ── Don't Starve Together (game-adapters M2, 260908) ─────────────────────
  // Install detection + the mod copy, the Steam launch, the per-character
  // survivor pick, and the discovery port. Everything goes through the
  // registered DST GameModule (src/main/games/dontstarve); the renderer
  // never names a path. Contract: src/shared/dstIpc.ts.
  const dstModule = async () => {
    const { getGameModule } = await import('./games');
    const mod = getGameModule('dontstarve') as import('./games/dontstarve').DstGameModule | null;
    if (!mod) throw new Error("Don't Starve Together support is not available in this build.");
    return mod;
  };
  ipcMain.handle(IpcChannel.dst.installState, async () => {
    const mod = await dstModule();
    return mod.getInstallState();
  });
  // dst:install is only ever a click in the renderer, so on macOS it carries
  // the one-click grant (260925): when the game bundle refuses the write,
  // the Open panel appears as a sheet on the window that asked, then the
  // Finder copy. A game launch (dst:launch) never passes one.
  ipcMain.handle(IpcChannel.dst.install, async (event) => {
    const mod = await dstModule();
    let grant: import('./games/dontstarve/install').MacGrant | undefined;
    if (process.platform === 'darwin') {
      const { createMacGrant } = await import('./games/dontstarve/macGrant');
      const language = await loadConfig().then((c) => normalizeUiLanguage(c.ui_language), () => 'en' as const);
      grant = createMacGrant({ window: BrowserWindow.fromWebContents(event.sender), language });
    }
    return mod.runInstall(
      (state) => {
        for (const w of BrowserWindow.getAllWindows()) {
          if (!w.isDestroyed()) w.webContents.send(IpcChannel.dst.installProgress, state);
        }
      },
      { grant },
    );
  });
  ipcMain.handle(IpcChannel.dst.launch, async (): Promise<void> => {
    const mod = await dstModule();
    await mod.install?.launch();
  });
  // macOS App Management (260909): the mods folder is inside the game's app
  // bundle, so the copy needs this permission. A fixed pane URL, not a
  // renderer-supplied one, which is why it bypasses the https-only
  // external-URL validator.
  ipcMain.handle(IpcChannel.dst.openAppManagement, async (): Promise<void> => {
    if (process.platform !== 'darwin') return;
    const { shell } = await import('electron');
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_AppBundles');
  });
  ipcMain.handle(IpcChannel.dst.survivorGet, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const { getOrPickSurvivor } = await import('./games/dontstarve/survivorPick');
    return getOrPickSurvivor(id);
  });
  ipcMain.handle(IpcChannel.dst.survivorSet, async (_event, argsRaw: unknown) => {
    const { DstSurvivorSetSchema } = await import('../shared/dstIpc');
    const args = DstSurvivorSetSchema.parse(argsRaw);
    IdSchema.parse(args.characterId);
    const { setSurvivor } = await import('./games/dontstarve/survivorPick');
    return setSurvivor(args.characterId, args.prefab);
  });

  // ── Stardew Valley install / launch (game-adapters M1, 260908) ───────────
  // src/main/games/stardew: detection is a fresh pass each call (cheap: a
  // few stats); the install is single-flight and streams its stages on the
  // stardew:install-progress push; a failure rejects with the ErrorClass
  // prefix the renderer maps through ERROR_COPY.
  let stardewInstallInFlight: Promise<unknown> | null = null;
  ipcMain.handle(IpcChannel.stardew.installState, async () => {
    const { detectStardew } = await import('./games/stardew/install');
    const state = await detectStardew();
    trackStardewScan(state);
    return state;
  });
  ipcMain.handle(IpcChannel.stardew.install, async () => {
    if (stardewInstallInFlight) return stardewInstallInFlight;
    const { installStardew } = await import('./games/stardew/install');
    stardewInstallInFlight = installStardew({
      onProgress: (ev) => {
        for (const w of BrowserWindow.getAllWindows()) {
          if (!w.isDestroyed()) w.webContents.send(IpcChannel.stardew.installProgress, ev);
        }
      },
    }).finally(() => {
      stardewInstallInFlight = null;
      // The watcher reads the port from the freshly written config on its
      // next pass; nudge it so the launch panel flips without the 3 s wait.
      void deps.worldCheckNow?.('stardew').catch(() => {});
    });
    return stardewInstallInFlight;
  });
  ipcMain.handle(IpcChannel.stardew.launch, async () => {
    const { launchStardew } = await import('./games/stardew/launch');
    return launchStardew();
  });
  // 261104: Choose folder when the scan found no game (validated in main by
  // the game files being present; saved under userData).
  ipcMain.handle(IpcChannel.stardew.chooseFolder, async (event) => {
    const { chooseStardewFolder } = await import('./games/stardew/install');
    const { dialog } = await import('electron');
    const res = await chooseStardewFolder(async () => {
      const win = BrowserWindow.fromWebContents(event.sender);
      const options: Electron.OpenDialogOptions = { properties: ['openDirectory', 'treatPackageAsDirectory'] };
      const r = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      return r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0];
    });
    if (res.ok) {
      trackStardewScan(res.state);
      void deps.worldCheckNow?.('stardew').catch(() => {});
    }
    return res;
  });
  ipcMain.handle(IpcChannel.stardew.gameRunning, async () => {
    const { stardewGameRunning } = await import('./games/stardew/launch');
    return stardewGameRunning();
  });

  // ── Local speech (260816, china-compat W3+W4) ─────────────────────────────
  // sherpa-onnx model packs (local TTS voices + SenseVoice STT), downloaded
  // on demand into <userData>/speech-models/. Contract: src/main/speech/index.ts.
  // Everything the renderer reads is named in the schemas here — zod strips
  // undeclared keys silently (the backseat gridSmall lesson).
  const SpeechPackIdSchema = z.enum(['tts-en', 'tts-zh', 'tts-kokoro', 'stt-sensevoice']);
  let speechPushWired = false;
  const wireSpeechPush = async (): Promise<void> => {
    if (speechPushWired) return;
    speechPushWired = true;
    const { onPackStates } = await import('./speech');
    onPackStates((packs) => {
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) w.webContents.send(IpcChannel.speech.packState, { packs });
      }
    });
  };
  ipcMain.handle(IpcChannel.speech.packStatus, async () => {
    await wireSpeechPush();
    const { packStatus } = await import('./speech');
    return { packs: await packStatus() };
  });
  ipcMain.handle(IpcChannel.speech.packDownload, async (_event, argsRaw: unknown): Promise<void> => {
    const args = z.object({ packId: SpeechPackIdSchema }).parse(argsRaw);
    await wireSpeechPush();
    const { downloadPack } = await import('./speech');
    await downloadPack(args.packId);
  });
  ipcMain.handle(IpcChannel.speech.packRemove, async (_event, argsRaw: unknown): Promise<void> => {
    const args = z.object({ packId: SpeechPackIdSchema }).parse(argsRaw);
    await wireSpeechPush();
    const { removePack, releaseKokoroEngines } = await import('./speech');
    // 261102: drop loaded Kokoro engines with their files.
    if (args.packId === 'tts-kokoro') releaseKokoroEngines('pack removed');
    await removePack(args.packId);
  });
  // SenseVoice dictation transcription (renderer VAD-cut utterance → text).
  // Same PCM bound as voice:stt; language rides back for the auto-switch the
  // renderer's caller feeds (main-side noteDetectedLanguage stays Scribe-only:
  // SenseVoice's tag is per-model, not a calibrated probability).
  ipcMain.handle(
    IpcChannel.speech.sttTranscribe,
    async (_event, argsRaw: unknown): Promise<{ text: string; language?: string }> => {
      const args = z
        .object({
          pcm: z.instanceof(ArrayBuffer).refine((b) => b.byteLength > 0 && b.byteLength <= 2_000_000),
          sampleRate: z.number().int().min(8_000).max(48_000),
        })
        .parse(argsRaw);
      const { transcribeLocal } = await import('./speech');
      const { normalizeSttText } = await import('./voice/stt');
      // Constrain SenseVoice's decode language to the conversation language
      // (260907): full auto-detect on this build drifts English speech into
      // Chinese. Best-effort — a failed config read falls back to auto-detect
      // rather than blocking the transcription.
      let chatLanguage: string | undefined;
      try {
        const { loadConfig } = await import('./configStore');
        const { userChatLanguage } = await import('../shared/chatLanguage');
        // 261116: the player's language (chat_language, else the UI language).
        chatLanguage = userChatLanguage(await loadConfig());
      } catch {
        /* auto-detect */
      }
      const res = await transcribeLocal(new Float32Array(args.pcm), args.sampleRate, chatLanguage);
      return { text: normalizeSttText(res.text), ...(res.language ? { language: res.language } : {}) };
    },
  );

  ipcMain.handle(IpcChannel.voice.callState, async (_event, argsRaw: unknown): Promise<void> => {
    const args = z
      .object({
        characterId: IdSchema,
        active: z.boolean(),
        // Hang-up only: how long the call was actually LIVE. Present → post
        // the "You and X called for Y" row. Absent → the call never connected
        // (dial error), so nothing is logged.
        connectedMs: z.number().int().nonnegative().optional(),
        // Connect report (260926): the call went live. See markCallLive.
        live: z.boolean().optional(),
        // Hang-up only (261023): why the call ended, for voice_call_ended.
        reason: z.enum(CALL_END_REASONS).optional(),
        // Hang-up only (261030): interrupt counts for voice_call_ended.
        interrupts: z
          .object({
            ducks: z.number().int().nonnegative(),
            cuts: z.number().int().nonnegative(),
            echo_rejected: z.number().int().nonnegative(),
            manual: z.number().int().nonnegative(),
            // 261031: absent from a renderer that predates them = 0.
            no_voice: z.number().int().nonnegative().default(0),
            no_word: z.number().int().nonnegative().default(0),
            // 261112: absent from an older renderer = 0.
            cut_lines: z.number().int().nonnegative().default(0),
            // 261127: laugh-only STT passes kept / dropped (callInterrupts.ts).
            laugh_kept: z.number().int().nonnegative().default(0),
            laugh_dropped: z.number().int().nonnegative().default(0),
            // 261202: continuations rejoined / too late (callInterrupts.ts).
            merged: z.number().int().nonnegative().default(0),
            split: z.number().int().nonnegative().default(0),
          })
          .optional(),
        // Hang-up only (261127): connect timing for voice_call_ended. Read
        // field by field (sanitizeCallConnect) so a bad value is dropped
        // alone and can never fail the report that posts the call row.
        connect: z.unknown().optional(),
      })
      .parse(argsRaw);
    // The state transition and its account-switch cases live in callState
    // (applyCallReport, 260926); this handler applies the side effects.
    // 261207 (T643a): a call with a flagged character on cloud is refused as
    // it opens. The popup's push makes the renderer drop that companion (or
    // hang up a solo call); the start itself is still recorded so the
    // renderer's hang-up report closes it normally.
    if (args.active && !args.live && !args.connectedMs) {
      void personaCloudAllowed(args.characterId, 'call');
    }
    const { applyCallReport } = await import('./voice/callState');
    const fx = applyCallReport(args);
    if (fx.voiceCall !== null) deps.supervisor.setVoiceCall(args.characterId, fx.voiceCall);
    if (fx.endedMs !== null) {
      deps.notifyCallEnded?.(
        args.characterId,
        fx.endedMs,
        args.reason ?? 'unspecified',
        args.interrupts,
        sanitizeCallConnect(args.connect),
      );
    }
    if (!fx.stamp) return;
    // Presence (260707): a call is a real interaction, so stamp last_chatted at
    // BOTH edges. Game sessions and text chat already drive the "online" dot;
    // a call previously only did when the player happened to speak a turn (that
    // path reuses sendChatMessage) — a greeting-only or listen-only call left
    // the character looking idle. Best-effort, like the chat-turn stamp.
    try {
      const { patchCharacter } = await import('./characterStore');
      await patchCharacter(args.characterId, (c) => ({ ...c, last_chatted: new Date().toISOString() }));
    } catch (err) {
      console.warn(`[sei] failed to stamp last_chatted on call state: ${(err as Error).message}`);
    }
  });

  // Idle conversation starter (260707): the renderer's call-idle timer asks one
  // companion to break a long quiet stretch (or stay silent via "(silence)").
  // Passes { messages, endCall } through as-is: endCall means the model hung up
  // on the nudge, and the renderer speaks `messages` then ends the call.
  ipcMain.handle(IpcChannel.voice.idleNudge, async (_event, argsRaw: unknown) => {
    const args = z
      .object({
        characterId: IdSchema,
        quietSeconds: z.number().nonnegative().max(3600),
        peers: z.array(z.string()).default([]),
        awaitingAnswer: z.boolean().default(false),
      })
      .parse(argsRaw);
    // 261207 (T643a): unprompted, so no popup; the call-start check raised it.
    if (!(await personaCloudAllowed(args.characterId, 'call', { notify: false }))) return { messages: [] };
    const { sendVoiceIdleTurn } = await import('./chat/chatService');
    // 260708: hand the turn live LAN truth + a launch honor (see the
    // voice.companionTurn handler below for the full story).
    const idleWorldOpen = deps.getLanState().kind === 'open';
    // 260828 retry-loop guard: after a pre-gate refusal, this automatic launch
    // honor stays off until the user acts (or the block ages out) — otherwise
    // each nudge re-runs the doomed summon and re-fails (see summonGuard.ts).
    const idleLaunchable = idleWorldOpen && blockedAutoSummon(args.characterId) === null;
    return await sendVoiceIdleTurn(args.characterId, args.quietSeconds, args.peers, {
      awaitingAnswer: args.awaitingAnswer,
      openWorldDetected: idleWorldOpen,
      waitingForWorld: deps.supervisor.isWaitingForWorld?.(args.characterId) === true,
      onLaunch: idleLaunchable
        ? () => {
            void deps.supervisor.summon(args.characterId).catch((e) => {
              deps.notifyLaunchFailed(args.characterId, (e as Error)?.message ?? 'unknown error');
            });
          }
        : undefined,
    });
  });

  // Voice calls (260705): the renderer's call pipeline just went live — ask the
  // companion to speak first (like answering the phone). 260706: `peers` names
  // any other companions already on the call so a joiner greets the group.
  ipcMain.handle(IpcChannel.voice.greet, async (_event, argRaw: unknown): Promise<void> => {
    // Back-compat: a bare characterId string OR the {characterId, peers} object.
    const parsed =
      typeof argRaw === 'string'
        ? { characterId: IdSchema.parse(argRaw), peers: [] as string[] }
        : z.object({ characterId: IdSchema, peers: z.array(z.string()).default([]) }).parse(argRaw);
    // 261207 (T643a): no cloud greeting for a flagged persona.
    if (!(await personaCloudAllowed(parsed.characterId, 'call'))) return;
    // 260724 latency: the greeting's TTS follows shortly — warm the connection.
    void import('./voice/tts').then((m) => m.prewarmTts()).catch(() => {});
    deps.greetVoiceCall?.(parsed.characterId, parsed.peers);
  });

  // Multi-companion voice (260706): on a group call, hand one companion a line
  // another companion just spoke so it can react in character. Returns the
  // reaction lines (empty when it stays silent); the renderer speaks them.
  ipcMain.handle(IpcChannel.voice.companionTurn, async (_event, argsRaw: unknown) => {
    const args = z
      .object({
        characterId: IdSchema,
        speakerName: z.string().min(1).max(80),
        text: z.string().min(1).max(CHAT_TEXT_MAX),
        peers: z.array(z.string()).default([]),
        depth: z.number().int().nonnegative().default(0),
      })
      .parse(argsRaw);
    // 261207 (T643a): a flagged companion does not react on cloud (no popup:
    // the player did not address it; joining the call raised one).
    if (!(await personaCloudAllowed(args.characterId, 'call', { notify: false }))) return { messages: [] };
    const { sendCompanionVoiceTurn } = await import('./chat/chatService');
    // 260724 latency: a reaction line's TTS follows — warm the connection.
    void import('./voice/tts').then((m) => m.prewarmTts()).catch(() => {});
    // 260708: this turn used to hardcode "no world open" — so while one
    // companion was IN the player's world, a call-only companion reacting on
    // the call was told no world existed (and repeated the open-to-LAN
    // instructions), and any launch() it called was silently dropped (this is
    // a single-shot turn with no tool loop). Pass live LAN truth and honor
    // launch() the way chat:send does, gated on the world actually being open.
    const reactWorldOpen = deps.getLanState().kind === 'open';
    // 260828 retry-loop guard — same as the idle-nudge honor above.
    // 261130 world wait: a player on the call asking to play with no world
    // open yet is honored too: the summon waits and joins once it opens.
    const reactLaunchable = blockedAutoSummon(args.characterId) === null;
    return await sendCompanionVoiceTurn(args.characterId, {
      speakerName: args.speakerName,
      text: args.text,
      peers: args.peers,
      depth: args.depth,
      openWorldDetected: reactWorldOpen,
      waitingForWorld: deps.supervisor.isWaitingForWorld?.(args.characterId) === true,
      onLaunch: reactLaunchable
        ? () => {
            void deps.supervisor.summon(args.characterId).catch((e) => {
              deps.notifyLaunchFailed(args.characterId, (e as Error)?.message ?? 'unknown error');
            });
          }
        : undefined,
    });
  });

  // Multi-companion voice (260706): record a call line into a companion's
  // transcript without generating a reply (context for a non-responding peer).
  ipcMain.handle(IpcChannel.voice.observe, async (_event, argsRaw: unknown): Promise<void> => {
    const args = z
      .object({
        characterId: IdSchema,
        from: z.string().max(80),
        text: z.string().min(1).max(CHAT_TEXT_MAX),
      })
      .parse(argsRaw);
    const { observeVoiceLine } = await import('./chat/chatService');
    await observeVoiceLine(args.characterId, args.from, args.text);
    // 260708: an in-game companion's brain never saw call lines it was not the
    // routed recipient of (the standalone transcript above is only read by the
    // standalone chat brain), leaving in-game siblings deaf to each other on a
    // group call. Mirror the line into the live session as record-only context.
    if (deps.isSessionOnline(args.characterId)) {
      deps.supervisor.observeSeiChat(args.characterId, { from: args.from, text: args.text });
    }
  });

  // Always-on-top avatar overlay (260706 as the call overlay; 260804 avatar
  // rework): the main window pushes the overlay's desired state; main
  // reconciles the overlay window (spawn/position/close) and forwards the
  // state to it. Trusted, small payload from our own renderer. REMEMBER: zod
  // strips undeclared keys, so every field the overlay renders must be named
  // here (the backseat gridSmall lesson).
  ipcMain.handle(IpcChannel.voice.overlaySet, async (_event, stateRaw: unknown): Promise<void> => {
    const state = z
      .object({
        enabled: z.boolean(),
        participants: z
          .array(
            z.object({
              id: z.string(),
              name: z.string(),
              portrait: z.string().nullable(),
              speaking: z.boolean(),
              frame: z.enum(['circle', 'square']).optional(),
              alwaysBright: z.boolean().optional(),
              live2d: z.boolean().optional(),
              emotion: z
                .enum(['happy', 'sad', 'shy', 'angry', 'love', 'excited', 'surprised'])
                .nullable()
                .optional(),
            }),
          )
          .max(12),
        // 260806: call surface flags + the caption line. onCall gates the
        // overlay's mute/captions buttons; lastSpoken feeds the caption box.
        onCall: z.boolean().optional(),
        muted: z.boolean().optional(),
        lastSpoken: z.string().max(4000).nullable().optional(),
        lastSpokenId: z.string().max(64).nullable().optional(),
        // 261031: UI language for the overlay's button tooltips.
        lang: z.enum(UI_LANGUAGES).optional(),
      })
      .parse(stateRaw);
    const { updateCallOverlay } = await import('./callOverlay');
    updateCallOverlay(state);
  });

  // Overlay window pulls the current state on mount — the seed push can race
  // its subscription (see getCallOverlayState).
  ipcMain.handle(IpcChannel.voice.overlayGet, async () => {
    const { getCallOverlayState } = await import('./callOverlay');
    return getCallOverlayState();
  });

  // ── Live2D avatar store + overlay window controls (260804) ─────────────

  ipcMain.handle(IpcChannel.avatar.import, async (_event, idArg: unknown, zipArg: unknown) => {
    const id = IdSchema.parse(idArg);
    if (!(zipArg instanceof ArrayBuffer) && !ArrayBuffer.isView(zipArg)) {
      throw new Error('avatar import expects zip bytes');
    }
    const bytes = zipArg instanceof ArrayBuffer ? Buffer.from(zipArg) : Buffer.from(zipArg.buffer, zipArg.byteOffset, zipArg.byteLength);
    const { importAvatarZip, AVATAR_ZIP_MAX_BYTES } = await import('./avatar/avatarStore');
    if (bytes.byteLength > AVATAR_ZIP_MAX_BYTES) throw new Error('avatar zip too large');
    const manifest = await importAvatarZip(id, bytes);
    noteSeilinkAvatarChanged(id, manifest);
    // 261106: the owner's new model goes up to her avatar library (background).
    void import('./avatarLibrary/avatarLibraryRuntime')
      .then((m) => m.avatarLibrary.sync(id))
      .catch(() => {});
    return manifest;
  });

  // Cloud avatar download (260819): main resolves the URL from the character
  // row's metadata.avatar itself — the renderer only names the character, so
  // this handler can never be pointed at an arbitrary URL. The fetched zip
  // rides the exact same import/normalization pipeline as a local upload.
  ipcMain.handle(IpcChannel.avatar.download, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const { getCharacter } = await import('./characterStore');
    const { cloudAvatarOf } = await import('../shared/characterSchema');
    const character = await getCharacter(id);
    const ref = character ? cloudAvatarOf(character) : null;
    if (!ref) throw new Error('character has no cloud avatar');
    const { importAvatarZip, AVATAR_ZIP_MAX_BYTES } = await import('./avatar/avatarStore');
    const res = await fetch(ref.url);
    if (!res.ok) throw new Error(`avatar download failed: ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.byteLength > AVATAR_ZIP_MAX_BYTES) throw new Error('avatar zip too large');
    const manifest = await importAvatarZip(id, bytes);
    noteSeilinkAvatarChanged(id, manifest);
    return manifest;
  });

  ipcMain.handle(IpcChannel.avatar.get, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const { getAvatarManifest } = await import('./avatar/avatarStore');
    return getAvatarManifest(id);
  });

  ipcMain.handle(IpcChannel.avatar.remove, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const { removeAvatar, getAvatarManifest } = await import('./avatar/avatarStore');
    const link = (await getAvatarManifest(id).catch(() => null))?.library ?? null;
    await removeAvatar(id);
    noteSeilinkAvatarChanged(id, null);
    // 261106: a library-backed model: the owner deletes it there too, anyone
    // else switches their pick so it is not downloaded again.
    if (link) {
      void import('./avatarLibrary/avatarLibraryRuntime')
        .then((m) => m.avatarLibrary.modelRemovedLocally(id, link))
        .catch(() => {});
    }
  });

  // ── Avatar library (261106, docs/agents/avatar-library.md) ─────────────
  // Main owns every URL and upload: the renderer names a character and an
  // avatar id, never a storage path. Writes answer AvatarLibraryResult.
  const AvatarIdSchema = z.string().uuid();
  // Structured clone may hand over an ArrayBuffer or a view (avatar:import accepts both).
  const BytesSchema = z
    .custom<ArrayBuffer | ArrayBufferView>((v) => v instanceof ArrayBuffer || ArrayBuffer.isView(v), 'bytes')
    .transform((v) => (v instanceof ArrayBuffer ? Buffer.from(v) : Buffer.from(v.buffer, v.byteOffset, v.byteLength)));
  ipcMain.handle(IpcChannel.avatarLibrary.list, async (_event, argsRaw: unknown) => {
    const a = z.object({ characterId: IdSchema, sync: z.boolean().optional(), fresh: z.boolean().optional() }).parse(argsRaw);
    const { avatarLibrary } = await import('./avatarLibrary/avatarLibraryRuntime');
    return a.sync ? avatarLibrary.sync(a.characterId) : avatarLibrary.view(a.characterId, { fresh: a.fresh === true });
  });
  ipcMain.handle(IpcChannel.avatarLibrary.addImage, async (_event, argsRaw: unknown) => {
    const a = z
      .object({ characterId: IdSchema, bytes: BytesSchema, name: z.string().max(80).nullable() })
      .parse(argsRaw);
    if (a.bytes.byteLength > 10 * 1024 * 1024) return { ok: false, error: 'too_big' };
    const { avatarLibrary } = await import('./avatarLibrary/avatarLibraryRuntime');
    return avatarLibrary.addPortrait(a.characterId, a.bytes, a.name);
  });
  ipcMain.handle(IpcChannel.avatarLibrary.addModel, async (_event, argsRaw: unknown) => {
    const a = z.object({ characterId: IdSchema, zip: BytesSchema }).parse(argsRaw);
    const { importAvatarZip, AVATAR_ZIP_MAX_BYTES } = await import('./avatar/avatarStore');
    if (a.zip.byteLength > AVATAR_ZIP_MAX_BYTES) return { ok: false, error: 'too_big' };
    let manifest;
    try {
      manifest = await importAvatarZip(a.characterId, a.zip);
    } catch {
      return { ok: false, error: 'import_failed' };
    }
    noteSeilinkAvatarChanged(a.characterId, manifest);
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(IpcChannel.avatar.manifestState, { characterId: a.characterId, manifest });
    }
    const { avatarLibrary } = await import('./avatarLibrary/avatarLibraryRuntime');
    return avatarLibrary.addLocalModel(a.characterId);
  });
  ipcMain.handle(IpcChannel.avatarLibrary.setFlags, async (_event, argsRaw: unknown) => {
    const a = z
      .object({
        characterId: IdSchema,
        avatarId: AvatarIdSchema,
        is_public: z.boolean().optional(),
        is_default: z.boolean().optional(),
      })
      .parse(argsRaw);
    const { avatarLibrary } = await import('./avatarLibrary/avatarLibraryRuntime');
    return avatarLibrary.setFlags(a.characterId, a.avatarId, { is_public: a.is_public, is_default: a.is_default });
  });
  ipcMain.handle(IpcChannel.avatarLibrary.remove, async (_event, argsRaw: unknown) => {
    const a = z.object({ characterId: IdSchema, avatarId: AvatarIdSchema }).parse(argsRaw);
    const { avatarLibrary } = await import('./avatarLibrary/avatarLibraryRuntime');
    return avatarLibrary.remove(a.characterId, a.avatarId);
  });
  ipcMain.handle(IpcChannel.avatarLibrary.pick, async (_event, argsRaw: unknown) => {
    const a = z.object({ characterId: IdSchema, avatarId: AvatarIdSchema.nullable() }).parse(argsRaw);
    const { avatarLibrary } = await import('./avatarLibrary/avatarLibraryRuntime');
    return avatarLibrary.setPick(a.characterId, a.avatarId);
  });

  ipcMain.handle(IpcChannel.avatar.modelFiles, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg);
    const { readAvatarModelFiles } = await import('./avatar/avatarStore');
    return readAvatarModelFiles(id);
  });

  // Persistent accessory toggle (260806): update the stored manifest, then
  // broadcast it to EVERY window — the profile preview and an already-open
  // overlay tile both re-apply the toggles live without reloading the model.
  ipcMain.handle(IpcChannel.avatar.setAccessory, async (_event, argsRaw: unknown) => {
    const args = z
      .object({ characterId: IdSchema, name: z.string().min(1).max(256), on: z.boolean() })
      .parse(argsRaw);
    const { setAvatarAccessory } = await import('./avatar/avatarStore');
    const manifest = await setAvatarAccessory(args.characterId, args.name, args.on);
    noteSeilinkAvatarChanged(args.characterId, manifest);
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(IpcChannel.avatar.manifestState, {
          characterId: args.characterId,
          manifest,
        });
      }
    }
    return manifest;
  });

  // Mouth-level relay (main window → overlay window). ~25 Hz while a Live2D
  // participant is audible; deliberately NOT persisted or validated beyond
  // shape (it is a per-frame animation sample from our own renderer).
  ipcMain.handle(IpcChannel.avatar.overlayLevel, async (_event, argsRaw: unknown) => {
    const args = z.object({ id: z.string().max(64), level: z.number().min(0).max(1) }).parse(argsRaw);
    const { forwardOverlayLevel } = await import('./callOverlay');
    forwardOverlayLevel(args.id, args.level);
    // 261110: her desktop room too, when she is the one on the desktop (her mouth moves there).
    const { sendSeilinkVoiceLevel } = await import('./seilink/host/seilinkHost');
    sendSeilinkVoiceLevel(args.id, args.level);
  });

  // Overlay window chrome hover: flip the window between click-through and
  // interactive (drag button + corner resize handles need real clicks).
  ipcMain.handle(IpcChannel.avatar.overlayInteractive, async (_event, onRaw: unknown) => {
    const on = z.boolean().parse(onRaw);
    const { setOverlayInteractive } = await import('./callOverlay');
    setOverlayInteractive(on);
  });

  // Resize stream from the overlay renderer ({size, width?, anchor,
  // commit?}) — corner drags anchor the opposite corner and stream BOTH tile
  // axes (free-form since 260807); 'center' is kept for programmatic use.
  ipcMain.handle(IpcChannel.avatar.overlayResize, async (_event, argsRaw: unknown) => {
    const args = z
      .object({
        size: z.number().min(48).max(1024),
        width: z.number().min(48).max(1024).optional(),
        anchor: z.enum(['tl', 'tr', 'bl', 'br', 'center']),
        commit: z.boolean().optional(),
      })
      .parse(argsRaw);
    const { resizeOverlay } = await import('./callOverlay');
    await resizeOverlay(args.size, args.anchor, args.commit === true, args.width);
  });

  // Hold-to-drag window move stream from the overlay renderer ({phase, dx,
  // dy}), mirroring captionMove — the drag button is ordinary chrome now, not
  // an app-region (available in view mode too).
  ipcMain.handle(IpcChannel.avatar.overlayMove, async (_event, argsRaw: unknown) => {
    const args = z
      .object({
        phase: z.enum(['start', 'move', 'end']),
        dx: z.number().finite().optional(),
        dy: z.number().finite().optional(),
      })
      .parse(argsRaw);
    const { moveAvatarOverlay } = await import('./callOverlay');
    moveAvatarOverlay(args.phase, args.dx ?? 0, args.dy ?? 0);
  });

  // Per-character tile camera stream (260806): edit-mode wheel/drag over a
  // Live2D tile — zoom + pan the character WITHIN the tile.
  ipcMain.handle(IpcChannel.avatar.overlayCamera, async (_event, argsRaw: unknown) => {
    const args = z
      .object({
        id: z.string().max(64),
        zoom: z.number().min(0.5).max(8),
        x: z.number().min(-1.5).max(1.5),
        y: z.number().min(-1.5).max(1.5),
        commit: z.boolean().optional(),
      })
      .parse(argsRaw);
    const { setOverlayCamera } = await import('./callOverlay');
    setOverlayCamera(args.id, { zoom: args.zoom, x: args.x, y: args.y }, args.commit === true);
  });

  // The avatar overlay's pencil toggled edit mode — the caption window's edit
  // chrome (and interactivity) follows it.
  ipcMain.handle(IpcChannel.avatar.overlayEditing, async (_event, onRaw: unknown) => {
    const on = z.boolean().parse(onRaw);
    const { setCaptionEditing } = await import('./captionOverlay');
    setCaptionEditing(on);
  });

  // Overlay mute button → relay to the main window, which owns the mic state
  // (useUiStore.callMuted; the overlay's icon updates via the state re-push).
  ipcMain.handle(IpcChannel.avatar.overlayMute, async () => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send(IpcChannel.avatar.muteRequest);
    }
  });

  // Overlay interrupt button (261030) → relay to the main window, which owns
  // the call (useVoiceStore.interrupt runs the barge-in cut).
  ipcMain.handle(IpcChannel.avatar.overlayInterrupt, async () => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send(IpcChannel.avatar.interruptRequest);
    }
  });

  // Overlay captions button → toggle the caption window, then re-push the
  // enriched state so the button lights correctly.
  ipcMain.handle(IpcChannel.avatar.overlayCaptions, async (): Promise<boolean> => {
    const { toggleCaptionOverlay } = await import('./captionOverlay');
    const enabled = await toggleCaptionOverlay();
    const { repushOverlayState } = await import('./callOverlay');
    repushOverlayState();
    return enabled;
  });

  // Caption window: corner-resize stream/commit (mirrors overlayResize).
  ipcMain.handle(IpcChannel.avatar.captionResize, async (_event, argsRaw: unknown) => {
    const args = z
      .object({
        width: z.number().min(160).max(1600),
        height: z.number().min(60).max(800),
        anchor: z.enum(['tl', 'tr', 'bl', 'br']),
        commit: z.boolean().optional(),
      })
      .parse(argsRaw);
    const { resizeCaptionOverlay } = await import('./captionOverlay');
    resizeCaptionOverlay(args.width, args.height, args.anchor, args.commit === true);
  });

  // Caption window: edit-mode drag-anywhere move stream.
  ipcMain.handle(IpcChannel.avatar.captionMove, async (_event, argsRaw: unknown) => {
    const args = z
      .object({
        phase: z.enum(['start', 'move', 'end']),
        dx: z.number().finite().optional(),
        dy: z.number().finite().optional(),
      })
      .parse(argsRaw);
    const { moveCaptionOverlay } = await import('./captionOverlay');
    moveCaptionOverlay(args.phase, args.dx ?? 0, args.dy ?? 0);
  });

  // Caption window: fixed-font-size bump → the new px.
  ipcMain.handle(IpcChannel.avatar.captionFont, async (_event, deltaRaw: unknown) => {
    const delta = z.union([z.literal(1), z.literal(-1)]).parse(deltaRaw);
    const { bumpCaptionFont } = await import('./captionOverlay');
    return bumpCaptionFont(delta);
  });

  // Caption window: initial {editing, fontSize} pull on mount.
  ipcMain.handle(IpcChannel.avatar.captionGet, async () => {
    const { hydrateCaptionConfig, getCaptionInfo } = await import('./captionOverlay');
    await hydrateCaptionConfig();
    return getCaptionInfo();
  });

  // Voice picker (creation flow, 260705): the curated pool + per-voice preview.
  ipcMain.handle(IpcChannel.voice.list, async () => {
    const { listPoolVoices } = await import('./voice/voiceAssign');
    return listPoolVoices();
  });

  // The user's OWN ElevenLabs voices (261019): listed in main with the stored
  // key (direct route only); the renderer gets names + labels, never the key
  // or preview URLs. Never throws for upstream reasons (status field).
  ipcMain.handle(IpcChannel.voice.ownList, async (_event, argsRaw: unknown) => {
    const args = z.object({ refresh: z.boolean().optional() }).catch({}).parse(argsRaw ?? {});
    const { listOwnVoices } = await import('./voice/ownVoices');
    return listOwnVoices({ refresh: args.refresh === true });
  });

  // Own-voice sample: ElevenLabs' ready-made preview (fetched + disk-cached
  // in main) when the voice has one, else the picker sample line synthesized
  // through the key. Both paths re-check the id against the listed library.
  ipcMain.handle(IpcChannel.voice.ownPreview, async (_event, argsRaw: unknown): Promise<ArrayBuffer> => {
    const args = z.object({ voiceId: z.string().min(1).max(64) }).parse(argsRaw);
    const { ownVoicePreviewBytes } = await import('./voice/ownVoices');
    const bytes = await ownVoicePreviewBytes(args.voiceId);
    if (bytes) return bytes;
    const { voicePreviewTts } = await import('./voice/tts');
    return await voicePreviewTts({ voiceId: args.voiceId });
  });

  // Voice Library voices on Sei cloud (261119, voice/libraryVoices.ts). The
  // proxy validates and records; main only relays with the JWT. Lookup, add
  // and status never throw (reason / status fields).
  ipcMain.handle(IpcChannel.voice.libraryLookup, async (_event, argsRaw: unknown) => {
    const args = z.object({ input: z.string().max(2048) }).parse(argsRaw);
    const { lookupLibraryVoice } = await import('./voice/libraryVoices');
    return lookupLibraryVoice(args.input);
  });
  ipcMain.handle(IpcChannel.voice.libraryAdd, async (_event, argsRaw: unknown) => {
    const args = z.object({ input: z.string().max(2048) }).parse(argsRaw);
    const { addLibraryVoice } = await import('./voice/libraryVoices');
    return addLibraryVoice(args.input);
  });
  ipcMain.handle(IpcChannel.voice.libraryStatus, async (_event, argsRaw: unknown) => {
    const args = z.object({ voiceId: z.string().min(1).max(64) }).parse(argsRaw);
    const { libraryVoiceStatus } = await import('./voice/libraryVoices');
    return libraryVoiceStatus(args.voiceId);
  });
  ipcMain.handle(IpcChannel.voice.libraryPreview, async (_event, argsRaw: unknown): Promise<ArrayBuffer> => {
    const args = z.object({ voiceId: z.string().min(1).max(64) }).parse(argsRaw);
    const { libraryVoicePreviewBytes } = await import('./voice/libraryVoices');
    return libraryVoicePreviewBytes(args.voiceId);
  });

  // Voice for others (261019): the close pool voice an adopter hears for a
  // character whose voice is the author's own ElevenLabs voice, when the
  // author has not chosen one. Same roll resolveVoiceId uses on their side.
  ipcMain.handle(IpcChannel.voice.sharedDefault, async (_event, argsRaw: unknown): Promise<{ voiceId: string }> => {
    const args = z
      .object({ characterId: z.string().uuid(), ownGender: z.string().max(20).optional() })
      .parse(argsRaw);
    const character = await getCharacter(args.characterId);
    if (!character) throw new Error('Character not found');
    const { closeSharedVoiceId } = await import('./voice/voiceAssign');
    return { voiceId: closeSharedVoiceId(character, args.ownGender) };
  });

  ipcMain.handle(IpcChannel.voice.preview, async (_event, argsRaw: unknown): Promise<ArrayBuffer> => {
    // Playground params (260725): calmness is optional and re-clamped inside
    // voicePreviewTts, so a stale renderer sending junk can only get a valid
    // preview, never a bad upstream request. `pitch` was dropped from the
    // payload at 260731 (it is applied at playback now) and zod strips unknown
    // keys, so a renderer still sending it is a no-op rather than an error.
    // 260915: `voiceId` is optional and `characterId` is new, both for the
    // local-TTS sample (voicePreviewTts derives the local voice from the
    // companion, so a picker at "Auto" can still play one).
    const args = z
      .object({
        voiceId: z.string().min(1).max(64).optional(),
        calmness: z.number().finite().optional(),
        characterId: z.string().min(1).max(64).optional(),
      })
      .parse(argsRaw);
    const { voicePreviewTts } = await import('./voice/tts');
    return await voicePreviewTts(args);
  });

  // Sample availability (260720): the picker disables play controls with a
  // quiet hint when TTS cannot run (signed out, no key). Never throws.
  ipcMain.handle(IpcChannel.voice.previewAvailable, async (): Promise<boolean> => {
    try {
      const { voicePreviewAvailable } = await import('./voice/tts');
      return await voicePreviewAvailable();
    } catch {
      return false;
    }
  });

  // BYOK ElevenLabs key (260725): set/clear the stored key + presence probe.
  // The plaintext is safeStorage-encrypted in main and NEVER returned to the
  // renderer (mirrors config:save-api-key / config:has-api-key).
  ipcMain.handle(IpcChannel.voice.elevenKeySet, async (_event, argsRaw: unknown): Promise<void> => {
    const args = z.object({ key: z.string().min(8).max(200).nullable() }).parse(argsRaw);
    const { setElevenLabsKey } = await import('./voice/elevenLabsKeyStore');
    await setElevenLabsKey(args.key);
    // A new (or removed) key names a different account: drop its voice list.
    const { invalidateOwnVoices } = await import('./voice/ownVoices');
    invalidateOwnVoices();
    // ...and any remembered own-voice refusals (261020): re-saving the same
    // key after fixing the ElevenLabs account retries at once.
    const { clearOwnKeyFailures } = await import('./voice/tts');
    clearOwnKeyFailures();
  });

  ipcMain.handle(IpcChannel.voice.elevenKeyStatus, async (): Promise<{ present: boolean }> => {
    const { hasElevenLabsKey } = await import('./voice/elevenLabsKeyStore');
    return { present: await hasElevenLabsKey() };
  });

  // Fish Audio (261103): the user's own key, called straight from main. Same
  // write-only handling as the ElevenLabs key above.
  ipcMain.handle(IpcChannel.voice.fishKeySet, async (_event, argsRaw: unknown): Promise<void> => {
    const args = z.object({ key: z.string().min(8).max(200).nullable() }).parse(argsRaw);
    const { setFishKey } = await import('./voice/fishKeyStore');
    await setFishKey(args.key);
    const { clearFishFailures } = await import('./voice/fishTts');
    clearFishFailures();
  });

  ipcMain.handle(IpcChannel.voice.fishKeyStatus, async (): Promise<{ present: boolean }> => {
    const { hasFishKey } = await import('./voice/fishKeyStore');
    return { present: await hasFishKey() };
  });

  const fishAudioResult = async (run: () => Promise<ArrayBuffer>): Promise<FishAudioResult> => {
    try {
      return { ok: true, audio: await run() };
    } catch (err) {
      const { fishFailureReason } = await import('./voice/fishTts');
      return { ok: false, reason: fishFailureReason(err) ?? 'failed' };
    }
  };

  ipcMain.handle(IpcChannel.voice.fishTest, async (): Promise<FishAudioResult> => {
    const { fishSampleTts } = await import('./voice/tts');
    return fishAudioResult(() => fishSampleTts());
  });

  ipcMain.handle(IpcChannel.voice.fishVoicePreview, async (_event, argsRaw: unknown): Promise<FishAudioResult> => {
    const args = z.object({ voiceId: z.string().regex(/^[0-9a-f]{32}$/) }).parse(argsRaw);
    const { fishSampleTts } = await import('./voice/tts');
    return fishAudioResult(() => fishSampleTts({ voiceId: args.voiceId }));
  });

  // A character's own Fish voice: parse the link, check it with the user's
  // key, store it sparsely in the main-owned fish_voice_overrides.
  ipcMain.handle(IpcChannel.voice.fishOverrideSet, async (_event, argsRaw: unknown): Promise<FishOverrideResult> => {
    const args = z.object({ characterId: IdSchema, input: z.string().max(300).nullable() }).parse(argsRaw);
    const { setFishVoiceOverride } = await import('./voice/fishOverride');
    return await setFishVoiceOverride(args.characterId, args.input);
  });

  // First-meeting greeting (thoughts consumer #1). The renderer calls this when
  // it loads an empty transcript; main decides eligibility (any companion kind,
  // empty transcript, never chatted) and returns any greeting replies. A fresh
  // world-detection pass first so the greeting's prompt reflects live LAN truth,
  // same as chat:send.
  // `firstMoment` (260926): the guided first moment after onboarding; the
  // greeting also ends on an offer to play `primary`. A malformed options arg
  // degrades to a plain greeting rather than failing the open.
  const ChatOpenedOptsSchema = z
    .object({ firstMoment: z.object({ primary: z.enum(['chess', 'minecraft', 'backseat']) }).optional() })
    .optional();
  ipcMain.handle(IpcChannel.chat.opened, async (_event, idArg: unknown, optsArg?: unknown): Promise<ChatMessage[]> => {
    const id = IdSchema.parse(idArg);
    const parsedOpts = ChatOpenedOptsSchema.safeParse(optsArg);
    const opts = parsedOpts.success ? parsedOpts.data : undefined;
    const { sendFirstMeetingTurn } = await import('./chat/chatService');
    try { await deps.refreshLanState?.(); } catch { /* greeting proceeds on cache */ }
    return await sendFirstMeetingTurn(id, { getLanState: deps.getLanState }, opts);
  });

  ipcMain.handle(IpcChannel.chat.previews, async (): Promise<Record<string, ChatPreview>> => {
    // Roster last-line previews (Party redesign §2). Enumerate the library and
    // read each character's last chat line. Per-character failures are skipped
    // so one unreadable transcript never sinks the whole call; characters with
    // no messages are omitted from the map (renderer treats a missing key as
    // "no preview yet").
    const { readLast } = await import('./chat/chatStore');
    const chars = await listCharacters();
    const out: Record<string, ChatPreview> = {};
    await Promise.all(
      chars.map(async (c) => {
        try {
          const last = await readLast(c.id);
          if (last) out[c.id] = { role: last.role, text: last.text, ts: last.ts };
        } catch {
          /* per-character read failure — skip this id, never throw the batch */
        }
      }),
    );
    return out;
  });

  // 261013 (T119): the Home "up next" card. Ids are the renderer's Home
  // roster (at most a handful); each one reads its own memory dir, and a
  // character with nothing to show (or an unreadable dir) is just omitted.
  ipcMain.handle(IpcChannel.home.nextSteps, async (_event, idsArg: unknown): Promise<Record<string, HomeNextStep>> => {
    // Each id becomes a path component under paths.memoryDir, so it is
    // format-gated like the recovery handlers' (no separator, no dot).
    const ids = z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)).max(16).parse(idsArg);
    const { readHomeNextStep } = await import('./homeNextStep');
    const now = Date.now();
    const out: Record<string, HomeNextStep> = {};
    await Promise.all(
      [...new Set(ids)].map(async (id) => {
        const step = await readHomeNextStep(paths.memoryDir(id), id, now);
        if (step) out[id] = step;
      }),
    );
    return out;
  });

  // 260705: chat:clear removed — no UI ever invoked it, and the product wipe
  // surface is Reset memory (chars:reset-memory), which clears the transcript
  // + summary as part of the memory-dir wipe (see resetMemoryForCharacter).

  // ── User profile (Phase 19) ───────────────────────────────────────────────
  ipcMain.handle(IpcChannel.user.getProfile, async () => {
    const { getUserProfile } = await import('./userProfile');
    return await getUserProfile();
  });

  ipcMain.handle(IpcChannel.user.applyProfilePicture, async (_event, argsRaw: unknown): Promise<string> => {
    const args = z.object({ bytesBase64: z.string().min(1), format: z.enum(['png', 'jpeg', 'webp']) }).parse(argsRaw);
    const bytes = Buffer.from(args.bytesBase64, 'base64');
    const { applyUserProfilePicture } = await import('./userProfile');
    return await applyUserProfilePicture(bytes);
  });

  ipcMain.handle(IpcChannel.user.removeProfilePicture, async (): Promise<void> => {
    const { removeUserProfilePicture } = await import('./userProfile');
    await removeUserProfilePicture();
  });

  // 260724: custom app background — same bytes-over-IPC + _-slot pattern as
  // the profile picture, with background-sized validation limits.
  ipcMain.handle(IpcChannel.user.applyBackground, async (_event, argsRaw: unknown): Promise<string> => {
    const args = z.object({ bytesBase64: z.string().min(1), format: z.enum(['png', 'jpeg', 'webp']) }).parse(argsRaw);
    const bytes = Buffer.from(args.bytesBase64, 'base64');
    const { applyBackgroundImage } = await import('./backgroundStore');
    return await applyBackgroundImage(bytes);
  });

  ipcMain.handle(IpcChannel.user.removeBackground, async (): Promise<void> => {
    const { removeBackgroundImage } = await import('./backgroundStore');
    await removeBackgroundImage();
  });

  // Phase 11 D-16 — toggle public/private visibility on a character. Defaults
  // are bundle-supplied (D-22) and never appear in the cloud library, so we
  // refuse to flip `shared` on them at the IPC boundary. saveCharacter will
  // run the standard cloud-mirror upsert if the user is signed-in.
  ipcMain.handle(IpcChannel.chars.setShared, async (_event, argsRaw: unknown): Promise<void> => {
    const args = z.object({ id: IdSchema, shared: z.boolean() }).parse(argsRaw);
    const char = await getCharacter(args.id);
    if (!char) throw new Error('Character not found.');
    if (char.is_default) throw new Error('Cannot share a default character.');

    // Foreign-owned guard: a leaked local copy of someone else's cloud char
    // would otherwise fall through to runModerationGate, where the gate's
    // adapter overrides owner to session.user.id and the cloud upsert is
    // denied by RLS — surfaced to the user as the misleading "Moderation
    // service is temporarily unavailable." copy. Stop early with a clear
    // message instead.
    try {
      const { getClient } = await import('./auth/supabaseClient');
      const session = (await getClient().auth.getSession()).data.session;
      const sessionUserId = session?.user?.id ?? null;
      if (
        sessionUserId &&
        char.owner != null &&
        char.owner !== sessionUserId
      ) {
        throw new Error('You can only share characters you own.');
      }
    } catch (err) {
      // Re-throw our own error; swallow Supabase init failures (no session
      // → setShared(true) falls through to the moderation gate which will
      // reject with "please sign in").
      if ((err as Error).message === 'You can only share characters you own.') {
        throw err;
      }
    }

    // 260525-qy0 Task 4 — un-sharing is always allowed; only the share=true
    // transition is gated by the moderation pipeline.
    if (args.shared === false) {
      await saveCharacter({ ...char, shared: false });
      trackAnalytics('character_unshared', { character_id: char.id });
      return;
    }

    // shared=true path — moderation gate, then local mirror via saveCharacterRaw
    // (the gate's upsertCharacter adapter already wrote shared=true to cloud).
    //
    // Sync-upsert the cloud row + portrait FIRST. setShared can be called on
    // a character whose cloud mirror hasn't drained yet (legacy local-only
    // chars on first share; freshly-created chars where saveCharacter just
    // enqueued the upsert). Without this, the Edge Function 404s and the
    // generic "moderation service unavailable" copy is misleading.
    try {
      const { getClient: getClient2 } = await import('./auth/supabaseClient');
      const session2 = (await getClient2().auth.getSession()).data.session;
      if (session2?.user?.id && session2.access_token) {
        await ensureCloudRowForModeration(char.id, session2.user.id, session2.access_token);
      }
    } catch (err) {
      console.warn(`[sei] pre-moderation sync upsert for ${char.id}: ${(err as Error).message}`);
    }
    const result = await runModerationGate(char.id);
    if (!result.ok) {
      throw new Error(result.friendlyMessage);
    }
    const { saveCharacterRaw } = await import('./characterStore');
    await saveCharacterRaw({ ...char, shared: true });
    trackAnalytics('character_shared', { character_id: char.id });
  });

  // 260729 — save a copy of the character's full portrait art to disk (the
  // profile page's expand-art popup). Resolves the portrait ref the same way
  // the renderer's portraitSrc does: https URL (cloud), renderer-relative
  // bundled asset, or a bare '<uuid>.png' in the profile's portraits dir.
  ipcMain.handle(
    IpcChannel.chars.exportPortrait,
    async (_event, idArg: unknown): Promise<string | null> => {
      const id = IdSchema.parse(idArg);
      const char = await getCharacter(id);
      const ref = char?.portrait_image;
      if (!char || !ref) return null;

      const { readFile, writeFile } = await import('node:fs/promises');
      const path = await import('node:path');
      let bytes: Buffer;
      if (/^https?:/i.test(ref)) {
        const res = await fetch(ref);
        if (!res.ok) throw new Error(`Could not fetch the art (${res.status}).`);
        bytes = Buffer.from(await res.arrayBuffer());
      } else if (ref.includes('/')) {
        // Bundled default portrait ('./img/x.png'): the file ships with the
        // renderer build (dist/renderer when packaged, public/ in dev).
        const rel = ref.replace(/^\.\//, '');
        const base = app.isPackaged
          ? path.join(app.getAppPath(), 'dist', 'renderer')
          : path.join(app.getAppPath(), 'src', 'renderer', 'public');
        bytes = await readFile(path.join(base, rel));
      } else {
        bytes = await readFile(path.join(paths.portraitsDir(), ref));
      }

      const { dialog } = await import('electron');
      const safe =
        char.name.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'companion';
      let dir: string;
      try {
        dir = app.getPath('desktop');
      } catch {
        dir = app.getPath('downloads');
      }
      const picked = await dialog.showSaveDialog({
        defaultPath: path.join(dir, `${safe}.png`),
        filters: [{ name: 'PNG image', extensions: ['png'] }],
      });
      if (picked.canceled || !picked.filePath) return null;
      await writeFile(picked.filePath, bytes);
      return picked.filePath;
    },
  );

  // Phase 11 plan 17 — list the UUIDs of the signed-in user's cloud characters.
  // Drives the renderer's "LOCAL ONLY" chip: a character is "local only" when
  // signed_in AND !is_default AND its id is NOT in this set.
  //
  // Return shape (HR-01 fix): `ok` distinguishes "we asked Supabase and the
  // user has no cloud chars" (ok:true, ids:[]) from "Supabase listing failed"
  // (ok:false). The renderer uses `ok:false` to preserve its prior cloudIds
  // snapshot rather than flashing every user-created character as LOCAL ONLY
  // during a transient outage. Signed-out users return ok:true with ids:[]
  // because there is no cloud state to be uncertain about.
  ipcMain.handle(IpcChannel.chars.listCloud, async (): Promise<{ ids: string[]; ok: boolean }> => {
    const { getClient } = await import('./auth/supabaseClient');
    const { data: { session } } = await getClient().auth.getSession();
    if (!session?.user?.id) return { ids: [], ok: true };
    try {
      const { listMyCharacters } = await import('./cloud/cloudCharacterClient');
      const chars = await listMyCharacters(session.user.id);
      return { ids: chars.map((c) => c.id), ok: true };
    } catch (err) {
      console.warn(`[sei] chars.listCloud failed: ${(err as Error).message}`);
      return { ids: [], ok: false };
    }
  });

  // Phase 11 plan 19 (D-19, LIB-04) — cache-on-demand sync surface.
  //
  // chars:open-prepare ensures the requested character is hydrated to local
  // disk BEFORE the renderer navigates into it. For a cloud-only char on a
  // fresh machine, this downloads the row + skin + portrait once; for an
  // already-cached char, it's a no-op (existsSync short-circuit). Throws
  // CLOUD_CHARACTER_NOT_FOUND if the row is missing in cloud and
  // CLOUD_DOWNLOAD_FAILED when the user isn't signed in. Renderer surfaces
  // a generic "couldn't open offline" inline message on either throw.
  //
  // chars:list-merged returns the local + cloud row union, deduped by id,
  // with a per-row source annotation ('local' | 'cloud' | 'both'). HomeScreen
  // calls this in place of chars:list when the user is signed in so that
  // cloud-only characters created on other machines appear in the grid (with
  // the CLOUD chip indicating they require download on open).
  ipcMain.handle(IpcChannel.chars.openPrepare, async (_event, idArg: unknown): Promise<void> => {
    const id = IdSchema.parse(idArg);
    const { ensureLocallyCached } = await import('./cloud/cacheOnDemand');
    await ensureLocallyCached(id);
  });

  ipcMain.handle(IpcChannel.chars.listMerged, async () => {
    const { listMerged } = await import('./cloud/cacheOnDemand');
    return await listMerged();
  });

  // Phase 11 — sync queue status + retry. The renderer drives the per-card
  // pill (syncing / failed) from these; updates flow as one-way pushes over
  // IpcChannel.sync.statusUpdate (wired in the subscribe block below).
  ipcMain.handle(IpcChannel.sync.status, async () => {
    const { getStatus } = await import('./cloud/syncQueue');
    return await getStatus();
  });

  ipcMain.handle(IpcChannel.sync.retry, async (_event, idArg: unknown): Promise<void> => {
    const id = IdSchema.parse(idArg);
    const { retry } = await import('./cloud/syncQueue');
    await retry(id);
  });

  // Phase 11 (Plan 11-14) — TOS cache invalidation hook.
  //
  // Plan 11-12 lands the `tos:accept` IPC handler in this file (parallel wave 5).
  // Inside that handler, after `recordAcceptance(userId)` succeeds, the handler
  // MUST call `invalidateTosCache()` from `./auth/authState` so the next
  // `isCloudWriteAllowed` call re-queries instead of returning a stale 60s-cached
  // `false`. The exact wiring (lazy import in the handler body):
  //
  //   const { invalidateTosCache } = await import('./auth/authState');
  //   invalidateTosCache();
  //
  // This comment is the coordination contract between 11-14 (cache owner) and
  // 11-12 (cache invalidator). The literal `invalidateTosCache` reference here
  // satisfies plan 11-14's acceptance criterion #6.
  // See: src/main/auth/authState.ts:invalidateTosCache.

  // Skin pipeline. Lazy-import the skinStore module inside the handler
  // bodies so a future cyclic import (skinStore → characterStore → ipc →
  // skinStore) cannot deadlock at module-init time.
  ipcMain.handle(IpcChannel.skin.apply, async (_event, argsRaw: unknown) => {
    const args = ApplySkinArgsSchema.parse(argsRaw);
    const pngBytes = Buffer.from(args.pngBase64, 'base64');
    // Refuse while bot is connected — bot would keep serving the OLD skin
    // until disconnect, and the user's intuition is "skin shows up on next
    // summon". UI also gates this; defense-in-depth.
    if (deps.supervisor.isActive(args.characterId)) {
      throw new Error('Stop the bot before changing skin. Skin applies on next summon.');
    }
    const { applyPng } = await import('./skinStore');
    return await applyPng({
      personaId: args.characterId,
      pngBytes,
      source: args.source,
      mojangUsername: args.mojangUsername ?? null,
      // undefined = leave existing username untouched (renderer didn't ship a value);
      // empty string = explicit clear; any other string = explicit set.
      username: args.username ?? undefined,
    }); // { skin, username }
  });

  ipcMain.handle(IpcChannel.skin.remove, async (_event, idArg: unknown) => {
    const id = IdSchema.parse(idArg); // Same strict slug validator as skin:apply
    if (deps.supervisor.isActive(id)) {
      throw new Error('Stop the bot before changing skin. Skin applies on next summon.');
    }
    const { removePng } = await import('./skinStore');
    const skin = await removePng(id);
    return { skin };
  });

  // 261027 lazy skins (main/skinGeneration.ts). generate = the profile's
  // skin button (billed each press); ensure = the Minecraft launch panel
  // opening (only for a character still on its creation placeholder). Both
  // are single-flight per character in skinGeneration and never throw.
  ipcMain.handle(IpcChannel.skin.generate, async (_event, idArg: unknown): Promise<SkinGenResult> => {
    const id = IdSchema.parse(idArg);
    if (deps.supervisor.isActive(id)) {
      throw new Error('Stop the bot before changing skin. Skin applies on next summon.');
    }
    const { generateSkinForCharacter } = await import('./skinGeneration');
    return await generateSkinForCharacter(id);
  });
  ipcMain.handle(IpcChannel.skin.ensure, async (_event, idArg: unknown): Promise<SkinGenResult> => {
    const id = IdSchema.parse(idArg);
    const { ensureMinecraftSkin } = await import('./skinGeneration');
    return await ensureMinecraftSkin(id);
  });

  ipcMain.handle(IpcChannel.skin.getServerUrl, async () => {
    const baseUrl = deps.getSkinServerBaseUrl();
    if (!baseUrl) {
      // Skin server failed to bind on boot (SKIN_SERVER_PORT_TAKEN). Surface
      // as a rejected promise — the renderer's SkinEditor maps the throw to
      // ERROR_COPY[SKIN_SERVER_PORT_TAKEN] so the UI shows the relevant copy.
      throw new Error("Sei couldn't reserve a local port for serving skins. Restart Sei and try again.");
    }
    return { baseUrl };
  });

  // Native file picker for user-supplied skins + Mojang username search.
  // Both lazy-import the underlying module so a future
  // cyclic-import path can't deadlock at module-init time, and so test
  // harnesses that pull in IPC types don't drag electron.dialog / node:crypto
  // into module-eval (same rationale as the skinStore lazy import above).
  ipcMain.handle(IpcChannel.skin.uploadPng, async () => {
    const { openSkinPicker } = await import('./skinUpload');
    return await openSkinPicker(); // null when user cancels
  });

  ipcMain.handle(IpcChannel.skin.searchMojang, async (_event, usernameArg: unknown) => {
    // Zod gate at the IPC boundary — defense-in-depth even though
    // lookupMojangSkin re-validates with its own regex. Length 1..32 mirrors
    // Mojang's allowed username range (modern names cap at 16; pre-2014
    // legacy accounts can be longer — accept up to 32 here, let Mojang's
    // 204 path handle the "no such user" tail).
    const username = z.string().min(1).max(32).parse(usernameArg);
    const { lookupMojangSkin } = await import('./mojangSkinLookup');
    const res = await lookupMojangSkin(username);
    return {
      pngBase64: res.pngBase64,
      sha256: res.sha256,
      resolvedUsername: res.resolvedUsername,
    };
  });

  // Wizard install pipeline. Same lazy-import discipline as the skin
  // handlers — keeps the orchestrator + install modules out of module-init
  // time so a cyclic import (wizard → ... → ipc) can't deadlock.
  //
  // wizard:detect-installs is read-only (scan) so no zod gate needed.
  // wizard:install / wizard:cancel are zod-gated; wizard:cancel's sessionId
  // is the IPC-crossing routing key that maps to the main-side
  // AbortController in src/main/wizard.ts.
  ipcMain.handle(IpcChannel.wizard.detectInstalls, async () => {
    const { scanMcInstalls } = await import('./mcInstallScan');
    // 261104: also what the scan cannot use (Bedrock, other launchers, a
    // launcher with no .minecraft yet) so the setup step can say why, and
    // one game_setup_step per distinct answer.
    const { scanMcExtras } = await import('./mcOtherInstalls');
    const [installs, extras] = await Promise.all([
      scanMcInstalls(),
      scanMcExtras().catch(() => null),
    ]);
    trackMcScan(installs, extras);
    return { installs, extras };
  });

  ipcMain.handle(IpcChannel.wizard.install, async (_event, argsRaw: unknown) => {
    // sessionId is REQUIRED — without it, wizard:cancel has no
    // routing key. installIds must be non-empty; the renderer should also
    // gate this but defense-in-depth at the IPC boundary. skinServerBaseUrl
    // is the loopback URL captured from skin:get-server-url — must be a
    // valid URL because the orchestrator parses .port off it for the
    // port-drift state update.
    const args = z.object({
      sessionId: z.string().min(1),
      installIds: z.array(z.string().min(1)).min(1),
      skinServerBaseUrl: z.string().url(),
      // 260916: per-install version pick. Named here or it is STRIPPED
      // (zod drops undeclared keys silently; the backseat gridSmall lesson).
      mcVersions: z.record(z.string().min(1), z.string().min(1)).optional(),
    }).parse(argsRaw);
    const { runWizardInstall } = await import('./wizard');
    return await runWizardInstall({
      ...args,
      onProgress: (ev) => deps.sendWizardProgress(ev),
    });
  });

  ipcMain.handle(IpcChannel.wizard.cancel, async (_event, sessionIdArg: unknown) => {
    // The IPC-crossing abort. Resolves immediately after firing
    // .abort() on the matching controller; the in-flight runWizardInstall
    // promise then rejects (or emits a `cancelled` stage event) through
    // signal-aware install modules. Fire-and-forget — we don't surface the
    // boolean return of abortWizardSession to the renderer because the user
    // doesn't care whether the cancel raced against a completed install;
    // either way the UI flips to "cancelled" via the progress channel.
    const sessionId = z.string().min(1).parse(sessionIdArg);
    const { abortWizardSession } = await import('./wizard');
    abortWizardSession(sessionId);
    return;
  });

  ipcMain.handle(IpcChannel.wizard.startMinecraft, async (_event, argsRaw: unknown) => {
    const args = z
      .object({ mcVersion: z.string().min(1).max(32).optional() })
      .optional()
      .parse(argsRaw ?? {});
    const { startMinecraft } = await import('./mcLauncher');
    const res = await startMinecraft({ mcVersion: args?.mcVersion });
    trackStartMinecraft(res);
    return res;
  });

  ipcMain.handle(IpcChannel.wizard.openLauncher, async () => {
    const { openMinecraftLauncher } = await import('./mcLauncher');
    const res = await openMinecraftLauncher();
    trackOpenLauncher(res);
    return res;
  });

  ipcMain.handle(IpcChannel.wizard.minecraftRunning, async () => {
    const { isLauncherOrGameRunning } = await import('./mcLauncher');
    return await isLauncherOrGameRunning();
  });

  ipcMain.handle(IpcChannel.wizard.getState, async () => {
    const { loadWizardState } = await import('./wizardStateStore');
    return await loadWizardState();
  });

  // User config
  ipcMain.handle(IpcChannel.config.get, async (): Promise<UserConfig> => {
    return await loadConfig();
  });
  ipcMain.handle(IpcChannel.config.profileState, async () => {
    const { readProfileSetupState } = await import('./profileSetupState');
    return await readProfileSetupState();
  });
  ipcMain.handle(IpcChannel.config.save, async (_event, cfgArg: unknown): Promise<void> => {
    const cfg = UserConfigSchema.parse(cfgArg);
    // 260725: renderer saves are wholesale (stale-copy hazard) and must never
    // carry ai_backend_kind — the persisted value wins. See
    // configStore.saveConfigFromRenderer.
    const { saveConfigFromRenderer } = await import('./configStore');
    await saveConfigFromRenderer(cfg);
    // 261102: switching away from Kokoro frees its engines (~250 MB each)
    // now instead of at the idle timeout.
    if (cfg.tts_engine !== 'local' || localTtsModel(cfg) !== 'kokoro') {
      try {
        const { releaseKokoroEngines } = await import('./speech');
        releaseKokoroEngines('model switched');
      } catch {
        /* freeing memory early is never load-bearing (idle release covers it) */
      }
    }
    // Keep the analytics ui_language property current — both surfaces that
    // write it (Settings and the onboarding Sui stage) save through here.
    if ('ui_language' in (cfgArg as Record<string, unknown>)) {
      const { setUiLanguage } = await import('./analytics');
      setUiLanguage(cfg.ui_language);
    }
    // 261005: `backend` reads 'unset' until the profile has a name (the
    // onboarding setup writes it through here).
    if ('preferred_name' in (cfgArg as Record<string, unknown>)) {
      const { setProfileOnboarded } = await import('./analytics');
      setProfileOnboarded(cfg.preferred_name);
    }
    // 261031 (T278): ai_provider / model_family on every event, and the
    // player's own names for the crash-log scrub. Renderer saves are
    // wholesale, so cfg is the whole profile config.
    {
      const { noteAnalyticsConfig } = await import('./analytics');
      noteAnalyticsConfig(cfg);
    }
    // Provider/model changes move the active LLM's vision verdict; mirror it
    // to the renderer (ai_backend_kind never rides a renderer save, so the
    // backend-flip listener above covers that axis).
    if ('provider' in (cfgArg as Record<string, unknown>) || 'provider_config' in (cfgArg as Record<string, unknown>)) {
      void (async () => {
        const { pushLlmCapability } = await import('./llm/capability');
        await pushLlmCapability();
      })();
    }
    // Content protection is a main-owned window flag, so a saved change has to
    // be pushed onto the live overlay windows or it only takes effect the next
    // time they are created. Both windows follow the one setting.
    if ('avatar_in_captures' in (cfgArg as Record<string, unknown>)) {
      const { setAvatarCaptureVisible } = await import('./callOverlay');
      setAvatarCaptureVisible(cfg.avatar_in_captures === true);
    }
    // Item 7: mirror the user's preferred name into the public profiles table
    // so Browse shows "by <name>" on their published characters. Fire-and-forget
    // (don't add a network round-trip to every config save, e.g. theme toggles)
    // and signed-in-only (upsertMyProfile no-ops when signed out / name blank).
    if (cfg.preferred_name && cfg.preferred_name.trim()) {
      void (async () => {
        try {
          const { upsertMyProfile } = await import('./cloud/cloudCharacterClient');
          await upsertMyProfile(cfg.preferred_name);
        } catch (err) {
          console.warn(`[sei] config.save: profile name sync failed: ${(err as Error).message}`);
        }
      })();
    }
  });
  ipcMain.handle(IpcChannel.config.saveApiKey, async (_event, plaintextArg: unknown): Promise<void> => {
    // '' means CLEAR (260817, china-compat W10). SettingsScreen has always
    // called saveApiKey('') on a provider switch, but the old min(1) schema
    // rejected it and the renderer's best-effort catch swallowed the throw —
    // so the previous vendor's key silently stayed on disk and was sent to
    // the new provider. Clearing must UNLINK, not store an encrypted empty
    // string: hasApiKey() is file-existence based.
    const plaintext = z.string().parse(plaintextArg);
    if (plaintext === '') {
      const { clearApiKey } = await import('./apiKeyStore');
      await clearApiKey();
      return;
    }
    await saveApiKey(plaintext);
  });
  ipcMain.handle(IpcChannel.config.hasApiKey, async (): Promise<boolean> => {
    return await hasApiKey();
  });

  // === china-compat W1: multi-provider LLM layer surface ===
  // Provider values are the FULL catalog (grandfathered included) so a legacy
  // config's picker row can still list/test its own provider.
  const LlmProviderArgSchema = z.object({
    provider: z.enum(
      [...SHOWN_PROVIDERS, ...GRANDFATHERED_PROVIDERS] as [ProviderKind, ...ProviderKind[]],
    ),
  });
  ipcMain.handle(IpcChannel.llm.listModels, async (_event, argsRaw: unknown) => {
    const { provider } = LlmProviderArgSchema.parse(argsRaw);
    const { listProviderModels } = await import('./llm/listModels');
    return await listProviderModels(provider);
  });
  ipcMain.handle(IpcChannel.llm.test, async (_event, argsRaw: unknown) => {
    const args = LlmProviderArgSchema.extend({ model: z.string().max(200).default('') }).parse(argsRaw);
    const { testProvider } = await import('./llm/listModels');
    return await testProvider(args.provider, args.model);
  });
  // === ChatGPT plan (261017, issue #46) ===
  // Main owns the OAuth session (src/main/chatgptPlan). The renderer only ever
  // sees account summaries; tokens stay in main and reach a bot over its port.
  const ChatgptSignInArgs = z
    .object({ accountId: z.string().max(400).nullable().optional(), enablePlan: z.boolean().optional() })
    .default({});
  const ChatgptAccountArg = z.object({ accountId: z.string().max(400) });
  /** Failed plan connects since the last success, this app run (analytics). */
  let chatgptConnectFailures = 0;
  ipcMain.handle(IpcChannel.chatgpt.status, async () => {
    const { chatgptSession } = await import('./chatgptPlan');
    return await chatgptSession().status();
  });
  ipcMain.handle(IpcChannel.chatgpt.signIn, async (_event, raw: unknown) => {
    const args = ChatgptSignInArgs.parse(raw ?? {});
    // 261023: with a live Sei session the plan sign-in also links the
    // ChatGPT identity to the account (no code on the next ChatGPT login);
    // without one, or when the link cannot run, it is the plain sign-in.
    const { chatgptAccountLogin } = await import('./auth/chatgptAccountLogin');
    const r = await chatgptAccountLogin().connectPlan(args);
    // 261123 (T-A): the connect funnel. Shape only: success rate =
    // connected / (connected + failed), and prior_failures says whether a
    // connect came after failed tries in this app run.
    const funnel = {
      renewal: typeof args.accountId === 'string',
      enable_plan: args.enablePlan === true,
      prior_failures: Math.min(chatgptConnectFailures, 5),
      retried_issued_client: r.retriedIssuedClient === true,
      // 261130 (T588): the account-link path (signed in to Sei) or the plain one.
      via: r.via ?? 'plain',
    };
    // A new account brings a new model catalog (default model + vision).
    if (r.ok) {
      chatgptConnectFailures = 0;
      void import('./llm/capability').then((m) => m.pushLlmCapability());
      trackAnalytics('chatgpt_plan_connected', { ...funnel, plan_enabled: r.planEnabled });
    } else if (r.reason !== 'cancelled') {
      // 261107 (T363): failures after the browser step were invisible (the
      // renderer shows one generic line, nothing was logged or counted).
      const { signInFailureProps } = await import('./chatgptPlan/session');
      const props = signInFailureProps(r);
      console.warn(
        `[chatgpt] plan sign-in failed: ${r.reason}${props.detail !== 'none' ? ` (${props.detail})` : ''}` +
          `${props.grant_hint !== 'none' ? ` [${props.grant_hint}]` : ''} via ${funnel.via}`,
      );
      chatgptConnectFailures += 1;
      trackAnalytics('chatgpt_plan_sign_in_failed', { ...funnel, ...props });
    }
    return r;
  });
  ipcMain.handle(IpcChannel.chatgpt.cancelSignIn, async () => {
    const { chatgptSession } = await import('./chatgptPlan');
    chatgptSession().cancelSignIn();
  });
  ipcMain.handle(IpcChannel.chatgpt.signOut, async (_event, raw: unknown) => {
    const { accountId } = z.object({ accountId: z.string().max(400).optional() }).parse(raw ?? {});
    const { chatgptSession } = await import('./chatgptPlan');
    return await chatgptSession().signOut(accountId);
  });
  ipcMain.handle(IpcChannel.chatgpt.switchAccount, async (_event, raw: unknown) => {
    const { accountId } = ChatgptAccountArg.parse(raw);
    const { chatgptSession } = await import('./chatgptPlan');
    const r = await chatgptSession().switchAccount(accountId);
    void import('./llm/capability').then((m) => m.pushLlmCapability());
    return r;
  });
  ipcMain.handle(IpcChannel.chatgpt.dismissWelcome, async () => {
    const { chatgptSession } = await import('./chatgptPlan');
    return await chatgptSession().dismissWelcome();
  });
  ipcMain.handle(IpcChannel.chatgpt.clearLimit, async () => {
    const { chatgptSession } = await import('./chatgptPlan');
    return await chatgptSession().clearBlock();
  });
  ipcMain.handle(IpcChannel.llm.capabilityGet, async () => {
    const { currentLlmCapability } = await import('./llm/capability');
    return await currentLlmCapability();
  });

  // === Product analytics (260707) ===
  // Fire-and-forget renderer→main event. Zod-gated at the trust boundary like
  // every inbound arg; capture() itself is a no-op under opt-out / no key. Props
  // are scalar-only — the analytics module further sanitizes so no free-form
  // content can ride along.
  const TrackArgsSchema = z.object({
    event: z.string().min(1).max(80),
    props: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  });
  ipcMain.on(IpcChannel.analytics.track, (event_, raw: unknown) => {
    try {
      const { event, props } = TrackArgsSchema.parse(raw);
      // 261106: the renderer's voice reply clock. Rebuilt from closed enums
      // and sampled in main (replyLatency.ts); never passed through raw.
      if (event === REPLY_LATENCY_EVENT) {
        const sample = sanitizeRendererReplyLatency(props);
        if (sample) recordReplyLatency(sample);
        return;
      }
      // 261123: Backseat capture cost. Main adds CPU/memory for the sending
      // renderer (backseat/perfSample.ts); the 'start' marker only sets the
      // baseline and is never sent.
      if (event === BACKSEAT_PERF_EVENT) {
        const sender = event_.sender;
        void import('./backseat/perfSample')
          .then(({ handleBackseatPerf }) => {
            const perf = handleBackseatPerf(sender, props);
            if (perf) trackAnalytics(event, perf);
          })
          .catch(() => {});
        return;
      }
      // 261123: launch timing (startupMarks.ts). Main stamps the time on arrival.
      if (event === FIRST_VIEW_EVENT) {
        const fv = firstViewProps(props);
        // A hidden login launch loads its view long before anyone sees it.
        try {
          fv.window_visible = BrowserWindow.fromWebContents(event_.sender)?.isVisible() ?? false;
        } catch {
          /* shape only; leave it out */
        }
        console.log(`[sei] startup: first_view ${String(fv.view_kind)} +${String(fv.ms_since_process_start)}ms (auth wait ${String(fv.waited_auth_ms ?? 0)}ms)`);
        // 261205 (T627): the renderer's own phases, ms since its navigation start.
        const phases = Object.entries(fv)
          .filter(([k]) => k.startsWith('renderer_') && k !== 'renderer_ms')
          .map(([k, v]) => `${k.replace(/^renderer_/, '').replace(/_ms$/, '')}=${String(v)}`);
        console.log(`[sei] startup: renderer ${String(fv.renderer_ms ?? '?')}ms: ${phases.join(' ')}`);
        // Windows CI launch timing (velopack-update.yml renderer-timing); a no-op elsewhere.
        ciMark('first-view', fv);
        trackAnalytics(event, fv);
        return;
      }
      // 261104: setup steps are rebuilt from closed enums (shape only).
      // 261105: so are the SeiLink editor, move-in sheet and first-link events.
      trackAnalytics(
        event,
        event === GAME_SETUP_EVENT
          ? sanitizeRendererSetupProps(props, getLanDiagnosis())
          : isSeilinkRendererEvent(event)
            ? sanitizeSeilinkTrack(event, props)
            : isSeilinkIntroEvent(event)
              ? sanitizeSeilinkIntroTrack(event, props)
              : isSeilinkSetupEvent(event)
                ? sanitizeSeilinkSetupTrack(event, props)
                : props,
      );
      // 261005: remember where onboarding is, so a quit can report it.
      observeOnboardingEvent(event, props);
    } catch {
      /* malformed track payload — drop silently, analytics must never disrupt */
    }
  });
  ipcMain.handle(IpcChannel.analytics.getOptOut, async (): Promise<boolean> => {
    return await getAnalyticsOptOut();
  });
  ipcMain.handle(IpcChannel.analytics.setOptOut, async (_event, optOutArg: unknown): Promise<void> => {
    const { optOut } = z.object({ optOut: z.boolean() }).parse({ optOut: optOutArg });
    await setAnalyticsOptOut(optOut);
  });

  // === 260703 procgen — unique-companion generation + questionnaire prefs ===
  //
  // gen:start runs the full pipeline (soulcaster sheet → parallel portrait/skin
  // + persona expansion → save). It NEVER throws for expected failures — it
  // returns the discriminated GenerateUniqueResult. Stage ticks push over
  // gen:progress, tagged with the caller's requestId (same routing pattern as
  // chars:expansion-progress).
  const GenerateUniqueSchema = z.object({
    requestId: z.string().min(1),
    gender: z.enum(['male', 'female', 'other']),
  });
  // SINGLE-FLIGHT: React StrictMode (dev) double-invokes the casting screen's
  // mount effect, firing two gen:start calls milliseconds apart — each ran a
  // full pipeline and saved a DUPLICATE companion. A second call now joins the
  // in-flight run and shares its result. Progress is re-tagged to the latest
  // requestId because StrictMode keeps the SECOND mount alive: it subscribes
  // under its own id and would otherwise see a frozen bar. The guard is set
  // synchronously (before any await) so near-simultaneous calls can't race
  // past the check.
  let genInflight: {
    promise: Promise<GenerateUniqueResult>;
    requestIdRef: { current: string };
  } | null = null;
  ipcMain.handle(IpcChannel.gen.start, (_event, argsRaw: unknown): Promise<GenerateUniqueResult> => {
    const args = GenerateUniqueSchema.parse(argsRaw);
    if (genInflight) {
      genInflight.requestIdRef.current = args.requestId;
      return genInflight.promise;
    }
    const requestIdRef = { current: args.requestId };
    const promise = (async (): Promise<GenerateUniqueResult> => {
      try {
        const { generateUnique } = await import('./uniqueGeneration');
        return await generateUnique(args, {
          emit: (stage, status, message) => {
            // Stage errors are non-fatal for portrait/skin and the renderer
            // only shows a summary line — log the detail here or it's lost.
            if (status === 'error') {
              console.warn(`[sei] gen:${stage} error: ${message ?? 'unknown'}`);
            }
            deps.sendGenProgress({ requestId: requestIdRef.current, stage, status, message });
          },
        });
      } catch (err) {
        // Backstop: generateUnique is written to never throw for expected
        // failures, but an unexpected throw must still resolve the union
        // rather than reject the IPC call.
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[sei] gen:start unexpected throw: ${message}`);
        return { ok: false, code: 'generation_failed', message };
      } finally {
        genInflight = null;
      }
    })();
    genInflight = { promise, requestIdRef };
    return promise;
  });

  // prefs:get — local config.user_profile merged with the cloud user_preferences
  // row (cloud wins when it has a newer completed_at). `needed` drives the
  // first-sign-in questionnaire gate: signed-in AND no completed_at anywhere.
  ipcMain.handle(IpcChannel.prefs.get, async (): Promise<PrefsGetResult> => {
    const cfg = await loadConfig();
    const localProfile = cfg.user_profile ?? null;

    const { getClient } = await import('./auth/supabaseClient');
    const session = (await getClient().auth.getSession()).data.session;
    const { missingPrefQuestions } = await import('../shared/characterSchema');
    if (!session?.user?.id || !session.access_token) {
      // Signed out — no cloud row, questionnaire never forced.
      return { profile: localProfile, needed: false, missing: missingPrefQuestions(localProfile) };
    }

    // Best-effort cloud read of the user_preferences row (user_id PK,
    // preferences jsonb). A failure falls back to the local copy.
    let cloudProfile: import('../shared/characterSchema').UserPreferences | null = null;
    try {
      const { getAuthedClient } = await import('./auth/supabaseClient');
      const { data, error } = await getAuthedClient(session.access_token)
        .from('user_preferences')
        .select('preferences')
        .eq('user_id', session.user.id)
        .maybeSingle();
      if (!error && data && (data as { preferences?: unknown }).preferences != null) {
        const parsed = UserPreferencesSchema.safeParse((data as { preferences: unknown }).preferences);
        if (parsed.success) cloudProfile = parsed.data;
      }
    } catch (err) {
      console.warn(`[sei] prefs:get cloud read failed: ${(err as Error).message}`);
    }

    const { resolvePrefs } = await import('./uniqueGeneration');
    const { profile, cloudIsNewer, hasCompleted } = resolvePrefs(localProfile, cloudProfile);
    // `needed` drives the first-sign-in Home gate. Report it true not only when
    // NO copy has a completed_at, but also when the effective profile still has
    // UNFILLED answer fields — a brand-new account (empty profile), a run
    // abandoned partway, or a profile completed before a newer question shipped
    // all have gaps to walk the user through. Keying on completed_at alone let a
    // partially-filled account slip past the gate (the reported flash-skip).
    const missing = missingPrefQuestions(profile);

    // Merge the newer cloud copy back into local config so a re-install / second
    // device skips the questionnaire without a round-trip next time. Via
    // updateConfig (read-modify-write under the file lock): `cfg` was read
    // before the cloud round-trip above and may be stale by now (TOCTOU).
    if (cloudIsNewer) {
      try {
        const { updateConfig } = await import('./configStore');
        await updateConfig((cur) => ({ ...cur, user_profile: profile }));
      } catch (err) {
        console.warn(`[sei] prefs:get config write-back failed: ${(err as Error).message}`);
      }
    }

    return { profile, needed: !hasCompleted || missing.length > 0, missing };
  });

  // prefs:save — 260706: accepts a PARTIAL patch (only the answers the user
  // was just asked). The merge over stored answers happens inside
  // configStore.updateConfig, so the base is the freshly-locked config —
  // never a renderer snapshot (TOCTOU: a retake must only update the fields
  // it carries, and must not clobber a concurrent writer's other fields).
  // completed_at is stamped on every save so the resolvePrefs device-vs-cloud
  // recency comparison adopts the latest answers. Cloud upsert stays
  // best-effort (a later prefs:save retries — no queue needed).
  ipcMain.handle(IpcChannel.prefs.save, async (_event, patchArg: unknown): Promise<void> => {
    const { UserPreferencesPatchSchema } = await import('../shared/characterSchema');
    const patch = UserPreferencesPatchSchema.parse(patchArg);
    const { mergePrefsPatch } = await import('./uniqueGeneration');
    const { updateConfig } = await import('./configStore');
    const now = new Date().toISOString();
    const next = await updateConfig((cur) => ({
      ...cur,
      user_profile: mergePrefsPatch(cur.user_profile, patch, now),
    }));
    const stamped = next.user_profile;

    try {
      const { getClient } = await import('./auth/supabaseClient');
      const session = (await getClient().auth.getSession()).data.session;
      if (session?.user?.id && session.access_token) {
        const { getAuthedClient } = await import('./auth/supabaseClient');
        const { error } = await getAuthedClient(session.access_token)
          .from('user_preferences')
          .upsert({ user_id: session.user.id, preferences: stamped });
        if (error) console.warn(`[sei] prefs:save cloud upsert failed: ${error.message}`);
      }
    } catch (err) {
      console.warn(`[sei] prefs:save cloud upsert threw: ${(err as Error).message}`);
    }
  });

  // App-level one-shot queries
  ipcMain.handle(IpcChannel.app.warnings, async () => {
    const { sessionBackendKind } = await import('./auth/sessionStore');
    const onLinux = process.platform === 'linux';
    return {
      keychainFallbackPlaintext: onLinux && safeStorageBackendKind() === 'basic_text',
      sessionFallbackPlaintext: onLinux && sessionBackendKind() === 'basic_text',
    };
  });

  // === Auth (Phase 10) ===
  // Lazy-import authHandlers inside each handler body so a future cyclic
  // import (authHandlers → ... → ipc → authHandlers) cannot deadlock at
  // module-init time. Plans 04/05/06/08/09 will fill the handler bodies.
  //
  // Plan 10-06: wire the supervisor handle into authHandlers so signOut can
  // call supervisor.stop() BEFORE auth.signOut() (D-09 + T-10-06-09). Must be
  // SYNCHRONOUS — a fire-and-forget dynamic import leaves a window during
  // which auth IPC handlers are registered but supervisorRef is still null,
  // and a fast post-boot signOut would skip the bot-stop step that D-09 +
  // T-10-06-09 promise (BL-01). authHandlers is now imported statically at
  // the top of this file; the per-handler dynamic imports below remain so a
  // future cyclic import can't deadlock at module-init time, but the auth
  // module is already in the import graph by the time we reach this line.
  setAuthSupervisor(deps.supervisor);
  ipcMain.handle(IpcChannel.auth.signinPassword, async (_e, argsRaw: unknown) => {
    const args = SignInPasswordSchema.parse(argsRaw);
    const { signInWithPassword } = await import('./auth/authHandlers');
    return await signInWithPassword(args);
  });
  ipcMain.handle(IpcChannel.auth.signupPassword, async (_e, argsRaw: unknown) => {
    const args = SignUpPasswordSchema.parse(argsRaw);
    const { signUpWithPassword } = await import('./auth/authHandlers');
    return await signUpWithPassword(args);
  });
  ipcMain.handle(IpcChannel.auth.signinGoogle, async () => {
    const { signInWithGoogle } = await import('./auth/authHandlers');
    return await signInWithGoogle();
  });
  ipcMain.handle(IpcChannel.auth.cancelGoogle, async () => {
    const { cancelGoogle } = await import('./auth/authHandlers');
    return await cancelGoogle();
  });
  // 261023 "Continue with ChatGPT" account login. Tokens, the ticket and the
  // code never come back over IPC; see shared/ipc.ts ChatgptLoginResult.
  ipcMain.handle(IpcChannel.auth.signinChatgpt, async () => {
    const { chatgptAccountLogin } = await import('./auth/chatgptAccountLogin');
    return await chatgptAccountLogin().login();
  });
  ipcMain.handle(IpcChannel.auth.chatgptVerifyCode, async (_e, codeRaw: unknown) => {
    const code = z.string().trim().min(4).max(16).regex(/^[0-9\s]+$/).parse(codeRaw);
    const { chatgptAccountLogin } = await import('./auth/chatgptAccountLogin');
    return await chatgptAccountLogin().verifyCode(code);
  });
  ipcMain.handle(IpcChannel.auth.chatgptResendCode, async () => {
    const { chatgptAccountLogin } = await import('./auth/chatgptAccountLogin');
    return await chatgptAccountLogin().resendCode();
  });
  ipcMain.handle(IpcChannel.auth.cancelChatgpt, async () => {
    const { chatgptAccountLogin } = await import('./auth/chatgptAccountLogin');
    chatgptAccountLogin().cancel();
  });
  ipcMain.handle(IpcChannel.auth.linkChatgpt, async () => {
    const { chatgptAccountLogin } = await import('./auth/chatgptAccountLogin');
    return await chatgptAccountLogin().link();
  });
  ipcMain.handle(IpcChannel.auth.unlinkChatgpt, async () => {
    const { chatgptAccountLogin } = await import('./auth/chatgptAccountLogin');
    return await chatgptAccountLogin().unlink();
  });
  ipcMain.handle(IpcChannel.auth.chatgptLoginStatus, async () => {
    const { chatgptAccountLogin } = await import('./auth/chatgptAccountLogin');
    return await chatgptAccountLogin().status();
  });
  ipcMain.handle(IpcChannel.auth.chatgptTakePlanOffer, async () => {
    const { chatgptAccountLogin } = await import('./auth/chatgptAccountLogin');
    return chatgptAccountLogin().takePlanOffer();
  });
  ipcMain.handle(IpcChannel.auth.snapshot, async () => {
    const { getAuthSnapshot } = await import('./auth/authState');
    return await getAuthSnapshot();
  });
  ipcMain.handle(IpcChannel.auth.signout, async () => {
    const { signOut } = await import('./auth/authHandlers');
    return await signOut();
  });
  ipcMain.handle(IpcChannel.auth.deleteAccount, async () => {
    const { deleteAccount } = await import('./auth/authHandlers');
    return await deleteAccount();
  });
  ipcMain.handle(IpcChannel.auth.exportData, async () => {
    const { exportData } = await import('./auth/authHandlers');
    return await exportData();
  });
  ipcMain.handle(IpcChannel.auth.resendVerification, async (_e, argsRaw: unknown) => {
    // Optional { email }: the onboarding verify panel passes the just-signed-up
    // address explicitly, because an unverified signup has no session for the
    // handler's signed-in fallback to read (260729).
    const email =
      argsRaw !== null &&
      typeof argsRaw === 'object' &&
      typeof (argsRaw as { email?: unknown }).email === 'string'
        ? (argsRaw as { email: string }).email
        : undefined;
    const { resendVerification } = await import('./auth/authHandlers');
    return await resendVerification(email);
  });
  ipcMain.handle(IpcChannel.auth.verifyEmailCode, async (_e, argsRaw: unknown) => {
    const args = VerifyEmailCodeSchema.parse(argsRaw);
    const { verifyEmailCode } = await import('./auth/authHandlers');
    return await verifyEmailCode(args);
  });
  // 261206 email + code login (emailCodeLogin.ts).
  ipcMain.handle(IpcChannel.auth.emailCodeRequest, async (_e, argsRaw: unknown) => {
    const args = EmailCodeRequestSchema.parse(argsRaw);
    const { requestEmailCode } = await import('./auth/emailCodeLogin');
    return await requestEmailCode(args);
  });
  ipcMain.handle(IpcChannel.auth.emailCodeVerify, async (_e, argsRaw: unknown) => {
    const args = EmailLoginVerifySchema.parse(argsRaw);
    const { verifyEmailLogin } = await import('./auth/emailCodeLogin');
    return await verifyEmailLogin(args);
  });
  ipcMain.handle(IpcChannel.auth.emailSignupComplete, async (_e, argsRaw: unknown) => {
    const args = EmailSignupCompleteSchema.parse(argsRaw);
    const { completeEmailSignup } = await import('./auth/emailCodeLogin');
    return await completeEmailSignup(args);
  });
  ipcMain.handle(IpcChannel.auth.emailSignupCancel, async () => {
    const { cancelEmailSignup } = await import('./auth/emailCodeLogin');
    cancelEmailSignup();
  });
  ipcMain.handle(IpcChannel.auth.sendPasswordReset, async (_e, argsRaw: unknown) => {
    const args = SendPasswordResetSchema.parse(argsRaw);
    const { sendPasswordReset } = await import('./auth/authHandlers');
    return await sendPasswordReset(args);
  });
  ipcMain.handle(IpcChannel.auth.updatePassword, async (_e, argsRaw: unknown) => {
    const args = UpdatePasswordSchema.parse(argsRaw);
    const { updatePassword } = await import('./auth/authHandlers');
    return await updatePassword(args);
  });
  // === Region gate (W7, 260816) ===
  // region:status {} -> { loc, blocked }: the renderer's pre-check so the
  // blocking popup on AuthPanel / SignInModal can appear before a failed
  // submit. Advisory only — the authoritative gate is the check inside
  // signInWithPassword / signUpWithPassword / signInWithGoogle. The reply is
  // parsed through RegionStatusZ so every field the renderer reads is
  // declared (the gridSmall lesson, applied outbound).
  ipcMain.handle(IpcChannel.region.status, async () => {
    const RegionStatusZ = z.object({
      loc: z.string().length(2).nullable(),
      blocked: z.boolean(),
    });
    const { getRegionStatus } = await import('./regionDetect');
    return RegionStatusZ.parse(await getRegionStatus());
  });

  // 260603 anti-abuse — store a renderer-solved Turnstile/hCaptcha token for the
  // next signup. Inert until bot-protection is enabled (see auth/captcha.ts).
  ipcMain.handle(IpcChannel.auth.setCaptchaToken, async (_e, tokenRaw: unknown) => {
    const token = typeof tokenRaw === 'string' ? tokenRaw : null;
    const { setCaptchaToken } = await import('./auth/captcha');
    setCaptchaToken(token);
  });

  // === ToS / Privacy gate (Phase 11 plan 12) ===
  // Lazy-import tosGate inside each handler body so a future cyclic import
  // can't deadlock at module-init time, mirroring the auth handler convention.
  ipcMain.handle(IpcChannel.tos.status, async () => {
    const [{ TOS_VERSION, PRIVACY_VERSION }, { getClient }] = await Promise.all([
      import('../shared/legalVersions'),
      import('./auth/supabaseClient'),
    ]);
    const { data: { session } } = await getClient().auth.getSession();
    if (!session?.user?.id) {
      return { accepted: false, tosVersion: TOS_VERSION, privacyVersion: PRIVACY_VERSION };
    }
    // 260610 — tri-state: a check that never reached the DB (offline/DNS/
    // timeout) returns accepted:null so the renderer shows the offline-retry
    // notice instead of re-prompting an already-accepted user with the
    // blocking legal modal.
    const { getTosAcceptance } = await import('./auth/tosGate');
    const status = await getTosAcceptance(session.user.id);
    return {
      accepted: status === 'unknown' ? null : status === 'accepted',
      tosVersion: TOS_VERSION,
      privacyVersion: PRIVACY_VERSION,
    };
  });

  ipcMain.handle(IpcChannel.tos.accept, async () => {
    const { getClient } = await import('./auth/supabaseClient');
    const { data: { session } } = await getClient().auth.getSession();
    if (!session?.user?.id) return { ok: false, message: 'Not signed in.' };
    try {
      const { recordAcceptance } = await import('./auth/tosGate');
      await recordAcceptance(session.user.id);
      // Verifier nit (11-VERIFICATION.md Anti-Patterns) — invalidate the
      // isCloudWriteAllowed 60s TTL cache so the next cloud-write attempt
      // re-queries instead of returning a stale `false` for up to a minute.
      // The coordination comment above this handler documented the
      // requirement; the merge between 11-12 / 11-14 dropped the call. The
      // system functioned without it (fail-closed direction) but users hit
      // a confusing "syncing pending" delay after acceptance.
      const { invalidateTosCache } = await import('./auth/authState');
      invalidateTosCache();
      // Privacy re-consent (260720): accepting the current Privacy version
      // (which discloses analytics + crash diagnostics) re-baselines analytics
      // consent — clear any prior opt-out in this profile's config. Only runs
      // here, on an explicit acceptance click; a normal launch never reaches
      // this handler. Best-effort: a config-write failure must not fail the
      // legal acceptance itself.
      try {
        const { reenableAnalyticsOnConsent } = await import('./analytics');
        await reenableAnalyticsOnConsent();
      } catch { /* non-fatal — the Settings toggle remains available */ }
      return { ok: true };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  });

  // === Migration prompt (Phase 11 plan 18, D-20) ===
  // One-shot local→cloud upload prompt for users with pre-sign-up local-mode
  // characters. listLocal computes the LOCAL ONLY set in main (chars present
  // on disk but absent from the user's cloud row set, defaults excluded);
  // upload sequentially mirrors them via cloudCharacterClient and returns a
  // per-uuid result so the modal can show partial failures; shown reads/sets
  // the <userData>/migration-modal-shown.json flag that suppresses auto-mount
  // on subsequent sign-ins.
  ipcMain.handle(IpcChannel.migration.listLocal, async (): Promise<{ characters: Array<{ id: string; name: string; slug: string | null; created: string }>; cloudListOk: boolean }> => {
    const { getClient } = await import('./auth/supabaseClient');
    const { data: { session } } = await getClient().auth.getSession();
    if (!session?.user?.id) return { characters: [], cloudListOk: true };
    const all = await listCharacters();
    let cloudIds: Set<string>;
    let cloudListOk = true;
    try {
      const { listMyCharacters } = await import('./cloud/cloudCharacterClient');
      const cloud = await listMyCharacters(session.user.id);
      cloudIds = new Set(cloud.map((c) => c.id));
    } catch (err) {
      console.warn(`[sei] migration.listLocal cloud list failed: ${(err as Error).message}`);
      // MR-02: surface the listing failure to the modal so the user sees a
      // "Couldn't verify which of these are already in cloud" banner instead
      // of silently uploading already-mirrored chars as "Done". Fallback to
      // every non-default local char so the migration path stays reachable
      // when the user wants to proceed anyway (.upsert is idempotent).
      cloudIds = new Set();
      cloudListOk = false;
    }
    // Characters added from the World tab are foreign-owned imports, NOT the
    // user's own local creations — they must never appear in the upload-to-cloud
    // prompt (the bug where adding a public char like "Beep" then re-launching
    // asked "Upload local characters? Beep"). Exclude both the explicit
    // added_world_ids set AND any character whose owner is someone else; the
    // migration offer is strictly for chars the user authored locally
    // (owner === self, or legacy null-owner pre-sign-up locals) that aren't
    // yet mirrored to their cloud library.
    const myId = session.user.id;
    let addedWorldIds = new Set<string>();
    try {
      const cfgForMigration = await loadConfig();
      addedWorldIds = new Set(cfgForMigration.added_world_ids ?? []);
    } catch {
      /* empty set — worst case we offer a world-added char, no data loss. */
    }
    const localOnly = all
      .filter(
        (c) =>
          !c.is_default &&
          !cloudIds.has(c.id) &&
          !addedWorldIds.has(c.id) &&
          (c.owner == null || c.owner === myId),
      )
      .map((c) => ({ id: c.id, name: c.name, slug: c.slug, created: c.created }));
    return { characters: localOnly, cloudListOk };
  });

  ipcMain.handle(IpcChannel.migration.upload, async (_event, uuidsArg: unknown): Promise<{ results: Array<{ id: string; ok: boolean; message?: string }> }> => {
    const uuids = z.array(IdSchema).parse(uuidsArg);

    // ToS / verified-email / signed-in gate (Plan 11-14). Fails closed: if
    // the user lands here without an accepted ToS row, refuse every uuid
    // with a uniform message. The modal also blocks ahead of ToS via
    // AcceptToSModal (Plan 11-13), so this is defense-in-depth.
    const { isCloudWriteAllowed } = await import('./auth/authState');
    if (!(await isCloudWriteAllowed())) {
      return { results: uuids.map((id) => ({ id, ok: false, message: 'Cloud writes not allowed yet (verify email and accept Terms first).' })) };
    }
    const { getClient } = await import('./auth/supabaseClient');
    const { data: { session } } = await getClient().auth.getSession();
    if (!session?.user?.id || !session.access_token) {
      return { results: uuids.map((id) => ({ id, ok: false, message: 'Not signed in.' })) };
    }
    const owner = session.user.id;
    // Skin/portrait bytes upload through the sign-character-asset-upload Edge
    // Function (asymmetric-JWT bridge — see cloudCharacterClient.uploadCharacterAsset);
    // the row upsert below still goes direct over PostgREST, which verifies ES256.
    const jwt = session.access_token;

    const { resolveSkinPng } = await import('./skinStore');
    const { upsertCharacter, uploadSkin, uploadPortrait } = await import('./cloud/cloudCharacterClient');
    const { readFile } = await import('node:fs/promises');

    const results: Array<{ id: string; ok: boolean; message?: string }> = [];
    for (const id of uuids) {
      try {
        const char = await getCharacter(id);
        if (!char) {
          results.push({ id, ok: false, message: 'Character not found.' });
          continue;
        }
        if (char.is_default) {
          // Defense-in-depth — the LOCAL ONLY chip + listLocal filter both
          // exclude defaults, but if a uuid somehow snuck through (manual
          // IPC call, race), upsertCharacter would throw CLOUD_SYNC_REFUSED_DEFAULT
          // anyway. Surface a clean message here.
          results.push({ id, ok: false, message: 'Defaults cannot be uploaded.' });
          continue;
        }
        // 1. character row first. If this fails the skin/portrait uploads
        // are pointless — bail before touching Storage.
        await upsertCharacter(char, owner);

        // 2. skin bytes — resolveSkinPng takes the full Character and honors
        // its skin.source descriptor. Missing local PNG → null → skip.
        try {
          const skinBytes = await resolveSkinPng(char);
          if (skinBytes) await uploadSkin(id, skinBytes, jwt);
        } catch (err) {
          console.warn(`[sei] migration: skin upload for ${id} failed: ${(err as Error).message}`);
          // Skin failure does NOT fail the whole upload — the row landed and
          // the chip will drop. The user can re-upload skin via the editor.
        }

        // 3. portrait bytes — file may not exist at all; ENOENT is fine.
        try {
          const portraitBytes = await readFile(paths.portraitPath(id));
          if (portraitBytes.length > 0) await uploadPortrait(id, portraitBytes, 'png', jwt);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            console.warn(`[sei] migration: portrait upload for ${id} failed: ${(err as Error).message}`);
          }
        }

        results.push({ id, ok: true });
      } catch (err) {
        const raw = (err as Error).message;
        // MR-03: translate sentinel error strings to user-facing copy so the
        // per-row modal message doesn't surface raw CLOUD_SYNC_* prefixes.
        // The most common pre-Phase-11 case is a legacy character whose
        // portrait still rides as an inline data URL — upsertCharacter
        // refuses these with CLOUD_SYNC_REFUSED_DATA_URL, and the user can
        // fix it by re-saving the portrait through the editor (which now
        // routes through the portrait file pipeline).
        let message = raw;
        if (raw.startsWith('CLOUD_SYNC_REFUSED_DATA_URL')) {
          message = "This character's portrait needs to be re-saved before it can sync. Open the character to update it.";
        } else if (raw.startsWith('CLOUD_SYNC_REFUSED_DEFAULT')) {
          message = 'Default characters cannot be uploaded.';
        }
        results.push({ id, ok: false, message });
      }
    }
    return { results };
  });

  ipcMain.handle(IpcChannel.migration.shown, async (_event, actionArg: unknown): Promise<{ shown: boolean }> => {
    const action = z.enum(['get', 'set']).parse(actionArg);
    // NR-02 — use async fs/promises to match the file's established pattern.
    // The sync variants here were a minor inconsistency; the I/O is small so
    // it never blocked perceptibly, but async keeps the handler body uniform
    // with surrounding code (which all uses atomicWrite / async mkdir).
    const { writeFile, mkdir, access } = await import('node:fs/promises');
    const nodePath = await import('node:path');
    const target = paths.migrationModalShownPath();
    if (action === 'set') {
      try {
        await mkdir(nodePath.dirname(target), { recursive: true });
        await writeFile(target, JSON.stringify({ shown: true, shownAt: new Date().toISOString() }, null, 2) + '\n');
      } catch (err) {
        console.warn(`[sei] migration.shown set failed: ${(err as Error).message}`);
      }
      return { shown: true };
    }
    try {
      await access(target);
      return { shown: true };
    } catch {
      return { shown: false };
    }
  });

  // wizard:prompt-shown — one-time "run skin setup" nudge flag, shown when a
  // user first tries to summon a character. Same get/set + file-existence
  // pattern as migration.shown above; profile-scoped via
  // paths.skinSetupPromptShownPath so each account is nudged at most once.
  ipcMain.handle(IpcChannel.wizard.promptShown, async (_event, actionArg: unknown): Promise<{ shown: boolean }> => {
    const action = z.enum(['get', 'set']).parse(actionArg);
    const { writeFile, mkdir, access } = await import('node:fs/promises');
    const nodePath = await import('node:path');
    const target = paths.skinSetupPromptShownPath();
    if (action === 'set') {
      try {
        await mkdir(nodePath.dirname(target), { recursive: true });
        await writeFile(target, JSON.stringify({ shown: true, shownAt: new Date().toISOString() }, null, 2) + '\n');
      } catch (err) {
        console.warn(`[sei] wizard.promptShown set failed: ${(err as Error).message}`);
      }
      return { shown: true };
    }
    try {
      await access(target);
      return { shown: true };
    } catch {
      return { shown: false };
    }
  });

  // 260603 per-profile partitioning — anonymous(local)→account on-device import.
  ipcMain.handle(IpcChannel.profile.peekLocal, async () => {
    const { peekLocalProfile, localImportPartyFit } = await import('./profile/localImport');
    const peek = await peekLocalProfile();
    // 261116: signed in, also say whether the roster fits the account's party.
    const { getActiveScope, SCOPE_LOCAL } = await import('./paths');
    const scope = getActiveScope();
    if (scope === SCOPE_LOCAL) return peek;
    try {
      return { ...peek, party: await localImportPartyFit(scope, peek.migratableCharacterIds) };
    } catch (err) {
      // Unknown: the import itself still checks before it writes anything.
      console.warn(`[sei] profile.peekLocal party fit failed: ${(err as Error).message}`);
      return peek;
    }
  });

  ipcMain.handle(IpcChannel.profile.importFromLocal, async (_event, idsArg: unknown) => {
    const { getActiveScope, SCOPE_LOCAL } = await import('./paths');
    const scope = getActiveScope();
    // Only meaningful while signed in (active scope = the account). Signed-out
    // (scope === 'local') has no account to import into — no-op.
    if (scope === SCOPE_LOCAL) {
      return { imported: [], failed: [], copiedOnboarding: false };
    }
    const characterIds = z.array(z.string()).optional().parse(idsArg);
    const { importLocalProfileInto } = await import('./profile/localImport');
    return importLocalProfileInto(scope, characterIds ? { characterIds } : undefined);
  });

  // 261023: "already offered the own-key import" for the signed-in account
  // (device-global, keyed by the active scope). Signed out reads as offered.
  ipcMain.handle(IpcChannel.profile.importOffered, async (_event, actionArg: unknown): Promise<{ offered: boolean }> => {
    const action = z.enum(['get', 'set']).parse(actionArg);
    const { getActiveScope } = await import('./paths');
    const { wasLocalImportOffered, markLocalImportOffered } = await import('./profile/localImportOffered');
    const scope = getActiveScope();
    if (action === 'set') {
      try {
        await markLocalImportOffered(scope);
      } catch (err) {
        console.warn(`[sei] profile.importOffered set failed: ${(err as Error).message}`);
      }
      return { offered: true };
    }
    return { offered: await wasLocalImportOffered(scope) };
  });

  // === Phase 12 — Browse + moderation + reports + capabilities ===
  //
  // Three-layer contract: channel strings in src/shared/ipc.ts (already
  // declared), handlers here, preload bindings in src/preload/index.ts.
  // Lazy-import discipline + Zod validation at boundary mirror the migration
  // and tos handlers above.

  // --- Phase 12 — Browse listing (signed-in OR signed-out — LIB-04) ---
  //
  // NOT gated on isCloudWriteAllowed — Browse is read-public. Calls the
  // search_public_characters RPC (12-01) which has security invoker so the
  // characters_select_own_or_shared RLS policy filters to shared=true rows
  // for anon callers. Main pre-joins each row with the public Storage URL
  // and computes inMyLibrary against the local characters/index.json so the
  // renderer never crosses two stores per row.
  //
  // 261110 (product call): `sort` ('popular' default in the renderer,
  // 'recent', 'alpha') is applied server-side by
  // search_public_characters_sorted, and each entry carries its library add
  // count (character_library_counts, aggregate only). Both degrade: no sorted
  // RPC = the old newest-first RPC with `sorted: false` (the renderer sorts
  // the loaded pages, as before); no counts RPC = `addCount: null` (hidden).
  // See cloud/browseQuery.ts.
  const BrowseListSchema = z.object({
    query: z.string().max(200),
    limit: z.number().int().min(1).max(50),
    offset: z.number().int().min(0),
    sort: z.enum(BROWSE_SORTS).optional(),
  });
  ipcMain.handle(IpcChannel.browse.list, async (_event, argsRaw: unknown): Promise<BrowsePage> => {
    const parsed = BrowseListSchema.parse(argsRaw);
    const { getClient } = await import('./auth/supabaseClient');
    const { getStoragePublicUrl, getStorageObjectPublicUrl } = await import('./cloud/cloudCharacterClient');
    const { withVersion, portraitThumbPath } = await import('../shared/portraitUrls');
    const { fetchBrowseRows, fetchAddCounts } = await import('./cloud/browseQuery');
    const listing = await fetchBrowseRows(getClient(), parsed);
    if (listing.error !== null) {
      return { entries: [], hasMore: false, sorted: false, failure: 'rpc_failed' };
    }
    const rows = listing.rows;

    // Precompute the in-library set so each BrowseEntry.inMyLibrary is O(1).
    // Strict definition (the World pill must match what HomeGrid actually
    // surfaces, otherwise a card promises "Already in My Library" for a
    // character that doesn't appear on Home):
    //
    //   signed_in:
    //     - self-owned (c.owner === sessionUserId), OR
    //     - explicit World add (id in UserConfig.added_world_ids).
    //   signed_out:
    //     - any legacy null-owner local copy (those are the only chars a
    //       signed-out user can "own").
    //
    // Earlier versions included "owner == null" as "in library" regardless of
    // sign-in state. That was the Eris false-positive: when downloadCharacter
    // returned a row with a stripped/missing owner column, cacheOnDemand
    // wrote a null-owner local copy, and the next browse:list flagged it as
    // in-library even though the user never added it.
    const local = await listCharacters();
    const { getClient: getClientForBrowse } = await import('./auth/supabaseClient');
    const sessionForBrowse = (await getClientForBrowse().auth.getSession()).data.session;
    const sessionUserId = sessionForBrowse?.user?.id ?? null;
    const cfgForBrowse = await loadConfig();
    const addedWorldIds = new Set(cfgForBrowse.added_world_ids ?? []);
    const localIds = new Set<string>();
    if (sessionUserId) {
      for (const c of local) {
        if (c.owner === sessionUserId) localIds.add(c.id);
      }
    } else {
      for (const c of local) {
        if (c.owner == null && !c.is_default) localIds.add(c.id);
      }
    }
    // Explicit World adds always count as in-library — even if the cached
    // file is briefly absent (mid-add) the World tab must not re-prompt.
    for (const id of addedWorldIds) localIds.add(id);

    // Item 7: resolve author display names (preferred_name) for every owner in
    // this page so the card reads "by <name>" instead of "by user-1a2b". One
    // batched profiles read; falls back to the anonymized handle for owners
    // with no profile row yet.
    const rowsArr = (rows ?? []) as Array<Record<string, unknown>>;
    const ownerIdsForNames = rowsArr
      .map((r) => (typeof r.owner === 'string' ? r.owner : ''))
      .filter((x) => !!x);
    const { getProfileNames } = await import('./cloud/cloudCharacterClient');
    const [nameByOwner, addCounts] = await Promise.all([
      getProfileNames(ownerIdsForNames),
      fetchAddCounts(getClient(), rowsArr.map((r) => String(r.id))),
    ]);

    const entries: BrowseEntry[] = rowsArr.map((row: Record<string, unknown>) => {
      const personaSource = typeof row.persona_source === 'string' ? row.persona_source : '';
      const personaSnippet = personaSource.length > 120
        ? personaSource.slice(0, 120).trimEnd() + '…'
        : personaSource;
      const ownerStr = typeof row.owner === 'string' ? row.owner : '';
      const id = String(row.id);
      // Use the same Storage layout as cloudCharacterClient.uploadPortrait /
      // uploadSkin (`<owner>/<id>.png`). getStoragePublicUrl is a sync,
      // network-free helper from supabase-js so we can call it inline.
      //
      // 261111: both portrait URLs carry `?v=<updated_at>` (portraits are
      // overwritten in place and new uploads cache for a year, see
      // shared/portraitUrls.ts), and the grid loads the small
      // `<owner>/<id>.thumb.webp` first, falling back to the full portrait
      // when a character has no thumbnail yet.
      const version = typeof row.updated_at === 'string' ? row.updated_at : null;
      const hasPortrait = !!(row.portrait_image && ownerStr);
      const portraitUrl = hasPortrait
        ? withVersion(getStoragePublicUrl('portraits', ownerStr, id), version)
        : null;
      const thumbUrl = hasPortrait
        ? withVersion(getStorageObjectPublicUrl('portraits', portraitThumbPath(ownerStr, id)), version)
        : null;
      const skinUrl = row.skin_png_sha256 && ownerStr
        ? getStoragePublicUrl('skins', ownerStr, id)
        : null;
      return {
        id,
        name: typeof row.name === 'string' ? row.name : '',
        personaSnippet,
        creatorLabel: (() => {
          const authorName = ownerStr ? nameByOwner.get(ownerStr) : undefined;
          if (authorName) return `by ${authorName}`;
          return ownerStr ? `by user-${ownerStr.slice(0, 4)}` : 'by anonymous';
        })(),
        // search_public_characters returns `select *`, so the 260703 public_id
        // column rides along; older rows without one show no tag.
        publicId: typeof row.public_id === 'string' ? row.public_id : null,
        portraitUrl,
        thumbUrl,
        skinUrl,
        updatedAt: typeof row.updated_at === 'string'
          ? row.updated_at
          : (typeof row.created_at === 'string' ? row.created_at : ''),
        inMyLibrary: localIds.has(id),
        addCount: addCounts ? (addCounts.get(id) ?? 0) : null,
      };
    });
    return { entries, hasMore: entries.length === parsed.limit, sorted: listing.sorted };
  });

  // --- Phase 12 — Publish-with-moderation: TOMBSTONE (260525-qy0 Task 4) ---
  //
  // Was the dead-code orchestrator handler bound to the now-removed
  // IpcChannel.browse.publishWithModeration channel. The renderer never
  // called it (grep on src/renderer returns zero hits); chars.save +
  // chars.setShared bypassed it entirely.
  //
  // Cluster C (260525-qy0) moved the moderation gate call site inline into
  // chars.save and chars.setShared — see the runModerationGate helper at the
  // top of registerIpcHandlers. The IPC channel + RendererApi method +
  // preload binding for the old publish-with-moderation surface have been
  // deleted.

  // app:open-external — T-11-12-01 / T-12-17-01 / T-13-21-01. The renderer
  // can't call shell.openExternal directly (contextIsolation); we don't want
  // to blindly forward an arbitrary URI either, because a compromised renderer
  // or an XSS hole in our own strings could pass `javascript:` / `file:///`
  // URIs that the OS would happily resolve. The handler URL-parses + gates the
  // PROTOCOL to https (plus mailto for contact links). Anything else throws —
  // the renderer treats throws as silent no-ops.
  //
  // 260725: the HOST allowlist (sei.gg / dmca.copyright.gov / polar.sh) was
  // removed — any https site is linkable now, so operator content can point
  // anywhere without a client release. See externalUrlValidator.ts for the
  // rationale and for what the surviving protocol gate still buys.
  ipcMain.handle(IpcChannel.app.openExternal, async (_event, urlArg: unknown): Promise<void> => {
    const url = z.string().url().parse(urlArg);
    // 260525-s09 H5: validation extracted into src/main/lib/externalUrlValidator
    // so cancelSubscription and any future shell.openExternal call site stays in
    // lockstep. The validator owns the protocol gate; see that module for
    // provenance + rationale.
    const { assertSafeExternalUrl } = await import('./lib/externalUrlValidator');
    assertSafeExternalUrl(url);
    const { shell } = await import('electron');
    await shell.openExternal(url);
  });

  // === In-app updater (quick/260604-uoy) ===
  //
  // Renderer → main invoke surface for the electron-updater flows. The actual
  // autoUpdater wiring + push-channel emissions live in ./updater (lazy import
  // keeps electron-updater out of the pre-handler startup graph and lets the
  // module guard itself on app.isPackaged). getVersion needs no updater module.

  ipcMain.handle(IpcChannel.app.updateCheck, async (): Promise<void> => {
    const { checkForUpdatesManual } = await import('./updater');
    await checkForUpdatesManual();
  });

  ipcMain.handle(
    IpcChannel.app.updateSetChannel,
    async (_e, advanced: unknown): Promise<void> => {
      const { setUpdateChannel } = await import('./updater');
      setUpdateChannel(advanced === true);
    },
  );

  ipcMain.handle(IpcChannel.app.updateDownload, async (): Promise<void> => {
    const { downloadAcceptedUpdate } = await import('./updater');
    await downloadAcceptedUpdate();
  });

  ipcMain.handle(IpcChannel.app.updateInstall, async (): Promise<void> => {
    const { installDownloadedUpdate } = await import('./updater');
    await installDownloadedUpdate();
  });

  ipcMain.handle(IpcChannel.app.whatsNewGet, async () => {
    const { getPendingWhatsNew } = await import('./updater');
    return getPendingWhatsNew();
  });

  ipcMain.handle(IpcChannel.app.version, async (): Promise<string> => {
    return app.getVersion();
  });

  // === Startup popup (261027) ===
  //
  // The feed refresh is driven by the updater's cadence (startup / focus /
  // resume / periodic backstop); the renderer only pulls the owed popup and
  // reports its frame's load. Lazy imports for the same reason as the updater
  // handlers above.

  ipcMain.handle(IpcChannel.app.startupPopupGet, async () => {
    const { getStartupPopup } = await import('./notices');
    return getStartupPopup();
  });

  ipcMain.handle(IpcChannel.app.startupPopupLoaded, async (_e, id: unknown): Promise<boolean> => {
    if (typeof id !== 'string' || id.length === 0) return false;
    const [{ getStartupPopup, markStartupPopupShown }, { popupFrameLoadedOk }] = await Promise.all([
      import('./notices'),
      import('./popupFrameGuards'),
    ]);
    const owed = await getStartupPopup();
    if (!owed || owed.id !== id) return false;
    if (!(await popupFrameLoadedOk())) return false;
    await markStartupPopupShown(id);
    return true;
  });

  // === Frameless window controls (custom titlebar on Windows/Linux) ===
  // macOS uses native traffic lights and never invokes these, but the handlers
  // are platform-agnostic. Each resolves the window from the calling
  // webContents so multi-window is correct without a captured reference.
  ipcMain.handle(IpcChannel.window.minimize, async (event): Promise<void> => {
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });
  ipcMain.handle(IpcChannel.window.maximizeToggle, async (event): Promise<void> => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.handle(IpcChannel.window.close, async (event): Promise<void> => {
    BrowserWindow.fromWebContents(event.sender)?.close();
  });
  ipcMain.handle(IpcChannel.window.isMaximized, async (event): Promise<boolean> => {
    return BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false;
  });
  // Game-surface fullscreen button (260721). Returns the state the window is
  // ENTERING (setFullScreen is async on macOS, so re-reading isFullScreen()
  // immediately after would report the stale value).
  ipcMain.handle(IpcChannel.window.fullscreenToggle, async (event): Promise<boolean> => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return false;
    const next = !win.isFullScreen();
    win.setFullScreen(next);
    return next;
  });
  ipcMain.handle(IpcChannel.window.isFullscreen, async (event): Promise<boolean> => {
    return BrowserWindow.fromWebContents(event.sender)?.isFullScreen() ?? false;
  });

  // === Onboarding chrome toggle (260728) ===
  // The Sui scene renders without any window chrome; on macOS that means the
  // native traffic lights have to actually hide. No-op elsewhere (Windows'
  // custom controls simply aren't mounted on that surface).
  ipcMain.handle(IpcChannel.window.setButtonsVisible, async (event, visible: unknown): Promise<void> => {
    if (process.platform !== 'darwin') return;
    const win = BrowserWindow.fromWebContents(event.sender);
    win?.setWindowButtonVisibility(visible === true);
  });

  // === App quit (260730) — onboarding's X ===
  // A plain window close on macOS leaves the app alive in the dock with no
  // window, which reads as a broken exit during first-run. app.quit() runs the
  // normal before-quit shutdown chain.
  ipcMain.handle(IpcChannel.app.quit, async (): Promise<void> => {
    app.quit();
  });

  // === Factory reset (260728) — Settings danger zone ===
  ipcMain.handle(IpcChannel.app.factoryReset, async (): Promise<void> => {
    const { runFactoryReset } = await import('./factoryReset');
    await runFactoryReset({
      stopEverything: async () => {
        // Bots first (a live bot rewrites its memory dir on shutdown), then
        // the game sessions. All idempotent; the before-quit chain re-runs
        // them harmlessly after the wipe.
        try { await deps.supervisor.shutdown(); } catch { /* best-effort */ }
        try { (await import('./chess/chessService')).shutdownChess(); } catch { /* best-effort */ }
        try { (await import('./draw/drawService')).shutdownDraw(); } catch { /* best-effort */ }
        try { await (await import('./backseat/backseatService')).clearAllBackseat('factory_reset'); } catch { /* best-effort */ }
        // A leftover tray-settings.json (retired tray mode) is the only record
        // that Sei registered a login item: remove the item before the wipe.
        try { (await import('./legacyTrayCleanup')).cleanupLegacyTraySettings(); } catch { /* best-effort */ }
        // 261107: and the "Open on login" item, before the wipe takes the file that records it.
        try { (await import('./seilink/openAtLogin')).unregisterOpenAtLoginForReset(); } catch { /* best-effort */ }
      },
    });
  });

  // === Phase 13 — Proxy + billing + credits (PROXY-11 + D-57) ===
  //
  // STUB SURFACE — every handler validates args with Zod and returns a
  // placeholder shape that matches the renderer-facing TypeScript types.
  // Wave 2/3 plans swap each lazy import (apiKeyStore today; proxyClient /
  // edgeFunctionClient / shell.openExternal in Wave 3) without changing the
  // channel name, argument shape, or return contract. Lazy imports keep the
  // pre-Phase-13 startup graph unchanged.
  //
  // T-13-02-01..T-13-02-03 mitigations: the Zod schemas are the trust
  // boundary — any deviation (bad mc_username, non-enum kind) 400s at .parse
  // before the lazy import even resolves.

  // proxy:configure — flip aiBackendKind via apiKeyStore.setAiBackendKind.
  // Already wired (vs. the trial/credits stubs) because this is what unlocks
  // the credits UI surface; Wave 3 only adds the signed-in guard.
  ipcMain.handle(IpcChannel.proxy.configure, async (_e, argsRaw: unknown) => {
    const parsed = ProxyConfigureArgsSchema.parse(argsRaw);
    const { setAiBackendKind } = await import('./apiKeyStore');
    // setAiBackendKind notifies onAiBackendKindChanged, which keeps analytics'
    // cached backend kind current (every writer does; see apiKeyStore).
    await setAiBackendKind(parsed.kind);
    trackAnalytics('backend_selected', { backend: parsed.kind });
    // WR-05 follow-up: apply the new routing to the RUNNING bot immediately so
    // the swap doesn't wait for a manual stop+re-summon. No-op when idle (the
    // next summon reads ai_backend_kind fresh). switchBackend surfaces its own
    // error status and never throws, but we guard anyway so a future change
    // can't turn the config write into a rejected IPC call.
    try {
      await deps.supervisor.switchBackend(parsed.kind);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[sei] proxy.configure: live switchBackend failed: ${(err as Error).message}`);
    }
    return { ok: true as const };
  });

  // credits:get — proxyClient.creditsGet reads the `my_plan` view (plan, weekly
  // usage_pct, over_limit, resets_at, the extra-credits bucket, billing dates)
  // alongside the local apiKeyStore backend kind.
  ipcMain.handle(IpcChannel.credits.get, async (): Promise<CreditsStatus> => {
    const { creditsGet } = await import('./cloud/proxyClient');
    return creditsGet();
  });

  // usage:summary — 261110 Playtime: the profile's own off-cloud usage ledger
  // (ChatGPT plan replies, own-key tokens and spend estimate).
  ipcMain.handle(IpcChannel.usage.summary, async () => {
    const { readUsageSummary } = await import('./usage/llmUsageLedger');
    return readUsageSummary();
  });
  // usage:spend-alert — the ledger checks the "Alert me at $N a month" setting
  // after each own-key request; the notice goes to every window.
  void import('./usage/llmUsageLedger')
    .then(({ onSpendAlert }) =>
      onSpendAlert((e) => {
        for (const w of BrowserWindow.getAllWindows()) {
          if (!w.isDestroyed()) w.webContents.send(IpcChannel.usage.spendAlert, e);
        }
        // 261120: kept until dismissed + OS notification when Sei is not in front.
        capNoticeSpendAlert(e);
      }),
    )
    .catch(() => undefined);
  // 261120: replay of a notice that fired before this window mounted, and its ack.
  ipcMain.handle(IpcChannel.usage.spendAlertPending, () => peekPendingSpendAlert());
  ipcMain.handle(IpcChannel.usage.spendAlertAck, () => {
    ackPendingSpendAlert();
  });
  ipcMain.handle(IpcChannel.credits.hardStopPending, () => peekPendingHardStop());
  ipcMain.handle(IpcChannel.credits.hardStopAck, () => {
    ackPendingHardStop();
  });

  // credits:catalog — 260725 server-driven pricing catalog. Reads the proxy's
  // world-readable plan_config/topup_config tables (cached in
  // cloud/pricingCatalog); null lets the renderer keep its bundled fallback.
  ipcMain.handle(IpcChannel.credits.catalog, async () => {
    const { pricingCatalogGet } = await import('./cloud/pricingCatalog');
    return pricingCatalogGet();
  });

  // credits:openCheckout — asks the proxy to mint a Polar checkout session
  // (user_id stamped into metadata server-side), then opens the validated URL
  // in the user's SYSTEM BROWSER via shell.openExternal.
  //
  // 260603: reverted the 260602-uv9 in-app popup BrowserWindow back to the
  // system browser (user request). The system browser is the safer host for a
  // third-party payment page — it has the user's saved payment methods, its own
  // phishing/cert UI, and zero Node/IPC surface by construction. The URL is
  // protocol-validated in proxyClient AND re-asserted here before the handoff.
  // Balance refresh still flows through the webhook → onCreditsStatusUpdate
  // push (no success-detection wiring needed).
  ipcMain.handle(IpcChannel.credits.openCheckout, async (_e, argsRaw: unknown) => {
    const parsed = CreditsCheckoutArgsSchema.parse(argsRaw);
    // 261122: `source` (which app surface) on both events, and checkout_opened
    // now fires only once the session exists and the browser was handed the
    // URL, with Polar's checkout_id so it joins the proxy's webhook funnel
    // events (checkout_session_*, purchase_completed). A failed mint used to
    // be invisible (the event fired first); it is checkout_open_failed now.
    // Attempts = checkout_opened + checkout_open_failed.
    const source = parsed.source ?? 'unknown';
    const failed = (code: string, status?: number): { ok: false; code: string } => {
      trackAnalytics('checkout_open_failed', {
        kind: String(parsed.kind),
        source,
        code,
        ...(status !== undefined ? { status } : {}),
      });
      return { ok: false as const, code };
    };
    const { openCheckout } = await import('./cloud/proxyClient');
    const locale = await loadConfig().then(
      (c) => uiLocaleTag(normalizeUiLanguage(c.ui_language)),
      () => undefined,
    );
    const res = await openCheckout(parsed.kind, { source: parsed.source, locale });
    if (!res.ok) return failed(res.code, res.status);

    // Defense in depth: the URL was already protocol-validated in proxyClient
    // before being returned, but we re-assert here before the OS handoff.
    const { assertSafeExternalUrl } = await import('./lib/externalUrlValidator');
    try {
      assertSafeExternalUrl(res.url);
    } catch {
      return failed('PROXY_NETWORK');
    }

    const { shell } = await import('electron');
    try {
      await shell.openExternal(res.url);
    } catch {
      return failed('OPEN_EXTERNAL_FAILED');
    }
    trackAnalytics('checkout_opened', {
      kind: String(parsed.kind),
      source,
      ...(res.checkoutId ? { checkout_id: res.checkoutId } : {}),
    });
    // Return the {ok}/{ok:false,code} contract the renderer expects (the
    // renderer's useCreditsStore.openCheckout is Promise<void> and ignores the
    // body, so dropping the URL here is fine — it stays in the main process).
    return { ok: true as const };
  });

  // credits:change-plan — 260724. Upgrade or downgrade an EXISTING subscription
  // (a Polar subscription update, not a fresh checkout). The proxy owns the
  // product mapping and the upgrade usage-reset (guarded by max_tier_rank).
  ipcMain.handle(IpcChannel.credits.changePlan, async (_e, argsRaw: unknown) => {
    const parsed = CreditsChangePlanArgsSchema.parse(argsRaw);
    const { changePlan } = await import('./cloud/proxyClient');
    const res = await changePlan(parsed.tier);
    // 261031: on success only (it used to fire on the request). Never fired
    // in October, so no dashboard depends on the old timing.
    if (res.ok) trackAnalytics('plan_changed', { tier: String(parsed.tier) });
    return res;
  });

  // subscription:status — Plan 13-13 wired path. Reads subscription_status
  // via supabase-js (RLS scopes to current user).
  ipcMain.handle(IpcChannel.subscription.status, async (): Promise<SubscriptionStatusInfo> => {
    const { subscriptionStatus } = await import('./cloud/proxyClient');
    return subscriptionStatus();
  });

  // subscription:cancel — Plan 13-13 wired path. Opens the LS customer portal
  // externally (open-question resolution #5; Sei does not implement a cancel
  // endpoint).
  ipcMain.handle(IpcChannel.subscription.cancel, async () => {
    const { cancelSubscription } = await import('./cloud/proxyClient');
    return cancelSubscription();
  });

  // subscription:record-consent — quick/260525-sbo Task 3 — record an
  // immutable affirmative auto-renewal consent before the renderer opens
  // the LS subscription checkout. Required by CA Bus & Prof Code §17602(b).
  // Zod-validates consent_version is a non-empty string ≤64 chars at the IPC
  // trust boundary (defense in depth alongside the Edge Function's own
  // shape gate).
  ipcMain.handle(IpcChannel.subscription.recordConsent, async (_e, argsRaw: unknown) => {
    const parsed = RecordConsentArgsSchema.parse(argsRaw);
    const { recordSubscriptionConsent } = await import('./cloud/proxyClient');
    return recordSubscriptionConsent({ consent_version: parsed.consent_version });
  });

  // feedback:submit — 260706. Proxy POST /feedback (20/day per user; optional
  // once-per-account reward claim). Zod-validated at the IPC trust boundary;
  // the proxy re-validates everything server-side.
  ipcMain.handle(IpcChannel.feedback.submit, async (_e, argsRaw: unknown) => {
    const parsed = FeedbackSubmitArgsSchema.parse(argsRaw);
    const { feedbackSubmit } = await import('./cloud/proxyClient');
    const { submitFeedbackTracked } = await import('./feedbackSubmit');
    // 260926: feedback_submitted only on success, feedback_failed otherwise
    // (it used to fire on every call, so lost sends counted as received).
    return submitFeedbackTracked(parsed, { submit: feedbackSubmit, track: trackAnalytics });
  });

  // feedback:report — 260706. Proxy POST /report (20/day per user).
  ipcMain.handle(IpcChannel.feedback.report, async (_e, argsRaw: unknown) => {
    const parsed = ReportSubmitArgsSchema.parse(argsRaw);
    const { reportSubmit } = await import('./cloud/proxyClient');
    const res = await reportSubmit(parsed);
    trackAnalytics('report_submitted');
    return res;
  });

  // Phase 11 — push sync-queue status updates to all renderer windows whenever
  // the queue mutates (enqueue / processNext / retry). notifyStatusChange in
  // syncQueue.ts fans out to subscribers; we wire one here that broadcasts
  // the slim push payload over IpcChannel.sync.statusUpdate.
  void (async () => {
    try {
      const { subscribeStatusChange, getStatus } = await import('./cloud/syncQueue');
      subscribeStatusChange(async () => {
        try {
          const { BrowserWindow } = await import('electron');
          const status = await getStatus();
          const payload = {
            pending: status.pending,
            pendingByUuid: status.pendingByUuid,
          };
          for (const w of BrowserWindow.getAllWindows()) {
            if (!w.isDestroyed()) w.webContents.send(IpcChannel.sync.statusUpdate, payload);
          }
        } catch (err) {
          console.warn(`[sei] sync status broadcast failed: ${(err as Error).message}`);
        }
      });
    } catch (err) {
      console.warn(`[sei] sync status subscriber wiring failed: ${(err as Error).message}`);
    }
  })();
}

/* -------------------------------------------------------------------------- */
/*  Phase 13 push emitters (credits:status:update, credits:hard-stop)         */
/* -------------------------------------------------------------------------- */

/**
 * Fan-out a CreditsStatus snapshot to every live renderer window. Wave 2
 * (proxy response interceptor in src/bot/llm/anthropicClient.js) calls this
 * after parsing the `X-Sei-Remaining-Pct` response header so the renderer
 * % bar updates without polling.
 *
 * Mirrors the sync.statusUpdate broadcaster above: uses
 * BrowserWindow.getAllWindows() so a future multi-window UI inherits the
 * fan-out for free, and silently skips destroyed windows so a race against
 * window close doesn't throw.
 */
export function emitCreditsStatusUpdate(status: CreditsStatus): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(IpcChannel.credits.statusUpdate, status);
  }
}

/** 261207 (T643a): the persona moderation popup, in every renderer window. */
export function emitPersonaBlocked(ev: PersonaBlockedEvent): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(IpcChannel.moderation.personaBlocked, ev);
  }
}

/**
 * 261207 (T643a): end every main-side session of a character whose persona
 * was just refused on cloud: the game bot, chess, Draw! and a backseat share.
 * A voice call is the renderer's to end (it owns the mic and the TTS queue),
 * which it does off the same push. Never throws.
 */
async function endPersonaFlaggedSessions(deps: Pick<IpcHandlerDeps, 'supervisor'>, id: string): Promise<void> {
  try {
    if (deps.supervisor.isActive(id)) await deps.supervisor.stop(id, 'persona_flagged');
  } catch { /* best-effort */ }
  try {
    const chess = await import('./chess/chessService');
    if (chess.isChessActive(id)) await chess.endChess(id);
  } catch { /* best-effort */ }
  try {
    const draw = await import('./draw/drawService');
    if (draw.isDrawActive(id)) await draw.endDraw(id);
  } catch { /* best-effort */ }
  try {
    const backseat = await import('./backseat/backseatService');
    if (backseat.getBackseatState(id)) await backseat.endBackseat(id, 'persona_flagged');
  } catch { /* best-effort */ }
}

/**
 * Fan-out a CreditsHardStopEvent. Wave 2 calls this from the anthropicClient
 * 402 branch (weekly allowance spent, no extra credits) and from the rate-bucket
 * 503 branch (D-51). The renderer surfaces the HardStopModal in response.
 */
export function emitCreditsHardStop(info: CreditsHardStopEvent, ctx?: CreditWallContext): void {
  // 261005: one `credit_wall_hit` per wall occurrence (deduped in creditWall).
  noteCreditWall(info, ctx ?? { surface: 'unknown' });
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(IpcChannel.credits.hardStop, info);
  }
  // 261120: keep it for a window that opens later, and tell the player with
  // an OS notification when the app window is not in front (capNotices.ts).
  capNoticeHardStop(info);
}

/**
 * 260725: fan-out the EFFECTIVE ai_backend_kind to every renderer window.
 * Called from the apiKeyStore change listener (wired in registerIpcHandlers)
 * for every persisted flip, and from profileScope at the end of every scope
 * switch (a scope switch changes the effective kind without a config write).
 * This is the live feed the renderer's mode display tracks — the display
 * starts as UNKNOWN and only ever shows a kind main has actually reported,
 * so it can no longer claim BYOK while main routes calls through the cloud
 * proxy (the recurring local-UI-cloud-billing incident).
 */
export function emitAiBackendKindChanged(kind: CreditsStatus['ai_backend_kind']): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(IpcChannel.proxy.kindChanged, { kind });
  }
}
