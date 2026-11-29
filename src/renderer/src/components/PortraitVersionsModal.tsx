/**
 * PortraitVersionsModal — card-image versions + Regenerate (260909).
 *
 * Opened from the companion settings gear ("Card image") and from the Edit
 * modal's Appearance section, for characters the user OWNS (the CharacterPage
 * `canShare` predicate: not a bundled default, not foreign-owned). Awakened
 * ('unique') companions are owned and are the ones with AI portraits, so they
 * get this even though the rest of the editor is view-only for them.
 *
 * Shows the active image large, a row of stored versions ("Original", "v2",
 * ...; click = make it the displayed image), and a Regenerate button that
 * runs the KusArt round trip (~10-60s, single-flight in main) and stores the
 * result as the next version. Each character has MAX_PORTRAIT_REGENS lifetime
 * regenerations; every version stays on disk so switching back is free. Only
 * the selected version is mirrored to the cloud.
 *
 * 261107 (profile v0.7): the profile's Look tab opens it from "Versions" and
 * from "Regenerate" (`autoRegenerate`: the round trip starts as soon as the
 * versions have loaded, so the button does what it says). For user-made
 * companions (`allowUpload`) it also carries Upload / Remove, which used to
 * live in the edit modal's Appearance section.
 *
 * 261110 (product call): no Regenerate while the image showing is one the
 * player uploaded (cardImageOrigin 'uploaded'). Their own picture is kept as
 * made; picking a generated version brings the button back.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { sei } from '../lib/ipcClient';
import { uiLocale, useT } from '../lib/i18n';
import { FRIENDLY_ERROR_COPY, userFacingError } from '../lib/errors';
import { useAuthStore } from '../lib/stores/useAuthStore';
import { useDataStore } from '../lib/stores/useDataStore';
import { bumpPortraitRef, portraitSrc } from '../lib/portraitSrc';
import { Button } from './Button';
import { ModalShell, ModalFooter } from './ModalShell';
import { PortraitImagePicker } from './PortraitImagePicker';
import type { PortraitRegenResult, PortraitVersionsState } from '@shared/ipc';
import {
  PORTRAIT_BLOCKED_COPY,
  PORTRAIT_GEN_FAILED_COPY,
  cardImageOrigin,
  portraitVersionIndex,
  type PortraitVersion,
} from '@shared/characterSchema';
import styles from './PortraitVersionsModal.module.css';

export interface PortraitVersionsModalProps {
  characterId: string;
  characterName: string;
  onClose: () => void;
  /** Stack above another modal (the Edit modal opens this on top of itself). */
  tier?: 'base' | 'stacked';
  /** Start a regeneration once the versions have loaded (the profile's Regenerate). */
  autoRegenerate?: boolean;
  /** Offer Upload / Remove (user-made companions only). */
  allowUpload?: boolean;
}

/** One translated line for a failed regenerate (main sends English copy plus a code). */
function regenErrorText(
  res: Extract<PortraitRegenResult, { ok: false }>,
  t: (en: string) => string,
): string {
  switch (res.code) {
    case 'not_signed_in':
      return t('Sign in to regenerate.');
    case 'content_blocked':
      return t(PORTRAIT_BLOCKED_COPY);
    case 'network':
      return t(FRIENDLY_ERROR_COPY.NETWORK);
    default:
      return res.message === PORTRAIT_GEN_FAILED_COPY ? t(PORTRAIT_GEN_FAILED_COPY) : res.message;
  }
}

