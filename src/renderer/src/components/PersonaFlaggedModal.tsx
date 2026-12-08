/**
 * PersonaFlaggedModal (T643a, 261207): "Our system flagged this character as
 * NSFW (<reason>). At the moment cloud will not be available." Away from the
 * character's own screen it says the name instead of "this character".
 *
 * Product call (261207), copy verbatim. Save mode (the editor's pre-save
 * check): Go back / I understand. Block mode (main refused a cloud
 * interaction): I understand / Switch to local mode. State and analytics live
 * in lib/stores/usePersonaModerationStore.ts; mounted once at the App root.
 */
import React from 'react';
import { PERSONA_REASON_TEXT } from '@shared/personaModeration';
import { useT } from '../lib/i18n';
import { usePersonaModerationStore, type PersonaPrompt } from '../lib/stores/usePersonaModerationStore';
import { Button } from './Button';
import { ModalFooter, ModalShell } from './ModalShell';
import confirmStyles from './confirmModal.module.css';

/**
 * The popup's one line, translated. "this character" on that character's own
 * screen; its name when the popup is raised elsewhere (a group call,
 * WorldLink, another page). Exported for the unit test.
 */
export function personaFlaggedLine(
  prompt: Pick<PersonaPrompt, 'reason_code' | 'reason' | 'name'>,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const reasonEn = prompt.reason_code ? PERSONA_REASON_TEXT[prompt.reason_code] : prompt.reason;
  const name = prompt.name?.trim();
  if (name) {
    return reasonEn
      ? t('Our system flagged {name} as NSFW ({reason}). At the moment cloud will not be available.', {
          name,
          reason: t(reasonEn),
        })
      : t('Our system flagged {name} as NSFW. At the moment cloud will not be available.', { name });
  }
  return reasonEn
    ? t('Our system flagged this character as NSFW ({reason}). At the moment cloud will not be available.', {
        reason: t(reasonEn),
      })
    : t('Our system flagged this character as NSFW. At the moment cloud will not be available.');
}

export function PersonaFlaggedModal(): React.ReactElement | null {
  const t = useT();
  const prompt = usePersonaModerationStore((s) => s.prompt);
  const answer = usePersonaModerationStore((s) => s.answer);
  if (!prompt) return null;
  const save = prompt.mode === 'save';
  return (
    // Stacked: it can open over the editor's own modals. Click-outside does
    // not dismiss; Esc is the safe answer (Go back / I understand).
    <ModalShell
      title={null}
      aria-label={t('Cloud is not available for this character.')}
      width={420}
      tier="stacked"
      onClose={() => answer(save ? 'back' : 'understand')}
    >
      <p className={confirmStyles.body} data-testid="persona-flagged-line">
        {personaFlaggedLine(prompt, t)}
      </p>
      <ModalFooter>
        {save ? (
          <>
            <Button kind="quiet" size="md" onClick={() => answer('back')}>
              {t('Go back')}
            </Button>
            <Button kind="primary" size="md" onClick={() => answer('understand')}>
              {t('I understand')}
            </Button>
          </>
        ) : (
          <>
            <Button kind="quiet" size="md" onClick={() => answer('understand')}>
              {t('I understand')}
            </Button>
            <Button kind="primary" size="md" onClick={() => answer('switch_local')}>
              {t('Switch to local mode')}
            </Button>
          </>
        )}
      </ModalFooter>
    </ModalShell>
  );
}
