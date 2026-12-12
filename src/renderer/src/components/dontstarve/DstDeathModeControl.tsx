/**
 * DstDeathModeControl — "When a companion dies" on the Don't Starve Together
 * game page (261212; moved here from Settings > Games & search on product
 * feedback). Two choices: come back on their own (the default, Sei respawns
 * them beside the host) or stay a ghost until revived in game
 * (UserConfig.dst_death_mode, helper 0.3.5+).
 *
 * Main reads the pick when Launch starts a session and the bot builds its
 * tools and prompt from it, so a change made while a session is starting or
 * running cannot reach that session. `pending` says so with one quiet line
 * instead of looking like it did nothing.
 *
 * Painted in the game's register on a parchment sheet; the choices are
 * borderless and read as the sheet until one is picked (inked in).
 */
import React, { useEffect } from 'react';
import { useT } from '../../lib/i18n';
import { InfoTip } from '../InfoTip';
import { useDstStore, type DstDeathMode } from './useDstStore';
import styles from './DstDeathModeControl.module.css';

export interface DstDeathModeControlProps {
  /** 'center': the launch panel's centered sheet. 'start': left-aligned, on
   *  the dashboard's portrait card. Label and choices share a line when the
   *  width allows and wrap otherwise. */
  align: 'center' | 'start';
  /** A session is starting or running: the pick applies from the next Launch. */
  pending: boolean;
}

export function DstDeathModeControl({ align, pending }: DstDeathModeControlProps): React.ReactElement {
  const t = useT();
  const mode = useDstStore((s) => s.deathMode);
  const loadDeathMode = useDstStore((s) => s.loadDeathMode);
  const setDeathMode = useDstStore((s) => s.setDeathMode);

  useEffect(() => {
    void loadDeathMode();
  }, [loadDeathMode]);

  const label = t('When a companion dies');
  const options: { value: DstDeathMode; label: string }[] = [
    { value: 'respawn', label: t('Come back on their own') },
    { value: 'ghost', label: t('Stay a ghost until revived') },
  ];

  return (
    <div className={styles.wrap} data-align={align} role="group" aria-label={label}>
      <span className={styles.label}>
        {label}
        <InfoTip
          label={t('About ghosts')}
          text={t(
            'As a ghost they stay in your world until you bring them back like a player: a telltale heart, a touch stone, a Meat Effigy or a Life Giving Amulet.',
          )}
        />
      </span>
      <span className={styles.choices}>
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            className={styles.choice}
            aria-pressed={mode === o.value}
            disabled={mode === null}
            onClick={() => void setDeathMode(o.value)}
          >
            {o.label}
          </button>
        ))}
      </span>
      {pending ? <span className={styles.note}>{t('Applies the next time you press Launch.')}</span> : null}
    </div>
  );
}
