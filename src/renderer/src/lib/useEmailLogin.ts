/**
 * useEmailLogin — the email + code login state machine (261206).
 *
 * One flow for sign-up and sign-in, one field at a time:
 *   email    the address, with Google and ChatGPT below it
 *   code     the 6-digit code we emailed (auto-submits on the 6th digit)
 *   profile  NEW accounts only: date of birth (COPPA) + Terms, then in
 *
 * Two components show it (AuthChoiceScreen, and onboard/LoginCard, which the
 * onboarding scene and SignInModal share since 261207) and differ only in chrome; the behaviour lives here so they can
 * not drift. Main owns the network, the email budget and the session
 * (src/main/auth/emailCodeLogin.ts); this hook owns entry, the resend
 * cooldown and the copy.
 *
 * Email budget: nothing here ever sends a code on its own. Only Continue and
 * "Send a new code" do, the latter disabled for the cooldown main reports
 * (the project's one-email-per-address-per-60s limit), and an error never
 * triggers a retry.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { sei } from './ipcClient';
import { useT } from './i18n';
import { userFacingError } from './errors';

export type EmailLoginStep = 'email' | 'code' | 'profile';
export type AuthSurface = 'auth_choice' | 'modal' | 'onboarding';

/** Which sign-in the player picked (shape only; never the address). */
export function trackAuthMethod(method: 'email' | 'google' | 'chatgpt', surface: AuthSurface): void {
  try {
    sei.track('auth_method_chosen', { method, surface });
  } catch {
    /* analytics must never break sign-in */
  }
}

/** Same lightweight shape check main applies (main is the authority). */
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface EmailLoginState {
  step: EmailLoginStep;
  email: string;
  setEmail: (v: string) => void;
  code: string;
  setCode: (v: string) => void;
  dobYear: number;
  dobMonth: number;
  dobDay: number;
  setDob: (part: 'year' | 'month' | 'day', v: number) => void;
  tosChecked: boolean;
  setTosChecked: (v: boolean) => void;
  /** Requesting the first code. */
  sending: boolean;
  resending: boolean;
  verifying: boolean;
  finishing: boolean;
  busy: boolean;
  error: string | null;
  /** Status line under the code ("Sent.", "We already sent a code"). */
  note: string | null;
  /** Seconds until "Send a new code" is allowed again. */
  cooldownLeft: number;
  /** Main refused on region (W7); the surface shows its blocking body. */
  regionBlocked: boolean;
  clearRegionBlocked: () => void;
  canFinish: boolean;
  submitEmail: () => Promise<void>;
  resend: () => Promise<void>;
  verify: (candidate?: string) => Promise<void>;
  finish: () => Promise<void>;
  /** Back to the email step ("Use a different email"). */
  changeEmail: () => void;
}

export interface UseEmailLoginOptions {
  surface: AuthSurface;
  /** Called once the account is signed in (the auth push routes onward). */
  onSignedIn?: () => void;
  /** Called when the player starts an email sign-in (onboarding's intent). */
  onStart?: () => void;
}

