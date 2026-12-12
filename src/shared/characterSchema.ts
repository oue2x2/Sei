import { z } from 'zod';
import { mcUsernameFromName } from '../bot/names.js';
import { UI_LANGUAGES } from './uiLanguage';

/**
 * 260516-0yw: persona is now an object with `source` (user's short blurb,
 * required) and `expanded` (LLM-generated long prompt produced at
 * character-save time by src/main/personaExpansion.ts). The legacy
 * `description` and `persona_prompt` fields are DROPPED outright — no
 * .optional(), no .default(''), no migration shim per CLAUDE.md
 * ("no backwards-compat hacks"). Existing characters JSON whose shape
 * does not include `persona.source` will fail Zod parsing explicitly so
 * the user knows to re-save in the GUI.
 *
 * `expanded` defaults to '' so a newly-created character can round-trip
 * through saveCharacter BEFORE the expansion call lands (the IPC path
 * runs expansion in `expandAndSaveCharacter`, but the migration path
 * writes raw `saveCharacter` with empty `expanded` so first-launch
 * doesn't burn an API call on a freshly-cloned dev tree).
 */
export const PersonaSchema = z.object({
  source: z.string().min(1),
  expanded: z.string().default(''),
});

export type Persona = z.infer<typeof PersonaSchema>;

/**
 * Per-persona skin descriptor.
 *
 * Captures where the active skin came from so the renderer can show the right
 * empty/loaded states in the SkinEditor AND so the local skin HTTP server
 * can resolve `/skins/<username>.png` deterministically:
 *
 *   - 'bundled'  → ships under `resources/skins/<id>.png` (the 3 default personas)
 *   - 'upload'   → user-supplied PNG saved at `<userData>/skins/<id>.png`
 *   - 'username' → fetched from Mojang's textures endpoint via username search,
 *                  then cached at `<userData>/skins/<id>.png` (no persistent
 *                  dependency on Mojang once cached)
 *   - 'none'     → user-created persona with no skin yet (server falls through
 *                  to default Steve/Alex from CustomSkinLoader)
 *
 * Source: CONTEXT.md §decisions "Skin source: bundled PNG + username search" +
 *         UI spec for skin editor copy ("empty state", "Default skin badge").
 */
export const SkinSourceSchema = z.enum(['bundled', 'upload', 'username', 'none']);
export type SkinSource = z.infer<typeof SkinSourceSchema>;

export const SkinSchema = z.object({
  source: SkinSourceSchema.default('none'),
  /** Username Sei looked up on Mojang. Present only when source === 'username'. */
  mojang_username: z.string().nullable().default(null),
  /** Sha256 of the PNG bytes currently on disk (for cache-bust + verification). Null when source === 'none'. */
  png_sha256: z.string().nullable().default(null),
  /** ISO timestamp of when the user last applied this skin in the editor. */
  applied_at: z.string().nullable().default(null),
});
export type Skin = z.infer<typeof SkinSchema>;

/**
 * Character JSON shape stored at `<userData>/characters/<id>.json`.
 * Source: CONTEXT D-09, D-11, D-14 + PATTERNS §characterSchema.ts.
 *
 * 260516-0yw: `description` + `persona_prompt` replaced by `persona`
 * object — see PersonaSchema docblock above.
 *
 * `skin` (SkinSchema) + `username` (per-persona MC in-game name): `username`
 * is null by default so existing bot connect logic
 * (`effectiveMcUsername` below: the name with accents folded) keeps working until
 * the user sets one in the SkinEditor. Regex `^[A-Za-z0-9_]+$` + 16-char cap
 * match Minecraft's username constraints.
 */
/**
 * 260703 procgen: how a companion entered the user's library.
 *   - 'unique' — system-generated ("Meet your unique companion"): soulcaster-1
 *                sheet + generated portrait/skin. Cloud-stored from birth,
 *                NOT editable (remove / reset-memory only).
 *   - 'custom' — user-created from scratch (the classic AddCharacter wizard).
 *                Fully editable. All pre-existing characters default here.
 *   - 'world'  — a public character invited from the World tab (foreign-owned
 *                or a bundled default). Not editable.
 */
export const CharacterKindSchema = z.enum(['unique', 'custom', 'world']);
export type CharacterKind = z.infer<typeof CharacterKindSchema>;

/** 260703 procgen: the Home grid is a fixed set of companion slots. */
export const MAX_COMPANION_SLOTS = 4;

/**
 * 260705: daily character-creation cap (rolling 24h, ALL backends — BYOK
 * included). Deliberately equals MAX_COMPANION_SLOTS: with only 4 Home slots,
 * more than 4 creations/day is create-delete churn, and each creation burns
 * real upstream spend (persona expansion, portrait, skin panel). Enforced
 * locally in main (characterStore.checkCreateQuota / recordCreation — the
 * renderer's CreationLimitModal keys off it); the proxy's persona_daily /
 * image_daily / skin_daily buckets stay the server-side abuse backstops.
 * The proxy's skinDailyGate (SKIN_DAILY_LIMIT) mirrors this value — update
 * both together.
 */
export const MAX_CREATIONS_PER_DAY = 4;

/**
 * Portrait regeneration cap (260909). A character the user owns can have its
 * card image regenerated at most this many times over its LIFETIME (the count
 * lives in `metadata.portrait_regen_count` and rides the cloud row, so it
 * follows the character across devices). Every generated version is kept on
 * disk as a sidecar so the user can switch back at any time.
 */
export const MAX_PORTRAIT_REGENS = 3;

/**
 * `code` on the Error `addPortraitVersion` (portraitStore) throws when a
 * 'regen' write would exceed MAX_PORTRAIT_REGENS, and the user copy for it.
 * Defined once here (shared, no main-process imports) so the fast guard in
 * `regeneratePortrait` and the store's authoritative refusal say the same
 * thing.
 */
export const PORTRAIT_REGEN_LIMIT = 'PORTRAIT_REGEN_LIMIT';
export const PORTRAIT_REGEN_LIMIT_COPY = 'No regenerations left for this character.';

/**
 * User copy for a card image that could not be made (261130). The proxy
 * answers a generated image that failed its content check with a FAILED task
 * carrying error_code 'content_blocked'; the client retries that once and,
 * if the second image is blocked too, shows PORTRAIT_BLOCKED_COPY. Any other
 * failure shows PORTRAIT_GEN_FAILED_COPY (the raw vendor text stays in logs).
 * Both are i18n keys, translated in the renderer.
 */
export const PORTRAIT_BLOCKED_COPY = "That image didn't pass our content check. Try again.";
export const PORTRAIT_GEN_FAILED_COPY = "Couldn't make a new image. Try again.";

/**
 * Soft cap on the number of portrait versions kept per character. Regens are
 * bounded by MAX_PORTRAIT_REGENS (+1 for the original snapshot); manual
 * uploads are not, so the oldest inactive upload is evicted past this many.
 */
export const MAX_PORTRAIT_VERSIONS = 8;

/** Where a stored portrait version came from. */
export type PortraitVersionSource = 'original' | 'regen' | 'upload';

/** One entry of `metadata.portrait_versions` (sidecar `<uuid>-v<n>.png`). */
export interface PortraitVersion {
  /** Sidecar filename inside the portraits dir, e.g. '<uuid>-v2.png'. */
  file: string;
  /** ISO timestamp the version was stored. */
  created_at: string;
  source: PortraitVersionSource;
}

/** Sidecar filename for portrait version `n` of character `id`. */
export function portraitVersionFile(characterId: string, n: number): string {
  return `${characterId}-v${n}.png`;
}

/** Parse the version index out of a sidecar filename, or null. */
export function portraitVersionIndex(characterId: string, file: string): number | null {
  const m = new RegExp(`^${characterId}-v(\\d+)\\.png$`, 'i').exec(file);
  return m ? Number(m[1]) : null;
}

/** Recorded portrait versions (defensively parsed from metadata). */
export function portraitVersionsOf(c: Pick<Character, 'metadata'>): PortraitVersion[] {
  const raw = (c.metadata as Record<string, unknown> | undefined)?.portrait_versions;
  if (!Array.isArray(raw)) return [];
  const out: PortraitVersion[] = [];
  for (const v of raw) {
    if (typeof v !== 'object' || v === null) continue;
    const r = v as Record<string, unknown>;
    if (typeof r.file !== 'string' || typeof r.created_at !== 'string') continue;
    const source: PortraitVersionSource =
      r.source === 'original' || r.source === 'regen' || r.source === 'upload' ? r.source : 'upload';
    out.push({ file: r.file, created_at: r.created_at, source });
  }
  return out;
}

