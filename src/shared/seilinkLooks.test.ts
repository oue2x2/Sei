/**
 * 261207: the WorldLink avatar menu's Sei looks (which looks a character
 * offers, in which order, which one is on) and the analytics shape of a switch.
 */
import { describe, expect, it } from 'vitest';
import type { AvatarItem, AvatarLibraryView } from './avatarLibrary';
import { DEFAULT_CHARACTER_UUIDS } from './defaultCharacters';
import { lookKind, seiLooksOf } from './seilinkLooks';
import { isSeilinkRendererEvent, sanitizeSeilinkTrack, WORLDLINK_AVATAR_LOOK_EVENT, WORLDLINK_AVATAR_MENU_EVENT } from './seilinkTelemetry';

const SUI = DEFAULT_CHARACTER_UUIDS.sui;
const OTHER = '0b9e7a62-3c1f-4d7e-9a55-2f4c8d1e6b10';
const CHIBI_ID = '11111111-1111-4111-8111-111111111111';
const ADULT_ID = '22222222-2222-4222-8222-222222222222';

function item(over: Partial<AvatarItem>): AvatarItem {
  return {
    id: CHIBI_ID,
    kind: 'portrait',
    source: 'upload',
    name: null,
    sha256: null,
    rev: 'a'.repeat(32),
    bytes: 1000,
    mime: 'image/png',
    is_public: true,
    is_default: false,
    sort_order: 0,
    moderation: 'clean',
    shareable: true,
    url: 'https://example.test/x.png',
    created_at: '',
    ...over,
  };
}

function view(avatars: AvatarItem[], opts: { pick?: string | null; def?: string | null; characterId?: string } = {}): AvatarLibraryView {
  const def = opts.def === undefined ? (avatars.find((a) => a.is_default)?.id ?? null) : opts.def;
  return {
    state: 'ready',
    list: { character_id: opts.characterId ?? SUI, is_owner: false, character_public: true, default_id: def, avatars },
    pick_id: opts.pick ?? null,
    effective_id: opts.pick ?? def,
  };
}

const suiRows = (): AvatarItem[] => [
  item({ id: ADULT_ID, source: 'upload', name: 'Sui', is_default: true, sort_order: 0, rev: 'b'.repeat(32) }),
  item({ id: CHIBI_ID, source: 'card', name: 'Chibi', sort_order: 1 }),
];

const shape = (r: ReturnType<typeof seiLooksOf>) => r.looks.map((l) => [l.avatarId, l.card]);

