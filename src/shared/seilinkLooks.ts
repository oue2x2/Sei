/**
 * WorldLink avatar menu looks (261207, product call 261207): which Sei looks
 * the room editor's Avatar panel offers, and the preview each one shows.
 *
 * A "Sei look" is a way the Sei avatar can show her (her face set, else her
 * cut-out or picture). A character whose avatar library lists two or more
 * clean portrait avatars (Sui: her chibi card image and her current look)
 * gets one option per portrait; picking one is the viewer's own library pick
 * (avatarLibraryPick, UserConfig.avatar_prefs, per user), so the room, the
 * desktop and the call tile all switch to it. Everyone else gets the one
 * "Sei avatar" option, as before.
 *
 * Previews come from main (main/seilink/lookThumbs.ts); the renderer falls
 * back to her card picture, then the silhouette.
 */
import type { AvatarItem, AvatarLibraryView } from './avatarLibrary';
import { DEFAULT_CHARACTER_UUIDS } from './defaultCharacters';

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
  /** English label (an i18n key) or the row's own name; null = the generic "Sei avatar". */
  label: string | null;
  /** True when `label` is an i18n key (translate it). */
  translate: boolean;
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

/** 261207: Sui's two looks get short names (her rows are named "Chibi" and "Sui" server-side). */
function suiLabel(a: AvatarItem): string {
  return a.source === 'card' ? 'Chibi' : 'Classic';
}

function labelOf(characterId: string, a: AvatarItem): { label: string; translate: boolean } {
  if (characterId === DEFAULT_CHARACTER_UUIDS.sui) return { label: suiLabel(a), translate: true };
  if (a.source === 'card') return { label: 'Card image', translate: true };
  const name = (a.name ?? '').trim();
  return name ? { label: name.slice(0, 24), translate: false } : { label: 'Image', translate: true };
}

const SINGLE: SeiLooks = { looks: [{ avatarId: null, label: null, translate: false, card: false }], activeId: null, defaultId: null };

/**
 * The Sei looks of a character for this viewer. Only clean portrait rows
 * count (a model row is the Live2D option; a row in review cannot bake).
 */
export function seiLooksOf(characterId: string, view: AvatarLibraryView | null | undefined): SeiLooks {
  const list = view?.state === 'ready' ? view.list : null;
  if (!list) return SINGLE;
  const rows = list.avatars.filter((a) => a.kind === 'portrait' && a.moderation === 'clean');
  if (rows.length < 2) return SINGLE;
  // Sui: chibi first, then her current look, whatever the server order.
  if (characterId === DEFAULT_CHARACTER_UUIDS.sui) rows.sort((x, y) => Number(y.source === 'card') - Number(x.source === 'card'));
  const ids = new Set(rows.map((a) => a.id));
  const eff = view?.effective_id && ids.has(view.effective_id) ? view.effective_id : null;
  const def = list.default_id && ids.has(list.default_id) ? list.default_id : null;
  return {
    looks: rows.map((a) => ({ avatarId: a.id, ...labelOf(characterId, a), card: a.source === 'card' })),
    activeId: eff ?? def ?? rows[0].id,
    defaultId: def,
  };
}

/** Analytics shape of a look (never an id or a name). */
export type SeiLookKind = 'single' | 'card' | 'upload';

export function lookKind(look: Pick<SeiLook, 'avatarId' | 'card'>): SeiLookKind {
  return look.avatarId === null ? 'single' : look.card ? 'card' : 'upload';
}
