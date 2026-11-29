/**
 * Admin one-shot (261130): draw the portrait for generated companions whose
 * portrait failed at creation, and give them the painted Minecraft skin a
 * successful cast would have given them. See scripts/lib/portraitRegen.ts for
 * the background and the exact row write.
 *
 * DRY RUN BY DEFAULT: lists every candidate and what would happen, writes
 * nothing, renders nothing. `--apply` (which needs an explicit `--limit`)
 * does the work.
 *
 * Per candidate, in --apply mode:
 *   1. Re-read the row. Skip it unless it is still eligible (unique, private,
 *      not a default, portrait_image null, sheet has an image_prompt). A
 *      portrait the owner made in the meantime is never replaced.
 *   2. portraits/<owner>/<id>.png already in storage (an earlier run whose row
 *      write was lost, e.g. the owner's app upserted its stale copy over it):
 *      re-point the row, no new render.
 *   3. Otherwise render it exactly like a cast: buildRegenPortraitPrompt (the
 *      soulcaster sheet's image_prompt + framing + tone + beastkin + male
 *      lead), the owner's art_style mapped by resolveKusartStyleId, the
 *      proxy-forced TEXT_TO_IMAGE params with the proxy's prompt hygiene and
 *      safety negative (loaded from SEI_PROXY_DIR), then zoomToCharacter +
 *      toCompliantPortraitPng, and img2skin's free painter for the skin (slim
 *      for female sheets).
 *   3b. Output moderation (261130, scripts/lib/portraitModeration.ts, the
 *      proxy's portrait gate): the finished portrait (and a re-pointed
 *      existing object) is checked before anything is uploaded or written.
 *      Flagged: render again, up to MAX_RENDERS in all, then skip the row
 *      and log it (`blocked`). A re-pointed object that is flagged is left
 *      alone and logged for a person. A check that cannot answer fails the
 *      row (fail closed); a re-run picks it up again.
 *   4. Upload both objects (no overwrite), then update the row only if it is
 *      unchanged since step 1 (updated_at match) and still has no portrait.
 *      The characters_set_updated_at trigger bumps updated_at, which is what
 *      the owner's app compares when the character is next opened.
 * At most 2 renders in flight. Idempotent: a re-run skips finished rows and
 * repairs rows whose pointer was lost. Every action is appended to --log
 * (JSONL, ids only; default ~/portrait-regen-<date>.jsonl).
 *
 * Env (keys only via env, never files in the repo):
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY   always
 *   KUSART_API_KEY                            --apply only
 *   SEI_PROXY_DIR                             --apply only: a sei-proxy checkout
 *       at or past dev 81bc733 (src/image/portraitPrompt.ts is loaded from it)
 *   PORTRAIT_MOD_SEXUAL_SCORE                 optional, as on the proxy
 *   POSTHOG_HOST, POSTHOG_PROJECT_ID, POSTHOG_API_KEY
 *       optional: the owner's art_style is read from their portrait_generated
 *       events (the only server-side copy). Without them (or --no-posthog)
 *       every portrait uses the no-preference default style.
 *
 * Usage:
 *   npx tsx scripts/regen-missed-portraits.ts                       # dry run, default window
 *   npx tsx scripts/regen-missed-portraits.ts --apply --limit 10    # first 10 for real
 *   flags: --from ISO --to ISO --ids uuid,uuid (ignores the window)
 *          --concurrency 1|2 --log file.jsonl --no-posthog
 *          --exclude-file ids.txt   (uuids never touched; # comments allowed)
 */
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  buildRegenPortraitPrompt,
  resolveKusartStyleId,
  toCompliantPortraitPng,
  zoomToCharacter,
} from '../src/main/uniqueGeneration';
import { PORTRAIT_CACHE_CONTROL } from '../src/shared/portraitUrls';
import type { Character } from '../src/shared/characterSchema';
import {
  KUSART_BALANCE_CODES,
  ROW_COLUMNS,
  buildRowPatch,
  eligibility,
  kusartCreateBody,
  objectPath,
  parseArgs,
  parseIdList,
  pickArtStyle,
  rowAsCharacter,
  runPool,
  type ArtStyle,
  type CliArgs,
  type CloudRow,
  type PromptHygiene,
  type StyleEvent,
} from './lib/portraitRegen';
import { moderatePortrait, parseSexualScoreMax, type ModerateDeps } from './lib/portraitModeration';

const KUSART_BASE = 'https://api.kusa.pics';
const KUSART_TASK_RUNNING = 41006;
const POLL_MS = 2_000;
const RENDER_TIMEOUT_MS = 120_000;
/** Renders per row at most when moderation flags them (the first + 2 more). */
const MAX_RENDERS = 3;

