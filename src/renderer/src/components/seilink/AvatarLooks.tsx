/**
 * The Sei look options of the room editor's Avatar panel (261207, product
 * call 261207: "show a preview of the avatar in the menu, right now it's a
 * silhouette icon. For Sui, add both her chibi and current one so users can
 * switch between").
 *
 * One tile per Sei look (shared/seilinkLooks.ts): her one Sei avatar, or for
 * any character with several library portraits one each, her default look
 * first. Tiles carry no text (looks cannot be named; the aria-label is
 * "Look 1", "Look 2"). Each tile shows that look as a cut-out figure, framed
 * the same way (lib/seilink/useSeiLooks.ts, lookFrame.ts: her face set's
 * neutral frame, the cloud cut-out, or her picture keyed out here); a
 * picture with its own background only when it cannot be cut out, and the
 * silhouette only when there is nothing to show.
 *
 * Picking a library look is the viewer's own avatar pick (avatarLibraryPick:
 * per user, remembered in UserConfig.avatar_prefs); main then switches her
 * face set (from disk when it is a spare, else one download), and every
 * RoomAvatar (this editor, the desktop) crossfades to it. The room itself
 * goes back to the Sei avatar (setRoomAvatar kind 'sei').
 *
 * Renders the tiles only; the Avatar panel's grid lays them out with the
 * Live2D and upload tiles.
 */
import React, { useEffect, useRef, useState } from 'react';
import { WORLDLINK_AVATAR_LOOK_EVENT, WORLDLINK_AVATAR_MENU_EVENT } from '@shared/seilinkTelemetry';
import { lookKind, type SeiLook, type SeiLookKind } from '@shared/seilinkLooks';
import { useT } from '../../lib/i18n';
import { sei } from '../../lib/ipcClient';
import { useLookPreview, useSeiLooks, type LookPreview } from '../../lib/seilink/useSeiLooks';
import styles from './AvatarLooks.module.css';

export interface AvatarLooksProps {
  characterId?: string;
  /** Her card picture ref (portrait_image), the fallback preview. */
  portrait?: string | null;
  /** What the room shows now. */
  roomKind: 'sei' | 'live2d';
  /** Make the room show the Sei avatar. */
  onSei(): void;
  /** A look switch failed (one quiet line under the grid). */
  onError(message: string | null): void;
  /** Send analytics (the companion editor only; the dev preview sends nothing). */
  track: boolean;
  /** The panel's tile classes (RoomEditor.module.css). */
  classes: { option: string; optionOn: string; figureIcon: string };
}

function send(event: string, props: Record<string, string | number | boolean | null>): void {
  try {
    sei?.track?.(event, props);
  } catch {
    /* analytics must never disrupt the editor */
  }
}

