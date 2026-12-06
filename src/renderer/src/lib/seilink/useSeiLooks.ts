/**
 * The WorldLink avatar menu's Sei looks and their previews (261207). Design:
 * shared/seilinkLooks.ts (which looks), main/seilink/lookThumbs.ts (previews).
 *
 * Everything is optional on the bridge, so the menu still shows the one Sei
 * avatar (with her picture or the silhouette) in a plain browser tab.
 */
import { useEffect, useMemo, useState } from 'react';
import type { AvatarLibraryView } from '@shared/avatarLibrary';
import { seiLooksOf, type SeiLooks } from '@shared/seilinkLooks';
import { sei } from '../ipcClient';
import { portraitSrc } from '../portraitSrc';
import { framePreview } from './lookFrame';

/** Her library view (cached in main; a pick or a sync pushes the new one). */
export function useSeiLooks(characterId: string | undefined): { looks: SeiLooks; view: AvatarLibraryView | null; setView(v: AvatarLibraryView): void } {
  const [view, setView] = useState<AvatarLibraryView | null>(null);
  useEffect(() => {
    setView(null);
    if (!characterId) return;
    let live = true;
    try {
      void Promise.resolve(sei?.avatarLibraryList?.(characterId))
        .then((v) => {
          if (live && v) setView(v);
        })
        .catch(() => {});
    } catch {
      /* no bridge */
    }
    let off: (() => void) | undefined;
    try {
      off = sei?.onAvatarLibrary?.((u) => {
        if (u.characterId === characterId) setView(u.view);
      });
    } catch {
      off = undefined;
    }
    return () => {
      live = false;
      off?.();
    };
  }, [characterId]);
  const looks = useMemo(() => seiLooksOf(characterId ? view : null), [characterId, view]);
  return { looks, view, setView };
}

/**
 * Where a preview came from (analytics shape): her face set frame, the cloud
 * cut-out, a picture cut out here (keyed), a picture with its own background
 * (the key found no clean figure), or none.
 */
export type LookPreviewSource = 'face' | 'cutout' | 'keyed' | 'picture' | 'silhouette';

export interface LookPreview {
  url: string | null;
  source: LookPreviewSource;
  /** The lookup finished (the silhouette is final, not a placeholder). */
  settled: boolean;
}

/**
 * The preview of one look, framed like every other tile (lookFrame.ts):
 * main's face set frame or cut-out, else the look's picture (main's
 * download, or her card picture for her card look and her one Sei avatar)
 * cut out here, else that picture as it is, else the silhouette.
 * `refresh` re-asks main (her face set landed, she switched looks).
 */
export function useLookPreview(
  characterId: string | undefined,
  avatarId: string | null,
  opts: { card: boolean; portrait: string | null | undefined; refresh: number },
): LookPreview {
  const cardSrc = useMemo(() => ((avatarId === null || opts.card) && opts.portrait ? portraitSrc(opts.portrait) : null), [avatarId, opts.card, opts.portrait]);
  const [state, setState] = useState<LookPreview>({ url: null, source: 'silhouette', settled: false });

  useEffect(() => {
    let live = true;
    const made: string[] = [];
    const own = (u: string): string => {
      made.push(u);
      return u;
    };
    void (async () => {
      let raw: { url: string; input: 'figure' | 'picture'; source: 'face' | 'cutout' | null } | null = null;
      try {
        const t = characterId && sei?.seilinkLookThumb ? await sei.seilinkLookThumb(characterId, avatarId) : null;
        if (t?.bytes?.byteLength) {
          const url = own(URL.createObjectURL(new Blob([t.bytes as BlobPart], { type: t.mime })));
          raw = t.source === 'portrait' ? { url, input: 'picture', source: null } : { url, input: 'figure', source: t.source };
        }
      } catch {
        raw = null;
      }
      if (!raw && cardSrc) raw = { url: cardSrc, input: 'picture', source: null };
      if (!live) return;
      if (!raw) {
        setState({ url: null, source: 'silhouette', settled: true });
        return;
      }
      const framed = await framePreview(raw.url, raw.input);
      if (!live) {
        if (framed?.owned) URL.revokeObjectURL(framed.url);
        return;
      }
      if (!framed) {
        setState({ url: null, source: 'silhouette', settled: true });
        return;
      }
      if (framed.owned) own(framed.url);
      const source: LookPreviewSource = framed.kind === 'picture' ? 'picture' : framed.kind === 'keyed' ? 'keyed' : (raw.source ?? 'keyed');
      setState({ url: framed.url, source, settled: true });
    })();
    return () => {
      live = false;
      // The <img> keeps what it decoded; the next preview replaces it.
      const urls = made.splice(0);
      if (urls.length) setTimeout(() => urls.forEach((u) => URL.revokeObjectURL(u)), 2_000);
    };
  }, [characterId, avatarId, cardSrc, opts.refresh]);

  return state;
}
