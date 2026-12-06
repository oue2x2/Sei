/**
 * AuthChoiceScreen — first-launch embedded sign-in surface.
 *
 * 261206: email + code login. One flow for sign-in and sign-up, one field at
 * a time (useEmailLogin):
 *   1. SeiPixelMark, then the email field and Continue
 *   2. "or" divider, the official Google button, "Continue with ChatGPT"
 *   3. "Continue locally →" text link at the very bottom (calls onChooseLocal)
 * Continue emails a 6-digit code and swaps the form for the code step
 * (auto-submits on the 6th digit, "Send a new code" behind the cooldown, "Use
 * a different email"). An address with no Sei account gets one more step,
 * date of birth (F-10 COPPA gate) + Terms, before the session lands. There is
 * no password field and no mode toggle any more; old password accounts sign
 * in with a code like everyone else.
 *
 * ESC support is preserved (on the email step, when nothing is in flight).
 * framingLabel is supported in case a caller wires it; first launch passes
 * null.
 */
import React, { useEffect, useState } from 'react';
import { useT } from '../lib/i18n';
import { useEmailLogin, trackAuthMethod } from '../lib/useEmailLogin';
import { useChatgptLogin, chatgptCodeReasonCopy } from '../lib/useChatgptLogin';
import { SeiPixelMark } from '../components/SeiPixelMark';
import { Button } from '../components/Button';
import { CodeInput } from '../components/CodeInput';
import { GoogleSignInButton } from '../components/GoogleSignInButton';
import { ContinueWithChatGPTButton } from '../components/ContinueWithChatGPTButton';
import { TextField } from '../components/TextField';
import { OAuthInterstitialModal } from '../components/OAuthInterstitialModal';
import { BirthdayAndTerms, resendLabel } from '../components/EmailLoginParts';
import styles from './AuthChoiceScreen.module.css';

export interface AuthChoiceScreenProps {
  /** Called when the user picks the bottom "Continue locally" link. Caller routes to home or onboarding per Pitfall A8. */
  onChooseLocal: () => void;
  /**
   * D-10 framing micro-copy mirrored from SignInModal — null on first-launch.
   * Kept on the API so a future inline-upgrade caller can reuse this screen.
   */
  framingLabel?: string | null;
}