export function useEmailLogin(opts: UseEmailLoginOptions): EmailLoginState {
  const t = useT();
  const { surface } = opts;
  const onSignedInRef = useRef(opts.onSignedIn);
  onSignedInRef.current = opts.onSignedIn;
  const onStartRef = useRef(opts.onStart);
  onStartRef.current = opts.onStart;

  const [step, setStep] = useState<EmailLoginStep>('email');
  const [email, setEmailRaw] = useState('');
  const [code, setCode] = useState('');
  const [dobYear, setDobYear] = useState(0);
  const [dobMonth, setDobMonth] = useState(0);
  const [dobDay, setDobDay] = useState(0);
  const [tosChecked, setTosChecked] = useState(false);
  const [sending, setSending] = useState(false);
  const [resending, setResending] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [regionBlocked, setRegionBlocked] = useState(false);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  /** The address the code went to (the field can be edited only on step 1). */
  const sentTo = useRef<string | null>(null);
  /** One redemption at a time: CodeInput fires on the 6th digit and on Enter. */
  const verifyInFlight = useRef(false);
  /** Main holds a new-account session until finish or cancel. */
  const holdsPending = useRef(false);
  const finishInFlight = useRef(false);

  // Tick the resend countdown only while one is running.
  useEffect(() => {
    if (cooldownUntil <= Date.now()) return undefined;
    const id = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= cooldownUntil) clearInterval(id);
    }, 500);
    return () => clearInterval(id);
  }, [cooldownUntil]);
  const cooldownLeft = Math.max(0, Math.ceil((cooldownUntil - now) / 1000));
  const startCooldown = (seconds: number): void => {
    const n = Date.now();
    setNow(n);
    setCooldownUntil(n + Math.max(0, seconds) * 1000);
  };

  // Leaving with a held new-account session drops it in main.
  useEffect(
    () => () => {
      if (holdsPending.current && !finishInFlight.current) void sei.cancelEmailSignup().catch(() => undefined);
    },
    [],
  );

  const setEmail = useCallback((v: string) => {
    setEmailRaw(v);
    setError(null);
  }, []);

  const submitEmail = useCallback(async (): Promise<void> => {
    if (sending) return;
    const addr = email.trim();
    setError(null);
    setNote(null);
    if (!EMAIL_RE.test(addr)) {
      setError(t("That doesn't look like a valid email address."));
      return;
    }
    setSending(true);
    trackAuthMethod('email', surface);
    onStartRef.current?.();
    try {
      const res = await sei.requestEmailCode({ email: addr });
      if (res.ok) {
        sentTo.current = addr;
        setCode('');
        startCooldown(res.cooldownSeconds);
        if (res.alreadySent) setNote(t('We already sent a code to this address. It still works.'));
        setStep('code');
      } else if (res.code === 'region_blocked') {
        setRegionBlocked(true);
      } else {
        setError(userFacingError(t(res.message)));
      }
    } catch (err) {
      setError(userFacingError(err, t("Couldn't send the code. Try again in a moment.")));
    } finally {
      setSending(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [email, sending, surface, t]);

  const resend = useCallback(async (): Promise<void> => {
    const addr = sentTo.current;
    if (!addr || resending || cooldownLeft > 0) return;
    setResending(true);
    setNote(null);
    setError(null);
    try {
      const res = await sei.requestEmailCode({ email: addr, resend: true });
      if (res.ok) {
        startCooldown(res.cooldownSeconds);
        setCode('');
        setNote(t('Sent. Give it a minute, and check spam too.'));
      } else if (res.code === 'cooldown') {
        startCooldown(res.retryAfterSeconds ?? 60);
      } else if (res.code === 'region_blocked') {
        setRegionBlocked(true);
      } else {
        setNote(userFacingError(t(res.message)));
      }
    } catch {
      setNote(t("Couldn't send a new code. Try again in a moment."));
    } finally {
      setResending(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cooldownLeft, resending, t]);

  const verify = useCallback(
    async (candidate?: string): Promise<void> => {
      const addr = sentTo.current;
      const value = (candidate ?? code).replace(/\D/g, '');
      if (!addr || value.length === 0 || verifyInFlight.current) return;
      verifyInFlight.current = true;
      setError(null);
      setNote(null);
      setVerifying(true);
      try {
        const res = await sei.verifyEmailLogin({ email: addr, code: value });
        if (res.ok) {
          if (res.needsProfile) {
            holdsPending.current = true;
            setStep('profile');
          } else {
            onSignedInRef.current?.();
          }
          return;
        }
        setError(userFacingError(t(res.message)));
        // A wrong or expired code clears so the next try starts empty; a
        // network failure keeps the digits (retyping a right code helps nobody).
        if (res.code === 'invalid_code' || res.code === 'expired_code') setCode('');
      } catch (err) {
        setError(userFacingError(err, t("Couldn't check that code. Try again.")));
      } finally {
        verifyInFlight.current = false;
        setVerifying(false);
      }
    },
    [code, t],
  );

  const canFinish = dobYear > 0 && dobMonth > 0 && dobDay > 0 && tosChecked && !finishing;

  const finish = useCallback(async (): Promise<void> => {
    if (!canFinish || finishInFlight.current) return;
    finishInFlight.current = true;
    setFinishing(true);
    setError(null);
    try {
      const res = await sei.completeEmailSignup({ dobYear, dobMonth, dobDay });
      if (res.ok) {
        holdsPending.current = false;
        onSignedInRef.current?.();
        return;
      }
      holdsPending.current = false;
      if (res.code === 'network') {
        // Main still holds the session: let them press again.
        holdsPending.current = true;
        setError(userFacingError(t(res.message)));
        return;
      }
      // under_13 (the account is gone) or expired: back to the start.
      setStep('email');
      setCode('');
      sentTo.current = null;
      setError(userFacingError(t(res.message)));
    } catch (err) {
      setError(userFacingError(err, t("Couldn't finish signing in. Check your connection and try again.")));
    } finally {
      finishInFlight.current = false;
      setFinishing(false);
    }
  }, [canFinish, dobDay, dobMonth, dobYear, t]);

  const changeEmail = useCallback((): void => {
    if (holdsPending.current) {
      holdsPending.current = false;
      void sei.cancelEmailSignup().catch(() => undefined);
    }
    setStep('email');
    setCode('');
    setError(null);
    setNote(null);
    setTosChecked(false);
  }, []);

  const setDob = useCallback((part: 'year' | 'month' | 'day', v: number): void => {
    if (part === 'year') setDobYear(v);
    else if (part === 'month') setDobMonth(v);
    else setDobDay(v);
  }, []);

  return {
    step,
    email,
    setEmail,
    code,
    setCode,
    dobYear,
    dobMonth,
    dobDay,
    setDob,
    tosChecked,
    setTosChecked,
    sending,
    resending,
    verifying,
    finishing,
    busy: sending || verifying || finishing,
    error,
    note,
    cooldownLeft,
    regionBlocked,
    clearRegionBlocked: () => setRegionBlocked(false),
    canFinish,
    submitEmail,
    resend,
    verify,
    finish,
    changeEmail,
  };
}