export function AvatarLooks(props: AvatarLooksProps): React.ReactElement {
  const t = useT();
  const { characterId, roomKind, track } = props;
  const { looks, setView } = useSeiLooks(characterId);
  const [pending, setPending] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const activeId = pending ?? looks.activeId;

  // Her face set landed or changed (a switch finished): previews re-ask main.
  useEffect(() => {
    if (!characterId) return;
    let off: (() => void) | undefined;
    try {
      off = sei?.onAvatarManifest?.((u) => {
        if (u.characterId === characterId) setRefresh((n) => n + 1);
      });
    } catch {
      off = undefined;
    }
    return () => off?.();
  }, [characterId]);
  useEffect(() => setRefresh((n) => n + 1), [looks.activeId]);

  // Health: what the menu could show, once per editor.
  const previews = useRef(new Map<string, LookPreview['source']>());
  const sentMenu = useRef(false);
  const onSettled = (key: string, source: LookPreview['source']): void => {
    previews.current.set(key, source);
    if (sentMenu.current || !track || !characterId) return;
    if (looks.looks.some((l) => !previews.current.has(l.avatarId ?? 'single'))) return;
    sentMenu.current = true;
    const n = (s: LookPreview['source']) => [...previews.current.values()].filter((v) => v === s).length;
    send(WORLDLINK_AVATAR_MENU_EVENT, {
      character_id: characterId,
      looks: looks.looks.length,
      preview_face: n('face'),
      preview_cutout: n('cutout'),
      preview_keyed: n('keyed'),
      preview_picture: n('picture'),
      silhouettes: n('silhouette'),
    });
  };

  const choose = async (look: SeiLook): Promise<void> => {
    const current = looks.looks.find((l) => l.avatarId === activeId) ?? looks.looks[0];
    const from: SeiLookKind | 'live2d' = roomKind === 'live2d' ? 'live2d' : lookKind(current);
    const switching = look.avatarId !== null && look.avatarId !== activeId;
    props.onSei();
    props.onError(null);
    if (!switching) {
      if (track && characterId && from === 'live2d') send(WORLDLINK_AVATAR_LOOK_EVENT, { character_id: characterId, from, to: lookKind(look), ok: true });
      return;
    }
    if (!characterId || !sei?.avatarLibraryPick) return;
    setPending(look.avatarId);
    let ok = false;
    let error: string | null = null;
    try {
      // The list's default clears the viewer's own pick (as the character page's picker does).
      const r = await sei.avatarLibraryPick(characterId, look.avatarId === looks.defaultId ? null : look.avatarId);
      if (r.ok) {
        ok = true;
        setView(r.view);
      } else error = r.error;
    } catch {
      error = 'server';
    } finally {
      setPending(null);
    }
    if (!ok) props.onError(t('Something went wrong with avatars. Try again.'));
    if (track) send(WORLDLINK_AVATAR_LOOK_EVENT, { character_id: characterId, from, to: lookKind(look), ok, ...(error ? { error } : {}) });
  };

  const many = looks.looks.length > 1;
  return (
    <>
      {looks.looks.map((look, i) => {
        const on = roomKind === 'sei' && (look.avatarId === null || look.avatarId === activeId);
        const label = many ? t('Look {n}', { n: i + 1 }) : t('Sei avatar');
        return (
          <LookTile
            key={look.avatarId ?? 'single'}
            characterId={characterId}
            look={look}
            portrait={props.portrait}
            refresh={refresh}
            label={label}
            on={on}
            busy={pending === look.avatarId && pending !== null}
            classes={props.classes}
            onSettled={(source) => onSettled(look.avatarId ?? 'single', source)}
            onClick={() => void choose(look)}
          />
        );
      })}
    </>
  );
}

function LookTile(p: {
  characterId?: string;
  look: SeiLook;
  portrait?: string | null;
  refresh: number;
  label: string;
  on: boolean;
  busy: boolean;
  classes: AvatarLooksProps['classes'];
  onSettled(source: LookPreview['source']): void;
  onClick(): void;
}): React.ReactElement {
  const preview = useLookPreview(p.characterId, p.look.avatarId, { card: p.look.card, portrait: p.portrait, refresh: p.refresh });
  const [broken, setBroken] = useState<string | null>(null);
  const url = preview.url && preview.url !== broken ? preview.url : null;
  const source: LookPreview['source'] = url ? preview.source : 'silhouette';
  const onSettled = useRef(p.onSettled);
  onSettled.current = p.onSettled;
  useEffect(() => {
    if (preview.settled) onSettled.current(source);
  }, [preview.settled, source]);
  return (
    <button
      type="button"
      className={p.on ? `${p.classes.option} ${p.classes.optionOn}` : p.classes.option}
      aria-pressed={p.on}
      aria-busy={p.busy}
      aria-label={p.label}
      data-look={p.look.avatarId === null ? 'single' : p.look.card ? 'card' : 'upload'}
      data-preview={preview.settled ? source : 'loading'}
      onClick={p.onClick}
    >
      {url ? (
        <img
          className={`${styles.preview} ${source === 'picture' ? styles.picture : styles.figure}`}
          src={url}
          alt=""
          draggable={false}
          onError={() => setBroken(url)}
        />
      ) : preview.settled ? (
        <span className={p.classes.figureIcon} />
      ) : null}
      {p.busy ? <span className={styles.busy} aria-hidden="true" /> : null}
    </button>
  );
}
