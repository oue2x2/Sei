/**
 * FloatOnTopRow (261207, T641): Settings > Appearance "Float on top", next to
 * the other call settings. Off / Calls & games / Always for the companion who
 * lives in WorldLink (shared/seilinkPin.ts). Shown only while WorldLink runs
 * here and someone lives in it (the unlock); nobody else ever sees it. Main
 * owns the state (seilink:float-set), the row shows the status it answers.
 * The same choice is on the room editor's Float on top panel; the dock's pin
 * and the call bar's pin flip it from where she is.
 *
 * Split into a stateless view and a container (no @testing-library here).
 */
import React from 'react';
import type { FloatMode } from '@shared/seilinkPin';
import { pinAvailable } from '@shared/seilinkPin';
import { Seg } from '../Seg';
import { sei } from '../../lib/ipcClient';
import { useT } from '../../lib/i18n';
import { useSeilinkStore } from '../../lib/stores/useSeilinkStore';
import styles from '../../screens/SettingsScreen.module.css';

/** The options, in order (keys are the English strings). Shared with the room editor's panel. */
export const FLOAT_MODE_OPTIONS: ReadonlyArray<{ value: FloatMode; label: string }> = [
  { value: 'off', label: 'Off' },
  { value: 'calls', label: 'Calls & games' },
  { value: 'always', label: 'Always' },
];

export interface FloatOnTopRowViewProps {
  /** Null = not offered here (no WorldLink, nobody lives in it). */
  mode: FloatMode | null;
  onChange: (next: FloatMode) => void;
}

export function FloatOnTopRowView({ mode, onChange }: FloatOnTopRowViewProps): React.ReactElement | null {
  const t = useT();
  if (!mode) return null;
  return (
    <div className={styles.row} data-testid="settings-float-on-top">
      <span className={styles.label}>{t('Float on top')}</span>
      <Seg<FloatMode>
        quiet
        aria-label={t('Float on top')}
        options={FLOAT_MODE_OPTIONS.map((o) => ({ value: o.value, label: t(o.label) }))}
        value={mode}
        onChange={onChange}
      />
    </div>
  );
}

export function FloatOnTopRow(): React.ReactElement | null {
  const available = useSeilinkStore((s) => s.availability?.enabled === true);
  const status = useSeilinkStore((s) => s.status);
  const mode = pinAvailable({ available, status }) ? (status.float ?? 'off') : null;
  return (
    <FloatOnTopRowView
      mode={mode}
      onChange={(next) => {
        void sei.seilinkFloatSet?.(next, 'settings').catch(() => {
          /* main reports seilink_pin_failed; the row keeps showing the status */
        });
      }}
    />
  );
}
