/**
 * LoginCard: the light blue sign-in card (260729 onboarding look), shared by
 * the first-run onboarding scene and the in-app SignInModal (261207).
 *
 * One flow for sign-in and sign-up (261206 email + code login): email with
 * Continue, Google and "Continue with ChatGPT" below; then the 6-digit code;
 * then, for an address with no Sei account, the birthday (COPPA) + Terms step.
 * Copy is kept to the minimum (product call 261207): the code step shows only
 * the address the code went to, the new-account step only its fields.
 *
 * In the onboarding scene the card floats on the sky (`.panel` is positioned
 * by the scene). In the app (`surface: 'modal'`) it sits inside ModalShell's
 * scrim with its own sky fill and a close X; Esc closes it unless a request
 * is in flight. The session always lands via the auth push; the host decides
 * where to go from there.
 */
import React, { useEffect, useRef, useState } from 'react';
import { sei } from '../lib/ipcClient';
import { t, useT } from '../lib/i18n';
import { useEmailLogin, trackAuthMethod } from '../lib/useEmailLogin';
import { BirthdayAndTerms, resendLabel } from '../components/EmailLoginParts';
import { useChatgptLogin, chatgptCodeReasonCopy } from '../lib/useChatgptLogin';
import { CodeInput } from '../components/CodeInput';
import { maskEmail } from '../lib/maskEmail';
import { ContinueWithChatGPTButton } from '../components/ContinueWithChatGPTButton';
import { userFacingError } from '../lib/errors';
import { fmtNodes } from './suiStage';
import type { AuthSubStep } from './onboardSteps';
import styles from './onboard.module.css';

/** Google's four-color G, per their sign-in branding assets. */
function GoogleG(): React.ReactElement {
  return (
    <svg className={styles.googleIcon} viewBox="0 0 48 48" aria-hidden="true">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  );
}

export interface LoginCardProps {
  /** 'onboarding' = the first-run scene; 'modal' = SignInModal in the app.
   * Also the `surface` of the auth analytics events. */
  surface: 'onboarding' | 'modal';
  /** Onboarding: the returning-player variant (adds "I'm new here"). */
  mode?: 'new' | 'returning';
  /** Onboarding: a signed-in account that still has to accept the Terms. */
  needsTos?: boolean;
  /** Reports how each auth attempt was initiated (sign-up form, sign-in form,
   * or Google) so the parent can tell an existing-account sign-in from a
   * fresh sign-up when the session lands. */
  onIntent?: (intent: 'signup' | 'signin' | 'oauth') => void;
  onAgreeTos?: () => void;
  /** "Use my own API key". Omitted: the link is not shown (in-app, where a
   * signed-out player is already on their own key). */
  onLocal?: () => void;
  /** Step analytics (261005): which of the card's screens is showing. */
  onSubStep?: (sub: AuthSubStep) => void;
  /** Returning panels only: "I'm new here" (replays the full Sui scene). */
  onStartFresh?: () => void;
  /** A finished sign-in (email, Google or ChatGPT). The modal closes on it. */
  onSignedIn?: () => void;
  /** In-app: the close X and Esc. */
  onClose?: () => void;
  /** In-app upgrade context ("share this companion"), one short line. */
  framing?: string | null;
}

