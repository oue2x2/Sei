/**
 * DevPersonaModShot: dev-only screenshot harness for the persona moderation
 * popup (T643a, 261207), NOT part of the app UI. Mounted by DevDashShot for
 * `?dashshot=personamod`, with `&part=`:
 *
 *     save     the editor's pre-save popup: Go back / I understand
 *     block    an interaction refused on cloud: I understand / Switch to local mode
 *
 * `&reason=minors|non_consent|incest|explicit|none` picks the reason
 * (default explicit), `&name=<name>` makes the block popup name the character
 * (as it does away from that character's own screen: group call, WorldLink)
 * and `&surface=` sets its surface (default chat), `&lang=<code>` the UI language, `&theme=light|dark` the
 * theme. Deliberately no real IPC (window.sei is stubbed by devHarnessStubs.ts).
 */
import React from 'react';
import { isPersonaReasonCode, PERSONA_REASON_TEXT, PERSONA_SURFACES } from '@shared/personaModeration';
import { isUiLanguage } from '@shared/uiLanguage';
import { useLangStore } from '../lib/i18n';
import { applyTheme } from '../lib/theme';
import { usePersonaModerationStore } from '../lib/stores/usePersonaModerationStore';
import { PersonaFlaggedModal } from './PersonaFlaggedModal';

function seed(): void {
  const params = new URLSearchParams(window.location.search);
  const lang = params.get('lang');
  if (isUiLanguage(lang)) useLangStore.getState().setLang(lang);
  const theme = params.get('theme');
  if (theme === 'light' || theme === 'dark') applyTheme(theme === 'light' ? 'ice' : 'midnight');
  const r = params.get('reason') ?? 'explicit';
  const reason_code = isPersonaReasonCode(r) ? r : null;
  const verdict = { reason_code, reason: reason_code ? PERSONA_REASON_TEXT[reason_code] : null };
  if (params.get('part') === 'block') {
    const name = params.get('name');
    const s = params.get('surface');
    const surface = PERSONA_SURFACES.find((x) => x === s && x !== 'save') ?? 'chat';
    usePersonaModerationStore
      .getState()
      .showBlocked({ characterId: 'dev-char', name: name ?? 'Dev', surface, ...verdict }, { named: !!name });
  } else {
    void usePersonaModerationStore.getState().ask(verdict);
  }
}

export function DevPersonaModShot(): React.ReactElement {
  // Seeded on mount, not at import: DevDashShot imports every harness.
  React.useEffect(() => seed(), []);
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'var(--window)' }}>
      <PersonaFlaggedModal />
    </div>
  );
}
