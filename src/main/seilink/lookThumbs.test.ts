/**
 * 261207: the WorldLink avatar menu's previews. What is on disk is used
 * first (her face set's neutral frame), a library portrait is downloaded at
 * most once per content rev, her card image is never fetched here, and the
 * cache stays small.
 */
import { mkdtemp, readdir, rm, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AvatarItem } from '../../shared/avatarLibrary';
import type { FacepackManifest } from '../../shared/facepack';
import { LookThumbs, lookRef, neutralStillPath, sniffThumbMime, THUMB_KEEP, type LookThumbDeps } from './lookThumbs';

const CHAR = 'bbf5b66f-2f0f-4918-a953-a2cf66d5a586';
const CHIBI = '11111111-1111-4111-8111-111111111111';
const ADULT = '22222222-2222-4222-8222-222222222222';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9]);
const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const WEBP = new Uint8Array([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP'), 7, 7]);
const AVIF = new Uint8Array([0, 0, 0, 0x1c, ...ascii('ftyp'), ...ascii('avif'), 5, 5]);

function manifest(over: Partial<FacepackManifest> = {}): FacepackManifest {
  return {
    format: 'sei-facepack',
    version: 1,
    character: 'Sui',
    canvas: [512, 512],
    poses: { c: 'front', l1: 'left' },
    default_expression: 'neutral',
    default_pose: 'c',
    expressions: {
      happy: { poses: { c: { base: 'frames/happy/c.avif' } } },
      neutral: { poses: { l1: { base: 'frames/neutral/l1.avif' }, c: { base: 'frames/neutral/c.avif' } } },
    },
    ...over,
  };
}

function row(over: Partial<AvatarItem>): AvatarItem {
  return {
    id: ADULT,
    kind: 'portrait',
    source: 'upload',
    name: 'Sui',
    sha256: null,
    rev: 'b'.repeat(32),
    bytes: 1,
    mime: 'image/png',
    is_public: true,
    is_default: true,
    sort_order: 0,
    moderation: 'clean',
    shareable: true,
    url: 'https://storage.example/adult.png?token=x',
    created_at: '',
    ...over,
  };
}

const ADULT_ROW = row({});
const CHIBI_ROW = row({ id: CHIBI, source: 'card', name: 'Chibi', rev: 'a'.repeat(32), url: 'https://storage.example/chibi.png?token=y' });

let dir: string;
let deps: LookThumbDeps & {
  current: { packId: string; ref: string | null } | null;
  online: () => boolean;
};
let download: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'sei-lookthumbs-'));
  download = vi.fn(async () => PNG);
  deps = {
    current: null,
    dir: () => dir,
    currentPack: async () => deps.current,
    manifest: async () => manifest(),
    packFile: async (_id, rel) => (rel === 'frames/neutral/c.avif' ? AVIF : null),
    cutout: async () => null,
    item: async (_c, id) => [ADULT_ROW, CHIBI_ROW].find((a) => a.id === id) ?? null,
    download: download as unknown as LookThumbDeps['download'],
    shrink: () => new Uint8Array([...PNG, 42]),
    online: () => true,
  };
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('neutralStillPath', () => {
  it('takes the default expression and pose', () => {
    expect(neutralStillPath(manifest())).toBe('frames/neutral/c.avif');
  });
  it('falls back to neutral, the front pose, then the first of each', () => {
    expect(neutralStillPath(manifest({ default_expression: 'gone', default_pose: undefined }))).toBe('frames/neutral/c.avif');
    expect(
      neutralStillPath(manifest({ default_expression: undefined, default_pose: undefined, expressions: { smile: { poses: { r1: { base: 'a.webp' } } } } })),
    ).toBe('a.webp');
    expect(neutralStillPath(manifest({ expressions: {} }))).toBeNull();
  });
});

describe('sniffThumbMime', () => {
  it('knows PNG, JPEG, WebP and AVIF, nothing else', () => {
    expect(sniffThumbMime(PNG)).toBe('image/png');
    expect(sniffThumbMime(JPEG)).toBe('image/jpeg');
    expect(sniffThumbMime(WEBP)).toBe('image/webp');
    expect(sniffThumbMime(AVIF)).toBe('image/avif');
    expect(sniffThumbMime(new Uint8Array(ascii('<svg>')))).toBeNull();
  });
});

