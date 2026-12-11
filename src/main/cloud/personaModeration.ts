/**
 * Character persona moderation, client gate (T643a, 261207). MAIN PROCESS ONLY.
 *
 * What it does (product call 261207, see shared/personaModeration.ts):
 *   - `checkPersona(fields, source)` asks the proxy (POST /moderation/v1/persona)
 *     whether a persona may use Sei cloud. Verdicts are remembered by the
 *     sha256 of the persona text in the device-global
 *     `<userData>/persona-moderation.json`, so an unchanged character is
 *     checked once (a flagged verdict for FLAGGED_TTL_MS, a clean one for
 *     CLEAN_TTL_MS), and any edit is checked fresh. A clean edit therefore
 *     restores cloud.
 *   - `personaCloudAllowed(characterId, surface)` is the gate every cloud
 *     entry point calls before a cloud turn. It only runs on the cloud-proxy
 *     backend (local mode is never moderated: nothing goes through Sei's
 *     keys), skips the bundled defaults, and on a flagged persona raises the
 *     blocked handler (renderer popup + end that character's sessions) and
 *     returns false.
 *   - `personaKnownFlagged(characterId)` is the offline variant for the TTS
 *     handlers: the stored verdict only, no proxy call, no popup.
 *   - `notePersonaFlaggedByProxy` records a 403 persona_flagged from the
 *     proxy's own gate (a check that failed open here, or a verdict that
 *     changed server-side) so the next attempt is refused locally.
 *   - World NSFW label (261207, shared/personaModeration.ts): `personaPublishStamp`
 *     is what a save / publish of a public character writes to its cloud row,
 *     `personaLabelState` is what the profile header shows, `sendPersonaAppeal`
 *     files the owner's "I believe there's a mistake" with the proxy.
 *
 * Fails OPEN: signed out, offline, a timeout, a proxy without the route, or
 * the proxy's own moderation being unavailable all allow the interaction, and
 * an error verdict is never stored (the next interaction asks again). The
 * proxy's LLM gate is the enforcement a modified client cannot skip; this is
 * the UX layer that explains it and stops the call before it is made.
 *
 * Never logs or sends the persona text anywhere but the proxy.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { readFile, mkdir } from 'node:fs/promises';
import {
  isPersonaReasonCode,
  normalizePersonaText,
  personaModerationText,
  personaReasonCodeFor,
  PERSONA_REASON_TEXT,
  NO_PERSONA_LABEL,
  formatPersonaProviderStamp,
  parsePersonaProviderStamp,
  personaHash16,
  type PersonaAppealResult,
  type PersonaLabelState,
  type PersonaBlockedEvent,
  type PersonaCheckResult,
  type PersonaFields,
  type PersonaReasonCode,
  type PersonaSurface,
} from '../../shared/personaModeration';

const PROXY_BASE = process.env.SEI_PROXY_URL ?? 'https://api.sei.gg';
/** One round trip to the proxy, which itself caps OpenAI at 6 s. */
export const CHECK_TIMEOUT_MS = 8_000;
/** A clean verdict is asked again after this long (rules can tighten). */
export const CLEAN_TTL_MS = 30 * 24 * 3600 * 1000;
/**
 * A flagged verdict is asked again after this long (261207): an accepted
 * appeal clears the persona on the proxy, and this is how long a device that
 * never opens the profile page keeps refusing it.
 */
export const FLAGGED_TTL_MS = 24 * 3600 * 1000;
/** Bump when the verdict rules change in a way old clean verdicts must not survive. */
export const VERDICT_RULES_VERSION = 1;
const MAX_ENTRIES = 2000;

export type CheckSource = 'save' | 'retro';

interface StoredVerdict {
  v: number;
  flagged: boolean;
  reason_code: PersonaReasonCode | null;
  reason: string | null;
  categories: string[];
  at: number;
}

export interface PersonaCharacter extends PersonaFields {
  id: string;
  is_default?: boolean;
  /** Cloud owner (null = a legacy local-only character of this device's user). */
  owner?: string | null;
}

