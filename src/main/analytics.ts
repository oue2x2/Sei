/**
 * PostHog product analytics — main-process owner (260707).
 *
 * Consent model: OPT-OUT (analytics ON by default), disclosed in
 * ../sei-website/privacy.html. `capture()` is a hard no-op when
 * `config.analytics_opt_out` is true OR no ingestion key is baked into the
 * build, so a build with no key (self-hosters / from-source) sends nothing.
 *
 * Privacy invariant: NEVER send PII. Only counts, enums, durations, versions,
 * and platform facts leave the machine — never chat/persona text, world names,
 * Minecraft usernames, or emails. `sanitize()` is a backstop that drops
 * free-form objects and truncates strings on every renderer-supplied payload.
 *
 * Identity (261031, T278, reworked after review): `distinctId` is the
 * Supabase user id when signed in, else the anonymous id: the profile's
 * EXISTING `config.analytics_install_id` when it has one (every install from
 * before 261031), else the hashed device id (analyticsContext.analyticsDeviceId
 * of `<userData>/device-id.json`). A new install id is minted only when the
 * device id cannot be read. Nothing is aliased at init. On sign-in
 * `identifyUser()` sends alias(userId <- anonymous id) then identify(userId),
 * the same flow as before 261031: the anonymous id is only ever the `alias`
 * argument and never identified, so PostHog merges its (unidentified) person
 * into the account's, new or existing. Never alias two ids that could both be
 * identified persons, and never pass an anonymous id as alias()'s distinctId:
 * PostHog then marks it identified and refuses every later merge of it, which
 * orphans day-0 events (installer_first_launch, onboarding) from the account.
 * `device_id` rides on every event as a property, so devices stay countable
 * whatever the distinct id. Only a signed-up user (who passed the ephemeral
 * COPPA 13+ gate) is ever identified by account id.
 *
 * Send gate (261031): nothing leaves an unpackaged (dev) or test build unless
 * SEI_ANALYTICS_DEV=1 is set at runtime; see analyticsContext.ts for how the
 * channel is decided. Every event carries channel, packaged, app_version,
 * rollout_bucket, $session_id, ai_provider / llm_provider / model_family and
 * plan.
 */
import { app } from 'electron';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import type { PostHog } from 'posthog-node';
import { loadConfig, updateConfig } from './configStore';
import { redact } from './diagnostics';
import { getAiBackendKind, onAiBackendKindChanged } from './apiKeyStore';
import {
  analyticsDeviceId,
  analyticsSendAllowed,
  bakedChannel,
  devAnalyticsFlag,
  deviceRolloutBucket,
  processSessionId,
  providerProps,
  resolveChannel,
  detectPurchase,
  type PlanProp,
  type PlanSnapshot,
  type PlanTierProp,
  type ProviderConfigSlice,
  type ReleaseChannel,
} from './analyticsContext';
import { setCrashRedactNames } from './crashLog';
import { normalizeUiLanguage } from '../shared/uiLanguage';
import { DEFAULT_MODELS } from '../shared/llmCatalog';
import {
  ATTRIBUTION_DETAIL_EVENT,
  ATTRIBUTION_DETAIL_PERSON_PROP,
  ATTRIBUTION_DETAIL_PROP,
  ATTRIBUTION_EVENT,
  ATTRIBUTION_PERSON_PROP,
  isAttributionDetail,
  isAttributionSource,
} from '../shared/attribution';

const logger = {
  info: (m: string) => console.log(`[sei] ${m}`),
  warn: (m: string) => console.warn(`[sei] ${m}`),
};

/**
 * Public, write-only PostHog project API key. `phc_` keys can only INGEST
 * events (never read data), so they are safe to embed in a distributed client
 * — this is how PostHog is designed to ship. Overridable at build time via a
 * POSTHOG_KEY define (electron.vite.config.ts). Empty / placeholder ⇒ analytics
 * disabled (no-op), keeping .env-less from-source builds silent.
 */
const POSTHOG_KEY = (process.env.POSTHOG_KEY ?? 'phc_srnfn2HQDxcGyadVKFz9qRzEv7Rr2XTtzMpNbgPc2F7R').trim();
const POSTHOG_HOST = (process.env.POSTHOG_HOST ?? 'https://us.i.posthog.com').trim();

/**
 * Tag on every event so the desktop app's events are distinguishable from the
 * marketing site's events in the shared PostHog project (495635). All app
 * dashboards/insights filter on `client == 'desktop-app'`.
 */
