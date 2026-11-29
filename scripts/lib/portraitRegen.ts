/**
 * Pure helpers for scripts/regen-missed-portraits.ts. Kept free of network and
 * electron imports so vitest covers them.
 *
 * Background (261130): for a few days the image service refused every
 * portrait. The cast pipeline swallows a portrait failure (uniqueGeneration.ts
 * runPipeline), so those companions were saved with portrait_image null, skin
 * 'none' and no skin_pending marker. The backfill draws the portrait the cast
 * would have drawn and writes the same cloud state a successful cast leaves
 * behind, so the owner's app adopts it through cacheOnDemand.refreshFromCloud
 * the next time the character is opened.
 */

/** The columns of public.characters the backfill reads. */
export interface CloudRow {
  id: string;
  owner: string;
  kind: string | null;
  name: string;
  shared: boolean | null;
  is_default: boolean | null;
  portrait_image: string | null;
  skin_source: string | null;
  persona_source: string | null;
  persona_expanded: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
  updated_at: string | null;
}

export const ROW_COLUMNS =
  'id, owner, kind, name, shared, is_default, portrait_image, skin_source, persona_source, persona_expanded, metadata, created_at, updated_at';

/** Default window (JST): the days the portraits failed, a little wider on both sides. */
export const DEFAULT_FROM = '2026-11-24T00:00:00+09:00';
export const DEFAULT_TO = '2026-11-30T02:30:00+09:00';

/** Never more than this many KusArt renders in flight. */
export const MAX_CONCURRENCY = 2;

export type SkipReason = 'has_portrait' | 'not_unique' | 'default' | 'shared' | 'no_sheet_prompt';

/**
 * Whether a row is one the backfill may touch. Only the owner's private
 * generated companions: a shared row would also need image moderation and a
 * World thumbnail, and a custom (hand-made) row never had a generated portrait.
 */
export function eligibility(row: CloudRow): { ok: true } | { ok: false; reason: SkipReason } {
  if (row.portrait_image) return { ok: false, reason: 'has_portrait' };
  if (row.is_default) return { ok: false, reason: 'default' };
  if (row.kind !== 'unique') return { ok: false, reason: 'not_unique' };
  if (row.shared) return { ok: false, reason: 'shared' };
  const sheet = row.metadata?.soulcaster_sheet as { image_prompt?: unknown } | undefined;
  if (!sheet || typeof sheet.image_prompt !== 'string' || !sheet.image_prompt.trim()) {
    return { ok: false, reason: 'no_sheet_prompt' };
  }
  return { ok: true };
}

/**
 * The slice of a local Character that buildRegenPortraitPrompt reads, from a
 * cloud row (the cloud folds `description` into metadata).
 */
export function rowAsCharacter(row: CloudRow): {
  name: string;
  description: string | null;
  persona: { source: string; expanded: string };
  metadata: Record<string, unknown>;
} {
  const metadata = { ...(row.metadata ?? {}) };
  const description = typeof metadata.description === 'string' ? metadata.description : null;
  delete metadata.description;
  return {
    name: row.name,
    description,
    persona: { source: row.persona_source ?? '', expanded: row.persona_expanded ?? '' },
    metadata,
  };
}

export const ART_STYLES = ['chibi', 'anime', 'celshaded', 'cartoon', '3d'] as const;
export type ArtStyle = (typeof ART_STYLES)[number];

export interface StyleEvent {
  /** PostHog distinct_id = the Supabase user id for signed-in clients. */
  userId: string;
  /** Event time, ISO. */
  ts: string;
  artStyle: string | null;
}

/** Slack for clock skew between the client's event and the row insert. */
const STYLE_EVENT_SLACK_MS = 10 * 60_000;

/**
 * The art_style the owner had when this character was cast. art_style lives
 * only in the client's local config; the one server-side copy is the
 * `portrait_generated` event (it carries art_style for every attempt,
 * failures included). Takes the newest event at or before the row's creation
 * (plus slack), else the newest event at all. Null = unknown, which maps to
 * the client's own no-preference default style.
 */
export function pickArtStyle(events: readonly StyleEvent[], userId: string, createdAt: string): ArtStyle | null {
  const created = Date.parse(createdAt);
  const mine = events
    .filter((e) => e.userId === userId && isArtStyle(e.artStyle))
    .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  if (mine.length === 0) return null;
  const before = mine.find((e) => Date.parse(e.ts) <= created + STYLE_EVENT_SLACK_MS);
  return (before ?? mine[0]).artStyle as ArtStyle;
}

export function isArtStyle(v: unknown): v is ArtStyle {
  return typeof v === 'string' && (ART_STYLES as readonly string[]).includes(v);
}

/** Storage object name in both the `portraits` and `skins` buckets. */
export function objectPath(row: Pick<CloudRow, 'owner' | 'id'>): string {
  return `${row.owner}/${row.id}.png`;
}