export function AuthChoiceScreen({
  onChooseLocal,
  framingLabel = null,
}: AuthChoiceScreenProps): React.ReactElement {
  const t = useT();
  const [oauthInFlight, setOauthInFlight] = useState(false);
  // Signed-in routing is driven by App.tsx's auth-state subscriber on the
  // session main lands, so there is nothing to do on success here.
  const login = useEmailLogin({ surface: 'auth_choice' });
  // 261023: "Continue with ChatGPT" as an account sign-in. Success routes
  // through the same auth-state subscriber as Google.
  const gpt = useChatgptLogin();
  const gptCodeStep = gpt.phase === 'code' || gpt.phase === 'verifying';

  useEffect(() => {
    // ESC routes to local mode (when nothing is mid-flight). The screen is
    // the first interactive surface, so ESC = back-out = continue locally.
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !login.busy && login.step === 'email' && gpt.phase === 'idle') {
        onChooseLocal();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onChooseLocal, login.busy, login.step, gpt.phase]);

  const onGoogleClick = (): void => {
    if (login.busy || gpt.phase !== 'idle') return;
    trackAuthMethod('google', 'auth_choice');
    setOauthInFlight(true);
  };

  // 261023 ChatGPT code sub-state: the proxy asked for a one-time email code
  // (existing Sei account with this email, a new computer, or an email ChatGPT
  // did not vouch for). Same layout as the code panel below.
  if (gptCodeStep) {
    return (
      <div className={styles.shell}>
        <div className={styles.brandRow}>
          <SeiPixelMark height={44} />
        </div>
        <div className={styles.formPanel}>
          <h1 className={styles.title}>{t('Enter your code')}</h1>
          <p className={styles.bodyText}>{chatgptCodeReasonCopy(gpt.reason, t)}</p>
          <p className={styles.bodyText}>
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
          {gpt.note ? <p className={styles.bodyText}>{gpt.note}</p> : null}
          <Button
            kind="accent"
            size="md"
            fullWidth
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
        </div>
      </div>
    );
  }

  // 261206 code step. The copy is the same for a new and an existing
  // address: nothing here tells anyone whether the address has an account.
  if (login.step === 'code') {
    return (
      <div className={styles.shell}>
        <div className={styles.brandRow}>
          <SeiPixelMark height={44} />
        </div>
        <div className={styles.formPanel}>
          <h1 className={styles.title}>{t('Enter your code')}</h1>
          <p className={styles.bodyText}>
            {t('We sent a 6-digit code to {email}. Check spam if it is not there.', {
              email: login.email.trim(),
            })}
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
          {login.note ? <p className={styles.bodyText}>{login.note}</p> : null}
          <Button
            kind="accent"
            size="md"
            fullWidth
            disabled={login.verifying || login.code.length === 0}
            onClick={() => void login.verify()}
          >
            {login.verifying ? t('Checking…') : t('Verify')}
          </Button>
          <Button
            kind="quiet"
            size="md"
            disabled={login.resending || login.cooldownLeft > 0}
            onClick={() => void login.resend()}
          >
            {resendLabel(login, t)}
          </Button>
          <Button kind="quiet" size="md" disabled={login.verifying} onClick={login.changeEmail}>
            {t('Use a different email')}
          </Button>
        </div>
        <button type="button" className={styles.localLink} onClick={onChooseLocal}>
          {t('Continue locally →')}
        </button>
      </div>
    );
  }

  // 261206 new-account step: only an address with no Sei account sees it.
  // Main holds the session until this is done, so nobody is signed in (and
  // no account is kept) without a birthday that passes and the Terms.
  if (login.step === 'profile') {
    return (
      <div className={styles.shell}>
        <div className={styles.brandRow}>
          <SeiPixelMark height={44} />
        </div>
        <div className={styles.formPanel}>
          <h1 className={styles.title}>{t('Create your Sei account')}</h1>
          <p className={styles.bodyText}>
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
            <Button
              kind="accent"
              size="md"
              fullWidth
              disabled={!login.canFinish}
              onClick={() => void login.finish()}
            >
              {login.finishing ? t('Creating account…') : t('Create Account')}
            </Button>
            <Button kind="quiet" size="md" disabled={login.finishing} onClick={login.changeEmail}>
              {t('Use a different email')}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.shell}>
      <div className={styles.brandRow}>
        <SeiPixelMark height={44} />
      </div>

      <div className={styles.formPanel}>
        {framingLabel ? (
          <p className={styles.framing}>{t('Sign in to {label}', { label: t(framingLabel) })}</p>
        ) : null}

        <form
          className={styles.form}
          onSubmit={(e) => {
            e.preventDefault();
            void login.submitEmail();
          }}
        >
          <div className={styles.fieldGroup}>
            <label className={styles.fieldLabel} htmlFor="auth-email">{t('Email')}</label>
            <TextField
              value={login.email}
              onChange={login.setEmail}
              placeholder="you@example.com"
              autoFocus
              aria-label={t('Email')}
              aria-invalid={!!login.error}
            />
          </div>

          {login.regionBlocked ? (
            <p className={styles.errorText} role="alert">
              {t('Our servers do not currently support your region. Please continue with local mode.')}
            </p>
          ) : null}
          {login.error ? <p className={styles.errorText} role="alert">{login.error}</p> : null}

          <Button
            kind="accent"
            size="md"
            type="submit"
            fullWidth
            disabled={login.sending || !login.email.trim() || gpt.phase !== 'idle'}
          >
            {login.sending ? t('Sending…') : t('Continue')}
          </Button>
        </form>

        <div className={styles.divider}>{t('or')}</div>

        <GoogleSignInButton
          onClick={onGoogleClick}
          disabled={login.busy || gpt.phase !== 'idle'}
          fullWidth
          label="Continue with Google"
        />

        <ContinueWithChatGPTButton
          onClick={() => {
            trackAuthMethod('chatgpt', 'auth_choice');
            void gpt.start();
          }}
          disabled={login.busy || gpt.phase !== 'idle'}
          busy={gpt.phase === 'browser'}
          fullWidth
        />
        {gpt.phase === 'browser' ? (
          <p className={styles.bodyText}>
            {t('Finish signing in to ChatGPT in the browser tab that opened.')}{' '}
            <button type="button" className={styles.toggleLink} onClick={gpt.cancel}>
              {t('Cancel')}
            </button>
          </p>
        ) : null}
        {gpt.phase === 'idle' && gpt.error ? (
          <p className={styles.errorText} role="alert">{gpt.error}</p>
        ) : null}
      </div>

      <button type="button" className={styles.localLink} onClick={onChooseLocal}>
        {t('Continue locally →')}
      </button>

      {oauthInFlight ? (
        <OAuthInterstitialModal
          onResult={(res) => {
            setOauthInFlight(false);
            if (res.ok) {
              // Auth-state push routes onward (App.tsx subscriber).
            }
          }}
          onCancel={() => {
            setOauthInFlight(false);
          }}
        />
      ) : null}
    </div>
  );
}