const CLIENT_TAG = 'desktop-app';

let client: PostHog | null = null;
let installId = '';
let optedOut = false;
let backendKind: 'local' | 'cloud-proxy' = 'local';
let signedInUserId: string | null = null;
let appVersion = '0.0.0';
/**
 * 261005: whether the active profile has finished onboarding (has a
 * preferred_name). Until it has, `backend` reads 'unset' rather than the
 * schema default 'local': before this, every pre-onboarding event (and every
 * install that never finished onboarding) was counted as a BYOK user.
 */
let profileOnboarded = true;

/** 261031 (T278): build + device facts, set by init. See analyticsContext.ts. */
let packagedBuild = false;
let channel: ReleaseChannel = 'dev';
/** Salted device id (32 hex), '' until init read it. */
let deviceId = '';
let rolloutBucket: number | null = null;
/** The provider slice of the active profile's config, for ai_provider / model_family. */
let providerCfg: ProviderConfigSlice | null = null;
/** Plan tier from the last credits snapshot of the signed-in account; null = not read yet this sign-in. */
let planTier: PlanTierProp | null = null;
/** The last signed-in credits snapshot, the baseline checkout_completed compares against. */
let lastPlanSnapshot: PlanSnapshot | null = null;
/** When this process last sent checkout_opened (ms epoch), for checkout_completed. */
let checkoutOpenedAt: number | null = null;
/** The `seq` of the newest credits read applied, so a slower, older read is dropped. */
let lastPlanSeq: number | null = null;

/**
 * Pre-init queue (261005). initAnalytics runs late in bootstrap (after the
 * IPC handlers and the auth restore, which can wait on a network refresh),
 * and the renderer is already showing onboarding by then, so its first
 * events used to hit a null client and vanish. They are held here, bounded,
 * and replayed with their original timestamps once init knows whether a key
 * is configured and the user has not opted out; otherwise they are dropped.
 */
let initDone = false;
/** The opt-out flag was actually read from config. If that read failed, the
 * user's choice is unknown, so the held events are dropped, never replayed. */
let consentRead = false;
const PRE_INIT_MAX = 200;
const preInitQueue: Array<{ event: string; props?: Record<string, unknown>; at: number }> = [];

/**
 * 261005: the product surface of the most recent activity, for `app_quit`.
 * Fed from event names in capture() plus noteSurface() for activity that has
 * no event of its own (a chat message, a call going live).
 */
let lastSurface: string | null = null;
const sessionStartedAt = Date.now();
/** app_quit already sent this process (captureAppQuit is once-only). */
let appQuitCaptured = false;

/** True once a usable ingestion key is configured (not the placeholder). */
function keyConfigured(): boolean {
  return POSTHOG_KEY.length > 0 && POSTHOG_KEY.startsWith('phc_') && !POSTHOG_KEY.includes('REPLACE_WITH');
}

/**
 * Initialize the client, read the anonymous id (install id or device id),
 * and cache the opt-out flag + backend kind. Call once from bootstrap() after config is
 * reachable. Never throws — analytics must never block startup.
 */
export async function initAnalytics(): Promise<void> {
  try {
    await initAnalyticsInner();
  } finally {
    initDone = true;
    replayPreInit();
  }
}

