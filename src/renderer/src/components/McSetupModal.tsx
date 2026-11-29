/**
 * McSetupModal — the Minecraft setup window (260721, replaces LanModal).
 *
 * Opened from the Minecraft launch panel's "How do I set up launch?" link
 * (searching=false) and from a Launch attempt that found no open world
 * (searching=true, via summonFlow.proceedSummon). Two tabs:
 *
 *  - 'world' (default): the open-to-LAN steps with the live world-detection
 *    pill, and Start Minecraft (260929) when a Sei profile exists. The "searching for an open LAN world" animation appears ONLY in
 *    the launch-blocked path (searching=true); the plain help window shows
 *    the same steps without it.
 *  - 'skin': brief pointer to skin setup, with a button that opens the skin
 *    setup wizard (the same one Settings > Custom skins re-runs).
 *
 * Searching mode keeps the old LanModal auto-resume contract (D-56): it
 * watches useDataStore.lan and, when it flips to 'open', closes and resumes
 * the deferred summon through the host-compatibility gate. Closing in
 * searching mode cancels the pending summon (D-24).
 *
 * The detection pill is about an open-to-LAN world, NOT whether the companion
 * has joined; "connected" stays reserved for BotStatus.
 */

import React, { useEffect, useRef, useState } from 'react';
import type { WaitEnd } from '@shared/setupTelemetry';
// The ceiling comes from minecraft-protocol's table via lib/mcVersions (the
// same table the bot enforces), so it can never drift from what Sei joins.
import { MC_NEWEST_JOINABLE } from '../lib/mcVersions';
import { useT } from '../lib/i18n';
import { useDataStore } from '../lib/stores/useDataStore';
import { useUiStore } from '../lib/stores/useUiStore';
import { useWizardStore } from '../lib/stores/useWizardStore';
import { launchSummon, summonWithHostGate } from '../lib/summonFlow';
import { Button } from './Button';
import { ModalShell, ModalFooter } from './ModalShell';
import { StatusPill, type StatusPillTone } from './StatusPill';
import styles from './McSetupModal.module.css';
import noteStyles from './LanNotOpenModal.module.css';
import { useFirewallHint, useSeiProfileAction } from './mcdash/useStartMinecraft';
import { trackSetupStep } from '../lib/setupTelemetry';

/**
 * Newest Minecraft Java version Sei can join, from the same joinable list the
 * "Which versions?" control shows (lib/mcVersions). 260929: this used to be
 * the setup wizard's target (26.1), so the hint said "up to 26.1" while Sei
 * joins 26.2 / 26.3; the wizard version is named where the Sei profile is.
 */
const LATEST_SUPPORTED: string = MC_NEWEST_JOINABLE;

const STEPS: readonly string[] = [
  'Launch Minecraft and open your singleplayer world.',
  'Press ESC, then choose Open to LAN.',
  'Click Start LAN World.',
  'Return to Sei and press Launch.',
];

type LanKind = 'open' | 'closed' | 'unavailable';

function pillLabel(kind: LanKind): string {
  if (kind === 'open') return 'Open world detected';
  if (kind === 'unavailable') return 'Unavailable on this network';
  return 'No open world';
}

function pillTone(kind: LanKind): StatusPillTone {
  if (kind === 'open') return 'green';
  if (kind === 'unavailable') return 'muted';
  return 'red';
}

export type McSetupTab = 'world' | 'skin';

export interface McSetupModalProps {
  tab: McSetupTab;
  /** True only on the launch-blocked path (Launch pressed, no open world). */
  searching: boolean;
}