class StopBatch extends Error {}

function env(name: string, required: boolean): string | undefined {
  const v = process.env[name]?.trim();
  if (required && !v) throw new Error(`missing env ${name}`);
  return v || undefined;
}

const short = (id: string): string => id.slice(0, 8);

/* ------------------------------------------------------------------------ */
/*  Reads                                                                    */
/* ------------------------------------------------------------------------ */

async function loadCandidates(sb: SupabaseClient, args: CliArgs): Promise<CloudRow[]> {
  const rows: CloudRow[] = [];
  const PAGE = 500;
  for (let offset = 0; ; offset += PAGE) {
    let q = sb
      .from('characters')
      .select(ROW_COLUMNS)
      .eq('kind', 'unique')
      .is('portrait_image', null)
      .order('created_at', { ascending: true })
      .range(offset, offset + PAGE - 1);
    q = args.ids ? q.in('id', args.ids) : q.gte('created_at', args.from).lt('created_at', args.to);
    const { data, error } = await q;
    if (error) throw new Error(`candidate query failed: ${error.message}`);
    rows.push(...((data ?? []) as unknown as CloudRow[]));
    if (!data || data.length < PAGE) break;
  }
  return rows;
}

async function readRow(sb: SupabaseClient, id: string): Promise<CloudRow | null> {
  const { data, error } = await sb.from('characters').select(ROW_COLUMNS).eq('id', id).maybeSingle();
  if (error) throw new Error(`row read failed: ${error.message}`);
  return (data as unknown as CloudRow | null) ?? null;
}

async function objectExists(sb: SupabaseClient, bucket: string, name: string): Promise<boolean> {
  const { data, error } = await sb.storage.from(bucket).exists(name);
  if (error) {
    // storage-js reports a missing object as an error on some versions.
    const status = (error as { status?: number; statusCode?: string | number }).status;
    if (status === 400 || status === 404 || /not.?found/i.test(error.message)) return false;
    throw new Error(`storage exists(${bucket}) failed: ${error.message}`);
  }
  return data === true;
}

async function downloadObject(sb: SupabaseClient, bucket: string, name: string): Promise<Buffer> {
  const { data, error } = await sb.storage.from(bucket).download(name);
  if (error || !data) throw new Error(`download ${bucket} failed: ${error?.message ?? 'no data'}`);
  return Buffer.from(await data.arrayBuffer());
}