async function initAnalyticsInner(): Promise<void> {
  try {
    appVersion = app.getVersion();
  } catch {
    /* app not fully ready — version stays default */
  }
  try {
    packagedBuild = app.isPackaged === true;
  } catch {
    packagedBuild = false;
  }
  channel = resolveChannel({ packaged: packagedBuild, baked: bakedChannel(), version: appVersion });
  // The device-global id (auth/deviceId.ts), hashed: never the raw id, which
  // gates trial claims. A failure falls back to a per-profile install id.
  try {
    const { getDeviceId } = await import('./auth/deviceId');
    const raw = await getDeviceId();
    deviceId = analyticsDeviceId(raw);
    rolloutBucket = deviceRolloutBucket(raw);
  } catch {
    /* fall back to the install id */
  }
  // Read the existing anonymous install id + the opt-out flag under the file
  // lock. A profile without an install id gets none (the device id is its
  // anonymous id), unless the device id could not be read.
  try {
    const next = await updateConfig((cfg) => {
      if (!cfg.analytics_install_id && !deviceId) {
        return { ...cfg, analytics_install_id: randomUUID() };
      }
      return cfg;
    });
    installId = next.analytics_install_id ?? '';
    optedOut = next.analytics_opt_out === true;
    consentRead = true;
    setUiLanguage(next.ui_language);
    setProfileOnboarded(next.preferred_name);
    noteAnalyticsConfig(next);
  } catch (err) {
    logger.warn(`analytics: config init failed: ${(err as Error).message}`);
  }
  // Before the client exists, so a restored sign-in racing init is guarded.
  await loadMergedInto();
  // Subscribe BEFORE the initial read so a config write that lands between
  // the two can't be missed; apiKeyStore fires this for every ai_backend_kind
  // writer (explicit switch, sign-in cloud default, boot self-heal).
  onAiBackendKindChanged((kind) => {
    backendKind = kind;
  });
  try {
    backendKind = await getAiBackendKind();
  } catch {
    /* default 'local' */
  }
  if (!keyConfigured()) {
    logger.info('analytics: no ingestion key configured — analytics disabled');
    return;
  }
  // 261031: dev and test builds send nothing (they wrote ~90 fake persons
  // into production in October). Held pre-init events are dropped with the
  // client never created.
  if (!analyticsSendAllowed(channel, devAnalyticsFlag(process.env))) {
    logger.info(`analytics: ${channel} build, nothing is sent (set SEI_ANALYTICS_DEV=1 to send)`);
    return;
  }
  try {
    // 261204 (T623, launch speed): posthog-node loads here, after the main
    // window (initAnalytics runs late in bootstrap), instead of in the app's
    // static import graph in front of it. Dev and test builds never load it.
    const { PostHog } = await import('posthog-node');
    client = new PostHog(POSTHOG_KEY, {
      host: POSTHOG_HOST,
      flushAt: 20,
      flushInterval: 10_000,
    });
    logger.info(`analytics: initialized (opt_out=${optedOut}, backend=${backendKind}, channel=${channel})`);
  } catch (err) {
    logger.warn(`analytics: client init failed: ${(err as Error).message}`);
    client = null;
  }
  // No alias here (see the header): the anonymous id must stay mergeable
  // into an account at sign-in.
}

/**
 * `<userData>/analytics-identity.json`: {anonymous id: the account it was
 * aliased into}. Device-global, like the device id. Once an anonymous id is
 * merged into account A its person IS A's (identified), so aliasing it into a
 * second account B on the same device would either be refused or, for a new
 * B, add B's id to A's person and merge two accounts. identifyUser skips the
 * alias then and only identifies B.
 */
const IDENTITY_FILE = 'analytics-identity.json';
const IDENTITY_MAX = 20;
let identityFile: string | null = null;
let mergedInto: Record<string, string> = {};

async function loadMergedInto(): Promise<void> {
  try {
    const { paths } = await import('./paths');
    const { default: nodePath } = await import('node:path');
    identityFile = nodePath.join(paths.userData(), IDENTITY_FILE);
  } catch {
    identityFile = null;
    return;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(identityFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string') mergedInto[k] = v;
    }
  } catch {
    /* no file yet */
  }
}

/** Record anon -> userId (sync: identifyUser is sync and the next sign-in may follow at once). */
function recordMergedInto(anon: string, userId: string): void {
  mergedInto[anon] = userId;
  if (!identityFile) return;
  try {
    const keys = Object.keys(mergedInto);
    if (keys.length > IDENTITY_MAX) for (const k of keys.slice(0, keys.length - IDENTITY_MAX)) delete mergedInto[k];
    writeFileSync(identityFile, JSON.stringify(mergedInto), 'utf8');
  } catch {
    /* best effort: the in-memory record still guards this process */
  }
}

/**
 * Refresh the config-derived props (provider and model family for
 * ai_provider, and the player's own names for the crash-log scrub) from a
 * profile config. Called at init, after a renderer config save and after a
 * profile switch. Never throws.
 */
export function noteAnalyticsConfig(cfg: {
  provider?: string | null;
  provider_config?: Record<string, unknown> | null;
  mc_username?: string | null;
  preferred_name?: string | null;
} | null | undefined): void {
  if (!cfg) return;
  providerCfg = { provider: cfg.provider ?? null, provider_config: cfg.provider_config ?? null };
  try {
    setCrashRedactNames([cfg.mc_username, cfg.preferred_name]);
  } catch {
    /* scrub names are best effort */
  }
}

