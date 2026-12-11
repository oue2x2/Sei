/**
 * Downloading a Velopack Setup.exe named by setup.<channel>.json, shared by
 * the NSIS migration (velopackMigration.ts) and the self-repair
 * (velopackRepair.ts): size and sha256 checked while it streams, and a
 * re-check of the same bytes before a retried start.
 */
import { net } from 'electron';
import { createHash, type Hash } from 'node:crypto';
import { createWriteStream, statSync, statfsSync, type BigIntStats } from 'node:fs';
import { open, rename, rm, type FileHandle } from 'node:fs/promises';
import type { SetupManifest } from './velopackMigrationPolicy';

const DOWNLOAD_TIMEOUT_MS = 20 * 60 * 1000;

/** Free bytes on the volume holding `dir`, or null when unknown. */
export function freeBytes(dir: string): number | null {
  try {
    const s = statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

/**
 * Hashes a partial download left by an earlier launch into `hash` and returns
 * its length, or 0 (file removed) when it cannot be a prefix of the Setup.
 * A file of the full size whose hash matches is returned as complete.
 */
async function resumeFrom(part: string, m: SetupManifest, hash: Hash): Promise<number> {
  let fh: FileHandle | null = null;
  try {
    fh = await open(part, 'r');
    const { size } = await fh.stat();
    if (size <= 0 || size > m.size) throw new Error('not a prefix');
    const buf = Buffer.alloc(1 << 20);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
    }
    return size;
  } catch {
    await fh?.close().catch(() => {});
    fh = null;
    await rm(part, { force: true }).catch(() => {});
    return 0;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** The first byte a 206 answer carries (`Content-Range: bytes 100-199/200`), or null. */
export function contentRangeStart(header: string | null): number | null {
  const r = /^bytes\s+(\d+)-\d+\/(\d+|\*)$/i.exec((header ?? '').trim());
  return r ? Number(r[1]) : null;
}

/**
 * Downloads to `dest`, checking size and sha256. Throws on any mismatch.
 *
 * With `resume` (the NSIS migration, 261207) the bytes go to `<dest>.part`,
 * which stays when the download is cut short (Sei quit, the network dropped),
 * and the next call asks only for the rest (HTTP Range) and renames it to
 * `dest` once the whole file checks out. A server that answers the range
 * with the whole file (200) starts it over. Returns how many bytes came from
 * an earlier part.
 */
export async function downloadSetup(
  url: string,
  dest: string,
  m: SetupManifest,
  onProgress?: (bytes: number) => void,
  opts: { resume?: boolean } = {},
): Promise<{ resumedBytes: number }> {
  const target = opts.resume ? `${dest}.part` : dest;
  let hash = createHash('sha256');
  let offset = opts.resume ? await resumeFrom(target, m, hash) : 0;
  if (offset > 0 && offset === m.size && hash.copy().digest('hex') === m.sha256) {
    // Complete already (the rename was all that was missing).
    await rename(target, dest);
    return { resumedBytes: offset };
  }
  if (offset >= m.size) {
    // The full length but the wrong bytes: start over.
    await rm(target, { force: true }).catch(() => {});
    hash = createHash('sha256');
    offset = 0;
  }
  const res = await net.fetch(url, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    ...(offset > 0 ? { headers: { Range: `bytes=${offset}-` }, cache: 'no-store' as const } : {}),
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  if (offset > 0 && res.status === 206) {
    if (contentRangeStart(res.headers.get('content-range')) !== offset) {
      void res.body.cancel().catch(() => {});
      await rm(target, { force: true }).catch(() => {});
      throw new Error('range answer does not continue the partial download');
    }
  } else if (offset > 0) {
    // The whole file instead of the range: begin again.
    hash = createHash('sha256');
    offset = 0;
  }
  const resumedBytes = offset;
  const out = createWriteStream(target, { flags: offset > 0 ? 'a' : 'w' });
  // A write error (disk full, antivirus locking the new .exe) must reject this
  // download: with no listener it is an uncaught exception in main, and the
  // drain wait below would never resolve.
  const failed: { error: Error | null } = { error: null };
  out.on('error', (err) => {
    failed.error = err;
  });
  let size = offset;
  const reader = res.body.getReader();
  try {
    for (;;) {
      if (failed.error) throw failed.error;
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > m.size) throw new Error('larger than the manifest says');
      hash.update(value);
      onProgress?.(size);
      if (!out.write(value)) {
        await new Promise<void>((r) => {
          out.once('drain', () => r());
          out.once('error', () => r());
        });
      }
    }
  } catch (err) {
    void reader.cancel().catch(() => {});
    throw err;
  } finally {
    if (!out.destroyed) {
      await new Promise<void>((r) => {
        out.once('error', () => r());
        out.end(() => r());
      });
    }
    // end()'s callback fires on 'finish', BEFORE the stream closes its file
    // handle (that runs on the thread pool, and an antivirus scanning on
    // close slows it). Windows will not start an image while a write handle
    // is open on it: Setup started a moment later failed with spawn EBUSY
    // (velopack-update.yml migrate, 261031 and 261101). Wait for the close.
    if (!out.closed) await new Promise<void>((r) => out.once('close', () => r()));
  }
  if (failed.error) throw failed.error;
  const digest = hash.digest('hex');
  if (size !== m.size || digest !== m.sha256) {
    // A complete file with the wrong bytes is no prefix to resume from.
    if (opts.resume && size >= m.size) await rm(target, { force: true }).catch(() => {});
    if (size !== m.size) throw new Error(`size ${size}, expected ${m.size}`);
    throw new Error(`sha256 ${digest.slice(0, 12)}, expected ${m.sha256.slice(0, 12)}`);
  }
  if (opts.resume) await rename(target, dest);
  return { resumedBytes };
}

/**
 * Before a RETRIED Setup start: null when `file` still holds the bytes that
 * were checked (their sha256 matched the feed, and on a signed build those
 * same bytes passed the Authenticode check, so an equal hash needs no second
 * PowerShell run), else why not. Hashes through one handle, then checks the
 * file did not change during the hash and that the path still names that
 * same file, so a swap or a rewrite while it was busy is caught. The last
 * check is a synchronous stat, and spawnWhenFree starts Setup in the same
 * turn this resolves in.
 */
export async function setupUnchanged(file: string, m: SetupManifest): Promise<string | null> {
  let fh: FileHandle | null = null;
  let before: BigIntStats;
  let after: BigIntStats;
  const hash = createHash('sha256');
  try {
    fh = await open(file, 'r');
    before = await fh.stat({ bigint: true });
    const buf = Buffer.alloc(1 << 20);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
    }
    after = await fh.stat({ bigint: true });
  } catch (err) {
    return `setup unreadable after its check: ${(err as Error).message}`;
  } finally {
    // Closed before the start: a read handle would not block it, but the
    // path check below must be the last thing before spawn.
    await fh?.close().catch(() => {});
  }
  if (hash.digest('hex') !== m.sha256 || after.size !== BigInt(m.size)) return 'setup changed after its check';
  let named: BigIntStats;
  try {
    named = statSync(file, { bigint: true });
  } catch (err) {
    return `setup unreadable after its check: ${(err as Error).message}`;
  }
  const same =
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    named.ino === after.ino &&
    named.dev === after.dev &&
    named.size === after.size &&
    named.mtimeNs === after.mtimeNs;
  return same ? null : 'setup changed after its check';
}
