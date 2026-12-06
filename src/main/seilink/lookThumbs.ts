/**
 * WorldLink avatar menu previews (261207, product call 261207: "show a
 * preview of the avatar in the menu, right now it's a silhouette icon").
 *
 * One small still per Sei look, from what is already here before anything
 * new is downloaded (no AI work, no pack downloads for a preview):
 *
 *  1. her face set on disk, when it is the look asked for: the neutral
 *     expression's front base frame (one file of the pack, already local).
 *     For a library look it is also kept in the thumb cache, so the preview
 *     stays the same after she switches away from that look.
 *  2. the thumb cache (`<anima dir>/thumbs/<rev>.<source>.<ext>`, keyed by the
 *     library row's opaque `rev`, newest THUMB_KEEP kept).
 *  3. her cloud cut-out (the one Sei look of a character without library
 *     looks), while it is still of her current picture.
 *  4. a library portrait that is not her card image: that row's picture,
 *     downloaded once through its signed URL, shrunk to THUMB_HEIGHT px and
 *     cached. Her card image is not fetched here: the renderer already shows
 *     it (portraitSrc) on every card.
 *
 * Null means none of these: the menu falls back to her card picture, then
 * to the silhouette.
 */
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AvatarItem } from '../../shared/avatarLibrary';
import type { FacepackManifest } from '../../shared/facepack';
import type { SeilinkLookThumb, SeilinkLookThumbSource } from '../../shared/seilinkLooks';

/** Previews are drawn about 90 css px tall; this covers a 2x display with room to crop. */
export const THUMB_HEIGHT = 256;
/** Cached previews kept (newest first). Each is tens of KB. */
export const THUMB_KEEP = 48;
/** A library portrait is at most the proxy's image cap; never read more for a preview. */
export const THUMB_DOWNLOAD_MAX_BYTES = 12 * 1024 * 1024;
/** A picture that could not be shrunk here (WebP on some systems) is cached as is up to this size. */
export const THUMB_RAW_MAX_BYTES = 3 * 1024 * 1024;

const ID_RE = /^[0-9a-z_-]{1,64}$/i;
const REV_RE = /^[0-9a-f]{16,64}$/;
const FILE_RE = /^([0-9a-f]{16,64})\.(face|portrait)\.(png|webp|avif|jpg)$/;

export interface LookThumbDeps {
  /** The cache dir (created on first write). */
  dir(): string;
  /** Her face set on disk and the look ref it was installed for (anima index `portrait_ref`). */
  currentPack(characterId: string): Promise<{ packId: string; ref: string | null } | null>;
  manifest(packId: string): Promise<FacepackManifest | null>;
  packFile(packId: string, rel: string): Promise<Uint8Array | null>;
  /** Her cloud cut-out PNG while it is of her current picture, else null. */
  cutout(characterId: string): Promise<Uint8Array | null>;
  /** The library row, from the cached list (no network when the list is fresh). */
  item(characterId: string, avatarId: string): Promise<AvatarItem | null>;
  download(url: string, maxBytes: number): Promise<Uint8Array>;
  /** Shrink a PNG/JPEG to THUMB_HEIGHT; null when it cannot be decoded here. */
  shrink(bytes: Uint8Array, height: number): Uint8Array | null;
  online(): boolean;
  log?(line: string): void;
}

/** The anima ref a library look's face set is installed under (AnimaClient.refFor). */
export function lookRef(item: Pick<AvatarItem, 'id' | 'rev'>): string {
  return `avatar:${item.id}:${item.rev}`;
}

/** Image type from the first bytes (PNG, JPEG, WebP, AVIF), or null. */
export function sniffThumbMime(b: Uint8Array): SeilinkLookThumb['mime'] | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  const ascii = (from: number, to: number): string => String.fromCharCode(...b.subarray(from, to));
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (b.length >= 12 && ascii(4, 8) === 'ftyp' && /^avi[fs]$/.test(ascii(8, 12))) return 'image/avif';
  return null;
}

const EXT: Record<SeilinkLookThumb['mime'], string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/avif': 'avif' };
const MIME: Record<string, SeilinkLookThumb['mime']> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', avif: 'image/avif' };

/**
 * The pack file that shows her at rest: the default (else neutral, else
 * first) expression's default (else front, else first) pose's base frame.
 */
export function neutralStillPath(m: FacepackManifest): string | null {
  const exprs = m.expressions ?? {};
  const names = Object.keys(exprs);
  const e = [m.default_expression, 'neutral', names[0]].find((n): n is string => !!n && !!exprs[n]);
  if (!e) return null;
  const poses = exprs[e].poses ?? {};
  const pn = Object.keys(poses);
  const p = [m.default_pose, 'c', pn[0]].find((n): n is string => !!n && !!poses[n]);
  const base = p ? poses[p]?.base : null;
  return typeof base === 'string' && base ? base : null;
}

export class LookThumbs {
  private readonly flights = new Map<string, Promise<SeilinkLookThumb | null>>();

  constructor(private readonly d: LookThumbDeps) {}