/**
 * One signed-in credits snapshot (proxyClient.creditsGet, 261031). Sets the
 * `plan` property and, when the tier went up or the top-up total grew since
 * the previous snapshot of the same account, sends `checkout_completed`
 * (analyticsContext.detectPurchase). `plan` reads 'none' while signed out and
 * 'unknown' until the first snapshot of a sign-in. A snapshot for an account
 * that is no longer the signed-in one (a read that raced a switch) is ignored,
 * and so is a read older than one already applied (`seq`, taken by creditsGet
 * before its network read: two overlapping reads can resolve out of order).
 * `status` is the subscription status the read saw; a tier rise out of
 * past_due/unpaid is a recovered payment, not a purchase (detectPurchase).
 * Never throws.
 */
export function notePlanSnapshot(
  userId: string,
  plan: PlanTierProp,
  extraTotal: number,
  opts: { status?: string | null; seq?: number; now?: number } = {},
): void {
  try {
    if (signedInUserId && userId !== signedInUserId) return;
    if (typeof opts.seq === 'number') {
      if (lastPlanSeq !== null && opts.seq <= lastPlanSeq) return;
      lastPlanSeq = opts.seq;
    }
    planTier = plan;
    const next: PlanSnapshot = {
      userId,
      plan,
      extraTotal: Number.isFinite(extraTotal) ? extraTotal : 0,
      status: typeof opts.status === 'string' ? opts.status : null,
    };
    const bought = detectPurchase(lastPlanSnapshot, next);
    lastPlanSnapshot = next;
    if (!bought) return;
    const now = opts.now ?? Date.now();
    capture('checkout_completed', {
      ...bought,
      checkout_opened_this_session: checkoutOpenedAt !== null,
      ...(checkoutOpenedAt !== null ? { ms_since_checkout_opened: Math.max(0, now - checkoutOpenedAt) } : {}),
    });
  } catch {
    /* analytics is never load-bearing */
  }
}

function planProp(): PlanProp {
  if (!signedInUserId) return 'none';
  if (lastPlanSnapshot && lastPlanSnapshot.userId !== signedInUserId) return 'unknown';
  return planTier ?? 'unknown';
}

/** The current build channel (for crash reporting and tests). */
export function analyticsChannel(): ReleaseChannel {
  return channel;
}

/**
 * Cached UserConfig.ui_language (one of UI_LANGUAGES), the APP UI language — not the
 * per-character conversation language. 260801: before this, the only trace of
 * a non-English user anywhere in the cloud was `characters.metadata.language`,
 * which is stamped at character CREATION, so anyone who only ever used the
 * bundled defaults was invisible. Cached rather than read per event because
 * commonProps() is synchronous and config is a locked file read; refreshed by
 * setUiLanguage() from the config:save IPC handler, which is the only path
 * either UI writes it through.
 */
let uiLanguage = 'en';

/** Refresh the cached ui_language. Called after a renderer config save. */
export function setUiLanguage(lang: string | undefined | null): void {
  uiLanguage = normalizeUiLanguage(lang);
}

/** Refresh the cached onboarded flag from a profile's preferred_name. */
export function setProfileOnboarded(preferredName: string | undefined | null): void {
  profileOnboarded = typeof preferredName === 'string' && preferredName.trim() !== '';
}

/** Re-read it from the active profile's config (after a scope switch). Never throws. */
export async function refreshProfileOnboarded(): Promise<void> {
  try {
    const cfg = await loadConfig();
    setProfileOnboarded(cfg.preferred_name);
    noteAnalyticsConfig(cfg);
  } catch {
    /* keep the cached value */
  }
}

/** The `backend` property: 'unset' until the profile is onboarded on the default kind. */
export function backendProp(kind: 'local' | 'cloud-proxy', onboarded: boolean): 'local' | 'cloud-proxy' | 'unset' {
  return !onboarded && kind === 'local' ? 'unset' : kind;
}

