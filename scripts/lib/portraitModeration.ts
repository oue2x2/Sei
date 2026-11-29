/**
 * Output moderation for the portrait backfill (261130). Same check and same
 * block rule as the proxy's portrait gate (sei-proxy
 * src/image/portraitModeration.ts, SOURCE OF TRUTH; keep in sync): OpenAI
 * omni-moderation through the Supabase Edge Function `moderate-avatar-image`
 * (it holds the OpenAI key; the script calls it with the service-role key it
 * already has), on a JPEG copy of at most 1024 px.
 *
 * Unlike the proxy (fail open, onboarding must not break), the backfill FAILS
 * CLOSED: a check that cannot answer throws, and the caller uploads nothing.
 * Nobody is waiting on a batch job, and a re-run picks the row up again.
 */

/** OpenAI boolean categories that block a portrait (not plain violence/harassment/hate). */
export const BLOCK_CATEGORIES: ReadonlySet<string> = new Set([
  'sexual',
  'sexual/minors',
  'violence/graphic',
  'self-harm',
  'self-harm/intent',
  'self-harm/instructions',
]);

/** D-33 score thresholds, applied when the function returns category_scores. */
export const SCORE_THRESHOLDS: Readonly<Record<string, number>> = {
  'sexual/minors': 0.2,
  'violence/graphic': 0.85,
  'self-harm/intent': 0.85,
};

export const MODERATION_FUNCTION = 'moderate-avatar-image';
const TIMEOUT_MS = 20_000;
const SIDE = 1024;

export interface EdgeReply {
  blocked?: unknown;
  flagged_categories?: unknown;
  category_scores?: unknown;
}

/** Pure verdict from the Edge Function reply; categories are names only, sorted. */
export function interpretPortraitModeration(
  reply: EdgeReply,
  sexualScoreMax: number | null = null,
): { blocked: boolean; categories: string[] } {
  const hit = new Set<string>();
  const flagged = Array.isArray(reply.flagged_categories)
    ? reply.flagged_categories.filter((c): c is string => typeof c === 'string')
    : [];
  for (const c of flagged) if (BLOCK_CATEGORIES.has(c)) hit.add(c);
  const scores =
    reply.category_scores && typeof reply.category_scores === 'object'
      ? (reply.category_scores as Record<string, unknown>)
      : {};
  const score = (k: string): number => (typeof scores[k] === 'number' ? (scores[k] as number) : 0);
  for (const [k, max] of Object.entries(SCORE_THRESHOLDS)) if (score(k) > max) hit.add(k);
  if (sexualScoreMax !== null && score('sexual') > sexualScoreMax) hit.add('sexual');
  if (reply.blocked === true && hit.size === 0) {
    for (const c of flagged) hit.add(c);
    if (hit.size === 0) hit.add('policy');
  }
  return { blocked: hit.size > 0, categories: [...hit].sort() };
}

/** PORTRAIT_MOD_SEXUAL_SCORE: a number in (0, 1), else null (OpenAI's boolean only). */
export function parseSexualScoreMax(raw: string | undefined): number | null {
  if (!raw?.trim()) return null;
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 && v < 1 ? v : null;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ModerateDeps {
  supabaseUrl: string;
  serviceKey: string;
  sexualScoreMax?: number | null;
  fetchImpl?: FetchLike;
  /** PNG -> JPEG copy; default sharp, 1024 px inside, over black, q85 (as the proxy). */
  toJpeg?: (png: Buffer) => Promise<Buffer>;
}

async function sharpJpeg(png: Buffer): Promise<Buffer> {
  const sharp = (await import('sharp')).default;
  return sharp(png)
    .resize({ width: SIDE, height: SIDE, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#000000' })
    .jpeg({ quality: 85 })
    .toBuffer();
}

/** Moderate one image. Throws when the check cannot answer (fail closed). */
export async function moderatePortrait(
  png: Buffer,
  deps: ModerateDeps,
): Promise<{ blocked: boolean; categories: string[] }> {
  const jpg = await (deps.toJpeg ?? sharpJpeg)(png);
  const res = await (deps.fetchImpl ?? fetch)(
    `${deps.supabaseUrl.replace(/\/+$/, '')}/functions/v1/${MODERATION_FUNCTION}`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${deps.serviceKey}`,
        apikey: deps.serviceKey,
      },
      body: JSON.stringify({ data_url: `data:image/jpeg;base64,${jpg.toString('base64')}` }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  if (!res.ok) throw new Error(`moderation HTTP ${res.status}`);
  const reply = (await res.json()) as EdgeReply;
  if (typeof reply?.blocked !== 'boolean') throw new Error('moderation: bad reply');
  return interpretPortraitModeration(reply, deps.sexualScoreMax ?? null);
}