/** Filename of the version currently copied onto the canonical portrait, or null. */
export function portraitActiveOf(c: Pick<Character, 'metadata'>): string | null {
  const raw = (c.metadata as Record<string, unknown> | undefined)?.portrait_active;
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

/** Lifetime regeneration count (0 when never regenerated). */
export function portraitRegenCountOf(c: Pick<Character, 'metadata'>): number {
  const raw = (c.metadata as Record<string, unknown> | undefined)?.portrait_regen_count;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

/**
 * Where the card image showing now came from (product call 261110: no
 * Regenerate for a picture the player put in themselves).
 *   - 'generated': drawn by Sei. An Awakened ('unique') companion's art is
 *     generated at creation, a built-in's art is Sei's, and a Regenerate
 *     result is stored as a 'regen' version.
 *   - 'uploaded': anything else. A user-made ('custom') companion only ever
 *     gets a card image from the image picker (creation, the editor, the
 *     card image popup), so its original and its 'upload' versions are the
 *     player's own pictures.
 *   - 'none': no card image.
 * `state` is the versions read (chars:portrait-versions) when the caller has
 * it; without it the recorded metadata decides, and an unversioned image
 * counts by kind.
 */
export type CardImageOrigin = 'generated' | 'uploaded' | 'none';

export function cardImageOrigin(
  c: Pick<Character, 'kind' | 'is_default' | 'metadata' | 'portrait_image'>,
  state?: { versions: PortraitVersion[]; active: string | null } | null,
): CardImageOrigin {
  const hasImage = state ? state.active !== null : !!c.portrait_image;
  if (!hasImage) return 'none';
  if (c.is_default || c.kind === 'unique') return 'generated';
  const versions = state ? state.versions : portraitVersionsOf(c);
  const active = state ? state.active : portraitActiveOf(c);
  const entry = active ? versions.find((v) => v.file === active) : undefined;
  return entry?.source === 'regen' ? 'generated' : 'uploaded';
}

/** Server-assigned public tag: 4 chars, A-Z / 0-9 (cloud `characters.public_id`). */
export const PUBLIC_ID_REGEX = /^[A-Z0-9]{4}$/;

export const CharacterSchema = z.object({
  // D-23: UUID v4 is canonical. Slug-based ids are LEGACY and rejected at the
  // boundary — Plan 11-05 (slug→UUID migration) rewrites existing local rows.
  // No backward-compat shim (CLAUDE.md: no backwards-compat hacks).
  id: z.string().uuid({ message: 'characterId must be a UUID v4' }),
  // 260703 procgen: origin discriminator (see CharacterKindSchema). Optional +
  // default 'custom' so every pre-existing character JSON round-trips unchanged.
  kind: CharacterKindSchema.optional().default('custom'),
  // 260703 procgen: server-assigned 4-char public tag ([A-Z0-9]{4}), mirrored
  // from the cloud row after the first upsert. Null for characters that have
  // never been stored on cloud. NEVER minted client-side.
  public_id: z.string().regex(PUBLIC_ID_REGEX).nullable().optional().default(null),
  name: z.string().min(1),
  persona: PersonaSchema,                             // 260516-0yw: replaces description + persona_prompt
  is_default: z.boolean().default(false),             // sui = true after migration (D-10)
  // D-16: every newly-created signed-in character defaults to shared=true.
  // Signed-out and legacy local-only chars use shared=false (no cloud row).
  shared: z.boolean().default(true),
  // D-23: human-readable label carried over from pre-UUID era; not unique.
  // Bundled defaults populate this with 'sui'/'lyra'/'clawd'.
  slug: z.string().nullable().default(null),
  // D-24: forward-compat escape hatch for fields added later without a SQL migration.
  metadata: z.record(z.unknown()).default({}),
  created: z.string(),                                // ISO timestamp, immutable (D-11)
  last_launched: z.string().nullable().default(null), // ISO or null (D-11)
  // Last in-app chat interaction (ISO or absent). Device-local like
  // last_launched (never mirrored to cloud); optional so existing character
  // literals need not set it. Combined with last_launched for the card's
  // "last active" date + ordering. Stamped only on a successful reply.
  last_chatted: z.string().nullable().optional(),
  playtime_ms: z.number().int().min(0).default(0),    // accumulated (D-11)
  // D-28: portrait_image is a path reference (e.g., '<uuid>.png') or null.
  // Plan 11-06 added a refinement REJECTING legacy data URLs at the IPC
  // boundary — Plan 11-05 migration decodes any on-disk data URLs into files
  // BEFORE this refinement applies, so existing characters round-trip safely
  // through Zod. New characters can never reintroduce a data URL because
  // PortraitImagePicker no longer produces one (D-28 + Pitfall 2).
  portrait_image: z
    .string()
    .refine((v) => !v.startsWith('data:'), {
      message: 'portrait_image must be a path reference, not a data URL (D-28 + Pitfall 2)',
    })
    .nullable()
    .default(null),
  // Bot skin + per-persona in-game username
  skin: SkinSchema.default({ source: 'none', mojang_username: null, png_sha256: null, applied_at: null }),
  username: z.string().min(1).max(16).regex(/^[A-Za-z0-9_]+$/).nullable().default(null),
  // ITEM 13 (quick/260523-t8d): owner UUID matches cloud `characters.owner` column.
  // null/undefined for local-only characters that never round-tripped through cloud.
  // Used by the renderer's view-only guard on CharacterPage to disable edits on
  // characters whose owner !== current authenticated user. Conservative default:
  // when null/undefined we never treat the character as foreign-owned (only a
  // positive UUID mismatch against authState.user.id triggers viewOnly).
  owner: z.string().uuid().nullable().optional(),
  /**
   * Watermark of the cloud row's `updated_at` (the value we last pulled into
   * this local cache). Lets the cache-on-demand refresh on the Characters page
   * detect when the upstream author — or a bundled default's system row — has
   * shipped a newer version, and re-pull the whole stored set (prompt / image /
   * description) without re-downloading on every open. Null/undefined for
   * local-only characters that never round-tripped through cloud, and for
   * caches written before this field existed (which the next open backfills).
   * NEVER uploaded — the cloud trigger owns the source `updated_at`.
   */
  cloud_updated_at: z.string().nullable().optional(),
  /**
   * Human-facing description (NOT prompted to the LLM). Separate from
   * persona.source — the persona is the model's voice/personality input,
   * the description is what other players read on a World card and on
   * CharacterPage. Required when a character is shared=true (the World tab
   * needs SOMETHING readable); allowed empty/null for private characters.
   * Round-trips through the cloud row's `metadata.description` JSONB key
   * (no dedicated column to avoid a SQL migration for v1.0). Optional in
   * the schema so existing character objects + tests don't have to be
   * updated en masse; readers should treat undefined as null.
   */
  description: z.string().nullable().optional(),
});

export type Character = z.infer<typeof CharacterSchema>;

/**
 * 260703 procgen: answers from the first-sign-in questionnaire, used as the
 * generation seed for 'unique' companions. Stored locally in
 * UserConfig.user_profile AND mirrored to the cloud `user_preferences` table
 * (own-only RLS) so a re-install / second device skips the questionnaire.
 * All fields nullable: null = not answered yet.
 */
/**
 * 260705: relationship dynamics — what the user is looking for in a companion.
 * Keys mirror soulcaster's DYNAMICS table (src/tables.js there); each biases
 * the personality roll and the sheet's `player_dynamic` for one cast.
 */
export const COMPANION_DYNAMICS = [
  'partner-in-crime',
  'caretaker',
  'protege',
  'chill-friend',
  'challenger',
] as const;
export const CompanionDynamicSchema = z.enum(COMPANION_DYNAMICS);
export type CompanionDynamic = z.infer<typeof CompanionDynamicSchema>;

export const UserPreferencesSchema = z.object({
  /** Preferred companion age band (companion's age, not the user's). */
  companion_age_range: z
    .enum(['young-adult', 'adult', 'mature', 'elder', 'timeless'])
    .nullable()
    .default(null),
  /** Preferred art style for generated portraits. */
  art_style: z.enum(['chibi', 'anime', 'celshaded', 'cartoon', '3d']).nullable().default(null),
  /**
   * 260705: RANKED relationship dynamics from the questionnaire ("rank what
   * you're looking for"). Array order IS the ranking: the user's first unique
   * cast uses [0], the second [1], and so on (see resolveDynamic in
   * src/main/uniqueGeneration.ts). Partial rankings are fine — casts past the
   * end of the list free-roll. `[]` = the user explicitly chose "Surprise me";
   * null = never asked (profiles completed before this question existed).
   */
  companion_dynamics: z.array(CompanionDynamicSchema).nullable().default(null),
  /** ISO timestamp when the questionnaire was completed; null = pending. */
  completed_at: z.string().nullable().default(null),
});
export type UserPreferences = z.infer<typeof UserPreferencesSchema>;

/**
 * 260706: partial questionnaire update — what prefs:save accepts. Only the
 * ANSWER fields are settable (completed_at is stamped main-side on every
 * save, so device-vs-cloud recency comparisons in resolvePrefs stay honest).
 * Omitted keys leave the stored answer untouched; the merge happens in main
 * against a fresh config read (TOCTOU-safe), never against a renderer
 * snapshot.
 */
export const UserPreferencesPatchSchema = UserPreferencesSchema.pick({
  companion_age_range: true,
  art_style: true,
  companion_dynamics: true,
}).partial();
export type UserPreferencesPatch = z.infer<typeof UserPreferencesPatchSchema>;

/**
 * The individually answerable questionnaire questions, in ASK ORDER (every
 * surface that asks them walks this list in order). `null` means
 * unanswered — note companion_dynamics uses `[]` for an explicit "Surprise
 * me", which counts as answered.
 */
export const PREF_QUESTIONS = ['companion_age_range', 'companion_dynamics', 'art_style'] as const;
export type PrefQuestion = (typeof PREF_QUESTIONS)[number];

/**
 * Which questions the given profile has NOT answered yet. Drives the
 * "ask only what's missing" ask: a questionnaire completed before a new
 * question shipped (or abandoned partway) re-asks just the gaps, when the
 * user taps "Meet my companion" and Sui needs an answer she does not have.
 * Nothing ELSE may use this to interrupt someone (260802).
 */
export function missingPrefQuestions(profile: UserPreferences | null | undefined): PrefQuestion[] {
  if (!profile) return [...PREF_QUESTIONS];
  return PREF_QUESTIONS.filter((q) => profile[q] == null);
}

/**
 * The in-game Minecraft username a summoned bot connects under: the per-persona
 * `username` when set, else the persona `name` with accented Latin letters
 * folded to plain ones ("Sofía" -> "Sofia", 261027) and then sanitized to MC's
 * constraints ([A-Za-z0-9_], ≤16 chars, non-empty → 'Sei'). The derivation is
 * src/bot/names.js `mcUsernameFromName`, the same function the bot's
 * botUsernameFor (adapter/minecraft/runtime.js) calls, so callers in main and
 * renderer compute the SAME name the bot will actually use — used by the
 * multi-summon duplicate-name guard (two bots can't share a username; the
 * server kicks the second with `multiplayer.disconnect.name_taken`).
 */
export function effectiveMcUsername(c: Pick<Character, 'username' | 'name'>): string {
  const u = (c.username ?? '').trim();
  if (u) return u;
  return mcUsernameFromName(c.name);
}

/**
 * Cloud-hosted avatar model descriptor (260819). Rides
 * `character.metadata.avatar` as `{ url, size_bytes }`, stamped by the cloud
 * side when the owner uploads a Live2D/rig zip (planned to work like the
 * Minecraft skin flow: the zip lives in cloud storage, downloading it locally
 * is optional). Metadata is `z.record(z.unknown())`, so this reader is the
 * single validation point; absence or a malformed shape both mean "no cloud
 * avatar" and the profile's Avatar tab falls back to local upload.
 */
export interface CloudAvatarRef {
  /** https URL of the avatar zip in cloud storage. */
  url: string;
  /** Zip size in bytes (shown on the Download button). */
  sizeBytes: number;
}

export function cloudAvatarOf(c: Pick<Character, 'metadata'>): CloudAvatarRef | null {
  const raw = (c.metadata as Record<string, unknown> | undefined)?.avatar;
  if (typeof raw !== 'object' || raw === null) return null;
  const ref = raw as Record<string, unknown>;
  if (typeof ref.url !== 'string' || !/^https:\/\//.test(ref.url)) return null;
  if (typeof ref.size_bytes !== 'number' || !Number.isFinite(ref.size_bytes) || ref.size_bytes <= 0) {
    return null;
  }
  return { url: ref.url, sizeBytes: ref.size_bytes };
}

/**
 * 261027 lazy skins: `metadata.skin_pending === true` marks a character whose
 * Minecraft skin is still the free painted placeholder from creation. The
 * Gemini skin (a billed call) is made the first time the owner opens the
 * Minecraft launch panel or launches, or when they press the skin button
 * (main/skinGeneration.ts). Any final skin (generated, uploaded, searched,
 * removed) clears it. Rides the cloud row with the rest of metadata.
 */
export const SKIN_PENDING_KEY = 'skin_pending';

export function skinPendingOf(c: Pick<Character, 'metadata'>): boolean {
  return (c.metadata as Record<string, unknown> | undefined)?.[SKIN_PENDING_KEY] === true;
}

/**
 * The SINGLE membership rule for "does this character occupy a Home companion
 * slot". Shared by the renderer's Home/IconRail filter (isHomeCharacter in
 * src/renderer/src/lib/homeLibrary.ts) AND the main-process slot counter
 * (libraryCharacterCount in src/main/uniqueGeneration.ts) so the visible grid
 * and the slot guard can never diverge (a divergence rejects chars:save on a
 * visibly non-full grid, or vice versa).
 *
 * Rule:
 *   - bundled defaults (is_default) → shown only when invited into a slot
 *     (addedDefaultIds);
 *   - signed in: own / legacy null-owner chars shown; foreign-owned chars
 *     (owner set, !== current user) shown only when added from World
 *     (addedWorldIds);
 *   - signed out: legacy null-owner chars shown, PLUS foreign-owned chars the
 *     user explicitly invited (addedWorldIds). 260728: the invite check was
 *     added for the fresh-onboarding Sui seed — a local-only (BYOK) profile now
 *     starts with Sui in added_world_ids, and an explicit invite recorded in
 *     the user's own config is a party membership regardless of auth. A merely
 *     CACHED copy of someone else's public character (owner stamped, never
 *     invited) still never reads as a party member — that was the 260706 bug
 *     this branch exists to prevent.
 */
export function countsAsHomeSlot(
  c: Pick<Character, 'id' | 'is_default' | 'owner'>,
  opts: { currentUserId: string | null; addedDefaultIds: Set<string>; addedWorldIds: Set<string> },
): boolean {
  if (c.is_default === true) {
    return opts.addedDefaultIds.has(c.id);
  }
  if (opts.currentUserId) {
    if (c.owner != null && c.owner !== opts.currentUserId) {
      return opts.addedWorldIds.has(c.id);
    }
    return true;
  }
  return c.owner == null || opts.addedWorldIds.has(c.id);
}

/**
 * Index manifest at `<userData>/characters/index.json`.
 * Maintains ordering across the character grid (D-09).
 */
export const CharacterIndexSchema = z.object({
  version: z.literal(1).default(1),
  order: z.array(z.string()).default([]),             // character ids in display order
});

export type CharacterIndex = z.infer<typeof CharacterIndexSchema>;

/**
 * User config stored at `<userData>/config.json`.
 * NEVER contains the API secret (D-13: secret lives in safeStorage at `<userData>/api-key.bin`).
 * Sources: CONTEXT D-12, D-26, D-27, D-33.
 */
export const UserConfigSchema = z.object({
  mc_username: z.string().default(''),                            // Minecraft account display name
  preferred_name: z.string().default(''),                          // what bot calls the user
  /**
   * In-app chat user profile picture — a portrait path ref ('_user.png'),
   * resolved via the sei-portrait:// protocol like character portraits. Used as
   * the player's avatar in the Discord-style chat. Must NOT be a data: URL
   * (same boundary as character portrait_image). Null/absent = no picture.
   */
  profile_picture: z
    .string()
    .refine((v) => !v.startsWith('data:'), { message: 'profile_picture must be a path reference, not a data URL' })
    .nullable()
    .optional()
    .default(null),
  // 260724: `daily_limited_until` was removed with the $5/day spend cap. The
  // weekly-allowance model has no client-persisted block: the summon gate asks
  // the server (CreditsStatus.over_limit) on every summon. Stray values in old
  // config.json files are dropped by the schema on the next write.
  /**
   * 260705: ISO timestamps of recent character creations, pruned to the
   * rolling 24h window on every write. Drives the MAX_CREATIONS_PER_DAY cap
   * (characterStore.checkCreateQuota / recordCreation). Local-first so the
   * cap covers BYOK users too (no server bucket exists for them). Optional
   * (not defaulted) so the many manual UserConfig literals don't all need to
   * spell it out; absent ≡ [].
   */
  creation_times: z.array(z.string()).optional(),
  // ui-A1: Phase 14 widened the LLM provider matrix to 13 backends — the
  // factory in src/bot/brain/llm/index.js (`SUPPORTED_PROVIDERS`) is the
  // canonical list. Anthropic remains the default for backward-compat with
  // existing config.json files. The OpenAI-compatible providers share a
  // single adapter w/ provider-specific baseURL; gemini + ollama have their
  // own adapters.
  //
  // 260816 (china-compat): the PICKER list shrank to 8 — anthropic, openai,
  // deepseek, qwen, gemini, grok, ollama, openrouter (SHOWN_PROVIDERS in
  // src/shared/llmCatalog.ts). The enum deliberately keeps every legacy
  // value: a config already set to a dropped provider (mistral, together,
  // groq, fireworks, cerebras, perplexity) must keep parsing and working —
  // the picker just stops OFFERING it unless it is the current selection.
  // 'qwen' is new (DashScope OpenAI-compatible mode).
  provider: z
    .enum([
      'anthropic',
      'openai',
      'gemini',
      'ollama',
      'grok',
      'openrouter',
      'deepseek',
      'qwen',
      'mistral',
      'together',
      'groq',
      'fireworks',
      'cerebras',
      'perplexity',
      // 261017 (issue #46): ChatGPT plan usage via "Continue with ChatGPT"
      // (OpenAI SIWC). Credential = the OAuth session in
      // src/main/chatgptPlan, not api_key.bin.
      'chatgpt',
    ])
    .default('anthropic'),
  /**
   * ui-A1: optional per-provider overrides (base_url / model). Defaults to
   * `{}` so existing config.json files round-trip through Zod unchanged.
   * The bot's createLlmProvider factory already reads these values out of
   * `config.llm.providers.<kind>.{api_key, base_url, model}`; this field is
   * the renderer-side persistence surface (Settings tile picker writes
   * here when a non-default base_url / model is configured).
   */
  provider_config: z.record(z.unknown()).optional().default({}),
  /**
   * D-33, widened 260724: named themes. 'midnight' (dark hero) / 'ice'
   * (pastel-sky light) / 'acorn' (beige/brown light) / 'mint' (green light).
   * Legacy persisted values 'dark'/'light' are mapped in the preprocess so
   * pre-260724 config.json files round-trip without a migration.
   */
  theme_mode: z
    .preprocess(
      (v) => (v === 'dark' ? 'midnight' : v === 'light' ? 'ice' : v),
      z.enum(['system', 'midnight', 'ice', 'acorn', 'mint']),
    )
    .default('system'),
  /**
   * 260724: custom app background image — a path ref ('_bg.png') stored in the
   * per-profile portraits dir and served via sei-portrait://, sitting UNDER the
   * theme's window color on the main content panel. Null/absent = no custom
   * background. Same no-data-URL boundary as profile_picture.
   */
  background_image: z
    .string()
    .refine((v) => !v.startsWith('data:'), { message: 'background_image must be a path reference, not a data URL' })
    .nullable()
    .optional()
    .default(null),
  /**
   * How visible the custom background image is through the theme's window
   * color (0 = invisible, 1 = fully visible). Only read when background_image
   * is set. Optional (not defaulted) so manual UserConfig literals don't all
   * need to spell it out; absent ≡ 0.5.
   */
  background_opacity: z.number().min(0).max(1).optional(),
  /**
   * Brightness applied to the custom background image (0.2 = heavily dimmed,
   * 1 = original). Only read when background_image is set. Absent ≡ 1.
   */
  background_brightness: z.number().min(0.2).max(1).optional(),
  /**
   * 260709: CONVERSATION language — what the companion speaks and understands
   * in chat, on voice calls, and in game. NOT an app/UI locale (UI strings
   * stay English). 260725: no longer user-picked (the onboarding step and
   * Settings row were removed) — AUTO-DETECTED from the player's voice:
   * ElevenLabs Scribe reports a language per call utterance and
   * src/main/voice/languageAutoSwitch.ts persists a confident repeated
   * detection here. Main is the only writer; saveConfigFromRenderer keeps
   * the on-disk value against renderer wholesale saves. Optional
   * and NOT defaulted (absent ≡ 'en' everywhere it is read, via
   * clampChatLanguage in src/shared/chatLanguage.ts) so the many manual
   * UserConfig literals don't all need to spell it out — same convention as
   * analytics_opt_out / creation_times. Keep the enum in sync with
   * CHAT_LANGUAGES (src/shared/chatLanguage.ts) and CHAT_LANGUAGE_NAMES
   * (src/bot/brain/promptLibrary.js — the bot can't import this module).
   */
  chat_language: z.enum(['en', 'zh', 'ja', 'ko', 'fr', 'es', 'ru', 'pt', 'it']).optional(),
  /**
   * 260730: APP UI language (the list is UI_LANGUAGES in uiLanguage.ts;
   * 261104 added ja, ru, pt-BR and es, which translate the interface only).
   * 'zh' switches every renderer surface to Chinese AND stamps characters created while it is active with
   * metadata.language 'zh', which makes their AI surfaces (persona
   * generation, chat, games, the Minecraft bot) run on Chinese prompts.
   * Distinct from chat_language above, which is the auto-detected
   * CONVERSATION language for voice calls. Optional and NOT defaulted
   * (absent ≡ 'en' everywhere it is read) so the many manual UserConfig
   * literals don't all need to spell it out — same convention as
   * chat_language.
   */
  ui_language: z.enum(UI_LANGUAGES).optional(),
  /** Plan 07: Linux basic_text safeStorage warning Banner dismissal (Pitfall A2). */
  linuxBasicTextWarnDismissed: z.boolean().default(false),
  /**
   * 260721 — pre-summon host disclaimers, "Don't show this again" persistence
   * (LanHostWarningModal). Two independent flags because the two warnings say
   * different things:
   *   - hide_vanilla_host_warning → the vanilla-host heads-up (world runs
   *     vanilla MC without Sei's Fabric skin setup, companion gets a default
   *     Minecraft skin).
   *   - hide_modded_host_warning  → the modded-host heads-up (Forge/NeoForge/
   *     Quilt, or Fabric with mods besides Sei's skin mod; content mods can
   *     refuse the vanilla-protocol join).
   * Set only when the user ticks the checkbox AND confirms "Summon anyway".
   * Optional and NOT defaulted (absent ≡ false; readers check `=== true`) so
   * the many manual UserConfig literals don't all need to spell it out, same
   * convention as daily_limited_until / creation_times.
   */
  hide_vanilla_host_warning: z.boolean().optional(),
  hide_modded_host_warning: z.boolean().optional(),
  /**
   * Phase 13 — Plan 13-02 (PROXY-11, D-57). Which AI backend is active:
   *   - 'local'       → BYOK; bot calls Anthropic directly with the user's
   *                     on-disk api-key.bin. NO credits UI surfaces in the
   *                     renderer.
   *   - 'cloud-proxy' → Sei's Fly.io proxy gates Anthropic. Renderer shows
   *                     the pricing icon, credits screen, hard-stop modal.
   *
   * D-57: this field is the SINGLE source of truth for credits-UI visibility.
   * apiKeyStore.{getAiBackendKind,setAiBackendKind} are the only legitimate
   * readers/writers — every UI gate reads from a renderer-store value that
   * shadows this, never via duplicated logic.
   *
   * `.optional().default('local')` keeps existing config.json files
   * backward-compatible (same pattern theme_mode used when it was
   * introduced) and ensures pre-Phase-13 users see no behavior change.
   *
   * B4: prior sibling `browse_enabled` flag was removed — the World
   * (formerly Browse) tab is always available.
   */
  ai_backend_kind: z.enum(['local', 'cloud-proxy']).optional().default('local'),
  /**
   * 260703: who last set `ai_backend_kind`.
   *   - 'default' → a sign-in/onboarding/boot default (or a pre-existing config
   *                 from before this field). Sign-in may re-assert the cloud
   *                 default over it.
   *   - 'user'    → an explicit user action (the Settings ACCOUNT MODE switch /
   *                 the API-key setup modal, via proxy:configure →
   *                 apiKeyStore.setAiBackendKind). Sign-in defaults MUST NOT
   *                 stomp it — a user who deliberately chose BYOK stays on BYOK
   *                 across sign-out/sign-in cycles.
   * Written only by apiKeyStore; read by the cloud-default helpers there.
   */
  ai_backend_kind_source: z.enum(['default', 'user']).optional().default('default'),
  /**
   * ui-A7: developer console (LogsBar) visibility. Off by default —
   * shipping users almost never need the raw bot log. Settings exposes a
   * toggle that flips this and App.tsx gates `<LogsBar />` on it.
   */
  dev_console_visible: z.boolean().optional().default(false),
  /**
   * "Experimental updates" (About; labelled "Advanced updates" before 261103).
   * When on, this install tracks the beta channel:
   * the updater sets `autoUpdater.allowPrerelease = true` and offers ANY newer
   * release, including GitHub pre-releases. Off (the default) tracks stable
   * only, so a normal user is NEVER moved onto a beta build. Every release ships
   * as a pre-release first (advanced users get it), then is promoted to a full
   * release (everyone gets it). `.optional().default(false)` keeps existing
   * config.json files (which lack the field) on the safe stable channel.
   */
  advanced_updates: z.boolean().optional().default(false),
  /**
   * "Realistic typing" (Appearance & feel). When on, the companion pauses to
   * "read" your message before the typing indicator appears (scaled to your
   * message length at a fast-reader speed), then keeps the indicator up for a
   * stretch proportional to each reply bubble at a fast-typist speed. The same
   * pacing is bridged to the in-game Minecraft bot (botSupervisor →
   * config.realistic_typing). Off makes replies appear as soon as the model
   * returns. Default on for a more human feel; `.optional().default(true)`
   * keeps existing config.json files (which lack the field) on the new default.
   */
  realistic_typing: z.boolean().optional().default(true),
  /**
   * "Call captions" (Appearance & feel, 260705). When on, the voice-call
   * screen shows the two live caption lines (companion's last spoken line +
   * your last transcribed utterance). Off by default — a call should feel
   * like audio, not subtitles; captions are an accessibility/debugging aid.
   */
  call_captions: z.boolean().optional().default(false),
  /**
   * Clip That (261123, product call 261123): while sharing a screen, keep a
   * rolling recording so the companion can save the last 15 seconds as a clip
   * in chat (the player asks "clip that", or it saves a great moment itself).
   * OFF by default for new and existing players: the rolling recorders were
   * the most expensive part of a share. Off, no MediaRecorder runs and
   * save_clip is not offered (backseatService TOOLS_*).
   */
  clip_that: z.boolean().optional().default(false),
  /** The Clip That frame rate: 30, 60 or 120 (CLIP_FPS_OPTIONS). The stream
   *  is capped at what the source delivers, so 120 is a ceiling, not a promise. */
  clip_fps: z.union([z.literal(30), z.literal(60), z.literal(120)]).optional().default(30),
  /**
   * DEPRECATED (260804) — the old boolean "Call overlay" toggle, superseded by
   * `avatar_mode`. Kept so existing config.json files still parse and so
   * `effectiveAvatarMode` can map an old `true` onto `'activity'`. Never
   * written anymore (Settings writes `avatar_mode`); do not add new readers.
   */
  call_overlay_enabled: z.boolean().optional().default(false),
  /**
   * "Avatar" (Appearance & feel, 260804; grew out of the 260706 call overlay).
   * When the always-on-top avatar overlay (companion tiles, optionally Live2D)
   * is shown:
   *   'off'      — never.
   *   'activity' — while any companion has a live surface: a voice call, a
   *                chess/Draw!/backseat session, or a Minecraft summon.
   *   'always'   — whenever the app is open (falls back to the open chat's
   *                companion when nothing is active).
   * OPTIONAL with no default on purpose: an absent field means "never chosen",
   * and `effectiveAvatarMode` derives the value from the deprecated boolean so
   * users who had the old toggle on keep their overlay without a migration.
   */
  avatar_mode: z.enum(['off', 'activity', 'always']).optional(),
  /**
   * Per-character avatar display preferences (260804), sparse like
   * `call_backdrop`: an absent character id means "defaults". These are USER
   * preferences about how a companion's overlay tile renders on THIS profile,
   * which is why they live here and not in `character.metadata` (metadata is
   * cloud-synced verbatim and not editable on foreign characters).
   *   frame         — tile shape ('circle' | 'square').
   *   always_bright — true disables the talking indicator entirely: no idle
   *                   dim, no speaking ring; the tile stays lit.
   */
  avatar_prefs: z
    .record(
      z.object({
        frame: z.enum(['circle', 'square']).optional(),
        always_bright: z.boolean().optional(),
        /** Which profile sub-tab (Static / Live2D) was last chosen. */
        tab: z.enum(['static', 'live2d']).optional(),
        /** 261106: the viewer's pick from her avatar library (an avatar id), absent = the owner's default. */
        avatar_id: z.string().max(64).optional(),
      }),
    )
    .optional(),
  /**
   * Avatar overlay geometry (260804), written by MAIN only (drag/resize
   * persistence; deliberately not in RENDERER_SETTABLE_KEYS). `size` is the
   * per-tile square edge in px; `x`/`y` are the window origin, absent until
   * the user first drags it (absent = pinned to the bottom-right work-area
   * corner, the pre-260804 behavior).
   */
  avatar_overlay: z
    .object({
      size: z.number().int().min(48).max(1024),
      /** Tile width (260807, free-form resize). Absent = square (`size`). */
      width: z.number().int().min(48).max(1024).optional(),
      x: z.number().int().optional(),
      y: z.number().int().optional(),
      /**
       * 260806 — per-character tile camera: how the character is framed WITHIN
       * its tile (edit-mode wheel = zoom, drag on the tile = pan). `zoom`
       * multiplies the contain-fit scale; `x`/`y` are pan offsets in tile
       * fractions. Sparse: absent id = default framing (whole model, centered).
       */
      cameras: z
        .record(
          z.object({
            zoom: z.number().min(0.5).max(8),
            x: z.number().min(-1.5).max(1.5),
            y: z.number().min(-1.5).max(1.5),
          }),
        )
        .optional(),
    })
    .optional(),
  /**
   * Let the avatar + caption overlay windows appear in screen captures
   * (260807). Both windows set `setContentProtection(true)` by default, which
   * is a per-window OS flag (`NSWindowSharingNone` / `WDA_EXCLUDEFROMCAPTURE`)
   * excluding them from EVERY capture path: OBS, screenshots, and Sei's own
   * backseat share alike. There is no OS-level way to be in one and out of
   * another, so this is a single switch.
   *
   * OFF by default, and it should stay off for anyone not recording: with it
   * on, a companion sharing an ENTIRE SCREEN sees her own tile in the grid
   * (a window share still cannot contain another window, so that path is
   * unaffected), and her blink/lip-sync animation is a localized change in
   * exactly the 4x3 block split the colour jolt arm watches.
   */
  avatar_in_captures: z.boolean().optional(),
  /**
   * Caption overlay window (260806), written by MAIN only (like
   * `avatar_overlay`). The always-on-top captions box the avatar overlay's
   * captions button toggles while on a call/backseat: white companion lines
   * over a darkened box, click-through outside edit mode. Geometry absent =
   * default placement (bottom-center of the work area). `font_size` is FIXED
   * at render time — a bigger font does not grow the box, the text just
   * breaks into more chunks.
   */
  avatar_captions: z
    .object({
      enabled: z.boolean(),
      x: z.number().int().optional(),
      y: z.number().int().optional(),
      width: z.number().int().min(160).max(1600).optional(),
      height: z.number().int().min(60).max(800).optional(),
      font_size: z.number().int().min(12).max(48).optional(),
    })
    .optional(),
  /**
   * "Conversation starters" (260707). When on (the default), a live voice call
   * that has gone quiet for a while (5-60s, resampled each stretch) nudges a
   * companion to bring up a topic on its own — the call equivalent of the
   * in-game idle tick. The companion may also choose to stay silent. Off = the
   * companions only speak when spoken to.
   */
  call_convo_starters: z.boolean().optional().default(true),
  /**
   * Settings > Microphone (261127): the input device for every capture of the
   * player's voice (renderer lib/voice/micPrefs.ts). Absent or '' = the system
   * default. A device id is per machine; a saved id that is not plugged in
   * falls back to the default with a one-line call notice.
   */
  mic_device_id: z.string().max(512).optional(),
  /**
   * Settings > Microphone sensitivity, 0..100 (default 50 when absent). Scales
   * the voice VAD's speech-open threshold (micPrefs.micGateScale): 50 is the
   * threshold every earlier build used, lower needs louder speech.
   */
  mic_sensitivity: z.number().int().min(0).max(100).optional(),
  /**
   * 260730 — call backdrop mode, per character id: true = open the call in the
   * character's scene (or, for characters with no scene, on their art) instead
   * of the avatar-tile view. Toggled from the call's own controls, not
   * Settings, and remembered so the next call opens the way you left it.
   *
   * SPARSE ON PURPOSE. An absent key means "never chosen", which is not the
   * same as false: a character with a custom scene opens in it by default,
   * everyone else opens on the tiles. Writing a value for every character on
   * first call would flatten that.
   *
   * Keyed by the DIALED character (participants[0]) so a group call inherits
   * the preference for whoever was called.
   *
   * No `.default({})`: the field stays OPTIONAL on the output type so the
   * onboarding paths that build a whole fresh config need not mention it, and
   * so "no preferences yet" and "an empty map" stay the same thing.
   */
  call_backdrop: z.record(z.boolean()).optional(),
  /**
   * 260705: the chat presence side panel is OPEN by default; closing it is a
   * sticky preference that survives companion switches and app restarts
   * (hydrated into useUiStore.chatPanelHidden like realistic_typing).
   */
  chat_panel_hidden: z.boolean().optional().default(false),
  /**
   * T630 (issue #60, product call (261206)): "Read replies aloud" in text
   * chat, the speaker toggle in the chat composer. Off by default; one
   * setting for the user, not per message or per companion. Hydrated into
   * useUiStore.chatReadAloud like chat_panel_hidden. Speech goes through the
   * call path's TTS (voice:chat-tts) but never Sei's cloud voices (261207):
   * where the route would be cloud the toggle is hidden and a saved true is
   * inert; see lib/voice/chatBroadcast.ts.
   */
  chat_read_aloud: z.boolean().optional(),
  /**
   * Onboarding skin-setup gate. Set true when the user finishes the name/API
   * onboarding step, cleared when they finish OR skip the dedicated skin-setup
   * page. While true, the app routes to `{ kind: 'skin-setup' }` instead of home
   * on launch — this is what makes the skin-setup step resumable if the user
   * quits mid-setup. `.optional().default(false)` keeps existing config.json
   * files (and the first-summon nudge path for users who predate this step)
   * backward-compatible — they're treated as not-pending and never forced in.
   */
  skin_setup_pending: z.boolean().optional().default(false),
  /**
   * The player dismissed the "set up a Sei-ready Minecraft" step on the
   * Minecraft launch panel (260909). The step otherwise shows on every open
   * of the panel until an install is Sei-ready (shared/mcSetup.ts). Absent =
   * never dismissed. Written by the renderer through config:save.
   */
  mc_setup_dismissed: z.boolean().optional(),
  /**
   * In-flight tutorial (260730). The post-onboarding tour used to be
   * deliberately unpersisted, which meant a mid-tour quit silently dropped
   * the rest of the tour AND the one-shot unique-reveal "say hello" page.
   * Now the renderer writes the current step here on every advance and
   * clears it (null) when the tour finishes or is skipped; boot resumes an
   * armed tour at the same step/screen. `characterId` null = reduced tour.
   * Steps are validated loosely (string) so an old client never chokes on a
   * step name added later; the resume path maps unknown steps to a safe one.
   */
  tutorial_state: z
    .object({ step: z.string(), characterId: z.string().nullable() })
    .nullable()
    .optional(),
  /**
   * Bundled defaults (sui / lyra / clawd) the user has "removed from library".
   * The on-disk JSON for these chars stays so the World tab can still surface
   * them as system-authored entries, but they're hidden from Home + IconRail
   * and the per-character page swaps Summon for "Add to library" which
   * removes the id from this array.
   */
  removed_default_ids: z.array(z.string().uuid()).optional().default([]),
  /**
   * 260703 procgen: bundled defaults the user has EXPLICITLY invited into a
   * Home slot. Semantics inverted from removed_default_ids — defaults now live
   * in the World tab and are hidden from Home unless listed here. The old
   * removed_default_ids field is retained (harmless) but no longer consulted
   * by the Home grid.
   */
  added_default_ids: z.array(z.string().uuid()).optional().default([]),
  /**
   * One-shot idempotency marker for the added_default_ids backfill migration
   * (src/main/migration.ts runAddedDefaultsBackfill). The Home visibility model
   * inverted from removed_default_ids (shown unless removed) to added_default_ids
   * (hidden unless invited); the backfill seeds added_default_ids with any
   * locally-present is_default characters on the first boot after upgrade so a
   * pre-existing user's already-seeded Sui/Lyra/Clawd stay on Home instead of
   * vanishing. Fresh installs have no local is_default copies, so the backfill
   * adds nothing and simply flips this true. `.optional().default(false)` keeps
   * existing config.json files backward-compatible.
   */
  added_defaults_backfilled: z.boolean().optional().default(false),
  /**
   * One-shot idempotency marker for the defaults-to-World migration
   * (src/main/migration.ts runDefaultsToWorldMigration). On 260706 the three
   * shipped defaults (sui/lyra/marv) stopped being read-only bundled
   * `is_default` copies and became normal user-owned public World characters
   * (owner = DEFAULT_CHARACTERS_OWNER). This migration flips any pre-existing
   * local `is_default:true` copy to a normal owned/shared character and moves
   * its id from added_default_ids → added_world_ids so it stays on Home. Fresh
   * installs have no local `is_default` copies, so the migration only flips
   * this marker. `.optional().default(false)` keeps existing config.json files
   * backward-compatible.
   */
  defaults_to_world_migrated: z.boolean().optional().default(false),
  /**
   * Foreign-owned characters the user added to their library from the World
   * tab. HomeGrid + IconRail otherwise hide chars where owner !== currentUserId
   * (per the Mine/World split); this list opts those characters back into the
   * user's Home view after an explicit "+ Add to Mine" click. Defaults follow
   * a different path (removed_default_ids above).
   */
  added_world_ids: z.array(z.string().uuid()).optional().default([]),
  /**
   * One-shot first-login marker. False until the Home screen renders the
   * "Welcome to Sei, <name>!" greeting for the very first time, then flipped
   * true so every subsequent app open shows "Welcome back, <name>!" instead.
   * Profile-scoped (config.json is per-account), so it tracks first login
   * per user. `.optional().default(false)` keeps existing config.json files
   * backward-compatible — pre-existing users get one "Welcome to Sei" on the
   * first open after upgrade, which is harmless.
   */
  has_been_welcomed: z.boolean().optional().default(false),
  /**
   * 260706 — local mirror of the once-per-account feedback reward. Flipped
   * true when the proxy reports the reward granted OR already claimed, so the
   * Playtime screen's reward banner retires and the standing "Submit feedback"
   * button takes its place. Server-side the claim stays authoritative (partial
   * unique index on ledger_grants), so a stale false here can never double-grant.
   */
  feedback_reward_claimed: z.boolean().optional().default(false),
  /**
   * Draw! intro game done (260929), written by MAIN only (not in
   * RENDERER_SETTABLE_KEYS). Until a player finishes one Draw! game, the game
   * is the short intro: one round with the companion drawing first, so they
   * see how a turn works before they have to draw on the spot (12 of 18
   * games were abandoned, 4 at 0 turns about 70s into the player's first
   * drawing turn). Set when that intro game completes; absent = not yet.
   */
  draw_intro_done: z.boolean().optional(),
  /**
   * 260926 — "Your free play is back" launch banner. The weekly reset time
   * (CreditsStatus.resets_at) remembered the last time an account was seen
   * AT the credit wall, keyed by that account's user id because config.json
   * is per profile, not per account, and survives switching accounts. null or
   * absent otherwise. When a later launch finds the SAME account off the wall
   * with this time passed, the banner shows once and this clears. See
   * decideFreePlayBanner in src/shared/freePlayReset.ts.
   */
  free_play_wall: z.object({ user_id: z.string(), resets_at: z.string() }).nullable().optional(),
  /**
   * Looking (vision) mode — how the companion sees the world:
   *   'off'        — never looks; plays from world data only. No look()/explore()
   *                  pictures and no automatic views.
   *   'on-demand'  — the model can call look() / explore() when it needs to; it
   *                  never receives a view it did not ask for.
   *   'continuous' — everything 'on-demand' offers PLUS an automatic view is fed
   *                  in as it plays.
   * Settings writes this through the existing saveConfig IPC (switching ON the
   * automatic views — 'continuous' — is gated behind the cost confirm popup,
   * D-06); main bridges it into the forked bot's `config.vision.mode` at summon
   * time (botSupervisor → bot init payload → src/bot/index.js ConfigSchema
   * build). Persistent and always editable; a non-VLM provider simply skips
   * pictures at runtime.
   *
   * MIGRATION: the pre-simplification values 'passive' and 'active' (both of
   * which streamed automatic views) collapse to 'continuous'. configStore parses
   * with .parse() — it THROWS on an unknown enum — so the remap must happen here,
   * before validation, or existing configs would fail to load.
   */
  vision_mode: z
    .preprocess(
      (v) => (v === 'passive' || v === 'active' ? 'continuous' : v),
      z.enum(['off', 'on-demand', 'continuous']),
    )
    .optional()
    .default('on-demand'),
  /**
   * 260909: web search for the AI (search / visit tools on every surface).
   * 'auto' is the keyless DuckDuckGo -> Bing -> Wikipedia chain and needs no
   * account. A keyed provider (brave / tavily / serper) is used only when
   * web_search_api_key is set. Resolved by src/main/llm/webSearchSettings.ts,
   * which also honors the SEI_SEARCH_PROVIDER / SEI_SEARCH_API_KEY env
   * overrides for development. Edited from Settings > Games & search > Web search (the provider
   * picker + key field); the env overrides win over the saved values. Both
   * stay `.optional()` with NO default so the many renderer call sites that
   * build a whole UserConfig literal keep typechecking; absence = 'auto'.
   */
  web_search_provider: z.enum(['auto', 'brave', 'tavily', 'serper', 'ddg', 'bing', 'wikipedia']).optional(),
  web_search_api_key: z.string().optional(),
  /**
   * 261110 Playtime > My keys: "Alert me at $N a month". When on, a one-line
   * notice shows once a calendar month after the own-key spend ESTIMATE
   * (shared/llmUsage.ts) reaches spend_alert_usd. It only warns, never
   * blocks. spend_alert_fired_month (`YYYY-MM`, main-owned) remembers that
   * this month's notice already went out. All optional, no defaults.
   */
  spend_alert_enabled: z.boolean().optional(),
  spend_alert_usd: z.number().positive().max(100_000).optional(),
  spend_alert_fired_month: z.string().optional(),
  /** 261120: the amount that month's alert fired at (main-owned); a higher amount re-arms it. */
  spend_alert_fired_usd: z.number().optional(),
  /**
   * Cumulative bot playtime for THIS profile, in ms, summed across every
   * character's session. Accumulated at session-end in botSupervisor (alongside
   * the per-character `playtime_ms`) so the total survives a character being
   * deleted — a deleted character's time is already folded in here. Drives the
   * "played Xh Ym" figure in the UsageBar tooltip. Profile-scoped because
   * config.json lives under the active profile root (paths.configPath()).
   */
  total_playtime_ms: z.number().int().min(0).optional().default(0),
  /**
   * One-time guard: true once `total_playtime_ms` has been seeded from the sum
   * of existing characters' `playtime_ms` (so historical time counts even
   * though it predates the cumulative total). Set by backfillTotalPlaytimeOnce
   * at startup; fresh installs set it true in onboarding (nothing to backfill).
   */
  total_playtime_backfilled: z.boolean().optional().default(false),
  /**
   * Adaptive chess strength (260929), written by MAIN only (not in
   * RENDERER_SETTABLE_KEYS). Sparse map of character id -> Elo offset applied
   * on top of the character's own `metadata.chess.elo` for games against THIS
   * profile's player: a step down after each player loss, a smaller step up
   * after each win (src/main/chess/chessDifficulty.ts). It lives here and not
   * on the character because metadata is cloud-synced verbatim, shared, and
   * read-only on foreign characters, while this is about one player.
   */
  chess_elo_offsets: z.record(z.number().int()).optional(),
  /**
   * 260703 procgen: first-sign-in questionnaire answers (see UserPreferencesSchema).
   * Local cache of the cloud `user_preferences` row; the cloud copy wins on
   * sign-in when both exist. Defaults to all-null (questionnaire pending).
   */
  user_profile: UserPreferencesSchema.optional().default({
    companion_age_range: null,
    art_style: null,
    companion_dynamics: null,
    completed_at: null,
  }),
  /**
   * 260706: relationship dynamics already granted to a unique cast on this
   * device. Each RANKED preference is granted at most once, top pick first
   * (resolveDynamic in src/main/uniqueGeneration.ts); once the list is
   * exhausted — or was never ranked — casts roll a random dynamic, which is
   * NOT recorded here. Appended under the config file lock after a cast
   * saves (configStore.updateConfig). Device-local by design: deliberately
   * not mirrored to the cloud prefs row.
   */
  dynamics_granted: z.array(CompanionDynamicSchema).default([]),
  /**
   * 260707 analytics: opt-OUT flag for PostHog product analytics. Default false
   * (analytics ON) per the opt-out consent model disclosed in privacy.html.
   * The Settings "Usage analytics" toggle flips this; src/main/analytics.ts
   * reads it as the consent gate — when true, capture() is a hard no-op and no
   * events leave the machine. `.optional().default(false)` keeps existing
   * config.json files (which lack the field) analytics-on, matching the
   * disclosed default. Optional and NOT defaulted (absent ≡ false everywhere it
   * is read: `analytics_opt_out === true`) so the many manual UserConfig
   * literals don't all need to spell it out — same convention as
   * creation_times above.
   */
  analytics_opt_out: z.boolean().optional(),
  /**
   * 260707 analytics: stable, per-profile anonymous install identifier used as
   * the PostHog `distinctId` for local (never-signed-in) users. A random UUID
   * minted lazily on first analytics init (configStore.updateConfig) and never
   * derived from any PII (no email, no Minecraft username). Signed-in cloud
   * users are additionally identified by their Supabase user id (see
   * analytics.identifyUser); this id is what ties their pre-sign-in activity to
   * the account via alias(). Profile-scoped because config.json lives under the
   * active profile root, so each account on one machine gets its own id.
   */
  analytics_install_id: z.string().uuid().optional(),
  /**
   * 260725 BYOK voice: which speech-recognition engine the user picked for
   * voice calls. 'scribe' = ElevenLabs Scribe (cloud; via the user's own key
   * on BYOK, via the proxy on cloud accounts); 'whisper' = the local Whisper
   * worker only. Optional and NOT defaulted (absent ≡ 'scribe' semantics,
   * decided renderer-side) so the many manual UserConfig literals don't all
   * need to spell it out — same convention as chat_language.
   *
   * 260816 (china-compat): + 'sensevoice' — the local SenseVoice-small
   * engine (zh-strong, CPU realtime; roughly half Whisper's Chinese error
   * rate). Local like 'whisper', just a different model in the same worker
   * seam. Cloud users never persist it, but the renderer's fallback policy
   * PREFERS SenseVoice over Whisper for the local fallback model whenever
   * ui_language is 'zh' (the one sanctioned cloud-behavior change in the
   * china-compat stream; see sttPolicy.ts).
   */
  stt_engine: z.enum(['scribe', 'whisper', 'sensevoice']).optional(),
  /**
   * 260816 local speech (china-compat W3+W4): which TTS engine speaks a
   * companion's lines in local mode. 'local' routes synthesis through the
   * sherpa-onnx voice packs in main (speech/) instead of ElevenLabs.
   * Read ONLY when ai_backend_kind === 'local' — cloud accounts ignore it
   * entirely. Optional and NOT defaulted (absent ≡ 'elevenlabs').
   * Characters always KEEP their designated metadata.voiceId (an ElevenLabs
   * pool id); the local engine maps that voice's gender + the conversation
   * language to a local voice pack at synthesis time, and
   * metadata.voicePitch still applies through the pitch shifter.
   * 261110: 'sei' = Sei's cloud voices while the brain is the ChatGPT plan
   * (seiVoicesActive in shared/ttsEngine.ts); read only in that setup.
   */
  tts_engine: z.enum(['elevenlabs', 'local', 'sei']).optional(),
  /**
   * 261102: which on-device model speaks when local TTS is in use (Settings
   * > Voice > Local voice). 'fast' = the sherpa-onnx Piper/icefall voice
   * packs (the original local voices); 'kokoro' = Kokoro-82M, more natural
   * but slower and a ~126 MB download. Optional and NOT defaulted: absent
   * means 'fast', so every profile from before this key keeps its voices.
   * Read through localTtsModel() (shared/ttsEngine.ts). A Kokoro line whose
   * pack is missing or broken, or whose language/gender Kokoro has no voice
   * for, is spoken with the Fast voices instead (main/voice/tts.ts).
   * 261103: 'fish' = Fish Audio's free online model with the user's own
   * key (main/voice/fishTts.ts); any Fish failure speaks the line with the
   * Fast voices.
   * (The unreleased PR #49 preview wrote `local_tts_voice` and a third
   * tts_engine value; neither shipped, and configStore keeps the stray key
   * as an unknown key.)
   */
  local_tts_model: z.enum(['fast', 'kokoro', 'fish']).optional(),
  /**
   * 261120: who speaks on a Sei (cloud) account, chosen in Playtime > Sei >
   * Voice > Advanced. 'fish' = Fish Audio with the user's own key (their
   * account pays for the audio, never Sei's); a Fish failure speaks the line
   * with Sei's voices. Absent = 'sei'. Read through cloudVoiceProvider()
   * (shared/ttsEngine.ts) and only on the cloud backend: tts_engine and
   * local_tts_model never send a cloud line to Fish.
   */
  cloud_tts_provider: z.enum(['sei', 'fish']).optional(),
  /**
   * 261103: per-character Fish Audio voice picks, SPARSE like avatar_prefs: an
   * absent character id means "automatic" (shared/fishVoices.ts maps the
   * character's voice gender + the line's language to a curated licensed
   * voice). Read only while local_tts_model is 'fish'. `id` is a fish.audio
   * voice id, `name` its title when it was checked, `speed` prosody.speed
   * (absent = FISH_OVERRIDE_DEFAULT_SPEED). A picked voice plays WITHOUT the
   * voicePitch shift: the user chose that exact voice. Lives here and not in
   * character.metadata (metadata cloud-syncs verbatim and is not editable on
   * foreign or default characters). Main-owned: written only by the
   * voice:fish-override-set IPC, after it checked the voice with the user's
   * key. No `.default({})` on purpose.
   */
  fish_voice_overrides: z
    .record(
      z.object({
        id: z.string().regex(/^[0-9a-f]{32}$/),
        name: z.string().max(120),
        speed: z.number().min(0.5).max(2).optional(),
      }),
    )
    .optional(),
  /**
   * 261104 — SeiLink desktop host: the companion who "moved in" (her room is
   * the live wallpaper). Main-owned (src/main/seilink/host/seilinkHost.ts):
   * written by start(), cleared by a user stop, read at app start and after
   * an account switch to bring her back. Absent or null = off. Per profile,
   * like the rest of config.json.
   */
  seilink_moved_in: z
    .object({
      character_id: z.string().uuid(),
      moved_in_at: z.number().int().nonnegative(),
    })
    .nullable()
    .optional(),
  // 261105 (T337): `seilink_enabled` (the Settings > Labs "Desktop room"
  // toggle) was removed. SeiLink is available wherever the OS supports it
  // (src/main/seilink/gate.ts). z.object strips the old key on read, so an
  // old config is simply ignored; `seilink_moved_in` above is untouched.
  /**
   * 261104 (M4) — the dock's deafen button: no idle desktop lines from the
   * companion who moved in. Main-owned (seilink/desktopLines.ts). A poke
   * still gets a reply.
   */
  seilink_deafened: z.boolean().optional(),
  /**
   * 260725: cloud users' opt-in to the local Whisper fallback. Set true once
   * the user accepts the Whisper-install prompt after a Scribe failure, so
   * later calls fall back to local recognition without re-asking. Optional
   * and NOT defaulted (absent ≡ false) — same convention as analytics_opt_out.
   */
  stt_local_fallback: z.boolean().optional(),
  /**
   * DEPRECATED (260909), never read. Don't Starve Together discovery used to
   * bind this one fixed port; it now binds the first free port of
   * DST_DISCOVERY_PORTS and the helper mod probes the same list, so there is
   * nothing to configure. Kept so a config written by the M2 build still
   * parses.
   */
  dst_port: z.number().int().min(1024).max(65535).optional(),
  /**
   * Which survivor each character plays as in Don't Starve Together, SPARSE
   * like call_backdrop: an absent character id means "not chosen yet" and
   * the character picks on first launch (src/main/games/dontstarve/
   * survivorPick.ts). `source: 'user'` marks a launch-panel override. Kept
   * here and NOT in character.metadata (metadata cloud-syncs verbatim and is
   * not editable on foreign characters). No `.default({})` on purpose.
   */
  /**
   * Don't Starve Together, when the companion dies (261212). 'respawn'
   * (absent = this) = Sei brings them back beside the host a few seconds
   * later; 'ghost' = they stay a ghost in the world until revived in game
   * (telltale heart, touch stone, a Meat Effigy they linked to, Life Giving
   * Amulet). Needs helper 0.3.5 and a world that makes ghosts; otherwise
   * 'respawn' runs. Read at Launch (join target `deathMode`). Set on the
   * DST game page (DstDeathModeControl), not in Settings.
   */
  dst_death_mode: z.enum(['respawn', 'ghost']).optional(),
  dst_survivor: z
    .record(
      z.object({
        prefab: z.string().min(1).max(32),
        source: z.enum(['auto', 'user']).default('auto'),
        reason: z.string().max(400).optional(),
      }),
    )
    .optional(),
  /**
   * How each character looks in Stardew Valley (260921): the farmer
   * customization knobs derived once per character by
   * src/main/games/stardew/appearance.ts. SPARSE and outside
   * character.metadata for the same reasons as dst_survivor. The row is
   * deliberately LOOSE here (plain ints and strings): the strict, legend-bound
   * check is StardewAppearanceSchema (src/shared/stardewAppearance.ts), run by
   * the reader, so dropping an index from a legend re-derives one character
   * instead of failing the whole config parse. No `.default({})` on purpose.
   */
  stardew_appearance: z
    .record(
      z.object({
        gender: z.string().max(16),
        skin: z.number().int(),
        hair: z.number().int(),
        hairColor: z.string().max(16),
        eyeColor: z.string().max(16),
        shirt: z.number().int(),
        pants: z.number().int(),
        pantsColor: z.string().max(16),
        accessory: z.number().int(),
        source: z.enum(['auto', 'user']).default('auto'),
        /** Generator version (STARDEW_APPEARANCE_VERSION). Absent = 1, the text-only derivation. */
        version: z.number().int().optional(),
      }),
    )
    .optional(),
  /**
   * Config schema version (261031). Stamped by configStore on every write
   * (CONFIG_SCHEMA_VERSION, never lowered) and read by its upgrade
   * migrations. A file from a NEWER Sei carries a higher number, which tells
   * an older build to keep the values it cannot read. Absent = written
   * before versioning. Main-owned.
   */
  schema_version: z.number().int().min(0).optional(),
});

export type UserConfig = z.infer<typeof UserConfigSchema>;

/** The avatar overlay's visibility levels (UserConfig.avatar_mode). */
export type AvatarMode = 'off' | 'activity' | 'always';

/** One character's entry in UserConfig.avatar_prefs. */
export type AvatarPrefs = NonNullable<UserConfig['avatar_prefs']>[string];

/**
 * The avatar mode a config actually means, folding in the deprecated boolean:
 * an explicit `avatar_mode` wins; otherwise the old "Call overlay" toggle maps
 * onto its historical behavior (`true` ≈ shown during calls, the closest level
 * being 'activity') so nobody's overlay disappears on update. Both hydration
 * paths and Settings read the mode through this ONE function — never read
 * `avatar_mode` or `call_overlay_enabled` directly.
 */
export function effectiveAvatarMode(cfg: {
  avatar_mode?: AvatarMode;
  call_overlay_enabled?: boolean;
}): AvatarMode {
  return cfg.avatar_mode ?? (cfg.call_overlay_enabled === true ? 'activity' : 'off');
}
