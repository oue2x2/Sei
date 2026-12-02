/**
 * regeneratePortrait orchestration (260909) — exercised with an injected
 * `generate` so no KusArt / network is touched. Also covers the pure prompt
 * builders it relies on.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8'),
    getSelectedStorageBackend: () => 'basic_text',
  },
  app: {
    getPath: (_n: string) => '/tmp/sei-default',
  },
}));
const capture = vi.fn();
vi.mock('./lazyAnalytics', () => ({
  loadAnalytics: async () => ({ capture }),
}));
vi.mock('./cloud/syncQueue', () => ({
  enqueueUpsert: vi.fn(async () => {}),
  enqueueDelete: vi.fn(async () => {}),
  processNext: vi.fn(async () => {}),
  kickDrain: vi.fn(),
}));

import { _setUserDataOverride, paths } from './paths';
import { saveCharacter } from './characterStore';
import { getPortraitVersions } from './portraitStore';
import { listPortraitVersionFilesOnDisk } from './portraitFiles';
import {
  assemblePortraitPrompt,
  buildRegenPortraitPrompt,
  generatePortraitPng,
  isPortraitBlocked,
  MALE_PORTRAIT_PREFIX,
  PORTRAIT_FRAMING_TAGS,
  PORTRAIT_RETRY_MIN_MS,
  PortraitBlockedError,
  portraitGeneratedProps,
  portraitLead,
  portraitOutcomeProps,
  shouldZoomPortrait,
  regeneratePortrait,
  renderPortraitWithRetry,
  resolveKusartStyleId,
} from './uniqueGeneration';
import type { Character } from '../shared/characterSchema';
import { MAX_PORTRAIT_REGENS, PORTRAIT_BLOCKED_COPY, PORTRAIT_GEN_FAILED_COPY } from '../shared/characterSchema';

const UUID_A = '550e8400-e29b-41d4-a716-446655440000';

// ── Minimal valid PNG (64x64 RGBA) with a per-tag marker chunk ─────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}
function png(tag: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(64, 0);
  ihdr.writeUInt32BE(64, 4);
  ihdr.writeUInt8(8, 8);
  ihdr.writeUInt8(6, 9);
  const raw = Buffer.alloc(64 * (1 + 64 * 4));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('tEXt', Buffer.from([tag])),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeChar(over: Partial<Character> = {}): Character {
  return {
    id: UUID_A,
    kind: 'custom',
    public_id: null,
    name: 'Mira',
    persona: { source: 'A wry cartographer with ink-stained fingers.', expanded: '' },
    is_default: false,
    shared: false,
    slug: null,
    metadata: {},
    created: '2026-05-21T00:00:00.000Z',
    last_launched: null,
    playtime_ms: 0,
    portrait_image: null,
    skin: { source: 'none', mojang_username: null, png_sha256: null, applied_at: null },
    username: null,
    description: 'a wry wood elf cartographer',
    ...over,
  };
}

const SHEET = {
  name: 'Anaya',
  gender: 'female',
  background: 'beastkin',
  personality: { tone: 'direct and candid — never flustered', values: [], quirks: [], fears: [] },
  image_prompt: 'A wolf-eared ranger with silver hair.',
};

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'sei-regen-'));
  _setUserDataOverride(tmp);
});
afterEach(async () => {
  _setUserDataOverride(null);
  await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('assemblePortraitPrompt', () => {
  it('appends the framing suffix, tone + beastkin clauses and strips dashes', () => {
    const p = assemblePortraitPrompt({ subject: 'A knight — armored.', tone: 'calm – steady', beastkin: true });
    expect(p.startsWith(`${portraitLead()}A knight, armored. One character, medium shot from the waist up.`)).toBe(true);
    expect(p).toContain('The entire head is fully visible and the top of the hair is inside the frame.');
    expect(p).not.toContain('empty space above the head');
    expect(p).toContain('convey: calm, steady.');
    expect(p).toContain('Beastkin: fully human face');
    expect(p).not.toMatch(/[—–]/);
  });
  it('omits the optional clauses when absent', () => {
    const p = assemblePortraitPrompt({ subject: 'A scholar' });
    expect(p).not.toContain('convey:');
    expect(p).not.toContain('Beastkin');
  });
  // Product call 261107: male portraits lead with booru tags so the
  // female-biased KusArt styles draw a (clothed) man.
  it('leads male prompts with the 1boy / male focus / fully clothed tags, then the framing tags', () => {
    const args = { subject: 'A wolf beastkin young man.', tone: 'sly', beastkin: true };
    const p = assemblePortraitPrompt({ ...args, gender: 'male' });
    expect(MALE_PORTRAIT_PREFIX).toBe('solo, 1boy, male focus, masculine, fully clothed, ');
    expect(p.startsWith(
      'solo, 1boy, male focus, masculine, fully clothed, upper body, cowboy shot, looking at viewer, facing viewer, adult. ' +
        'A wolf beastkin young man. One character',
    )).toBe(true);
  });
  // 261130 portrait QA: only 9% came out waist-up; every gender now leads
  // with the framing tags (the proxy adds the same ones for older clients).
  it('leads female, other and unspecified-gender prompts with the same framing tags', () => {
    const args = { subject: 'A fox beastkin woman — ranger.', tone: 'warm', beastkin: true };
    const plain = assemblePortraitPrompt(args);
    expect(assemblePortraitPrompt({ ...args, gender: 'female' })).toBe(plain);
    expect(assemblePortraitPrompt({ ...args, gender: 'other' })).toBe(plain);
    expect(plain).not.toContain('1boy');
    expect(PORTRAIT_FRAMING_TAGS).toBe('upper body, cowboy shot, looking at viewer, facing viewer, adult');
    expect(plain.startsWith(
      'solo, upper body, cowboy shot, looking at viewer, facing viewer, adult, fully clothed. A fox beastkin woman, ranger. One character',
    )).toBe(true);
  });
});

describe('shouldZoomPortrait', () => {
  it('skips the zoom crop for chibi (style 9) only', () => {
    expect(shouldZoomPortrait('9')).toBe(false);
    for (const id of ['13', '14', '15', '18', '19', '59', '208', '211']) {
      expect(shouldZoomPortrait(id)).toBe(true);
    }
  });
});

describe('resolveKusartStyleId', () => {
  it('keeps the female map unchanged', () => {
    expect(['chibi', 'anime', 'celshaded', 'cartoon', '3d', null].map((a) =>
      resolveKusartStyleId(a as never, 'female'))).toEqual(['9', '15', '14', '19', '18', '15']);
    expect(resolveKusartStyleId('3d', 'other')).toBe('18');
  });
  it('maps male 3d to 208 Soft-Hue Masculine (30 drew women), others unchanged', () => {
    expect(['chibi', 'anime', 'celshaded', 'cartoon', '3d', null].map((a) =>
      resolveKusartStyleId(a as never, 'male'))).toEqual(['9', '13', '211', '59', '208', '13']);
  });
});

describe('portraitGeneratedProps', () => {
  it('builds the shape-only analytics props', () => {
    expect(portraitGeneratedProps({ source: 'cast', gender: 'male', artStyle: '3d', styleId: '208' })).toEqual({
      source: 'cast', gender: 'male', art_style: '3d', style_id: '208', male_lead: true, ok: true, retried: false,
    });
    expect(portraitGeneratedProps({ source: 'regen', gender: 'female', artStyle: null, styleId: '15', error: 'network' })).toEqual({
      source: 'regen', gender: 'female', art_style: 'none', style_id: '15', male_lead: false, ok: false, error_class: 'network',
      retried: false,
    });
  });

  it('carries the content-check outcome of a render (261130)', () => {
    const base = { source: 'cast' as const, gender: 'female' as const, artStyle: 'anime' as const, styleId: '15' };
    const blocked = new PortraitBlockedError();
    expect(portraitOutcomeProps(base, { ok: false, error: blocked, blocked: true, retried: true })).toMatchObject({
      ok: false, error_class: 'generation_failed', reason: 'content_blocked', retried: true,
    });
    const healed = portraitOutcomeProps(base, { ok: true, png: png(1), retried: true });
    expect(healed).toMatchObject({ ok: true, retried: true });
    expect(healed).not.toHaveProperty('reason');
    const net = portraitOutcomeProps(base, { ok: false, error: new Error('fetch failed'), blocked: false, retried: true });
    expect(net).toMatchObject({ ok: false, error_class: 'network', retried: true });
    expect(net).not.toHaveProperty('reason');
  });
});

describe('renderPortraitWithRetry (261130)', () => {
  it('returns the first image without a retry', async () => {
    const attempt = vi.fn(async () => png(1));
    const r = await renderPortraitWithRetry(attempt);
    expect(r).toMatchObject({ ok: true, retried: false });
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('retries a blocked image once with a new render', async () => {
    const attempt = vi.fn<(timeoutMs: number) => Promise<Buffer>>();
    attempt.mockRejectedValueOnce(new PortraitBlockedError()).mockResolvedValueOnce(png(2));
    const r = await renderPortraitWithRetry(attempt);
    expect(r.ok).toBe(true);
    expect(r.retried).toBe(true);
    if (r.ok) expect(r.png.equals(png(2))).toBe(true);
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it('fails as blocked when the second image is blocked too, and never tries a third', async () => {
    const attempt = vi.fn(async (): Promise<Buffer> => {
      throw new PortraitBlockedError();
    });
    const r = await renderPortraitWithRetry(attempt);
    expect(r).toMatchObject({ ok: false, blocked: true, retried: true });
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it('does not retry any other failure', async () => {
    const attempt = vi.fn(async (): Promise<Buffer> => {
      throw new Error('image generation failed: HTTP 429 (/generate/portrait/create)');
    });
    const r = await renderPortraitWithRetry(attempt);
    expect(r).toMatchObject({ ok: false, blocked: false, retried: false });
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('reports a non-block failure on the retry as not blocked, but retried', async () => {
    const attempt = vi.fn<(timeoutMs: number) => Promise<Buffer>>();
    attempt.mockRejectedValueOnce(new PortraitBlockedError()).mockRejectedValueOnce(new Error('fetch failed'));
    const r = await renderPortraitWithRetry(attempt);
    expect(r).toMatchObject({ ok: false, blocked: false, retried: true });
  });

  it('sizes the retry to the remaining budget and skips it when too little is left', async () => {
    const attempt = vi.fn<(timeoutMs: number) => Promise<Buffer>>();
    attempt.mockRejectedValueOnce(new PortraitBlockedError()).mockResolvedValueOnce(png(3));
    const r = await renderPortraitWithRetry(attempt, { retryBudgetMs: () => 40_000 });
    expect(r.ok).toBe(true);
    expect(attempt.mock.calls.map((c) => c[0])).toEqual([60_000, 40_000]);

    const late = vi.fn(async (): Promise<Buffer> => {
      throw new PortraitBlockedError();
    });
    const r2 = await renderPortraitWithRetry(late, { retryBudgetMs: () => PORTRAIT_RETRY_MIN_MS - 1 });
    expect(r2).toMatchObject({ ok: false, blocked: true, retried: false });
    expect(late).toHaveBeenCalledTimes(1);
  });
});

describe('generatePortraitPng content check (261130)', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.useRealTimers();
  });
  const envelope = (data: Record<string, unknown>): Response =>
    new Response(JSON.stringify({ code: 0, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const BLOCKED = {
    task_id: 't1',
    status: 'FAILED',
    error_message: 'the image did not pass the content check, please try again',
    error_code: 'content_blocked',
  };

  it('throws PortraitBlockedError when /result answers a blocked task', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      calls.push(String(url));
      return String(url).endsWith('/create') ? envelope({ task_id: 't1', status: 'PENDING' }) : envelope(BLOCKED);
    }) as typeof fetch;
    const p = generatePortraitPng('prompt', '15', 'jwt', 'female').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2_500);
    const err = await p;
    expect(err).toBeInstanceOf(PortraitBlockedError);
    expect(isPortraitBlocked(err)).toBe(true);
    expect(calls.map((u) => u.replace(/^.*\/generate/, '/generate'))).toEqual([
      '/generate/portrait/create',
      '/generate/portrait/result',
    ]);
  });

  it('throws PortraitBlockedError when /create already answers a blocked task', async () => {
    globalThis.fetch = vi.fn(async () => envelope(BLOCKED)) as typeof fetch;
    await expect(generatePortraitPng('prompt', '15', 'jwt', 'female')).rejects.toBeInstanceOf(PortraitBlockedError);
  });

  it('keeps a FAILED task without error_code (older proxy) an ordinary failure', async () => {
    globalThis.fetch = vi.fn(async () =>
      envelope({ task_id: 't1', status: 'FAILED', error_message: 'task failed' }),
    ) as typeof fetch;
    const err = await generatePortraitPng('prompt', '15', 'jwt', 'female').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(isPortraitBlocked(err)).toBe(false);
  });
});

describe('buildRegenPortraitPrompt', () => {
  it('uses the soulcaster sheet verbatim (image_prompt + tone + beastkin + gender)', () => {
    const r = buildRegenPortraitPrompt(makeChar({ metadata: { soulcaster_sheet: SHEET } }));
    expect(r).not.toBeNull();
    expect(r!.gender).toBe('female');
    expect(r!.prompt.startsWith(`${portraitLead('female')}A wolf-eared ranger with silver hair. One character`)).toBe(true);
    expect(r!.prompt).toContain('direct and candid, never flustered');
    expect(r!.prompt).toContain('Beastkin:');
  });
  it('adds the male lead for a male sheet', () => {
    const r = buildRegenPortraitPrompt(makeChar({ metadata: { soulcaster_sheet: { ...SHEET, gender: 'male' } } }));
    expect(r!.gender).toBe('male');
    expect(r!.prompt.startsWith(`${portraitLead('male')}A wolf-eared ranger with silver hair. One character`)).toBe(true);
    expect(r!.prompt.startsWith(MALE_PORTRAIT_PREFIX)).toBe(true);
  });
  it('falls back to name + description + persona source for hand-made characters', () => {
    const r = buildRegenPortraitPrompt(makeChar());
    expect(r!.gender).toBe('other');
    expect(r!.prompt).toContain('A character portrait of Mira. a wry wood elf cartographer');
    expect(r!.prompt).toContain('ink-stained fingers');
    expect(r!.prompt).toContain('One character, medium shot from the waist up.');
  });
  it('returns null when there is nothing to describe', () => {
    expect(buildRegenPortraitPrompt(makeChar({ name: ' ', description: null, persona: { source: '', expanded: '' } }))).toBeNull();
  });
});

describe('regeneratePortrait', () => {
  it('returns not_found for an unknown character without generating', async () => {
    const generate = vi.fn(async () => png(1));
    const r = await regeneratePortrait({ characterId: UUID_A, jwt: 'jwt', generate });
    expect(r).toMatchObject({ ok: false, code: 'not_found' });
    expect(generate).not.toHaveBeenCalled();
  });

  it('returns not_signed_in when there is no JWT (any backend mode)', async () => {
    await saveCharacter(makeChar());
    const generate = vi.fn(async () => png(1));
    const r = await regeneratePortrait({ characterId: UUID_A, jwt: null, generate });
    expect(r).toMatchObject({ ok: false, code: 'not_signed_in' });
    expect(generate).not.toHaveBeenCalled();
  });

  it('generates from the sheet prompt, snapshots the original, stores v2 and counts the regen', async () => {
    await saveCharacter(makeChar({ metadata: { soulcaster_sheet: SHEET }, portrait_image: `${UUID_A}.png` }));
    await mkdir(paths.portraitsDir(), { recursive: true });
    const original = png(0);
    await writeFile(paths.portraitPath(UUID_A), original);
    const fresh = png(7);
    const generate = vi.fn(async (_prompt: string, _style: string, _jwt: string, _gender: string) => fresh);

    const r = await regeneratePortrait({ characterId: UUID_A, jwt: 'jwt-123', generate });

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(generate).toHaveBeenCalledTimes(1);
    const [prompt, styleId, jwt, gender] = generate.mock.calls[0];
    expect(prompt).toContain('A wolf-eared ranger');
    // The sheet's gender rides along so the proxy can pick its curated
    // negative (261107); a female sheet gets no male lead.
    expect(gender).toBe('female');
    expect(prompt).not.toContain('1boy');
    expect(typeof styleId).toBe('string');
    expect(jwt).toBe('jwt-123');
    expect(r.state.regenCount).toBe(1);
    expect(r.state.active).toBe(`${UUID_A}-v2.png`);
    expect(r.state.versions.map((v) => v.source)).toEqual(['original', 'regen']);
    expect((await readFile(paths.portraitPath(UUID_A))).equals(fresh)).toBe(true);
    expect(await listPortraitVersionFilesOnDisk(UUID_A)).toEqual([`${UUID_A}-v1.png`, `${UUID_A}-v2.png`]);
  });

  it('maps a generator failure to network / generation_failed without storing anything', async () => {
    await saveCharacter(makeChar());
    const r1 = await regeneratePortrait({
      characterId: UUID_A,
      jwt: 'jwt',
      generate: async () => {
        throw new Error('fetch failed');
      },
    });
    expect(r1).toMatchObject({ ok: false, code: 'network' });
    const r2 = await regeneratePortrait({
      characterId: UUID_A,
      jwt: 'jwt',
      generate: async () => {
        throw new Error('image generation failed: task failed');
      },
    });
    expect(r2).toMatchObject({ ok: false, code: 'generation_failed' });
    expect(await listPortraitVersionFilesOnDisk(UUID_A)).toEqual([]);
    expect((await getPortraitVersions(UUID_A)).regenCount).toBe(0);
  });

  it('a blocked image is retried once and the second image is stored (261130)', async () => {
    capture.mockClear();
    await saveCharacter(makeChar());
    const generate = vi.fn<(p: string, s: string, j: string, g: string, t?: number) => Promise<Buffer>>();
    generate.mockRejectedValueOnce(new PortraitBlockedError()).mockResolvedValueOnce(png(5));
    const r = await regeneratePortrait({ characterId: UUID_A, jwt: 'jwt', generate });
    expect(r.ok).toBe(true);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(typeof generate.mock.calls[1][4]).toBe('number');
    await vi.waitFor(() => expect(capture).toHaveBeenCalled());
    expect(capture).toHaveBeenCalledWith('portrait_generated', expect.objectContaining({ ok: true, retried: true }));
  });

  it('blocked twice: one short friendly line, no doubled prefix, nothing stored (261130)', async () => {
    capture.mockClear();
    await saveCharacter(makeChar());
    const generate = vi.fn(async (): Promise<Buffer> => {
      throw new PortraitBlockedError();
    });
    const r = await regeneratePortrait({ characterId: UUID_A, jwt: 'jwt', generate });
    expect(r).toEqual({ ok: false, code: 'content_blocked', message: PORTRAIT_BLOCKED_COPY });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(await listPortraitVersionFilesOnDisk(UUID_A)).toEqual([]);
    expect((await getPortraitVersions(UUID_A)).regenCount).toBe(0);
    await vi.waitFor(() => expect(capture).toHaveBeenCalled());
    expect(capture).toHaveBeenCalledTimes(1);
    const props = capture.mock.calls[0][1] as Record<string, unknown>;
    expect(props).toMatchObject({ ok: false, reason: 'content_blocked', retried: true, source: 'regen' });
    expect(JSON.stringify(props)).not.toContain('cartographer');
  });

  it('other failures show the generic line, never the raw vendor text', async () => {
    await saveCharacter(makeChar());
    const r = await regeneratePortrait({
      characterId: UUID_A,
      jwt: 'jwt',
      generate: async () => {
        throw new Error('image generation failed: kusart code 50001 internal');
      },
    });
    expect(r).toEqual({ ok: false, code: 'generation_failed', message: PORTRAIT_GEN_FAILED_COPY });
  });

  it('refuses past MAX_PORTRAIT_REGENS without calling the generator', async () => {
    await saveCharacter(makeChar({ metadata: { portrait_regen_count: MAX_PORTRAIT_REGENS } }));
    const generate = vi.fn(async () => png(1));
    const r = await regeneratePortrait({ characterId: UUID_A, jwt: 'jwt', generate });
    expect(r).toMatchObject({ ok: false, code: 'limit' });
    expect(generate).not.toHaveBeenCalled();
  });

  it('the cap holds across successive successful regens', async () => {
    await saveCharacter(makeChar());
    for (let i = 1; i <= MAX_PORTRAIT_REGENS; i++) {
      const r = await regeneratePortrait({ characterId: UUID_A, jwt: 'jwt', generate: async () => png(i) });
      expect(r.ok).toBe(true);
    }
    const r = await regeneratePortrait({ characterId: UUID_A, jwt: 'jwt', generate: async () => png(9) });
    expect(r).toMatchObject({ ok: false, code: 'limit' });
    expect((await getPortraitVersions(UUID_A)).regenCount).toBe(MAX_PORTRAIT_REGENS);
  });
});
