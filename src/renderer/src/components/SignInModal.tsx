/**
 * SignInModal — unified sign-in / sign-up modal (D-01).
 *
 * 261206: email + code login, one field at a time (useEmailLogin). The body
 * is the email field and Continue, then Google and "Continue with ChatGPT".
 * Continue emails a 6-digit code and the body becomes the code step
 * (auto-submits on the 6th digit, "Send a new code" behind the cooldown, "Use
 * a different email"). An address with no Sei account gets one more step,
 * date of birth (F-10 COPPA gate) + Terms, before main lands the session.
 * Sign-in and sign-up are the same flow, so there is no mode toggle, no
 * password and no forgot-password link any more.
 *
 * Dismissal label follows the UI-SPEC dismissal-label policy — a specific
 * verb+noun phrase, never the generic 'Cancel'.
 *
 * Source: 10-UI-SPEC §SignInModal + Copywriting Contract.
 */
import React, { useEffect, useState } from 'react';
import { sei } from '../lib/ipcClient';
import { useT } from '../lib/i18n';
import { useEmailLogin, trackAuthMethod } from '../lib/useEmailLogin';
import { useChatgptLogin, chatgptCodeReasonCopy } from '../lib/useChatgptLogin';
import { Button } from './Button';
import { CodeInput } from './CodeInput';
import { ModalShell, ModalFooter } from './ModalShell';
import { GoogleSignInButton } from './GoogleSignInButton';
import { ContinueWithChatGPTButton } from './ContinueWithChatGPTButton';
import { TextField } from './TextField';
import { OAuthInterstitialModal } from './OAuthInterstitialModal';
import { BirthdayAndTerms, resendLabel } from './EmailLoginParts';
import styles from './SignInModal.module.css';

export interface SignInModalProps {
  /**
   * D-10 framing micro-copy. Null when opened directly from AuthChoice; set
   * to e.g. 'browse public characters' for the inline-upgrade flow (plan 07).
   */
  framingLabel: string | null;
  /** Called on dismissal AND on successful sign-in/up. Caller routes onward. */
  onClose: () => void;
}