/** Properties attached to every event. All non-PII, all enum/scalar. */
function commonProps(): Record<string, unknown> {
  const backend = backendProp(backendKind, profileOnboarded);
  const provider = providerProps(backendKind, profileOnboarded, providerCfg, DEFAULT_MODELS);
  const plan = planProp();
  return {
    client: CLIENT_TAG,
    app_version: appVersion,
    os: process.platform,
    arch: process.arch,
    os_release: os.release(),
    backend,
    is_cloud: backendKind === 'cloud-proxy',
    ui_language: uiLanguage,
    // 261031 (T278): build + device + provider facts on every event.
    channel,
    packaged: packagedBuild,
    device_id: deviceId || null,
    rollout_bucket: rolloutBucket,
    $session_id: processSessionId(),
    ...provider,
    plan,
    // Keep the person profile's latest platform/version/backend/language up to
    // date, so "how many users run the app in Chinese" is one person query
    // rather than a scan over events.
    $set: {
      client: CLIENT_TAG,
      app_version: appVersion,
      os: process.platform,
      backend,
      ui_language: uiLanguage,
      channel,
      ai_provider: provider.ai_provider,
      // Only a known tier: signed-out events land on the anonymous id, which a
      // sign-in merged into the account's person, so 'none' would overwrite
      // the account's real plan.
      ...(plan === 'free' || plan === 'quest' || plan === 'party' ? { plan } : {}),
      ...(deviceId ? { device_id: deviceId } : {}),
    },
  };
}

const KEY_RE = /^[a-z0-9_]+$/;

/**
 * Backstop against content leakage in renderer-supplied payloads: keep only
 * snake_case keys with scalar (string/number/boolean/null) values, truncating
 * strings. Objects, arrays, and functions are dropped so no free-form text
 * (chat, persona, world names) can ever ride along.
 */
function sanitize(props?: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!props) return out;
  for (const [k, v] of Object.entries(props)) {
    if (!KEY_RE.test(k)) continue;
    if (v === null) {
      out[k] = null;
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
    } else if (typeof v === 'string') {
      out[k] = v.slice(0, 200);
    }
    // everything else (object/array/function/undefined) is intentionally dropped
  }
  return out;
}

/**
 * The anonymous distinct id: the profile's pre-261031 install id when it has
 * one, else the device id. Only ever the `alias` argument of alias().
 */
function anonymousId(): string {
  return installId || deviceId;
}

function distinctId(): string {
  return signedInUserId ?? anonymousId();
}

/**
 * Person properties derived from a (sanitized) event, 261001. Renderer props
 * can never carry `$set` themselves (sanitize drops objects and `$` keys), so
 * the few answers that should segment every later event are mapped here from
 * a closed enum. Today that is the onboarding attribution answer and its
 * follow-up detail (261012): `$set_once`, so the first answer on a person
 * wins, and a skip sets nothing.
 */
export function personPropsFor(event: string, props: Record<string, unknown>): Record<string, unknown> {
  if (event === ATTRIBUTION_EVENT && isAttributionSource(props.source)) {
    return { $set_once: { [ATTRIBUTION_PERSON_PROP]: props.source } };
  }
  if (event === ATTRIBUTION_DETAIL_EVENT && isAttributionDetail(props.source, props[ATTRIBUTION_DETAIL_PROP])) {
    return { $set_once: { [ATTRIBUTION_DETAIL_PERSON_PROP]: props[ATTRIBUTION_DETAIL_PROP] } };
  }
  return {};
}

/**
 * Capture an event. No-op when analytics is disabled or opted out. Safe to call
 * from anywhere in main; never throws.
 */
export function capture(event: string, props?: Record<string, unknown>): void {
  noteSurface(surfaceForEvent(event));
  if (event === 'checkout_opened') checkoutOpenedAt = Date.now();
  if (!initDone) {
    // Opt-out is not known yet: hold, never send. Dropped if init finds the
    // user opted out or no key (replayPreInit).
    if (preInitQueue.length < PRE_INIT_MAX) {
      preInitQueue.push({ event, props: props ? { ...props } : undefined, at: Date.now() });
    }
    return;
  }
  send(event, props);
}

function send(event: string, props: Record<string, unknown> | undefined, at?: number): void {
  if (!client || optedOut) return;
  const id = distinctId();
  if (!id) return;
  try {
    const clean = sanitize(props);
    client.capture({
      distinctId: id,
      event,
      properties: { ...commonProps(), ...clean, ...personPropsFor(event, clean) },
      ...(at !== undefined ? { timestamp: new Date(at) } : {}),
    });
  } catch (err) {
    logger.warn(`analytics: capture(${event}) failed: ${(err as Error).message}`);
  }
}

function replayPreInit(): void {
  const held = preInitQueue.splice(0);
  if (!consentRead) return;
  for (const e of held) send(e.event, e.props, e.at);
}

/** Test seam: the pre-init state back to a fresh process. */
export function _resetPreInitForTests(done = false): void {
  initDone = done;
  consentRead = false;
  preInitQueue.length = 0;
  lastSurface = null;
  appQuitCaptured = false;
  signedInUserId = null;
  planTier = null;
  lastPlanSnapshot = null;
  lastPlanSeq = null;
  checkoutOpenedAt = null;
}