export function PortraitVersionsModal({
  characterId,
  characterName,
  onClose,
  tier = 'base',
  autoRegenerate = false,
  allowUpload = false,
}: PortraitVersionsModalProps): React.ReactElement {
  const t = useT();
  const authState = useAuthStore((s) => s.state);
  const signedIn = authState.kind === 'signed_in';
  const refreshCharacter = useDataStore((s) => s.refreshCharacter);
  const character = useDataStore((s) => s.characters.find((c) => c.id === characterId) ?? null);

  const [state, setState] = useState<PortraitVersionsState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [regenerating, setRegenerating] = useState(false);
  const [selecting, setSelecting] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async (): Promise<void> => {
    try {
      const next = await sei.charsPortraitVersions(characterId);
      if (mounted.current) setState(next);
    } catch (err) {
      if (mounted.current) setError(userFacingError(err));
    }
  }, [characterId]);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * After the canonical bytes changed: repaint everywhere + refresh the row.
   * bumpPortraitRef busts the canonical URL for every consumer, this modal
   * included; the sidecars are write-once, so their URLs never go stale.
   */
  const afterSwap = async (next: PortraitVersionsState): Promise<void> => {
    bumpPortraitRef(`${characterId}.png`);
    setState(next);
    await refreshCharacter(characterId);
  };

  const select = async (file: string): Promise<void> => {
    if (!state || regenerating || selecting) return;
    if (state.active === file) return;
    setSelecting(file);
    setError(null);
    try {
      const next = await sei.charsPortraitSelect({ characterId, file });
      await afterSwap(next);
    } catch (err) {
      setError(userFacingError(err));
    } finally {
      if (mounted.current) setSelecting(null);
    }
  };

  const regenerate = async (): Promise<void> => {
    if (!state || regenerating || selecting || !signedIn) return;
    setRegenerating(true);
    setError(null);
    try {
      const res = await sei.charsPortraitRegenerate(characterId);
      if (!res.ok) {
        setError(regenErrorText(res, t));
        // The cap may have been hit by another device; re-read the state.
        await load();
        return;
      }
      await afterSwap(res.state);
    } catch (err) {
      setError(userFacingError(err));
    } finally {
      if (mounted.current) setRegenerating(false);
    }
  };

  // The profile's Regenerate: start once, as soon as the versions are known.
  const autoStarted = useRef(false);
  useEffect(() => {
    if (!autoRegenerate || autoStarted.current || !state) return;
    autoStarted.current = true;
    void regenerate();
    // regenerate reads the state it closes over; it only needs to run once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRegenerate, state]);

  /**
   * Upload / Remove (user-made companions). The renderer-side save after main
   * applied the bytes is load-bearing for shared companions: the moderation
   * gate on new portrait bytes runs only in the chars:save handler (see
   * the old EditCharacterModal.persistPortrait). Read the latest row first so the
   * portrait_versions records main just wrote survive.
   */
  const onUploaded = async (ref: string | null): Promise<void> => {
    setError(null);
    try {
      const latest = await sei.getCharacter(characterId);
      if (latest) await sei.saveCharacter({ ...latest, portrait_image: ref }, { skipExpansion: true });
      bumpPortraitRef(`${characterId}.png`);
      await refreshCharacter(characterId);
      await load();
    } catch (err) {
      setError(userFacingError(err));
    }
  };

  const regensLeft = state ? Math.max(0, state.regenLimit - state.regenCount) : 0;
  const canRegenerate = !!state && signedIn && regensLeft > 0 && !regenerating && !selecting;
  const activeSrc = state?.active ? portraitSrc(state.active) : null;
  const busy = regenerating || selecting !== null;
  // A custom (uploaded) image showing: no Regenerate (product call 261110).
  const customImage = !!character && !!state && !regenerating && cardImageOrigin(character, state) === 'uploaded';

  const label = (v: PortraitVersion, i: number): string => {
    if (v.source === 'original') return t('Original');
    // Number by the sidecar index (stable across evictions), not list position.
    const n = portraitVersionIndex(characterId, v.file) ?? i + 1;
    return t('v{n}', { n });
  };

  let hint: string;
  if (!signedIn) hint = t('Sign in to regenerate.');
  else if (regenerating) hint = t('Drawing a new image. This can take up to a minute.');
  else if (regensLeft === 0) hint = t('No regenerations left');
  else if (regensLeft === 1) hint = t('1 regeneration left');
  else hint = t('{n} regenerations left', { n: regensLeft });

  return (
    <ModalShell
      title={t('Card image')}
      width={520}
      tier={tier}
      onClose={onClose}
      escClose={!busy}
      aria-label={t("{name}'s card image", { name: characterName })}
    >
      <p className={styles.lede}>
        {t('Every version is kept on this device. Only the one you pick is shown to others.')}
      </p>

      <div className={styles.preview} aria-busy={regenerating}>
        {activeSrc ? (
          <img src={activeSrc} alt={t('Current card image')} className={styles.previewImg} />
        ) : (
          <div className={styles.previewEmpty}>{t('No card image yet')}</div>
        )}
        {regenerating ? <div className={styles.previewVeil}>{t('Regenerating…')}</div> : null}
      </div>

      {state && state.versions.length > 0 ? (
        <div className={styles.versions} role="listbox" aria-label={t('Stored versions')}>
          {state.versions.map((v, i) => {
            const isActive = state.active === v.file;
            const src = portraitSrc(v.file);
            return (
              <button
                key={v.file}
                type="button"
                role="option"
                aria-selected={isActive}
                className={`${styles.thumb} ${isActive ? styles.thumbActive : ''}`}
                disabled={busy}
                onClick={() => void select(v.file)}
                title={new Date(v.created_at).toLocaleString(uiLocale())}
              >
                {src ? <img src={src} alt="" className={styles.thumbImg} /> : null}
                <span className={styles.thumbLabel}>
                  {selecting === v.file ? t('Applying…') : label(v, i)}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}

      {customImage ? null : (
        <div className={styles.regenRow}>
          <Button kind="accent" size="md" onClick={() => void regenerate()} disabled={!canRegenerate}>
            {regenerating ? t('Regenerating…') : t('Regenerate')}
          </Button>
          <span className={styles.hint}>{hint}</span>
        </div>
      )}

      {allowUpload ? (
        <div className={styles.uploadRow}>
          <PortraitImagePicker
            characterId={characterId}
            value={state?.active ?? null}
            onChange={(ref) => void onUploaded(ref)}
            variant="buttons"
          />
        </div>
      ) : null}

      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}

      <ModalFooter>
        <Button kind="quiet" onClick={onClose} disabled={regenerating}>
          {t('Done')}
        </Button>
      </ModalFooter>
    </ModalShell>
  );
}