/** Owner -> art_style events from PostHog (distinct_id = Supabase user id). */
async function loadStyleEvents(owners: string[], fromIso: string): Promise<StyleEvent[]> {
  const host = env('POSTHOG_HOST', false);
  const project = env('POSTHOG_PROJECT_ID', false);
  const key = env('POSTHOG_API_KEY', false);
  if (!host || !project || !key) {
    console.warn('[regen] POSTHOG_* not set: every portrait uses the default style');
    return [];
  }
  const out: StyleEvent[] = [];
  const since = new Date(Date.parse(fromIso) - 7 * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
  for (let i = 0; i < owners.length; i += 200) {
    const ids = owners
      .slice(i, i + 200)
      .filter((o) => /^[0-9a-f-]{36}$/.test(o))
      .map((o) => `'${o}'`)
      .join(',');
    if (!ids) continue;
    const query =
      `select distinct_id, toString(timestamp), properties.art_style from events ` +
      `where event = 'portrait_generated' and properties.packaged = true ` +
      `and timestamp >= toDateTime('${since}') and distinct_id in (${ids}) limit 10000`;
    const res = await fetch(`${host.replace(/\/+$/, '')}/api/projects/${project}/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ query: { kind: 'HogQLQuery', query } }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`posthog query failed: HTTP ${res.status}`);
    const json = (await res.json()) as { results?: unknown[][] };
    for (const r of json.results ?? []) {
      const ts = String(r[1]).replace(' ', 'T');
      out.push({ userId: String(r[0]), ts: /Z|[+-]\d\d:?\d\d$/.test(ts) ? ts : `${ts}Z`, artStyle: (r[2] as string) ?? null });
    }
  }
  return out;
}

/* ------------------------------------------------------------------------ */
/*  Render                                                                   */
/* ------------------------------------------------------------------------ */

async function kusartPost(pathname: string, body: unknown, apiKey: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  const res = await fetch(`${KUSART_BASE}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw new Error(`kusart HTTP ${res.status} (${pathname})`);
  const json = (await res.json()) as { code?: unknown; message?: unknown; data?: Record<string, unknown> };
  if (json.code === KUSART_TASK_RUNNING) return { status: 'PENDING' };
  if (json.code !== 0) {
    const code = typeof json.code === 'number' ? json.code : -1;
    const msg = `kusart code ${code} ${String(json.message ?? '').slice(0, 120)}`;
    if (KUSART_BALANCE_CODES.has(code)) throw new StopBatch(msg);
    throw new Error(msg);
  }
  return json.data ?? {};
}

/** The proxy's prompt hygiene, from the sei-proxy checkout in SEI_PROXY_DIR. */
async function loadPromptHygiene(): Promise<PromptHygiene> {
  const dir = env('SEI_PROXY_DIR', true)!;
  const file = path.resolve(dir, 'src/image/portraitPrompt.ts');
  const mod = (await import(pathToFileURL(file).href)) as Partial<PromptHygiene>;
  if (typeof mod.sanitizePortraitPrompt !== 'function' || typeof mod.buildPortraitNegative !== 'function') {
    throw new Error(`${file} has no sanitizePortraitPrompt/buildPortraitNegative (proxy checkout too old?)`);
  }
  return { sanitizePortraitPrompt: mod.sanitizePortraitPrompt, buildPortraitNegative: mod.buildPortraitNegative };
}

async function renderPortrait(
  prompt: string,
  styleId: string,
  gender: string,
  apiKey: string,
  hygiene: PromptHygiene,
): Promise<Buffer> {
  const signal = AbortSignal.timeout(RENDER_TIMEOUT_MS);
  const created = await kusartPost('/api/go/b2b/tasks/create', kusartCreateBody(prompt, styleId, gender, hygiene), apiKey, signal);
  const taskId = created.task_id;
  if (typeof taskId !== 'string' || !taskId) throw new Error('kusart create returned no task_id');
  let task = created;
  while (String(task.status ?? 'PENDING') !== 'COMPLETED') {
    if (String(task.status) === 'FAILED') throw new Error(`kusart task failed: ${String(task.error_message ?? '')}`);
    await new Promise((r) => setTimeout(r, POLL_MS));
    if (signal.aborted) throw new Error('kusart render timed out');
    task = await kusartPost('/api/go/b2b/tasks/get_result', { task_id: taskId }, apiKey, signal);
  }
  const images = (task.result as { images?: Array<{ display_url?: unknown }> } | undefined)?.images;
  const url = images?.[0]?.display_url;
  if (typeof url !== 'string' || !url) throw new Error('kusart result has no image url');
  const img = await fetch(url, { signal });
  if (!img.ok) throw new Error(`image download HTTP ${img.status}`);
  return Buffer.from(await img.arrayBuffer());
}

/** img2skin's free painter, as skinGeneration.paintFallbackSkin (which needs electron). */
async function paintSkin(image: Buffer, variant: 'slim' | 'classic'): Promise<Buffer> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sei-regen-skin-'));
  try {
    const src = path.join(dir, 'character.png');
    const out = path.join(dir, 'skin.png');
    await writeFile(src, image);
    const { characterToSkin } = (await import('img2skin/src/pipeline.js')) as {
      characterToSkin: (src: string, out: string, opts: Record<string, unknown>) => Promise<unknown>;
    };
    await characterToSkin(src, out, { branch: 'fallback', variant });
    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/* ------------------------------------------------------------------------ */
/*  Per character                                                            */
/* ------------------------------------------------------------------------ */

interface Plan {
  row: CloudRow;
  prompt: string;
  gender: string;
  artStyle: ArtStyle | null;
  styleId: string;
}

function planFor(row: CloudRow, events: StyleEvent[]): Plan | null {
  const built = buildRegenPortraitPrompt(rowAsCharacter(row) as unknown as Pick<Character, 'name' | 'description' | 'persona' | 'metadata'>);
  if (!built) return null;
  const artStyle = pickArtStyle(events, row.owner, row.created_at);
  return { row, prompt: built.prompt, gender: built.gender, artStyle, styleId: resolveKusartStyleId(artStyle, built.gender) };
}

type Outcome = 'generated' | 'repointed' | 'skipped' | 'blocked' | 'conflict' | 'failed';

interface ApplyCtx {
  apiKey: string;
  hygiene: PromptHygiene;
  moderation: ModerateDeps;
}

async function applyOne(
  sb: SupabaseClient,
  plan: Plan,
  ctx: ApplyCtx,
  log: (rec: Record<string, unknown>) => Promise<void>,
): Promise<Outcome> {
  const id = plan.row.id;
  const fresh = await readRow(sb, id);
  if (!fresh) {
    await log({ id, action: 'skipped', reason: 'row_gone' });
    return 'skipped';
  }
  const elig = eligibility(fresh);
  if (!elig.ok) {
    await log({ id, action: 'skipped', reason: elig.reason });
    return 'skipped';
  }
  const name = objectPath(fresh);
  const variant = String((fresh.metadata?.soulcaster_sheet as { gender?: unknown })?.gender) === 'female' ? 'slim' : 'classic';

  let action: 'generated' | 'repointed';
  let portrait: Buffer;
  if (await objectExists(sb, 'portraits', name)) {
    action = 'repointed';
    portrait = await downloadObject(sb, 'portraits', name);
    // Rendered by an earlier run, maybe before the gate existed: check it too.
    const v = await moderatePortrait(portrait, ctx.moderation);
    if (v.blocked) {
      await log({ id, action: 'blocked', reason: 'existing_object_flagged', categories: v.categories, object: name });
      return 'blocked';
    }
  } else {
    action = 'generated';
    let clean: Buffer | null = null;
    for (let attempt = 1; attempt <= MAX_RENDERS && !clean; attempt++) {
      const raw = await renderPortrait(plan.prompt, plan.styleId, plan.gender, ctx.apiKey, ctx.hygiene);
      const candidate = await toCompliantPortraitPng(await zoomToCharacter(raw));
      // Throws when moderation cannot answer: the row fails, nothing uploaded.
      const v = await moderatePortrait(candidate, ctx.moderation);
      if (!v.blocked) clean = candidate;
      else await log({ id, action: 'moderation_flagged', attempt, styleId: plan.styleId, categories: v.categories });
    }
    if (!clean) {
      await log({ id, action: 'blocked', reason: 'flagged_every_render', renders: MAX_RENDERS, styleId: plan.styleId });
      return 'blocked';
    }
    portrait = clean;
    const { error } = await sb.storage
      .from('portraits')
      .upload(name, portrait, { contentType: 'image/png', cacheControl: PORTRAIT_CACHE_CONTROL, upsert: false });
    if (error) throw new Error(`portrait upload failed: ${error.message}`);
  }

  // Skin: only when the row still has none. Keep an object an earlier run left.
  let skinSha: string | null = null;
  if ((fresh.skin_source ?? 'none') === 'none') {
    let skin: Buffer;
    if (await objectExists(sb, 'skins', name)) {
      skin = await downloadObject(sb, 'skins', name);
    } else {
      // The cast paints from the zoom-cropped render; the stored portrait is that crop.
      skin = await paintSkin(portrait, variant);
      const { error } = await sb.storage.from('skins').upload(name, skin, { contentType: 'image/png', upsert: false });
      if (error) throw new Error(`skin upload failed: ${error.message}`);
    }
    skinSha = createHash('sha256').update(skin).digest('hex');
  }

  const patch = buildRowPatch(fresh, { skinSha256: skinSha, nowIso: new Date().toISOString() });
  let q = sb.from('characters').update(patch).eq('id', id).is('portrait_image', null);
  q = fresh.updated_at ? q.eq('updated_at', fresh.updated_at) : q;
  const { data, error } = await q.select('id');
  if (error) throw new Error(`row update failed: ${error.message}`);
  if (!data || data.length === 0) {
    // The owner's app wrote the row since we read it. The objects stay; a
    // re-run re-points the row without a new render.
    await log({ id, action: 'conflict', styleId: plan.styleId });
    return 'conflict';
  }
  await log({
    id,
    owner: fresh.owner,
    action,
    styleId: plan.styleId,
    artStyle: plan.artStyle,
    gender: plan.gender,
    portraitSha256: createHash('sha256').update(portrait).digest('hex'),
    skinSha256: skinSha,
    fields: Object.keys(patch),
  });
  return action;
}

/* ------------------------------------------------------------------------ */
/*  Main                                                                     */
/* ------------------------------------------------------------------------ */

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const sb = createClient(env('SUPABASE_URL', true)!, env('SUPABASE_SERVICE_ROLE_KEY', true)!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const apiKey = args.apply ? env('KUSART_API_KEY', true)! : '';
  const hygiene = args.apply ? await loadPromptHygiene() : null;
  const excluded = args.excludeFile ? parseIdList(await readFile(args.excludeFile, 'utf8')) : new Set<string>();
  if (args.excludeFile) console.log(`[regen] --exclude-file: ${excluded.size} ids never touched`);

  const rows = await loadCandidates(sb, args);
  const skipCounts: Record<string, number> = {};
  const eligible: CloudRow[] = [];
  for (const r of rows) {
    if (excluded.has(r.id.toLowerCase())) {
      skipCounts.excluded = (skipCounts.excluded ?? 0) + 1;
      continue;
    }
    const e = eligibility(r);
    if (e.ok) eligible.push(r);
    else skipCounts[e.reason] = (skipCounts[e.reason] ?? 0) + 1;
  }
  const owners = [...new Set(eligible.map((r) => r.owner))];
  const events = args.posthog ? await loadStyleEvents(owners, args.ids ? '2026-11-01T00:00:00Z' : args.from) : [];

  const plans: Plan[] = [];
  for (const r of eligible) {
    const p = planFor(r, events);
    if (p) plans.push(p);
    else skipCounts.no_prompt = (skipCounts.no_prompt ?? 0) + 1;
  }
  const selected = args.limit ? plans.slice(0, args.limit) : plans;

  // Storage state decides generate vs re-point (both modes, read only).
  const existing = new Set<string>();
  await runPool(selected, 8, async (p) => {
    if (await objectExists(sb, 'portraits', objectPath(p.row))) existing.add(p.row.id);
  });

  console.log(
    `[regen] window ${args.ids ? `ids(${args.ids.length})` : `${args.from} .. ${args.to}`}: ` +
      `${rows.length} rows without a portrait, ${plans.length} eligible (${owners.length} owners), ` +
      `skipped ${JSON.stringify(skipCounts)}`,
  );
  const styleCounts: Record<string, number> = {};
  for (const p of selected) {
    const k = `${p.artStyle ?? 'default'}/${p.gender}->${p.styleId}`;
    styleCounts[k] = (styleCounts[k] ?? 0) + 1;
  }
  console.log(`[regen] styles ${JSON.stringify(styleCounts)}`);
  console.log(`[regen] art_style known for ${selected.filter((p) => p.artStyle).length}/${selected.length}`);
  const renders = selected.filter((p) => !existing.has(p.row.id)).length;
  console.log(
    `[regen] ${args.apply ? 'APPLY' : 'DRY RUN'}: ${selected.length} selected` +
      `${args.limit ? ` (--limit ${args.limit})` : ''}, ${renders} renders, ${selected.length - renders} re-points`,
  );

  if (!args.apply) {
    for (const p of selected) {
      console.log(
        `  ${short(p.row.id)} owner ${short(p.row.owner)} ${p.row.created_at.slice(0, 16)} ` +
          `${p.gender.padEnd(6)} ${String(p.artStyle ?? 'default').padEnd(9)} style ${p.styleId.padEnd(3)} ` +
          `${existing.has(p.row.id) ? 'repoint' : 'generate'} prompt ${p.prompt.length}ch`,
      );
    }
    console.log('[regen] dry run: nothing written. Add --apply --limit N to run.');
    return;
  }

  // Default outside the repo: the log holds user ids.
  const logPath = args.log ?? path.join(homedir(), `portrait-regen-${new Date().toISOString().slice(0, 10)}.jsonl`);
  const log = async (rec: Record<string, unknown>): Promise<void> => {
    await appendFile(logPath, JSON.stringify({ at: new Date().toISOString(), ...rec }) + '\n');
  };
  const ctx: ApplyCtx = {
    apiKey,
    hygiene: hygiene!,
    moderation: {
      supabaseUrl: env('SUPABASE_URL', true)!,
      serviceKey: env('SUPABASE_SERVICE_ROLE_KEY', true)!,
      sexualScoreMax: parseSexualScoreMax(process.env.PORTRAIT_MOD_SEXUAL_SCORE),
    },
  };
  const tally: Record<Outcome, number> = { generated: 0, repointed: 0, skipped: 0, blocked: 0, conflict: 0, failed: 0 };
  let stop: string | null = null;
  await runPool(
    selected,
    args.concurrency,
    async (p, i) => {
      let outcome: Outcome;
      try {
        outcome = await applyOne(sb, p, ctx, log);
      } catch (err) {
        if (err instanceof StopBatch) stop = err.message;
        outcome = 'failed';
        await log({ id: p.row.id, action: 'failed', error: (err as Error).message.slice(0, 200) });
      }
      tally[outcome]++;
      console.log(`  [${i + 1}/${selected.length}] ${short(p.row.id)} ${outcome}`);
    },
    () => stop !== null,
  );
  if (stop) console.error(`[regen] STOPPED: ${stop}`);
  console.log(`[regen] done ${JSON.stringify(tally)} log ${logPath}`);
  if (tally.failed > 0 || stop) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`[regen] ${(err as Error).message}`);
  process.exitCode = 1;
});