/** Event name → product surface, for app_quit.last_surface. null = not a surface event. */
export function surfaceForEvent(event: string): string | null {
  // *_ended events often fire from timers (idle chat close), not from the user.
  if (event.endsWith('_ended')) return null;
  if (event.startsWith('chat_') || event.startsWith('first_moment_')) return 'chat';
  if (event.startsWith('voice_call_')) return 'voice';
  if (event.startsWith('chess_')) return 'chess';
  if (event.startsWith('draw_')) return 'draw';
  if (event.startsWith('backseat_')) return 'backseat';
  if (event === 'character_summoned' || event.startsWith('bot_session_') || event.startsWith('summon_')) return 'game';
  if (event.startsWith('onboarding_')) return 'onboarding';
  if (event === 'pricing_viewed' || event === 'checkout_opened' || event === 'credit_wall_action') return 'credits';
  // 261110 Playtime page (docs/agents/playtime.md).
  if (
    event.startsWith('playtime_') ||
    event === 'chatgpt_usage_link_clicked' ||
    event === 'voice_trial_state' ||
    event.startsWith('spend_alert_')
  ) {
    return 'credits';
  }
  return null;
}

type SurfaceListener = (surface: string) => void;
const surfaceListeners: SurfaceListener[] = [];

/** 261031: tell crash reporting when the surface in use changes (session marker). */
export function onSurfaceChange(listener: SurfaceListener): void {
  surfaceListeners.push(listener);
}

/** Record activity on a surface that has no event of its own. */
export function noteSurface(surface: string | null): void {
  if (!surface) return;
  const changed = surface !== lastSurface;
  lastSurface = surface;
  if (!changed) return;
  for (const l of surfaceListeners) {
    try {
      l(surface);
    } catch {
      /* a listener never breaks capture */
    }
  }
}

/** The surface of the most recent activity, null when none yet. */
export function currentSurface(): string | null {
  return lastSurface;
}

/**
 * `app_quit {session_ms, last_surface}` (261005). Captured first thing in
 * before-quit, ahead of the flush. `session_ms` counts from this process's
 * start, so an update relaunch is its own session.
 */
export function captureAppQuit(now: number = Date.now()): void {
  // Once per process: before-quit can fire again while the async teardown is
  // still running (a second Cmd+Q, quitAndInstall's own quit after the
  // window-all-closed one), and each run would send another app_quit.
  if (appQuitCaptured) return;
  appQuitCaptured = true;
  capture('app_quit', { session_ms: Math.max(0, now - sessionStartedAt), last_surface: lastSurface ?? 'none' });
}

/**
 * Diagnostic long-text allowlist (260720): the ONLY keys allowed past
 * sanitize()'s 200-char truncation, and only via captureDiagnostic(). Callers
 * should pre-redact these fields with diagnostics.redact (it knows the bot's
 * name); 261031: this layer runs redact() again as a backstop, so no free text
 * reaches PostHog unscrubbed, then caps the length (2KB since 261031, was 8KB).
 */
const DIAG_LONG_TEXT_KEYS: readonly string[] = ['stderr_tail', 'stdout_tail', 'error_message'];
const DIAG_LONG_TEXT_CAP = 2048;

/**
 * sanitize() plus the diagnostic long-text allowlist. Exported for tests.
 * `*_tail` keys keep the END of the string (the crash is at the bottom);
 * everything else keeps the head. All other keys get standard sanitize()
 * treatment (snake_case scalars only, 200-char strings, objects dropped).
 */
export function sanitizeDiagnostic(props?: Record<string, unknown>): Record<string, unknown> {
  const out = sanitize(props);
  if (!props) return out;
  for (const k of DIAG_LONG_TEXT_KEYS) {
    const v = props[k];
    if (typeof v === 'string') {
      const clean = redact(v);
      out[k] = k.endsWith('_tail') ? clean.slice(-DIAG_LONG_TEXT_CAP) : clean.slice(0, DIAG_LONG_TEXT_CAP);
    }
  }
  return out;
}

/**
 * Capture a diagnostic event carrying pre-redacted long text (failed-summon
 * stderr/stdout tails + error message, 260720). Identical opt-out and
 * missing-key gating to capture(); the only difference is the allowlisted,
 * redacted, per-field 2KB long text above. Never throws.
 */
