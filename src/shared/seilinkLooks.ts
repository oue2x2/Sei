/**
 * WorldLink avatar menu looks (261207, product call 261207): which Sei looks
 * the room editor's Avatar panel offers, and the preview each one shows.
 *
 * A "Sei look" is a way the Sei avatar can show her (her face set, else her
 * cut-out or picture). Any character whose avatar library lists two or more
 * clean portrait avatars gets one option per portrait (the same data an
 * owner makes by uploading a picture to the library; Sui's two rows are
 * seeded that way server-side). Picking one is the viewer's own library pick
 * (avatarLibraryPick, UserConfig.avatar_prefs, per user), so the room, the
 * desktop and the call tile all switch to it. Everyone else gets the one
 * Sei avatar option, as before. Nothing here knows a character by id, and
 * options carry no names (looks cannot be named): the tiles are pictures.
 *
 * Previews come from main (main/seilink/lookThumbs.ts) and are framed in
 * the renderer (lib/seilink/lookFrame.ts).
 */
import type { AvatarItem, AvatarLibraryView } from './avatarLibrary';

export type SeilinkLookThumbSource = 'face' | 'cutout' | 'portrait';

/** One preview image (main → renderer). */
export interface SeilinkLookThumb {
  bytes: Uint8Array;
  mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/avif';
  /** face: her face set's neutral frame; cutout: the cloud cut-out; portrait: the look's picture. */
  source: SeilinkLookThumbSource;
}

/** One Sei look in the menu. */
export interface SeiLook {
  /** The library avatar id, or null for the one Sei avatar (no library looks). */
  avatarId: string | null;
  /** Her card image row: the renderer can preview it with her card picture. */
  card: boolean;
}

export interface SeiLooks {
  looks: SeiLook[];
  /** The look that plays for this viewer now (library effective), or null with one look. */
  activeId: string | null;
  /** The list's default (picking it clears the viewer's own pick). */
  defaultId: string | null;
}

const SINGLE: SeiLooks = { looks: [{ avatarId: null, card: false }], activeId: null, defaultId: null };

/**
 * The Sei looks of a character for this viewer. Only clean portrait rows
 * count (a model row is the Live2D option; a row in review cannot bake).
 */
export function seiLooksOf(view: AvatarLibraryView | null | undefined): SeiLooks {
  const list = view?.state === 'ready' ? view.list : null;
  if (!list) return SINGLE;
  const rows = list.avatars.filter((a) => a.kind === 'portrait' && a.moderation === 'clean');
  if (rows.length < 2) return SINGLE;
  const ids = new Set(rows.map((a) => a.id));
  const eff = view?.effective_id && ids.has(view.effective_id) ? view.effective_id : null;
  const def = list.default_id && ids.has(list.default_id) ? list.default_id : null;
  // The character's default look first, then the library's own order.
  const ordered = rows
    .map((a, i) => ({ a, i }))
    .sort((x, y) => Number(y.a.id === def) - Number(x.a.id === def) || x.a.sort_order - y.a.sort_order || x.i - y.i)
    .map(({ a }) => a);
  return {
    looks: ordered.map((a) => ({ avatarId: a.id, card: a.source === 'card' })),
    activeId: eff ?? def ?? ordered[0].id,
    defaultId: def,
  };
}

/** Analytics shape of a look (never an id or a name). */
export type SeiLookKind = 'single' | 'card' | 'upload';

export function lookKind(look: Pick<SeiLook, 'avatarId' | 'card'>): SeiLookKind {
  return look.avatarId === null ? 'single' : look.card ? 'card' : 'upload';
}