export function McSetupModal({ tab: initialTab, searching }: McSetupModalProps): React.ReactElement {
  const t = useT();
  const [tab, setTab] = useState<McSetupTab>(initialTab);
  const lan = useDataStore((s) => s.lan);
  const closeModal = useUiStore((s) => s.closeModal);
  const pendingSummonId = useUiStore((s) => s.pendingSummonId);
  const setPendingSummon = useUiStore((s) => s.setPendingSummon);
  const returnToChat = useUiStore((s) => s.pendingSummonReturnToChat);
  const setPendingSummonReturnToChat = useUiStore((s) => s.setPendingSummonReturnToChat);
  const openWizard = useWizardStore((s) => s.openWizard);
  const action = useSeiProfileAction();
  const firewallHint = useFirewallHint();

  // ── lan_wait telemetry (261104): shown, and how it ended ────────────────
  // One start per searching window; the first end wins (closing after the
  // world opened is still world_open). Unmounted any other way = left.
  const waitStart = useRef<number | null>(null);
  const endWait = (ended: WaitEnd): void => {
    const began = waitStart.current;
    if (began == null) return;
    waitStart.current = null;
    trackSetupStep({
      game: 'minecraft',
      step: 'lan_wait',
      outcome: ended === 'world_open' ? 'ok' : 'fail',
      error_code: ended === 'world_open' ? null : `LAN_WAIT_${ended.toUpperCase()}`,
      ended,
      wait_ms: Date.now() - began,
    });
  };
  const endWaitRef = useRef(endWait);
  endWaitRef.current = endWait;
  useEffect(() => {
    if (!searching) return;
    waitStart.current = Date.now();
    trackSetupStep({ game: 'minecraft', step: 'lan_wait', outcome: 'start' });
    return () => endWaitRef.current('left');
  }, [searching]);

  // ── Auto-resume on open world (D-56) ────────────────────────────────────
  useEffect(() => {
    if (!searching) return;
    if (lan.kind !== 'open') return;
    endWaitRef.current('world_open');
    if (!pendingSummonId) {
      closeModal();
      return;
    }
    const id = pendingSummonId;
    const toChat = returnToChat;
    setPendingSummon(null);
    setPendingSummonReturnToChat(false);
    closeModal();
    // Same host-compatibility gate as the direct summon path: a modded or
    // Lunar host shows the disclaimer modal (replacing this one) instead of
    // summoning straight away. launchSummon inside the gate owns the summon
    // call AND the chat-vs-profile navigation.
    void summonWithHostGate(id, toChat, lan.host);
  }, [
    searching,
    lan,
    pendingSummonId,
    returnToChat,
    closeModal,
    setPendingSummon,
    setPendingSummonReturnToChat,
  ]);

  // ── Dismiss (D-24) ──────────────────────────────────────────────────────
  // 261130: closing the searching window no longer drops the summon. It hands
  // it to main, which waits for the world ("Waiting for your world...") and
  // joins as soon as it opens; Stop cancels it like any summon. Main's
  // pre-gate still refuses a Forge host once the world is found.
  const onClose = (): void => {
    const handoff = searching ? pendingSummonId : null;
    const toChat = returnToChat;
    if (searching) {
      endWait('closed');
      setPendingSummon(null);
      setPendingSummonReturnToChat(false);
    }
    closeModal();
    if (handoff) launchSummon(handoff, toChat, 'minecraft');
  };

  const onOpenSkinSetup = (): void => {
    if (searching) {
      endWait('skin_setup');
      setPendingSummon(null);
      setPendingSummonReturnToChat(false);
    }
    closeModal();
    openWizard(true);
  };

  return (
    <ModalShell title={null} width={520} onClose={onClose} aria-label={t('Minecraft setup')}>
      <div className={styles.tabs} role="tablist" aria-label={t('Minecraft setup topics')}>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'world'}
          className={tab === 'world' ? `${styles.tab} ${styles.tabActive}` : styles.tab}
          onClick={() => setTab('world')}
        >
          {t('Connecting to world')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'skin'}
          className={tab === 'skin' ? `${styles.tab} ${styles.tabActive}` : styles.tab}
          onClick={() => setTab('skin')}
        >
          {t('Viewing AI skin')}
        </button>
      </div>

      {tab === 'world' ? (
        <>
          <StatusPill tone={pillTone(lan.kind)} label={t(pillLabel(lan.kind))} />
          <ol className={styles.steps}>
            {STEPS.map((step, i) => (
              <li key={i} className={styles.step}>
                <span className={styles.stepNumber}>{String(i + 1).padStart(2, '0')}</span>
                <span className={styles.stepBody}>{t(step)}</span>
              </li>
            ))}
          </ol>
          <p className={styles.hint}>
            {t('Your world needs a supported Minecraft Java version. Sei supports versions up to {latest}.', {
              latest: LATEST_SUPPORTED,
            })}
          </p>
          {firewallHint ? <p className={styles.hint}>{firewallHint}</p> : null}
          {action.note ? (
            <p className={noteStyles.note} role="status" data-tone={action.note.tone}>
              {action.note.text}
            </p>
          ) : null}
          {searching ? (
            <div className={styles.searching}>
              <span className={styles.searchDots} aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
              {t('Searching for an open LAN world…')}
            </div>
          ) : null}
        </>
      ) : (
        <>
          <p className={styles.skinBody}>
            {t(
              'Companions have their own Minecraft skins, so they look right when they join your world. Seeing those skins in your game takes a quick one-time setup for your Minecraft install. You can also run it later from Settings under Custom skins.',
            )}
          </p>
          <div>
            <Button kind="accent" size="md" onClick={onOpenSkinSetup}>
              {t('Open skin setup')}
            </Button>
          </div>
        </>
      )}

      <ModalFooter>
        {tab === 'world' && action.ready && lan.kind !== 'open' ? (
          <Button kind="ghost" size="md" disabled={action.busy} onClick={action.onClick}>
            {action.label}
          </Button>
        ) : null}
        <Button kind="primary" size="md" onClick={onClose}>
          {t('Close')}
        </Button>
      </ModalFooter>
    </ModalShell>
  );
}