describe('LookThumbs', () => {
  it('shows her one Sei avatar from the face set on disk', async () => {
    deps.current = { packId: 'an-x', ref: 'portrait.png||' };
    const t = await new LookThumbs(deps).thumb(CHAR, null);
    expect(t).toEqual({ bytes: AVIF, mime: 'image/avif', source: 'face' });
    expect(await readdir(dir)).toEqual([]);
  });

  it('shows her one Sei avatar from the cloud cut-out, else nothing (the renderer uses her card picture)', async () => {
    expect(await new LookThumbs(deps).thumb(CHAR, null)).toBeNull();
    deps.cutout = async () => PNG;
    expect(await new LookThumbs(deps).thumb(CHAR, null)).toEqual({ bytes: PNG, mime: 'image/png', source: 'cutout' });
  });

  it("uses the face set for the look it was installed for, and keeps that still for later", async () => {
    deps.current = { packId: 'an-x', ref: lookRef(ADULT_ROW) };
    const thumbs = new LookThumbs(deps);
    expect((await thumbs.thumb(CHAR, ADULT))?.source).toBe('face');
    expect(await readdir(dir)).toEqual([`${ADULT_ROW.rev}.face.avif`]);
    // She switched to her chibi look: the adult look keeps its face still, no download.
    deps.current = { packId: 'an-y', ref: lookRef(CHIBI_ROW) };
    expect(await thumbs.thumb(CHAR, ADULT)).toEqual({ bytes: AVIF, mime: 'image/avif', source: 'face' });
    expect(download).not.toHaveBeenCalled();
  });

  it('never downloads her card image (the renderer shows her card picture)', async () => {
    deps.current = { packId: 'an-x', ref: lookRef(ADULT_ROW) };
    expect(await new LookThumbs(deps).thumb(CHAR, CHIBI)).toBeNull();
    expect(download).not.toHaveBeenCalled();
  });

  it('downloads another library portrait once, shrunk, then serves it from the cache', async () => {
    const thumbs = new LookThumbs(deps);
    const [a, b] = await Promise.all([thumbs.thumb(CHAR, ADULT), thumbs.thumb(CHAR, ADULT)]);
    expect(a?.source).toBe('portrait');
    expect(a?.mime).toBe('image/png');
    expect(a?.bytes.at(-1)).toBe(42);
    expect(b).toEqual(a);
    expect(await new LookThumbs(deps).thumb(CHAR, ADULT)).toEqual(a);
    expect(download).toHaveBeenCalledTimes(1);
    expect(download.mock.calls[0][0]).toBe(ADULT_ROW.url);
  });

  it('a face still replaces a cached portrait still, never the other way', async () => {
    const thumbs = new LookThumbs(deps);
    await thumbs.thumb(CHAR, ADULT);
    deps.current = { packId: 'an-x', ref: lookRef(ADULT_ROW) };
    await thumbs.thumb(CHAR, ADULT);
    expect(await readdir(dir)).toEqual([`${ADULT_ROW.rev}.face.avif`]);
  });

  it('caches a picture it cannot shrink as is when small, and skips a huge one', async () => {
    deps.shrink = () => null;
    download.mockResolvedValueOnce(WEBP);
    expect(await new LookThumbs(deps).thumb(CHAR, ADULT)).toEqual({ bytes: WEBP, mime: 'image/webp', source: 'portrait' });
    await rm(dir, { recursive: true, force: true });
    const big = new Uint8Array(4 * 1024 * 1024);
    big.set(PNG);
    download.mockResolvedValueOnce(big);
    expect(await new LookThumbs(deps).thumb(CHAR, ADULT)).toBeNull();
  });

  it('answers null offline, for unknown or model rows, bad ids, and on errors', async () => {
    deps.online = () => false;
    expect(await new LookThumbs(deps).thumb(CHAR, ADULT)).toBeNull();
    deps.online = () => true;
    expect(await new LookThumbs(deps).thumb(CHAR, '99999999-9999-4999-8999-999999999999')).toBeNull();
    deps.item = async () => row({ kind: 'live2d' });
    expect(await new LookThumbs(deps).thumb(CHAR, ADULT)).toBeNull();
    expect(await new LookThumbs(deps).thumb('../etc', null)).toBeNull();
    deps.item = async () => ADULT_ROW;
    download.mockRejectedValueOnce(new Error('net'));
    expect(await new LookThumbs({ ...deps, log: () => {} }).thumb(CHAR, ADULT)).toBeNull();
    download.mockResolvedValueOnce(new Uint8Array(ascii('<html>')));
    expect(await new LookThumbs(deps).thumb(CHAR, ADULT)).toBeNull();
  });

  it(`keeps the newest ${THUMB_KEEP} cached previews`, async () => {
    const thumbs = new LookThumbs(deps);
    const revs = Array.from({ length: THUMB_KEEP + 3 }, (_, i) => i.toString(16).padStart(32, '0'));
    for (const [i, rev] of revs.entries()) {
      deps.item = async () => row({ rev });
      await thumbs.thumb(CHAR, ADULT);
      // Distinct ages: the first ones are the oldest.
      const t = new Date(Date.UTC(2026, 0, 1) + i * 1000);
      await utimes(path.join(dir, `${rev}.portrait.png`), t, t);
    }
    const left = await readdir(dir);
    expect(left).toHaveLength(THUMB_KEEP);
    expect(left).not.toContain(`${revs[0]}.portrait.png`);
    expect(left).toContain(`${revs.at(-1)}.portrait.png`);
  });
});