/** The cloud row fields the NSFW label reads. */
export interface PersonaCloudRow {
  owner: string | null;
  moderation_status: string | null;
  moderation_text_provider: string | null;
}

export interface PersonaModerationDeps {
  fetchImpl: typeof fetch;
  getJwt: () => Promise<string | null>;
  backendKind: () => Promise<'cloud-proxy' | 'local'>;
  getCharacter: (id: string) => Promise<PersonaCharacter | null>;
  storePath: () => Promise<string>;
  writeFile: (p: string, data: string) => Promise<void>;
  track: (event: string, props: Record<string, unknown>) => void;
  now: () => number;
  /** The character's cloud row (RLS: own or shared), null when none / unreadable. */
  fetchCloudRow: (id: string) => Promise<PersonaCloudRow | null>;
  /** The signed-in user's id, null when signed out. */
  currentUserId: () => Promise<string | null>;
}

async function defaultGetJwt(): Promise<string | null> {
  try {
    const { getClient } = await import('../auth/supabaseClient');
    const { data } = await getClient().auth.getSession();
    return data.session?.access_token ?? null;
  } catch {
    return null;
  }
}

const defaultDeps: PersonaModerationDeps = {
  fetchImpl: (...a) => fetch(...a),
  getJwt: defaultGetJwt,
  backendKind: async () => (await import('../apiKeyStore')).getAiBackendKind(),
  getCharacter: async (id) => (await import('../characterStore')).getCharacter(id),
  // Device-global (keyed by the persona text, the same for every account).
  storePath: async () => path.join((await import('../paths')).paths.userData(), 'persona-moderation.json'),
  writeFile: async (p, data) => {
    const { atomicWrite } = await import('../../bot/brain/storage/atomicWrite.js');
    await mkdir(path.dirname(p), { recursive: true });
    await atomicWrite(p, data);
  },
  track: (event, props) => {
    void import('../analytics').then((m) => m.capture(event, props)).catch(() => {});
  },
  now: () => Date.now(),
  fetchCloudRow: async (id) => {
    const { getClient } = await import('../auth/supabaseClient');
    const { data, error } = await getClient()
      .from('characters')
      .select('owner, moderation_status, moderation_text_provider')
      .eq('id', id)
      .maybeSingle();
    if (error || !data) return null;
    const row = data as Record<string, unknown>;
    const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
    return { owner: str(row.owner), moderation_status: str(row.moderation_status), moderation_text_provider: str(row.moderation_text_provider) };
  },
  currentUserId: async () => {
    const auth = (await import('../auth/authState')).getCurrentAuthState();
    return auth.kind === 'signed_in' ? auth.user.id : null;
  },
};

let deps: PersonaModerationDeps = defaultDeps;
let blockedHandler: ((ev: PersonaBlockedEvent) => void) | null = null;

/** The renderer popup + session teardown for a refused interaction (ipc.ts). */
export function setPersonaBlockedHandler(fn: ((ev: PersonaBlockedEvent) => void) | null): void {
  blockedHandler = fn;
}

/** Tests: swap any dependency, and reset the in-memory state. */
export function __setPersonaModerationDepsForTest(over: Partial<PersonaModerationDeps> | null): void {
  deps = over ? { ...defaultDeps, ...over } : defaultDeps;
  verdicts = null;
  appeals = new Map();
  loading = null;
  inflight.clear();
}

// ── Verdict store (device-global, keyed by persona hash) ─────────────────────

let verdicts: Map<string, StoredVerdict> | null = null;
/** Appeals this device sent: `<characterId>:<hash16>` -> when. Loaded with the verdicts. */
let appeals = new Map<string, number>();
let loading: Promise<Map<string, StoredVerdict>> | null = null;
let writeChain: Promise<void> = Promise.resolve();

export function personaTextHash(text: string): string {
  return createHash('sha256').update(normalizePersonaText(text), 'utf8').digest('hex');
}

