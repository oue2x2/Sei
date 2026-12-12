/**
 * DstSettingsSection — the Settings "Don't Starve Together" group (game
 * adapters M2, 260908): install status (game found, helper installed and
 * enabled, with the one-click add) and the game folder. The discovery port
 * row is GONE (260909): main binds the first free port of a fixed list and
 * the helper probes the same list, so there is nothing for the player to
 * set and nothing here to explain.
 *
 * 261212: "When a companion dies": come back on their own (the default, Sei
 * respawns them beside the host) or stay a ghost until revived in game
 * (UserConfig.dst_death_mode, helper 0.3.5+). Writes straight through like
 * the Minecraft vision selector; takes effect at the next Play.
 */
import React, { useEffect } from 'react';
import { useT } from '../../lib/i18n';
import type { GameSettingsSectionProps } from '../../lib/gameSettingsSections';
import { Button } from '../Button';
import { Seg } from '../Seg';
import { InfoTip } from '../InfoTip';
import { useDstStore } from './useDstStore';
import settings from '../../screens/SettingsScreen.module.css';
import styles from './dst.module.css';

type DeathMode = 'respawn' | 'ghost';

export function DstSettingsSection({ config, writeConfig }: GameSettingsSectionProps): React.ReactElement {
  const t = useT();
  const deathMode: DeathMode = config?.dst_death_mode === 'ghost' ? 'ghost' : 'respawn';
  const onSelectDeathMode = (mode: DeathMode): void => {
    if (mode === deathMode) return;
    void writeConfig({ dst_death_mode: mode });
  };
  const install = useDstStore((s) => s.install);
  const installBusy = useDstStore((s) => s.installBusy);
  const refreshInstall = useDstStore((s) => s.refreshInstall);
  const runInstall = useDstStore((s) => s.runInstall);

  useEffect(() => {
    void refreshInstall();
  }, [refreshInstall]);

  const status =
    install == null
      ? t('Checking...')
      : install.kind === 'not_found'
        ? t('Game not found')
        : install.kind === 'installing'
          ? t("Adding Sei's helper...")
          : install.kind === 'error'
            ? t('Setup failed')
            : !install.modInstalled
              ? t('Game found, helper not installed')
              : install.enabled
                ? t('Helper installed (v{version})', { version: install.modVersion ?? '?' })
                : t('Helper installed, not enabled');

  return (
    <>
      <div className={settings.row}>
        <span className={styles.rowLabel}>{t('Helper mod')}</span>
        <span className={styles.rowValue}>{status}</span>
        {install?.kind === 'found' && (!install.modInstalled || !install.enabled || install.grantNeeded) ? (
          <Button kind="primary" size="sm" disabled={installBusy} onClick={() => void runInstall()}>
            {!install.modInstalled ? t('Add') : !install.enabled ? t('Enable') : t('Update helper')}
          </Button>
        ) : install?.kind === 'not_found' ? (
          <Button kind="quiet" size="sm" onClick={() => void refreshInstall()}>{t('Check again')}</Button>
        ) : null}
      </div>
      {install?.kind === 'found' ? (
        <div className={settings.row}>
          <span className={styles.rowLabel}>{t('Game folder')}</span>
          <span className={styles.pathValue}>{install.installPath}</span>
        </div>
      ) : null}
      <div className={settings.row}>
        <span className={settings.label}>
          {t('When a companion dies')}
          <InfoTip
            label={t('About ghosts')}
            text={t(
              'As a ghost they stay in your world until you bring them back like a player: a telltale heart, a touch stone, a Meat Effigy or a Life Giving Amulet. Takes effect the next time you press Play.',
            )}
          />
        </span>
        <Seg
          aria-label={t('When a companion dies')}
          value={deathMode}
          options={[
            { value: 'respawn', label: t('Come back on their own') },
            { value: 'ghost', label: t('Stay a ghost until revived') },
          ]}
          onChange={onSelectDeathMode}
        />
      </div>
    </>
  );
}
