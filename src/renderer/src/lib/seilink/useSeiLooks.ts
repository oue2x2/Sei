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
  const looks = useMemo(() => seiLooksOf(characterId ?? '', view), [characterId, view]);
  return { looks, view, setView };
}

/** Where a preview came from (analytics shape): main's three sources, her card picture, or none. */
export type LookPreviewSource = 'face' | 'cutout' | 'portrait' | 'card' | 'silhouette';

export interface LookPreview {
  url: string | null;
  source: LookPreviewSource;
  /** The lookup finished (the silhouette is final, not a placeholder). */
  settled: boolean;
}

/**
 * The preview of one look. `card` looks (and her one Sei avatar) fall back to
 * her card picture; anything else with no preview is the silhouette.
 * `refresh` re-asks main (her face set landed, she switched looks).
 */
export function useLookPreview(
  characterId: string | undefined,
  avatarId: string | null,
  opts: { card: boolean; portrait: string | null | undefined; refresh: number },
): LookPreview {
  const fallback = useMemo<LookPreview>(() => {
    const src = (avatarId === null || opts.card) && opts.portrait ? portraitSrc(opts.portrait) : null;
    return src ? { url: src, source: 'card', settled: true } : { url: null, source: 'silhouette', settled: true };
  }, [avatarId, opts.card, opts.portrait]);
  const [state, setState] = useState<LookPreview>({ url: null, source: 'silhouette', settled: false });

  useEffect(() => {
    if (!characterId || !sei?.seilinkLookThumb) {
      setState(fallback);
      return;
    }
    let live = true;
    let made: string | null = null;
    void Promise.resolve()
      .then(() => sei.seilinkLookThumb?.(characterId, avatarId))
      .catch(() => null)
      .then((t) => {
        if (!live) return;
        if (!t?.bytes?.byteLength) {
          setState(fallback);
          return;
        }
        made = URL.createObjectURL(new Blob([t.bytes as BlobPart], { type: t.mime }));
        setState({ url: made, source: t.source, settled: true });
      });
    return () => {
      live = false;
      // The <img> keeps what it decoded; the next preview replaces it.
      if (made) {
        const u = made;
        setTimeout(() => URL.revokeObjectURL(u), 2_000);
      }
    };
  }, [characterId, avatarId, fallback, opts.refresh]);

  return state;
}
