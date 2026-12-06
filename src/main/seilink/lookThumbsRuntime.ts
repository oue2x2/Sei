/**
 * The app's one LookThumbs (261207), wired to the anima pack store, the
 * avatar library's cached list and Electron's image decoder. Logic and tests:
 * lookThumbs.ts.
 */
import path from 'node:path';
import { nativeImage, net } from 'electron';
import { downloadCapped } from '../cloud/proxyHttp';
import { animaStore } from '../anima/animaStore';
import { readAnimaCutout } from '../anima/animaRuntime';
import { avatarLibrary } from '../avatarLibrary/avatarLibraryRuntime';
import { readPackFile, readPackManifest } from '../facepack/facepackStore';
import { paths } from '../paths';
import { LookThumbs } from './lookThumbs';

export const lookThumbs = new LookThumbs({
  dir: () => path.join(paths.animaDir(), 'thumbs'),
  currentPack: async (characterId) => {
    const entry = await animaStore.entry(characterId);
    const packId = entry ? await animaStore.packIdFor(characterId) : null;
    return entry && packId ? { packId, ref: entry.portrait_ref } : null;
  },
  manifest: (packId) => readPackManifest(packId),
  packFile: (packId, rel) => readPackFile(packId, rel),
  cutout: async (characterId) => (await readAnimaCutout(characterId))?.png ?? null,
  item: async (characterId, avatarId) =>
    (await avatarLibrary.view(characterId)).list?.avatars.find((a) => a.id === avatarId) ?? null,
  download: downloadCapped,
  shrink: (bytes, height) => {
    try {
      const img = nativeImage.createFromBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      if (img.isEmpty()) return null;
      const size = img.getSize();
      const out = size.height > height ? img.resize({ height, quality: 'good' }) : img;
      const png = out.toPNG();
      return png.byteLength ? new Uint8Array(png) : null;
    } catch {
      return null;
    }
  },
  online: () => {
    try {
      return net.isOnline();
    } catch {
      return true;
    }
  },
  log: (line) => console.log(line),
});
