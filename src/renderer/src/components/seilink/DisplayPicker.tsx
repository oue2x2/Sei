/**
 * DisplayPicker (261206, T631, GitHub issue #61): which display her room
 * opens on. Shown by SeilinkFlowHost when a launch from the app asks for it
 * (lib/seilink/displayPick.ts), before the host starts and before any
 * entrance or intro, only with more than one display connected. Login
 * launches and restores never show it.
 *
 * "Primary display" (follows the OS primary) comes first, then every other
 * display, left to right: its OS name (or "Display 2"), its size and where it
 * sits next to the primary. The remembered display is preselected, so Enter
 * (or Continue) goes straight on; arrow keys move the choice; Esc or Cancel
 * stops the launch. One brief line, no bullets.
 */
import React, { useEffect, useRef, useState } from 'react';
import type { RoomDisplayChoices, RoomDisplayOption } from '@shared/seilinkDisplay';
import { useT } from '../../lib/i18n';
import { Button } from '../Button';
import { ModalFooter, ModalShell } from '../ModalShell';
import styles from './DisplayPicker.module.css';

type T = (en: string, params?: Record<string, string | number>) => string;

const SIDE: Record<NonNullable<RoomDisplayOption['side']>, string> = { left: 'Left', right: 'Right', above: 'Above', below: 'Below' };

/** The row's name and its small print (size, place). */
export function optionLabel(o: RoomDisplayOption, t: T): { name: string; meta: string } {
  const own = o.name ?? t('Display {n}', { n: o.number });
  const size = `${o.width}×${o.height}`;
  if (o.primary) return { name: t('Primary display'), meta: `${own} · ${size}` };
  return { name: own, meta: o.side ? `${size} · ${t(SIDE[o.side])}` : size };
}

export interface DisplayPickerViewProps {
  name: string;
  choices: RoomDisplayChoices;
  onPick: (key: string) => void;
  onCancel: () => void;
}

export function DisplayPickerView({ name, choices, onPick, onCancel }: DisplayPickerViewProps): React.ReactElement {
  const t = useT();
  const [selected, setSelected] = useState(choices.selected);
  const rows = useRef<Array<HTMLButtonElement | null>>([]);
  const keys = choices.options.map((o) => o.key);

  useEffect(() => {
    rows.current[Math.max(0, keys.indexOf(choices.selected))]?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const move = (by: number): void => {
    const i = Math.max(0, keys.indexOf(selected));
    const next = (i + by + keys.length) % keys.length;
    setSelected(keys[next]);
    rows.current[next]?.focus();
  };

  return (
    <ModalShell title={t('Choose a display')} width={440} tier="stacked" onClose={onCancel}>
      <p className={styles.lead}>{t("{name}'s room opens on the display you pick.", { name })}</p>
      <div
        className={styles.list}
        role="radiogroup"
        aria-label={t('Choose a display')}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
            e.preventDefault();
            move(1);
          } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
            e.preventDefault();
            move(-1);
          } else if (e.key === 'Enter') {
            e.preventDefault();
            onPick(selected);
          }
        }}
      >
        {choices.options.map((o, i) => {
          const l = optionLabel(o, t);
          const on = o.key === selected;
          return (
            <button
              key={o.key}
              ref={(el) => {
                rows.current[i] = el;
              }}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={on ? 0 : -1}
              className={styles.row}
              data-display-key={o.key}
              onClick={() => setSelected(o.key)}
              onDoubleClick={() => onPick(o.key)}
            >
              <span className={styles.name}>{l.name}</span>
              <span className={styles.meta}>{l.meta}</span>
            </button>
          );
        })}
      </div>
      <ModalFooter>
        <Button kind="quiet" size="md" onClick={onCancel}>
          {t('Cancel')}
        </Button>
        <Button kind="primary" size="md" onClick={() => onPick(selected)}>
          {t('Continue')}
        </Button>
      </ModalFooter>
    </ModalShell>
  );
}

export default DisplayPickerView;
