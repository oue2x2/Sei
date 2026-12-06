/**
 * SignInModal — in-app sign-in / sign-up (D-01), opened from Playtime, a
 * character page and Awaken.
 *
 * 261207: the same light blue login card as the onboarding scene (LoginCard:
 * email, then the 6-digit code, then birthday + Terms for a new address;
 * Google and "Continue with ChatGPT"), over the app's usual modal scrim.
 * The card owns the flow, its close X and Esc (never mid-request). There is
 * no "Use my own API key" here: a signed-out player inside the app is
 * already on their own key, and this modal is the way onto a Sei account.
 */
import React from 'react';
import { useT } from '../lib/i18n';
import { ModalShell } from './ModalShell';
import { LoginCard } from '../onboard/LoginCard';
import cardStyles from '../onboard/onboard.module.css';

export interface SignInModalProps {
  /**
   * D-10 framing micro-copy, one short line on the email step. Null when
   * opened without an upgrade context; e.g. 'share this companion' for the
   * inline-upgrade flow (plan 07).
   */
  framingLabel: string | null;
  /** Called on dismissal AND on successful sign-in/up. Caller routes onward. */
  onClose: () => void;
}

export function SignInModal({ framingLabel, onClose }: SignInModalProps): React.ReactElement {
  const t = useT();
  return (
    <ModalShell
      title={null}
      width={380}
      // The card handles Esc itself, so it can refuse while a request runs.
      escClose={false}
      onClose={onClose}
      panelClassName={cardStyles.loginCardHost}
      aria-label={t('Sign in to Sei')}
    >
      {/* A finished sign-in closes the modal; the auth-state push routes
          App.tsx onward. */}
      <LoginCard surface="modal" framing={framingLabel} onSignedIn={onClose} onClose={onClose} />
    </ModalShell>
  );
}