export function captureDiagnostic(event: string, props?: Record<string, unknown>): void {
  if (!client || optedOut) return;
  const id = distinctId();
  if (!id) return;
  try {
    client.capture({
      distinctId: id,
      event,
      properties: { ...commonProps(), ...sanitizeDiagnostic(props) },
    });
  } catch (err) {
    logger.warn(`analytics: captureDiagnostic(${event}) failed: ${(err as Error).message}`);
  }
}

/**
 * Dedupe window for captureDiagnosticThrottled (260828): identical consecutive
 * diagnostics (same event + caller-supplied key) collapse to at most one
 * shipped event per window.
 */
export const DIAG_THROTTLE_WINDOW_MS = 5 * 60_000;
/** Bound on the throttle map so a long session can never grow it unbounded. */
const DIAG_THROTTLE_MAX_KEYS = 200;

const diagThrottle = new Map<string, { at: number; suppressed: number }>();

/**
 * captureDiagnostic with per-key throttling (260828). Motivated by a
 * production retry loop that shipped 56 identical `summon_failed` events
 * (same character + error_class) in 13 minutes. Within `windowMs` of the last
 * SHIPPED event for `key`, repeats are counted but not sent; the next shipped
 * event carries `repeat_count` = itself plus everything suppressed since the
 * previous ship, so the dashboard keeps the true occurrence count. A distinct
 * key (different character / class / phase) is never delayed by another key's
 * window. Same no-op gating as captureDiagnostic; never throws.
 */
export function captureDiagnosticThrottled(
  event: string,
  key: string,
  props?: Record<string, unknown>,
  windowMs: number = DIAG_THROTTLE_WINDOW_MS,
): void {
  const fullKey = `${event}|${key}`;
  const now = Date.now();
  const entry = diagThrottle.get(fullKey);
  if (entry && now - entry.at < windowMs) {
    entry.suppressed += 1;
    return;
  }
  // Prune: drop expired entries first; if still at the cap, drop the oldest.
  if (!diagThrottle.has(fullKey) && diagThrottle.size >= DIAG_THROTTLE_MAX_KEYS) {
    for (const [k, v] of diagThrottle) {
      if (now - v.at >= windowMs) diagThrottle.delete(k);
    }
    if (diagThrottle.size >= DIAG_THROTTLE_MAX_KEYS) {
      const oldest = diagThrottle.keys().next();
      if (!oldest.done) diagThrottle.delete(oldest.value);
    }
  }
  const repeatCount = (entry?.suppressed ?? 0) + 1;
  diagThrottle.set(fullKey, { at: now, suppressed: 0 });
  captureDiagnostic(event, { ...props, repeat_count: repeatCount });
}

/** Test seam: drop all throttle state. */
export function resetDiagThrottleForTest(): void {
  diagThrottle.clear();
}

// ── Surface errors (260828) ─────────────────────────────────────────────────

/**
 * The non-Minecraft AI surfaces. Until 260828 only the summon path emitted a
 * failure event — chat, voice calls, chess, Draw!, and backseat failures were
 * invisible in analytics.
 */
export type ErrorSurface = 'chat' | 'voice' | 'chess' | 'draw' | 'backseat';

/** error_class must be a short stable snake token — never a raw message. */
const ERROR_CLASS_RE = /^[a-z0-9_]{1,64}$/;

/**
 * Capture a `surface_error` event: which surface failed and a SHORT STABLE
 * error class token. Shape-never-content: a value that does not look like a
 * snake token (someone passed a raw error message) ships as 'invalid_class'
 * rather than the string. Same no-op gating as capture(); never throws.
 * Emit only on genuine failures — never on user-initiated ends or aborts.
 */
export function captureSurfaceError(
  surface: ErrorSurface,
  errorClass: string,
  characterId?: string,
): void {
  const cls = ERROR_CLASS_RE.test(errorClass) ? errorClass : 'invalid_class';
  capture('surface_error', {
    surface,
    error_class: cls,
    ...(characterId ? { character_id: characterId } : {}),
  });
}

/**
 * Classify an arbitrary caught error into a stable shape token for
 * surface_error's error_class. Message-sniffing only: the MESSAGE never
 * leaves the machine through this path. Lives in ./surfaceErrorClass (pure,
 * no electron) since 260926, which added the local/BYOK provider classes
 * (connection_refused, model_not_found, context_length, ...).
 */
export { surfaceErrorClass } from './surfaceErrorClass';