export function LoginCard(props: LoginCardProps): React.ReactElement {
  const { surface, mode = 'new', needsTos = false, onSignedIn, onClose, framing } = props;
  const tt = useT();
  const inApp = surface === 'modal';
  /**
   * 261206: email + code login, one field at a time. Sign-in and sign-up are
   * the same flow (an unknown address gets an account, plus the birthday and
   * Terms step), so the card has no password, mode toggle or "Forgot
   * password?". Intent is reported as 'signin': whether the account is new is
   * decided from its age and profile, exactly as before.
   */
  const { onIntent } = props;
  const login = useEmailLogin({ surface, onStart: () => onIntent?.('signin'), onSignedIn });
  const [oauth, setOauth] = useState(false);
  // 261023: "Continue with ChatGPT" account sign-in. The session lands via the
  // auth push, exactly as after Google.
  const gpt = useChatgptLogin(onSignedIn);
  const gptCode = gpt.phase === 'code' || gpt.phase === 'verifying';
  /**
   * W7 region gate (260816). Pre-checked on mount over region:status so the
   * blocking panel appears before a failed submit; the submit paths below
   * also honor a main-side `region_blocked` refusal as the authoritative
   * backstop. Fails open: a failed pre-check leaves the form usable.
   */
  const [regionBlocked, setRegionBlocked] = useState(false);
  const { onSubStep } = props;
  useEffect(() => {
    onSubStep?.(
      regionBlocked
        ? 'region_blocked'
        : login.step === 'code' || gptCode
          ? 'code'
          : login.step === 'profile'
            ? 'profile'
            : oauth || gpt.phase === 'browser'
              ? 'oauth_wait'
              : 'form',
    );
  }, [onSubStep, regionBlocked, login.step, oauth, gptCode, gpt.phase]);
  // "Continue with ChatGPT" mints a Sei cloud session, so main gates it.
  useEffect(() => {
    if (gpt.failure === 'region_blocked') setRegionBlocked(true);
  }, [gpt.failure]);
  useEffect(() => {
    if (login.regionBlocked) setRegionBlocked(true);
  }, [login.regionBlocked]);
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
  // 261103 (T303): the verdict is never cached, so a player who turns on a
  // VPN or moves can ask again instead of being stuck on the panel.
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

  // In-app close (X or Esc). Never while a request is in flight, so a
  // pending sign-in is not dropped. A Google flow still waiting on the
  // browser is cancelled; the ChatGPT hook cancels its own on unmount.
  const busy = login.busy || gpt.phase === 'verifying';
  const close = (): void => {
    if (!onClose || busy) return;
    if (oauth) void sei.cancelGoogle().catch(() => undefined);
    onClose();
  };
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!onClose) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') closeRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  /** The card itself; in the app it carries the sky fill and the close X.
   * A plain function (not a component) so the body never remounts. */
  const frame = (children: React.ReactNode): React.ReactElement => (
    <div className={inApp ? `${styles.panel} ${styles.loginCard} ${styles.loginCardInApp}` : `${styles.panel} ${styles.loginCard}`}>
      {onClose ? (
        <button
          type="button"
          className={styles.loginClose}
          aria-label={tt('Close')}
          disabled={busy}
          onClick={close}
        >
          {/* Same svg X as the scene's corner controls. */}
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <path d="M6.5 6.5 17.5 17.5M17.5 6.5 6.5 17.5" />
          </svg>
        </button>
      ) : null}
      {children}
    </div>
  );

  if (needsTos) {
    return frame(
      <>
        <p className={styles.panelText}>
          {fmtNodes(tt('One more thing: the {terms} and {privacy}.'), {
            terms: (
              <a
                className={styles.panelLink}
                href="#tos"
                onClick={(e) => {
                  e.preventDefault();
                  void sei.openExternal('https://sei.gg/terms.html');
                }}
              >
                {tt('Terms of Service')}
              </a>
            ),
            privacy: (
              <a
                className={styles.panelLink}
                href="#privacy"
                onClick={(e) => {
                  e.preventDefault();
                  void sei.openExternal('https://sei.gg/privacy.html');
                }}
              >
                {tt('Privacy Policy')}
              </a>
            ),
          })}
        </p>
        <button className={styles.pill} onClick={props.onAgreeTos}>
          {tt('I agree')}
        </button>
      </>,
    );
  }

  // W7 region gate (260816) — cloud accounts are unavailable here; steer to
  // the local-setup path. Placed AFTER the needsTos branch on purpose: that
  // branch serves an already-signed-in user, and existing sessions are never
  // gated.
  // 261103 (T303): the verdict is no longer cached, so the panel can be
  // re-checked. "Continue with ChatGPT" is a cloud account and stays off
  // here; local mode's provider list has the ChatGPT plan, which OpenAI
  // gates on its own.
  if (regionBlocked) {
    return frame(
      <>
        <p className={styles.panelText}>
          {tt('Our servers do not currently support your region. Please continue with local mode.')}
        </p>
        {props.onLocal ? (
          <>
            <button className={`${styles.pill} ${styles.pillWide}`} onClick={props.onLocal}>
              {tt('Use my own API key')}
            </button>
            <p className={styles.panelNote}>{tt('Local mode can also use your ChatGPT plan.')}</p>
          </>
        ) : null}
        <button className={styles.quietLink} onClick={recheckRegion} disabled={regionChecking}>
          {tt('Check again')}
        </button>
      </>,
    );
  }

  // 261206 code step. Only the address the code went to (product call
  // 261207: no explainer, no spam hint), the same for a new and an existing
  // address, so it says nothing about whether the address has an account.
  if (login.step === 'code') {
    return frame(
      <>
        <p className={`${styles.panelText} ${styles.codeTo}`}>
            {tt('Check your email ({email}) for the code.', { email: maskEmail(login.email) })}
          </p>
        <CodeInput
          value={login.code}
          onChange={login.setCode}
          onComplete={(v) => void login.verify(v)}
          disabled={login.verifying}
          invalid={!!login.error}
          autoFocus
          rowClassName={styles.codeRow}
          cellClassName={styles.codeCell}
          aria-label={tt('Verification code')}
        />
        {login.error ? (
          <p className={styles.panelError} role="alert">
            {login.error}
          </p>
        ) : null}
        <button
          className={`${styles.pill} ${styles.pillWide}`}
          disabled={login.verifying || login.code.length === 0}
          onClick={() => void login.verify()}
        >
          {login.verifying ? tt('Checking...') : tt('Verify')}
        </button>
        <button
          className={styles.quietLink}
          disabled={login.resending || login.cooldownLeft > 0}
          onClick={() => void login.resend()}
        >
          {resendLabel(login, tt)}
        </button>
        {login.note ? <p className={styles.panelNote}>{login.note}</p> : null}
        <button className={styles.quietLink} disabled={login.verifying} onClick={login.changeEmail}>
          {tt('Use a different email')}
        </button>
      </>,
    );
  }

  // 261206 new-account step: birthday (COPPA) + Terms for an address with no
  // Sei account. Main holds the session until it is done.
  if (login.step === 'profile') {
    return frame(
      <>
        <BirthdayAndTerms
          login={login}
          classes={{
            label: styles.panelNote,
            dobRow: styles.dobRow,
            dobSelect: styles.fieldSelect,
            tosRow: styles.tosRow,
            link: styles.panelLink,
          }}
        />
        {login.error ? (
          <p className={styles.panelError} role="alert">
            {login.error}
          </p>
        ) : null}
        <button
          className={`${styles.pill} ${styles.pillWide}`}
          disabled={!login.canFinish}
          onClick={() => void login.finish()}
        >
          {login.finishing ? tt('Creating account...') : tt('Create account')}
        </button>
        <button className={styles.quietLink} disabled={login.finishing} onClick={login.changeEmail}>
          {tt('Use a different email')}
        </button>
      </>,
    );
  }

  if (oauth) {
    return (
      <GoogleWaitPanel
        frame={frame}
        onDone={() => setOauth(false)}
        onSignedIn={onSignedIn}
        onLocal={props.onLocal}
      />
    );
  }

  if (gptCode) {
    return frame(
      <>
        <p className={styles.panelText}>{chatgptCodeReasonCopy(gpt.reason, tt)}</p>
        <p className={`${styles.panelNote} ${styles.codeTo}`}>{gpt.emailHint}</p>
        <CodeInput
          value={gpt.code}
          onChange={gpt.setCode}
          onComplete={(v) => void gpt.submit(v)}
          disabled={gpt.phase === 'verifying'}
          invalid={!!gpt.error}
          autoFocus
          rowClassName={styles.codeRow}
          cellClassName={styles.codeCell}
          aria-label={tt('Verification code')}
        />
        {gpt.error ? (
          <p className={styles.panelError} role="alert">
            {gpt.error}
          </p>
        ) : null}
        <button
          className={`${styles.pill} ${styles.pillWide}`}
          disabled={gpt.phase === 'verifying' || gpt.code.length === 0}
          onClick={() => void gpt.submit()}
        >
          {gpt.phase === 'verifying' ? tt('Checking...') : tt('Verify')}
        </button>
        <button className={styles.quietLink} disabled={gpt.resending} onClick={() => void gpt.resend()}>
          {gpt.resending ? tt('Sending...') : tt('Send a new code')}
        </button>
        {gpt.note ? <p className={styles.panelNote}>{gpt.note}</p> : null}
        <button className={styles.quietLink} onClick={gpt.cancel}>
          {tt('Back')}
        </button>
      </>,
    );
  }

  if (gpt.phase === 'browser') {
    return frame(
      <>
        <p className={styles.panelText}>
          {tt(
            "We opened a browser tab to finish signing in with ChatGPT. Come back when you're done; this picks up on its own.",
          )}
        </p>
        <button className={styles.quietLink} onClick={gpt.cancel}>
          {tt('Cancel sign-in')}
        </button>
      </>,
    );
  }

  return frame(
    <>
      <img className={styles.panelLogo} src="./img/sei-text.png" alt="Sei" draggable={false} />
      {framing ? <p className={styles.panelNote}>{tt('Sign in to {action}', { action: tt(framing) })}</p> : null}
      <input
        className={styles.field}
        type="email"
        value={login.email}
        placeholder={tt('Email')}
        autoFocus
        onChange={(e) => login.setEmail(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') void login.submitEmail();
        }}
        aria-label={tt('Email')}
      />
      {login.error ? (
        <p className={styles.panelError} role="alert">
          {login.error}
        </p>
      ) : null}
      <button
        className={`${styles.pill} ${styles.pillWide}`}
        disabled={login.sending || !login.email.trim() || gpt.phase !== 'idle'}
        onClick={() => void login.submitEmail()}
      >
        {login.sending ? tt('Sending...') : tt('Continue')}
      </button>
      <button
        className={styles.googleBtn}
        disabled={login.busy}
        onClick={() => {
          trackAuthMethod('google', surface);
          onIntent?.('oauth');
          setOauth(true);
        }}
      >
        <GoogleG />
        {tt('Continue with Google')}
      </button>
      <ContinueWithChatGPTButton
        format="black"
        fullWidth
        disabled={login.busy}
        onClick={() => {
          trackAuthMethod('chatgpt', surface);
          onIntent?.('oauth');
          void gpt.start();
        }}
      />
      {gpt.error && gpt.failure !== 'region_blocked' ? (
        <p className={styles.panelError} role="alert">
          {gpt.error}
        </p>
      ) : null}
      {mode === 'returning' && props.onStartFresh ? (
        <button className={styles.quietLink} onClick={props.onStartFresh}>
          {tt("I'm new here")}
        </button>
      ) : null}
      {props.onLocal ? (
        <button className={styles.quietLink} onClick={props.onLocal}>
          {tt('Use my own API key')}
        </button>
      ) : null}
    </>,
  );
}