describe('seiLooksOf', () => {
  it('offers the one Sei avatar with no library (signed out, offline, old proxy)', () => {
    for (const v of [null, undefined, { state: 'none', list: null, pick_id: null, effective_id: null } as AvatarLibraryView]) {
      const r = seiLooksOf(v);
      expect(r.looks).toEqual([{ avatarId: null, card: false }]);
      expect(r.activeId).toBeNull();
    }
  });

  it('offers the one Sei avatar with a single portrait (most characters)', () => {
    const r = seiLooksOf(view([item({ source: 'card' })], { characterId: OTHER }));
    expect(r.looks).toHaveLength(1);
    expect(r.looks[0].avatarId).toBeNull();
  });

  it('gives Sui her default (current) look first, then her chibi card look, default on', () => {
    // The card row sorts first on the server; the default still leads.
    const rows = [item({ id: CHIBI_ID, source: 'card', name: 'Chibi', sort_order: 0 }), item({ id: ADULT_ID, name: 'Sui', is_default: true, sort_order: 1, rev: 'b'.repeat(32) })];
    const r = seiLooksOf(view(rows));
    expect(shape(r)).toEqual([
      [ADULT_ID, false],
      [CHIBI_ID, true],
    ]);
    expect(r.activeId).toBe(ADULT_ID);
    expect(r.defaultId).toBe(ADULT_ID);
  });

  it('treats any character with the same library data exactly like Sui (nothing keyed on her id, no names)', () => {
    const sui = seiLooksOf(view(suiRows()));
    const other = seiLooksOf(view(suiRows(), { characterId: OTHER }));
    expect(other).toEqual(sui);
    expect(JSON.stringify(other)).not.toMatch(/Chibi|Sui|Classic/);
  });

  it("follows the viewer's own pick", () => {
    const r = seiLooksOf(view(suiRows(), { pick: CHIBI_ID }));
    expect(r.activeId).toBe(CHIBI_ID);
    expect(r.defaultId).toBe(ADULT_ID);
    // The order does not move with the pick.
    expect(r.looks[0].avatarId).toBe(ADULT_ID);
  });

  it('leaves out model rows and rows that are not clean', () => {
    const rows = [
      ...suiRows(),
      item({ id: '33333333-3333-4333-8333-333333333333', kind: 'live2d', rev: 'c'.repeat(32) }),
      item({ id: '44444444-4444-4444-8444-444444444444', moderation: 'pending', rev: 'd'.repeat(32) }),
    ];
    expect(seiLooksOf(view(rows)).looks.map((l) => l.avatarId)).toEqual([ADULT_ID, CHIBI_ID]);
    // Only one clean portrait left: the single option.
    const one = [item({ source: 'card' }), item({ id: ADULT_ID, moderation: 'needs_review', rev: 'e'.repeat(32) })];
    expect(seiLooksOf(view(one, { characterId: OTHER })).looks[0].avatarId).toBeNull();
  });

  it('with no default keeps the library order and turns the first look on', () => {
    const third = '55555555-5555-4555-8555-555555555555';
    const rows = [item({ id: third, sort_order: 2, rev: '9'.repeat(32) }), item({ source: 'card', sort_order: 0 }), item({ id: ADULT_ID, sort_order: 1, rev: 'f'.repeat(32) })];
    const r = seiLooksOf(view(rows, { characterId: OTHER, def: null }));
    expect(r.looks.map((l) => l.avatarId)).toEqual([CHIBI_ID, ADULT_ID, third]);
    expect(r.activeId).toBe(CHIBI_ID);
  });

  it('ignores a stale effective id that is not one of the looks', () => {
    const v = view(suiRows());
    v.effective_id = '66666666-6666-4666-8666-666666666666';
    expect(seiLooksOf(v).activeId).toBe(ADULT_ID);
  });
});

describe('look analytics', () => {
  it('maps looks to a closed kind', () => {
    expect(lookKind({ avatarId: null, card: false })).toBe('single');
    expect(lookKind({ avatarId: CHIBI_ID, card: true })).toBe('card');
    expect(lookKind({ avatarId: ADULT_ID, card: false })).toBe('upload');
  });

  it('owns the two events and rebuilds their props from closed shapes', () => {
    expect(isSeilinkRendererEvent(WORLDLINK_AVATAR_MENU_EVENT)).toBe(true);
    expect(isSeilinkRendererEvent(WORLDLINK_AVATAR_LOOK_EVENT)).toBe(true);
    expect(
      sanitizeSeilinkTrack(WORLDLINK_AVATAR_LOOK_EVENT, { character_id: SUI, from: 'upload', to: 'card', ok: true, name: 'Chibi', url: 'https://x' }),
    ).toEqual({ character_id: SUI, from: 'upload', to: 'card', ok: true });
    expect(sanitizeSeilinkTrack(WORLDLINK_AVATAR_LOOK_EVENT, { character_id: SUI, from: 'live2d', to: 'nope', ok: false, error: 'boom' })).toEqual({
      character_id: SUI,
      from: 'live2d',
      to: 'single',
      ok: false,
      error: 'server',
    });
    expect(
      sanitizeSeilinkTrack(WORLDLINK_AVATAR_MENU_EVENT, { character_id: SUI, looks: 2, preview_face: 1, preview_keyed: 1, silhouettes: 500, extra: 'x' }),
    ).toEqual({ character_id: SUI, looks: 2, preview_face: 1, preview_cutout: 0, preview_keyed: 1, preview_picture: 0, silhouettes: 99 });
  });
});