/**
 * True while events are attributed to a signed-in account (260720): the
 * failed-summon diagnostic stamps this as `signed_in` so cloud-auth failure
 * modes (expired JWT and friends) separate from anonymous/BYOK ones.
 */
export function isSignedInAnalytics(): boolean {
  return signedInUserId !== null;
}

/**
 * Attach subsequent events to a signed-in cloud account: alias(userId <-
 * anonymous id), then identify(userId). The anonymous id's person was never
 * identified, so PostHog merges it into the account's person whether that
 * account is new or already has one. A repeat (every restored launch) is a
 * no-op server-side. An anonymous id this device already merged into
 * ANOTHER account (a second account signing in on one device) is not aliased
 * again: that would merge the two accounts' persons (see IDENTITY_FILE). The
 * device's later signed-out events stay with the first account.
 */
export function identifyUser(userId: string): void {
  // A snapshot read for this same account before identify (boot restore) keeps.
  if (lastPlanSnapshot?.userId !== userId) {
    planTier = null;
    lastPlanSnapshot = null;
  }
  signedInUserId = userId;
  if (!client || optedOut) return;
  try {
    const anon = anonymousId();
    const owner = anon ? mergedInto[anon] : undefined;
    if (anon && anon !== userId && (owner === undefined || owner === userId)) {
      client.alias({ distinctId: userId, alias: anon });
      if (owner === undefined) recordMergedInto(anon, userId);
    }
    client.identify({
      distinctId: userId,
      properties: {
        backend: backendKind,
        is_cloud: backendKind === 'cloud-proxy',
        app_version: appVersion,
        channel,
        ...(deviceId ? { device_id: deviceId } : {}),
      },
    });
  } catch (err) {
    logger.warn(`analytics: identify failed: ${(err as Error).message}`);
  }
}

/** Detach from the signed-in account (sign-out) — revert to the anonymous id. */
export function resetUser(): void {
  signedInUserId = null;
  planTier = null;
  lastPlanSnapshot = null;
}

/** Read the persisted opt-out flag (source of truth for the Settings toggle). */
export async function getAnalyticsOptOut(): Promise<boolean> {
  try {
    const cfg = await loadConfig();
    optedOut = cfg.analytics_opt_out === true;
  } catch {
    /* fall back to cached */
  }
  return optedOut;
}

/** Persist + apply the opt-out flag. When opting out, capture() stops at once. */
export async function setAnalyticsOptOut(optOut: boolean): Promise<void> {
  optedOut = optOut;
  try {
    await updateConfig((cfg) => ({ ...cfg, analytics_opt_out: optOut }));
  } catch (err) {
    logger.warn(`analytics: persist opt-out failed: ${(err as Error).message}`);
  }
}

/**
 * Privacy re-consent (260720): the user just ACCEPTED the current Terms +
 * Privacy versions (AcceptToSModal → tos:accept). The current privacy.html
 * discloses product analytics + crash diagnostics, so an explicit acceptance
 * re-baselines consent: clear any prior opt-out in the same profile-scoped
 * config.json that capture() reads. The Settings "Usage analytics" toggle
 * remains the ongoing opt-out after this point. Must be called ONLY from an
 * actual acceptance event (the tos:accept IPC handler after recordAcceptance
 * succeeds), never at launch. Never throws.
 */
export async function reenableAnalyticsOnConsent(): Promise<void> {
  await setAnalyticsOptOut(false);
}

/** True while a live client exists (used to keep before-quit teardown alive to flush). */
export function isAnalyticsActive(): boolean {
  return client !== null;
}

/**
 * Upper bound on the quit-time flush (260929). posthog-node's own default is
 * 30s, and before-quit awaits this BEFORE the supervisor drains the bots, so
 * with PostHog unreachable (blocked network, dead proxy) quitting hung for
 * 30s with the companion still standing in the world. A healthy batch POST
 * takes well under a second.
 */
export const ANALYTICS_SHUTDOWN_TIMEOUT_MS = 2500;

/** Flush + close the client. Call from the before-quit teardown chain. */
export async function shutdownAnalytics(timeoutMs: number = ANALYTICS_SHUTDOWN_TIMEOUT_MS): Promise<void> {
  if (!client) return;
  try {
    await client.shutdown(timeoutMs);
  } catch (err) {
    // posthog-node rejects its timeout with a bare string, not an Error.
    logger.warn(`analytics: shutdown flush failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  client = null;
}