async function loadStore(): Promise<Map<string, StoredVerdict>> {
  if (verdicts) return verdicts;
  if (!loading) {
    loading = (async () => {
      const map = new Map<string, StoredVerdict>();
      try {
        const raw = JSON.parse(await readFile(await deps.storePath(), 'utf8')) as {
          verdicts?: Record<string, StoredVerdict>;
          appeals?: Record<string, number>;
        };
        for (const [h, v] of Object.entries(raw?.verdicts ?? {})) {
          if (v && typeof v === 'object' && typeof v.flagged === 'boolean' && typeof v.at === 'number') map.set(h, v);
        }
        for (const [k, at] of Object.entries(raw?.appeals ?? {})) {
          if (typeof at === 'number') appeals.set(k, at);
        }
      } catch {
        /* missing or unreadable: start empty */
      }
      verdicts = map;
      loading = null;
      return map;
    })();
  }
  return loading;
}

function persist(): void {
  const snapshot = verdicts;
  if (!snapshot) return;
  writeChain = writeChain
    .then(async () => {
      // Oldest first out when over the cap (Map keeps insertion order).
      while (snapshot.size > MAX_ENTRIES) {
        const first = snapshot.keys().next().value;
        if (first === undefined) break;
        snapshot.delete(first);
      }
      const out: Record<string, StoredVerdict> = {};
      for (const [h, v] of snapshot) out[h] = v;
      while (appeals.size > MAX_ENTRIES) {
        const first = appeals.keys().next().value;
        if (first === undefined) break;
        appeals.delete(first);
      }
      const sent: Record<string, number> = {};
      for (const [k, at] of appeals) sent[k] = at;
      await deps.writeFile(await deps.storePath(), JSON.stringify({ version: 1, verdicts: out, appeals: sent }) + '\n');
    })
    .catch((err) => console.warn(`[sei] persona moderation store write failed: ${(err as Error).message}`));
}

function usable(v: StoredVerdict | undefined, now: number): v is StoredVerdict {
  if (!v || v.v !== VERDICT_RULES_VERSION) return false;
  return now - v.at < (v.flagged ? FLAGGED_TTL_MS : CLEAN_TTL_MS);
}

async function remember(hash: string, r: PersonaCheckResult): Promise<void> {
  const map = await loadStore();
  map.delete(hash); // re-insert = newest
  map.set(hash, {
    v: VERDICT_RULES_VERSION,
    flagged: r.flagged,
    reason_code: r.reason_code,
    reason: r.reason,
    categories: r.categories,
    at: deps.now(),
  });
  persist();
}

/** The stored verdict for a persona text, or null when none is current. */
export async function storedVerdict(text: string): Promise<PersonaCheckResult | null> {
  const map = await loadStore();
  const v = map.get(personaTextHash(text));
  if (!usable(v, deps.now())) return null;
  return { flagged: v.flagged, reason_code: v.reason_code, reason: v.reason, categories: v.categories, error_class: null };
}

// ── Proxy call ───────────────────────────────────────────────────────────────

const inflight = new Map<string, Promise<PersonaCheckResult>>();

function openResult(error_class: string): PersonaCheckResult {
  return { flagged: false, reason_code: null, reason: null, categories: [], error_class };
}

function sanitize(body: unknown): PersonaCheckResult | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  if (typeof b.flagged !== 'boolean') return null;
  const reason_code = isPersonaReasonCode(b.reason_code) ? b.reason_code : null;
  const categories = Array.isArray(b.categories)
    ? b.categories.filter((c): c is string => typeof c === 'string').slice(0, 16)
    : [];
  return {
    flagged: b.flagged,
    reason_code,
    reason: reason_code ? PERSONA_REASON_TEXT[reason_code] : typeof b.reason === 'string' ? b.reason.slice(0, 120) : null,
    categories,
    error_class: typeof b.error_class === 'string' ? b.error_class.slice(0, 40) : null,
  };
}