/**
 * The row update after the portrait (and painted skin) are in storage: the
 * same cloud state a successful cast syncs up (uniqueGeneration runPipeline:
 * applyPortrait, then applyPng of the painted skin with skinPending), i.e.
 *   portrait_image = '<owner>/<id>.png'
 *   skin_source 'upload' + skin_png_sha256 + skin_applied_at, mojang_username null
 *   metadata.skin_pending = true (the billed Gemini skin is still owed and is
 *   made on the owner's device the first time it goes to Minecraft)
 * A skin the owner set in the meantime (skin_source not 'none') is kept, and
 * then no skin_pending is added. All other metadata is carried through as is.
 */
export function buildRowPatch(
  row: CloudRow,
  args: { skinSha256: string | null; nowIso: string },
): Record<string, unknown> {
  const patch: Record<string, unknown> = { portrait_image: objectPath(row) };
  if ((row.skin_source ?? 'none') === 'none' && args.skinSha256) {
    patch.skin_source = 'upload';
    patch.skin_png_sha256 = args.skinSha256;
    patch.skin_applied_at = args.nowIso;
    patch.mojang_username = null;
    patch.metadata = { ...(row.metadata ?? {}), skin_pending: true };
  }
  return patch;
}

/**
 * The proxy's prompt hygiene (sei-proxy src/image/portraitPrompt.ts:
 * sanitizePortraitPrompt + buildPortraitNegative, v97 261130). That code is
 * private, so the script loads it at run time from a sei-proxy checkout
 * (SEI_PROXY_DIR) instead of keeping a copy here.
 */
export interface PromptHygiene {
  sanitizePortraitPrompt: (prompt: string) => string;
  buildPortraitNegative: (gender: unknown) => string;
}

/**
 * Proxy-forced KusArt params (sei-proxy generatePortrait.ts
 * generatePortraitCreateRoute): the sanitized prompt, the safety + framing
 * negative for every gender, fixed size, one image, no watermark.
 */
export function kusartCreateBody(
  prompt: string,
  styleId: string,
  gender: string,
  hygiene: PromptHygiene,
): Record<string, unknown> {
  return {
    task_type: 'TEXT_TO_IMAGE',
    params: {
      prompt: hygiene.sanitizePortraitPrompt(prompt),
      negative_prompt: hygiene.buildPortraitNegative(gender),
      style_id: styleId,
      width: 960,
      height: 1680,
      amount: 1,
      watermark: false,
    },
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Ids from an --exclude-file: uuids separated by newlines, commas or spaces;
 * `#` starts a comment. Anything else on a line is an error (a typo must not
 * silently let an excluded character through).
 */
export function parseIdList(text: string): Set<string> {
  const out = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    for (const tok of line.replace(/#.*$/, '').split(/[\s,]+/)) {
      const id = tok.trim().toLowerCase();
      if (!id) continue;
      if (!UUID_RE.test(id)) throw new Error(`--exclude-file: not a uuid: ${id}`);
      out.add(id);
    }
  }
  return out;
}

/** KusArt business codes that mean the account cannot pay: stop the whole batch. */
export const KUSART_BALANCE_CODES: ReadonlySet<number> = new Set([42002, 51001]);

export interface CliArgs {
  apply: boolean;
  limit: number | null;
  from: string;
  to: string;
  ids: string[] | null;
  concurrency: number;
  log: string | null;
  posthog: boolean;
  /** --exclude-file: ids never touched (listed in a file, see parseIdList). */
  excludeFile: string | null;
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const out: CliArgs = {
    apply: false,
    limit: null,
    from: DEFAULT_FROM,
    to: DEFAULT_TO,
    ids: null,
    concurrency: MAX_CONCURRENCY,
    log: null,
    posthog: true,
    excludeFile: null,
  };
  const value = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--apply':
        out.apply = true;
        break;
      case '--no-posthog':
        out.posthog = false;
        break;
      case '--limit': {
        const n = Number(value(i++, a));
        if (!Number.isInteger(n) || n < 1) throw new Error('--limit must be a positive integer');
        out.limit = n;
        break;
      }
      case '--from':
        out.from = isoOrThrow(value(i++, a), a);
        break;
      case '--to':
        out.to = isoOrThrow(value(i++, a), a);
        break;
      case '--ids':
        out.ids = value(i++, a)
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
        for (const id of out.ids) {
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
            throw new Error(`--ids: not a uuid: ${id}`);
          }
        }
        break;
      case '--concurrency': {
        const n = Number(value(i++, a));
        if (!Number.isInteger(n) || n < 1) throw new Error('--concurrency must be a positive integer');
        out.concurrency = Math.min(n, MAX_CONCURRENCY);
        break;
      }
      case '--log':
        out.log = value(i++, a);
        break;
      case '--exclude-file':
        out.excludeFile = value(i++, a);
        break;
      default:
        throw new Error(`unknown argument: ${a}`);
    }
  }
  if (out.apply && out.limit === null) throw new Error('--apply needs an explicit --limit');
  return out;
}

function isoOrThrow(v: string, flag: string): string {
  if (!Number.isFinite(Date.parse(v))) throw new Error(`${flag}: not a date: ${v}`);
  return v;
}

/**
 * Run `fn` over `items` with at most `concurrency` in flight. Stops starting
 * new items once `stopped()` turns true (items already running finish).
 */
export async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<void>,
  stopped: () => boolean = () => false,
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (!stopped()) {
      const i = next++;
      if (i >= items.length) return;
      await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
}