export function SignInModal({ framingLabel, onClose }: SignInModalProps): React.ReactElement {
  const t = useT();
  /**
   * Plan 10-05: when true, OAuthInterstitialModal mounts as a sibling above
   * this modal. SignInModal STAYS MOUNTED so a cancel returns here with the
   * typed email still filled (UI-SPEC §Interaction Contracts → OAuth flow §5).
   */
  const [oauthInFlight, setOauthInFlight] = useState(false);
  // A finished email sign-in closes the modal; the auth-state push routes
  // App.tsx onward.
  const login = useEmailLogin({ surface: 'modal', onSignedIn: onClose });
  // 261023: "Continue with ChatGPT" account sign-in; success closes the modal
  // like Google does, and the auth-state push routes App.tsx onward.
  const gpt = useChatgptLogin(onClose);
  const gptBusy = gpt.phase !== 'idle';

  /**
   * W7 region gate (260816). Pre-checked on mount over region:status so the
   * blocking body appears immediately; the submit paths below also honor a
   * main-side `region_blocked` refusal (the authoritative gate). Fails open:
   * a failed pre-check leaves the form usable.
   */
  const [regionBlocked, setRegionBlocked] = useState(false);
  useEffect(() => {
    let cancelled = false;
    sei.regionStatus().then(
      (s) => {
        if (!cancelled && s.blocked) setRegionBlocked(true);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, []);
  // Main's refusal on Continue is the authoritative gate (the pre-check above
  // fails open).
  useEffect(() => {
    if (login.regionBlocked) setRegionBlocked(true);
  }, [login.regionBlocked]);
  // 261103 (T303): the verdict is never cached, so the blocked body can ask again.
  const [regionChecking, setRegionChecking] = useState(false);
  const recheckRegion = (): void => {
    if (regionChecking) return;
    setRegionChecking(true);
    sei.regionStatus().then(
      (s) => {
        setRegionChecking(false);
        if (!s.blocked) {
          setRegionBlocked(false);
          login.clearRegionBlocked();
        }
      },
      () => setRegionChecking(false),
    );
  };

  useEffect(() => {
    // ESC closes (when not mid-request so we don't drop a pending sign-in).
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !login.busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, login.busy]);

  const onGoogleClick = (): void => {
    // Plan 10-05: hand off to OAuthInterstitialModal. SignInModal stays
    // mounted (the interstitial is a sibling, z-index 1100 > scrim 1000)
    // so on cancel the typed email is preserved automatically.
    if (login.busy || gptBusy) return;
    trackAuthMethod('google', 'modal');
    setOauthInFlight(true);
  };

  const titleText = t('Sign in to Sei');

  // W7 region gate (260816) — cloud accounts are unavailable from this
  // region, so the whole form is replaced by the blocking message and one
  // acknowledging button. The gate never touches an existing session; this
  // modal only ever fronts signup/sign-in, so blocking it whole is correct.
  // 261103 (T303): the verdict is no longer cached, so the body can be
  // re-checked. "Continue with ChatGPT" is a cloud account and stays off here.
  if (regionBlocked) {
    return (
      <ModalShell title={titleText} width={460} onClose={onClose}>
        <p className={styles.framing}>
          {t('Our servers do not currently support your region. Please continue with local mode.')}
        </p>
        <ModalFooter>
          <Button kind="quiet" size="md" onClick={recheckRegion} disabled={regionChecking}>
            {t('Check again')}
          </Button>
          <Button kind="accent" size="md" onClick={onClose}>
            {t('Got it')}
          </Button>
        </ModalFooter>
      </ModalShell>
    );
  }

  // 261023 ChatGPT code sub-state, same frame as the email code panel below.
  if (gpt.phase === 'code' || gpt.phase === 'verifying') {
    return (
      <ModalShell
        title={t('Enter your code')}
        width={460}
        escClose={gpt.phase !== 'verifying'}
        onClose={onClose}
      >
        <p className={styles.framing}>{chatgptCodeReasonCopy(gpt.reason, t)}</p>
        <p className={styles.framing}>
          {t('We sent a 6-digit code to {email}. Check spam if it is not there.', {
            email: gpt.emailHint,
          })}
        </p>
        <CodeInput
          value={gpt.code}
          onChange={gpt.setCode}
          onComplete={(v) => void gpt.submit(v)}
          disabled={gpt.phase === 'verifying'}
          invalid={!!gpt.error}
          autoFocus
          aria-label={t('Verification code')}
        />
        {gpt.error ? (
          <p className={styles.errorText} role="alert">
            {gpt.error}
          </p>
        ) : null}
        {gpt.note ? <p className={styles.framing}>{gpt.note}</p> : null}
        <ModalFooter>
          <Button
            kind="accent"
            size="md"
            disabled={gpt.phase === 'verifying' || gpt.code.length === 0}
            onClick={() => void gpt.submit()}
          >
            {gpt.phase === 'verifying' ? t('Checking…') : t('Verify')}
          </Button>
          <Button kind="quiet" size="md" disabled={gpt.resending} onClick={() => void gpt.resend()}>
            {gpt.resending ? t('Sending…') : t('Send a new code')}
          </Button>
          <Button kind="quiet" size="md" onClick={gpt.cancel}>
            {t('Back')}
          </Button>
        </ModalFooter>
      </ModalShell>
    );
  }

  // 261206 code step, inside the same scrim+modal frame. The copy is the
  // same for a new and an existing address (no account-existence signal).
  if (login.step === 'code') {
    // Keep the <strong> around the email: translate with the {email}
    // placeholder intact, then split on it and re-insert the styled node.
    const [vBefore, vAfter] = t(
      'We sent a 6-digit code to {email}. Check spam if it is not there.',
    ).split('{email}');
    return (
      <ModalShell
        title={t('Enter your code')}
        width={460}
        escClose={!login.verifying}
        onClose={onClose}
      >
        <p className={styles.framing}>
          {vBefore}
          <strong>{login.email.trim()}</strong>
          {vAfter}
        </p>
        <CodeInput
          value={login.code}
          onChange={login.setCode}
          onComplete={(v) => void login.verify(v)}
          disabled={login.verifying}
          invalid={!!login.error}
          autoFocus
          aria-label={t('Verification code')}
        />
        {login.error ? (
          <p className={styles.errorText} role="alert">
            {login.error}
          </p>
        ) : null}
        {login.note ? <p className={styles.framing}>{login.note}</p> : null}
        <div className={styles.toggleRow}>
          <button
            type="button"
            className={styles.toggleLink}
            disabled={login.resending || login.cooldownLeft > 0}
            onClick={() => void login.resend()}
          >
            {resendLabel(login, t)}
          </button>
          <button
            type="button"
            className={styles.toggleLink}
            disabled={login.verifying}
            onClick={login.changeEmail}
          >
            {t('Use a different email')}
          </button>
        </div>
        <ModalFooter>
          <Button
            kind="accent"
            size="md"
            disabled={login.verifying || login.code.length === 0}
            onClick={() => void login.verify()}
          >
            {login.verifying ? t('Checking…') : t('Verify')}
          </Button>
          <Button kind="quiet" size="md" onClick={onClose} disabled={login.verifying}>
            {t('Back to Sei')}
          </Button>
        </ModalFooter>
      </ModalShell>
    );
  }

  // 261206 new-account step (only an address with no Sei account sees it).
  // Main holds the session until this is done.
  if (login.step === 'profile') {
    return (
      <ModalShell
        title={t('Create your Sei account')}
        width={460}
        escClose={!login.finishing}
        onClose={onClose}
      >
        <p className={styles.framing}>
          {t('{email} is new to Sei. One more step and you are in.', { email: login.email.trim() })}
        </p>
        <div className={styles.form}>
          <BirthdayAndTerms
            login={login}
            classes={{
              group: styles.fieldGroup,
              label: styles.fieldLabel,
              dobRow: styles.dobRow,
              dobSelect: styles.dobSelect,
              tosRow: styles.tosCheckbox,
            }}
          />
          {login.error ? (
            <p className={styles.errorText} role="alert">
              {login.error}
            </p>
          ) : null}
        </div>
        <ModalFooter>
          <Button kind="accent" size="md" disabled={!login.canFinish} onClick={() => void login.finish()}>
            {login.finishing ? t('Creating account…') : t('Create Account')}
          </Button>
          <Button kind="quiet" size="md" disabled={login.finishing} onClick={login.changeEmail}>
            {t('Use a different email')}
          </Button>
        </ModalFooter>
      </ModalShell>
    );
  }

  return (
    <>
    <ModalShell title={titleText} width={460} escClose={!login.busy} onClose={onClose}>
        {framingLabel ? (
          <p className={styles.framing}>{t('Sign in to {action}', { action: framingLabel })}</p>
        ) : null}

        <form
          className={styles.form}
          onSubmit={(e) => {
            e.preventDefault();
            void login.submitEmail();
          }}
        >
          <div className={styles.fieldGroup}>
            <label className={styles.fieldLabel} htmlFor="signin-email">{t('Email')}</label>
            <TextField
              value={login.email}
              onChange={login.setEmail}
              placeholder="you@example.com"
              autoFocus
              aria-label={t('Email')}
              aria-invalid={!!login.error}
            />
          </div>

          {login.error ? <p className={styles.errorText} role="alert">{login.error}</p> : null}

          <Button
            kind="accent"
            size="md"
            type="submit"
            disabled={login.sending || !login.email.trim() || gptBusy}
          >
            {login.sending ? t('Sending…') : t('Continue')}
          </Button>
        </form>

        <div className={styles.divider}>{t('or')}</div>

        <GoogleSignInButton
          onClick={onGoogleClick}
          disabled={login.busy || gptBusy}
          fullWidth
          label="Continue with Google"
        />

        <ContinueWithChatGPTButton
          onClick={() => {
            trackAuthMethod('chatgpt', 'modal');
            void gpt.start();
          }}
          disabled={login.busy || gptBusy}
          busy={gpt.phase === 'browser'}
          fullWidth
        />
        {gpt.phase === 'browser' ? (
          <p className={styles.framing}>
            {t('Finish signing in to ChatGPT in the browser tab that opened.')}{' '}
            <button type="button" className={styles.toggleLink} onClick={gpt.cancel}>
              {t('Cancel')}
            </button>
          </p>
        ) : null}
        {gpt.phase === 'idle' && gpt.error ? (
          <p className={styles.errorText} role="alert">{gpt.error}</p>
        ) : null}

        <ModalFooter>
          <Button kind="quiet" size="md" onClick={onClose} disabled={login.busy}>
            {t('Back to Sei')}
          </Button>
        </ModalFooter>
    </ModalShell>
    {oauthInFlight ? (
      <OAuthInterstitialModal
        onResult={(res) => {
          setOauthInFlight(false);
          if (res.ok) {
            // Success: close SignInModal. The auth-state push will route
            // App.tsx onward (Pitfall A8).
            onClose();
          }
          // Non-ok results other than user_cancelled (which routes through
          // onCancel below) are surfaced as error variants INSIDE the
          // interstitial, where the user gets Try again / Cancel sign-in.
          // If we somehow reach here with !res.ok, just stay on SignInModal
          // with the email preserved.
        }}
        onCancel={() => {
          // Stay mounted on SignInModal; the `email` state value persists,
          // so the email field is still filled when the interstitial unmounts.
          setOauthInFlight(false);
        }}
      />
    ) : null}
    </>
  );
}