/** The card while Google sign-in runs in the system browser. On success (or
 * an explicit cancel) it dismisses itself; the session lands via the auth
 * push, and `onSignedIn` lets the in-app modal close. */
function GoogleWaitPanel(props: {
  frame: (children: React.ReactNode) => React.ReactElement;
  onDone: () => void;
  onSignedIn?: () => void;
  /** W7 region gate: route to the local-setup path when main refuses on region. */
  onLocal?: () => void;
}): React.ReactElement {
  const { frame } = props;
  const tt = useT();
  const [error, setError] = useState<string | null>(null);
  // W7 region gate (260816) — main refused before opening the browser.
  const [regionBlocked, setRegionBlocked] = useState(false);
  const startedRef = useRef(false);
  const inFlightRef = useRef(false);

  const start = (): void => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setError(null);
    sei.signInGoogle().then(
      (res) => {
        inFlightRef.current = false;
        if (res.ok || res.reason === 'user_cancelled') props.onDone();
        else if (res.reason === 'region_blocked') setRegionBlocked(true);
        else setError(userFacingError(res.message, t("Sign-in didn't finish. Try again.")));
        if (res.ok) props.onSignedIn?.();
      },
      () => {
        inFlightRef.current = false;
        setError(t("Sign-in didn't finish. Try again."));
      },
    );
  };

  // Kick off once on mount (ref-guarded against StrictMode double-invoke).
  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const cancel = async (): Promise<void> => {
    try {
      await sei.cancelGoogle();
    } catch {
      /* ignore — dismiss regardless */
    }
    props.onDone();
  };

  // W7 region gate. "Back" returns to the form, where a new attempt runs a
  // fresh check (261103: the verdict is never cached). Offer the local path
  // in the scene's own vocabulary.
  if (regionBlocked) {
    return frame(
      <>
        <p className={styles.panelText}>
          {tt('Our servers do not currently support your region. Please continue with local mode.')}
        </p>
        {props.onLocal ? (
          <button className={`${styles.pill} ${styles.pillWide}`} onClick={props.onLocal}>
            {tt('Use my own API key')}
          </button>
        ) : null}
        <button className={styles.quietLink} onClick={props.onDone}>
          {tt('Back')}
        </button>
      </>,
    );
  }

  if (error !== null) {
    return frame(
      <>
        <p className={styles.panelText}>{error}</p>
        <button className={`${styles.pill} ${styles.pillWide}`} onClick={start}>
          {tt('Try again')}
        </button>
        <button className={styles.quietLink} onClick={() => void cancel()}>
          {tt('Cancel sign-in')}
        </button>
      </>,
    );
  }
  return frame(
    <>
      <p className={styles.panelText}>
        {tt(
          "We opened a browser tab to finish signing in with Google. Come back when you're done; this picks up on its own.",
        )}
      </p>
      <button className={styles.quietLink} onClick={() => void cancel()}>
        {tt('Cancel sign-in')}
      </button>
    </>,
  );
}