  /** The preview for one Sei look: `avatarId` null = her one Sei avatar (no library looks). Never throws. */
  thumb(characterId: string, avatarId: string | null): Promise<SeilinkLookThumb | null> {
    if (!ID_RE.test(characterId) || (avatarId !== null && !ID_RE.test(avatarId))) return Promise.resolve(null);
    const key = `${characterId}|${avatarId ?? ''}`;
    const live = this.flights.get(key);
    if (live) return live;
    const run = this.resolve(characterId, avatarId)
      .catch((err) => {
        this.d.log?.(`[seilink] look preview failed (${(err as Error).message})`);
        return null;
      })
      .finally(() => this.flights.delete(key));
    this.flights.set(key, run);
    return run;
  }

  private async resolve(characterId: string, avatarId: string | null): Promise<SeilinkLookThumb | null> {
    let item: AvatarItem | null = null;
    if (avatarId) {
      item = await this.d.item(characterId, avatarId).catch(() => null);
      if (!item || item.kind !== 'portrait' || !REV_RE.test(item.rev)) return null;
    }
    // 1. Her face set on disk, when it is this look.
    const cur = await this.d.currentPack(characterId).catch(() => null);
    if (cur && (!item || cur.ref === lookRef(item))) {
      const still = await this.still(cur.packId);
      if (still) {
        if (item) await this.save(item.rev, still).catch(() => {});
        return still;
      }
    }
    if (!item) {
      // 3. Her one Sei look without a face set: the cloud cut-out the room draws.
      const png = await this.d.cutout(characterId).catch(() => null);
      return png && sniffThumbMime(png) === 'image/png' ? { bytes: png, mime: 'image/png', source: 'cutout' } : null;
    }
    // 2. Cached.
    const hit = await this.load(item.rev);
    if (hit) return hit;
    // 4. Another library portrait: its picture, once. The card image is already on screen (renderer).
    if (item.source === 'card' || !item.url || !this.d.online()) return null;
    const raw = await this.d.download(item.url, THUMB_DOWNLOAD_MAX_BYTES);
    const mime = sniffThumbMime(raw);
    if (!mime) return null;
    const small = mime === 'image/png' || mime === 'image/jpeg' ? this.d.shrink(raw, THUMB_HEIGHT) : null;
    const thumb: SeilinkLookThumb | null = small
      ? { bytes: small, mime: 'image/png', source: 'portrait' }
      : raw.byteLength <= THUMB_RAW_MAX_BYTES
        ? { bytes: raw, mime, source: 'portrait' }
        : null;
    if (thumb) await this.save(item.rev, thumb).catch(() => {});
    return thumb;
  }

  private async still(packId: string): Promise<SeilinkLookThumb | null> {
    const m = await this.d.manifest(packId).catch(() => null);
    const rel = m ? neutralStillPath(m) : null;
    if (!rel) return null;
    const bytes = await this.d.packFile(packId, rel).catch(() => null);
    const mime = bytes ? sniffThumbMime(bytes) : null;
    return bytes && mime ? { bytes, mime, source: 'face' } : null;
  }

  private async load(rev: string): Promise<SeilinkLookThumb | null> {
    let names: string[];
    try {
      names = await readdir(this.d.dir());
    } catch {
      return null;
    }
    const name = names.find((n) => FILE_RE.exec(n)?.[1] === rev);
    if (!name) return null;
    const [, , source, ext] = FILE_RE.exec(name)!;
    const file = path.join(this.d.dir(), name);
    try {
      const bytes = new Uint8Array(await readFile(file));
      const now = new Date();
      await utimes(file, now, now).catch(() => {});
      return { bytes, mime: MIME[ext], source: source as SeilinkLookThumbSource };
    } catch {
      return null;
    }
  }

  private async save(rev: string, t: SeilinkLookThumb): Promise<void> {
    const dir = this.d.dir();
    await mkdir(dir, { recursive: true });
    const name = `${rev}.${t.source}.${EXT[t.mime]}`;
    const names = await readdir(dir).catch(() => [] as string[]);
    // One file per rev: a face still replaces a portrait one (and is never replaced by it).
    const old = names.filter((n) => FILE_RE.exec(n)?.[1] === rev);
    if (old.includes(name)) return;
    if (t.source === 'portrait' && old.some((n) => FILE_RE.exec(n)?.[2] === 'face')) return;
    const tmp = path.join(dir, `.${name}.${process.pid}.tmp`);
    await writeFile(tmp, t.bytes);
    await rename(tmp, path.join(dir, name));
    for (const n of old) await rm(path.join(dir, n), { force: true }).catch(() => {});
    await this.prune(dir);
  }

  private async prune(dir: string): Promise<void> {
    const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => FILE_RE.test(n));
    if (names.length <= THUMB_KEEP) return;
    const dated = await Promise.all(
      names.map(async (n) => ({ n, t: await stat(path.join(dir, n)).then((s) => s.mtimeMs, () => 0) })),
    );
    dated.sort((a, b) => b.t - a.t);
    for (const { n } of dated.slice(THUMB_KEEP)) await rm(path.join(dir, n), { force: true }).catch(() => {});
  }
}