async function askProxy(text: string, source: CheckSource): Promise<PersonaCheckResult & { cached?: boolean }> {
  const jwt = await deps.getJwt();
  if (!jwt) return openResult('no_session');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
  timer.unref?.();
  try {
    const resp = await deps.fetchImpl(`${PROXY_BASE}/moderation/v1/persona`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ text, source }),
      signal: controller.signal,
    });
    // 404 = a proxy without the route yet (deploy lag): fail open.
    if (!resp.ok) return openResult(`http_${resp.status}`);
    const body: unknown = await resp.json().catch(() => null);
    const parsed = sanitize(body);
    if (!parsed) return openResult('bad_reply');
    return { ...parsed, cached: (body as { cached?: unknown }).cached === true };
  } catch (err) {
    return openResult((err as Error).name === 'AbortError' ? 'timeout' : 'network');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Check a persona: the stored verdict when there is one, else the proxy.
 * Never throws. Emits `character_moderation_checked` for every answer that
 * was not already stored (shape only).
 */
export async function checkPersona(fields: PersonaFields, source: CheckSource): Promise<PersonaCheckResult> {
  const text = personaModerationText(fields);
  const hash = personaTextHash(text);
  const stored = await storedVerdict(text);
  if (stored) return stored;
  const pending = inflight.get(hash);
  if (pending) return pending;
  const run = (async (): Promise<PersonaCheckResult> => {
    const { cached, ...result } = await askProxy(text, source);
    // A flagged verdict is kept even from a degraded (lexical-only) check; a
    // clean one only when the full check ran.
    if (result.flagged || result.error_class === null) await remember(hash, result);
    try {
      deps.track('character_moderation_checked', {
        source,
        flagged: result.flagged,
        categories: result.categories,
        cached: cached === true,
        error_class: result.error_class,
      });
    } catch {
      /* analytics is never load-bearing */
    }
    return result;
  })();
  inflight.set(hash, run);
  try {
    return await run;
  } finally {
    inflight.delete(hash);
  }
}

function moderated(c: PersonaCharacter | null): c is PersonaCharacter {
  // Bundled defaults are Sei's own characters: never checked.
  return !!c && c.is_default !== true;
}

/**
 * Check a draft before it is saved (the editor's pre-save check). Only on
 * cloud: in local mode nothing is sent and the answer is "not flagged".
 */
export async function checkPersonaDraft(c: PersonaCharacter): Promise<PersonaCheckResult> {
  if (!moderated(c)) return openResult('default');
  if ((await deps.backendKind()) !== 'cloud-proxy') return openResult('not_cloud');
  return checkPersona(c, 'save');
}

/** After a save on cloud: check the stored persona in the background. */
export function checkSavedPersonaInBackground(c: PersonaCharacter): void {
  void (async () => {
    if (!moderated(c)) return;
    if ((await deps.backendKind()) !== 'cloud-proxy') return;
    await checkPersona(c, 'save');
  })().catch(() => {});
}

function raiseBlocked(c: PersonaCharacter, r: PersonaCheckResult, surface: PersonaSurface): void {
  try {
    blockedHandler?.({ characterId: c.id, name: c.name, reason_code: r.reason_code, reason: r.reason, surface });
  } catch (err) {
    console.warn(`[sei] persona blocked handler threw: ${(err as Error).message}`);
  }
}

/**
 * The gate. True = this character may use Sei cloud now (or the user is not
 * on cloud, or the check could not run). False = refused: the blocked
 * handler already told the renderer (unless `notify: false`, for turns the
 * player did not start, like an idle WorldLink line).
 */
export async function personaCloudAllowed(
  characterOrId: string | PersonaCharacter,
  surface: PersonaSurface,
  opts: { notify?: boolean } = {},
): Promise<boolean> {
  try {
    if ((await deps.backendKind()) !== 'cloud-proxy') return true;
    const c = typeof characterOrId === 'string' ? await deps.getCharacter(characterOrId) : characterOrId;
    if (!moderated(c)) return true;
    const r = await checkPersona(c, 'retro');
    if (!r.flagged) return true;
    if (opts.notify !== false) raiseBlocked(c, r, surface);
    return false;
  } catch (err) {
    console.warn(`[sei] persona gate failed open: ${(err as Error).message}`);
    return true;
  }
}

/**
 * Defense in depth for paths that only voice text from turns the gate already
 * passed (voice:tts, voice:tts-stream). True when the backend is Sei cloud and
 * the LOCAL verdict store already holds a flagged verdict for this
 * character's current persona. Never asks the proxy (no network on the TTS
 * path), never raises the popup (the turn's own gate did), and fails open.
 */
export async function personaKnownFlagged(characterId: string): Promise<boolean> {
  try {
    if ((await deps.backendKind()) !== 'cloud-proxy') return false;
    const c = await deps.getCharacter(characterId);
    if (!moderated(c)) return false;
    return (await storedVerdict(personaModerationText(c)))?.flagged === true;
  } catch {
    return false;
  }
}

/** Error thrown by session starts the gate refused (the popup already showed). */
export function personaFlaggedError(): Error {
  return new Error('CLOUD_PERSONA_FLAGGED: cloud is not available for this character');
}

/** True for the proxy's 403 persona refusal (Anthropic SDK error or a plain body). */
export function isPersonaFlaggedProxyError(err: unknown): boolean {
  const e = err as { status?: unknown; error?: { error?: unknown } } | null;
  return e?.status === 403 && e?.error?.error === 'persona_flagged';
}

/**
 * The proxy refused a cloud turn for this character's persona: store the
 * verdict for its current text (so the next attempt is refused before any
 * call) and raise the popup. Never throws.
 */
export async function notePersonaFlaggedByProxy(
  characterId: string,
  info: { reason_code?: unknown; reason?: unknown },
  surface: PersonaSurface,
): Promise<void> {
  try {
    const c = await deps.getCharacter(characterId);
    if (!moderated(c)) return;
    const reason_code = isPersonaReasonCode(info.reason_code) ? info.reason_code : personaReasonCodeFor(info.reason);
    const r: PersonaCheckResult = {
      flagged: true,
      reason_code,
      reason: reason_code ? PERSONA_REASON_TEXT[reason_code] : null,
      categories: ['proxy'],
      error_class: null,
    };
    await remember(personaTextHash(personaModerationText(c)), r);
    try {
      deps.track('character_moderation_checked', { source: 'proxy', flagged: true, categories: [], cached: false, error_class: null });
    } catch {
      /* analytics only */
    }
    raiseBlocked(c, r, surface);
  } catch (err) {
    console.warn(`[sei] persona proxy refusal not recorded: ${(err as Error).message}`);
  }
}

// ── World NSFW label (261207) ────────────────────────────────────────────────

/** The cloud row columns a save / publish writes for the label. */
export interface PersonaPublishStamp {
  moderation_status: 'soft_flagged' | 'clean';
  moderation_text_provider: string;
}

/**
 * What a save or publish of a public character writes to its cloud row: the
 * persona check's verdict as `soft_flagged` (the NSFW label) or `clean`, with
 * the `persona:v1:<hash16>:<verdict>` stamp. Null = write nothing (a bundled
 * default, or the check could not run: the row keeps its current value and
 * the proxy's World sweep checks it). Never refuses anything, never throws.
 * Asks the proxy whatever the backend (publishing needs a session anyway).
 */
export async function personaPublishStamp(c: PersonaCharacter): Promise<PersonaPublishStamp | null> {
  try {
    if (!moderated(c)) return null;
    const hash = personaTextHash(personaModerationText(c));
    const r = await checkPersona(c, 'save');
    if (r.flagged) {
      // A flag whose reason the client cannot name is still a flag ('explicit' is the broadest).
      return { moderation_status: 'soft_flagged', moderation_text_provider: formatPersonaProviderStamp(hash, r.reason_code ?? 'explicit') };
    }
    if (r.error_class !== null) return null;
    return { moderation_status: 'clean', moderation_text_provider: formatPersonaProviderStamp(hash, 'clean') };
  } catch (err) {
    console.warn(`[sei] persona publish stamp skipped: ${(err as Error).message}`);
    return null;
  }
}

async function forgetVerdict(hash: string): Promise<void> {
  const map = await loadStore();
  if (map.delete(hash)) persist();
}

/**
 * The profile header's NSFW label. Everyone sees the cloud row's verdict
 * (`soft_flagged`). The owner also sees the local verdict for the text on
 * this device at once (before the row is written), and the row wins over a
 * stale local flag: when the row says clean / cleared for this exact text
 * (an accepted appeal), the local flagged verdict is dropped so the cloud
 * popup stops at once. Fails quietly: any error = no label.
 */
export async function personaLabelState(characterId: string): Promise<PersonaLabelState> {
  try {
    const [row, uid, local] = await Promise.all([
      deps.fetchCloudRow(characterId).catch(() => null),
      deps.currentUserId().catch(() => null),
      deps.getCharacter(characterId).catch(() => null),
    ]);
    if (local?.is_default === true) return NO_PERSONA_LABEL;
    const stamp = parsePersonaProviderStamp(row?.moderation_text_provider);
    const rowFlagged = row?.moderation_status === 'soft_flagged';
    const stampReason = stamp && isPersonaReasonCode(stamp.verdict) ? stamp.verdict : null;
    const isOwner = uid !== null && (row ? row.owner === uid : !!local && (local.owner == null || local.owner === uid));
    if (!isOwner || !local) {
      return { flagged: rowFlagged, reason_code: rowFlagged ? stampReason : null, is_owner: isOwner, appeal: 'none' };
    }
    const text = personaModerationText(local);
    const hash = personaTextHash(text);
    const h16 = personaHash16(hash);
    const rowMatches = stamp?.hash16 === h16;
    let stored = await storedVerdict(text);
    if (stored?.flagged && rowMatches && !rowFlagged && (stamp?.verdict === 'clean' || stamp?.verdict === 'cleared')) {
      await forgetVerdict(hash);
      stored = null;
    }
    const flagged = (rowFlagged && rowMatches) || stored?.flagged === true;
    const reason_code = !flagged ? null : stored?.flagged ? stored.reason_code : stampReason;
    return { flagged, reason_code, is_owner: true, appeal: appeals.has(`${characterId}:${h16}`) ? 'sent' : 'none' };
  } catch (err) {
    console.warn(`[sei] persona label state failed: ${(err as Error).message}`);
    return NO_PERSONA_LABEL;
  }
}

/**
 * The owner's "I believe there's a mistake": POST /moderation/v1/persona/appeal
 * with only the character id (the proxy reads the text and its hash from the
 * row). Sent (or already sent) is remembered for this persona text, so the
 * button reads "Appeal sent". Never throws.
 */
export async function sendPersonaAppeal(characterId: string): Promise<PersonaAppealResult> {
  const fail = (code: Extract<PersonaAppealResult, { ok: false }>['code']): PersonaAppealResult => {
    try {
      deps.track('character_moderation_appeal_failed', { code });
    } catch {
      /* analytics only */
    }
    return { ok: false, code };
  };
  const jwt = await deps.getJwt().catch(() => null);
  if (!jwt) return fail('not_signed_in');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
  timer.unref?.();
  let resp: Response;
  try {
    resp = await deps.fetchImpl(`${PROXY_BASE}/moderation/v1/persona/appeal`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ character_id: characterId }),
      signal: controller.signal,
    });
  } catch {
    return fail('network');
  } finally {
    clearTimeout(timer);
  }
  const body = (await resp.json().catch(() => null)) as { ok?: unknown; state?: unknown; error?: unknown } | null;
  if (resp.status === 200 && body?.ok === true && (body.state === 'sent' || body.state === 'already' || body.state === 'not_flagged')) {
    const state = body.state;
    if (state !== 'not_flagged') {
      try {
        const c = await deps.getCharacter(characterId);
        if (c) {
          await loadStore();
          const key = `${characterId}:${personaHash16(personaTextHash(personaModerationText(c)))}`;
          appeals.delete(key); // re-insert = newest
          appeals.set(key, deps.now());
          persist();
        }
      } catch {
        /* the button just shows again after a restart */
      }
    }
    try {
      deps.track('character_moderation_appeal_sent', { state });
    } catch {
      /* analytics only */
    }
    return { ok: true, state };
  }
  // A proxy without the route answers a plain-text 404: unavailable, not not_found.
  if (resp.status === 403 && body?.error === 'forbidden') return fail('forbidden');
  if (resp.status === 404 && body?.error === 'not_found') return fail('not_found');
  if (resp.status === 429) return fail('rate_limited');
  return fail('unavailable');
}
