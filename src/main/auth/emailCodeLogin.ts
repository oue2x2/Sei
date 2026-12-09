/**
 * Email + code login (261206). One flow for sign-up and sign-in:
 *
 *   1. requestEmailCode  signInWithOtp({ shouldCreateUser: true }) emails a
 *                        6-digit code. A new address gets an account created
 *                        on the spot (GoTrue routes an unknown or unconfirmed
 *                        address through signup and mails the "Confirm signup"
 *                        template); a confirmed one gets the "Magic link"
 *                        template. Both templates carry {{ .Token }}.
 *   2. verifyEmailLogin  verifyOtp({ type: 'email' }). GoTrue checks the
 *                        `email` type against BOTH token columns (confirmation
 *                        and recovery), so it redeems either template's code
 *                        and the caller never has to know which one went out.
 *                        The proxy's ChatGPT login verifies its /otp codes the
 *                        same way in production.
 *   3. completeEmailSignup  new accounts only: date of birth (the F-10 COPPA
 *                        gate) and the Terms, then sign in.
 *
 * WHY THE VERIFY RUNS ON A THROWAWAY CLIENT. Signup used to collect the date
 * of birth and the Terms checkbox BEFORE the account existed. A code flow
 * cannot (whether the address is new is unknown until the code is redeemed,
 * and asking would leak it: T-10-04), so a new account answers them after the
 * code. If the verify ran on the app's client, SIGNED_IN would fire at once,
 * the data scope would move, and the app would route past the question. So the
 * code is redeemed on `createEphemeralAuthClient()` (memory only), main checks
 * whether the account has ever accepted the Terms, and only then hands the
 * session to the singleton with setSession. That setSession is the one
 * SIGNED_IN the app sees, with an access token it has never seen, so it is a
 * real sign-in for authState (signInStepsOwed) like any other.
 *
 * Under 13: the account is deleted through delete-me with the held token and
 * the app is never signed in.
 *
 * EMAIL BUDGET. Supabase sends at most rate_limit_email_sent emails per hour
 * for the whole project (shared with the ChatGPT login and password resets),
 * and one per address per smtp_max_frequency (60 s). The client never sends a
 * code on its own: only a press of Continue or "Send a new code" does, never a
 * retry after an error, and the resend button waits out RESEND_COOLDOWN_S. An
 * initial request for an address that got a code moments ago does not send
 * another; the panel just moves to the code step. The first request also goes
 * through the signup-guard per-IP bucket (fail-open).
 */
import type { SupabaseClient, Session, User } from '@supabase/supabase-js';
import type {
  EmailCodeRequestResult,
  EmailLoginVerifyResult,
  EmailSignupCompleteResult,
} from '../../shared/ipc';
import { REGION_BLOCKED, REGION_BLOCKED_COPY } from '../../shared/regionGate';
import { createEphemeralAuthClient, getClient } from './supabaseClient';
import {
  callSignupGuard,
  isCloudAuthRegionBlocked,
  isUnder13,
  UNDER_13_COPY,
  withTimeout,
} from './authHandlers';

const logger = {
  warn: (m: string) => console.warn(`[sei] ${m}`),
};

/** Matches the project's smtp_max_frequency (one email per address per 60 s). */
export const RESEND_COOLDOWN_S = 60;
/** The project's mailer_otp_exp: a code older than this has expired. */
export const CODE_LIFETIME_S = 3600;
/** How long a held new-account session waits for the date-of-birth step. */
const PENDING_TTL_MS = 30 * 60_000;
const AUTH_CALL_TIMEOUT_MS = 15_000;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---- user-facing copy (every string is a dictionary key) -------------------
export const COPY = {
  invalidEmail: "That doesn't look like a valid email address.",
  network: "Couldn't reach Sei's sign-in server. Check your connection and try again.",
  sendFailed: "Couldn't send the code. Try again in a moment.",
  projectBusy: 'Sei is sending a lot of sign-in emails right now. Try again in a few minutes, or use Google or ChatGPT.',
  ipBusy: 'Too many sign-in codes were asked for from this network. Try again later, or use Google or ChatGPT.',
  resendWait: 'Wait {n} seconds before asking for another code.',
  enterCode: 'Enter the code from your email.',
  wrongCode: "That code didn't work. Check it, or send a new one.",
  expiredCode: 'That code expired. Send a new one.',
  tooManyTries: 'Too many tries. Wait a minute, then enter the code again.',
  verifyNetwork: "Couldn't check that code. Check your connection and try again.",
  finishFailed: "Couldn't finish signing in. Check your connection and try again.",
  pendingExpired: 'This sign-in timed out. Enter your email again.',
} as const;

// ---- per-address send record (memory only; never logged) -------------------
interface SentRecord {
  at: number;
  failedAttempts: number;
}
const sent = new Map<string, SentRecord>();
const keyFor = (email: string): string => email.trim().toLowerCase();

// ---- held new-account session ----------------------------------------------
interface PendingSignup {
  session: Session;
  userId: string;
  email: string;
  client: SupabaseClient;
  isNewUser: boolean;
  /** Account creation time (ms), for the under-13 delete rule. */
  createdAt: number;
  at: number;
}
let pending: PendingSignup | null = null;

// One shared load: every event of a burst rides the same import.
let analyticsLoad: Promise<{ capture: (event: string, props?: Record<string, unknown>) => void }> | null = null;
function capture(event: string, props: Record<string, unknown>): void {
  analyticsLoad ??= import('../lazyAnalytics').then(({ loadAnalytics }) => loadAnalytics());
  analyticsLoad
    .then((a) => a.capture(event, props))
    .catch(() => {
      analyticsLoad = null; // try the load again next time
    });
}

interface AuthErrLike {
  message?: string;
  status?: number;
  code?: string;
  name?: string;
}

function errShape(e: unknown): AuthErrLike {
  if (e && typeof e === 'object') return e as AuthErrLike;
  return { message: String(e) };
}

/** Offline, DNS, refused, our 15 s timeout: anything that never got an answer. */
function isNetworkError(e: AuthErrLike): boolean {
  const m = (e.message ?? '').toLowerCase();
  return (
    e.status === 0 ||
    e.name === 'AuthRetryableFetchError' ||
    m === 'timeout' ||
    m.includes('fetch failed') ||
    m.includes('failed to fetch') ||
    m.includes('timed out') ||
    m.includes('network') ||
    m.includes('enotfound') ||
    m.includes('econnrefused') ||
    m.includes('econnreset')
  );
}

/** "For security purposes, you can only request this after 42 seconds." */
function perAddressWaitSeconds(e: AuthErrLike): number | null {
  const m = /after (\d+) seconds?/i.exec(e.message ?? '');
  return m ? Math.max(1, parseInt(m[1], 10)) : null;
}

/**
 * Which 429 this is. Supabase uses `over_email_send_rate_limit` both for the
 * per-address frequency (message names the seconds left) and the project-wide
 * hourly budget ("email rate limit exceeded"); `over_request_rate_limit` is
 * the per-IP bucket.
 */
export function classifyRequestError(
  e: AuthErrLike,
): { kind: 'address'; seconds: number } | { kind: 'project' | 'ip' | 'invalid_email' | 'network' | 'other' } {
  const m = (e.message ?? '').toLowerCase();
  const code = e.code ?? '';
  const seconds = perAddressWaitSeconds(e);
  if (seconds !== null && (e.status === 429 || code === 'over_email_send_rate_limit' || m.includes('security purposes'))) {
    return { kind: 'address', seconds };
  }
  if (code === 'over_email_send_rate_limit' || m.includes('email rate limit')) return { kind: 'project' };
  if (code === 'over_request_rate_limit' || e.status === 429 || m.includes('rate limit') || m.includes('too many')) {
    return { kind: 'ip' };
  }
  if (code === 'email_address_invalid' || code === 'validation_failed' || (m.includes('email') && m.includes('invalid'))) {
    return { kind: 'invalid_email' };
  }
  if (isNetworkError(e)) return { kind: 'network' };
  return { kind: 'other' };
}

/** Step 1: email a code. Creates the account when the address is new. */
export async function requestEmailCode(args: {
  email: string;
  resend?: boolean;
}): Promise<EmailCodeRequestResult> {
  const email = args.email.trim();
  const resend = args.resend === true;
  const track = (result: string, extra: Record<string, unknown> = {}): void =>
    capture('auth_code_requested', { resend, result, ...extra });

  if (!EMAIL_RE.test(email)) {
    track('invalid_email');
    return { ok: false, code: 'invalid_email', message: COPY.invalidEmail };
  }
  if (await isCloudAuthRegionBlocked()) {
    track('region_blocked');
    return { ok: false, code: REGION_BLOCKED, message: REGION_BLOCKED_COPY };
  }
  // A new code request supersedes a held new-account session.
  cancelEmailSignup();

  // Inside the per-address window Supabase would refuse anyway. On the first
  // request (the player went back and typed the same address again) the code
  // already in the inbox still works, so move on without sending.
  const key = keyFor(email);
  const prev = sent.get(key);
  if (prev) {
    const left = Math.ceil(RESEND_COOLDOWN_S - (Date.now() - prev.at) / 1000);
    if (left > 0) {
      if (!resend) {
        track('already_sent');
        return { ok: true, cooldownSeconds: left, alreadySent: true };
      }
      track('cooldown');
      return { ok: false, code: 'cooldown', message: COPY.resendWait, retryAfterSeconds: left };
    }
  }

  // Per-IP bucket (signup-guard, 5 / IP / hour) on the first request only: a
  // resend is already bounded by the cooldown and Supabase's per-address limit.
  if (!resend) {
    const guard = await callSignupGuard();
    if (guard.rateLimited) {
      track('rate_limited', { limit: 'guard' });
      return {
        ok: false,
        code: 'rate_limited',
        message: COPY.ipBusy,
        retryAfterSeconds: guard.retryAfterSeconds ?? 60,
      };
    }
  }

  const captchaToken = (await import('./captcha')).consumeCaptchaToken();
  const supabase = getClient();
  let error: AuthErrLike | null = null;
  try {
    const result = await withTimeout(
      supabase.auth.signInWithOtp({
        email,
        options: { shouldCreateUser: true, ...(captchaToken ? { captchaToken } : {}) },
      }),
      AUTH_CALL_TIMEOUT_MS,
      () =>
        ({
          data: { user: null, session: null },
          error: { message: 'timeout', status: 0 },
        }) as unknown as Awaited<ReturnType<typeof supabase.auth.signInWithOtp>>,
    );
    error = result.error ? errShape(result.error) : null;
  } catch (err) {
    error = errShape(err);
  }

  if (!error) {
    sent.set(key, { at: Date.now(), failedAttempts: 0 });
    track('sent');
    return { ok: true, cooldownSeconds: RESEND_COOLDOWN_S, alreadySent: false };
  }

  const c = classifyRequestError(error);
  logger.warn(`email code request failed: ${c.kind} (${error.status ?? '?'} ${error.code ?? ''})`);
  switch (c.kind) {
    case 'address':
      // A code went to this address within the last minute (maybe from
      // another device or before a restart). It still works.
      sent.set(key, { at: Date.now() - (RESEND_COOLDOWN_S - c.seconds) * 1000, failedAttempts: 0 });
      if (!resend) {
        track('already_sent');
        return { ok: true, cooldownSeconds: c.seconds, alreadySent: true };
      }
      track('cooldown');
      return { ok: false, code: 'cooldown', message: COPY.resendWait, retryAfterSeconds: c.seconds };
    case 'project':
      track('rate_limited', { limit: 'project' });
      return { ok: false, code: 'rate_limited', message: COPY.projectBusy };
    case 'ip':
      track('rate_limited', { limit: 'ip' });
      return { ok: false, code: 'rate_limited', message: COPY.ipBusy };
    case 'invalid_email':
      track('invalid_email');
      return { ok: false, code: 'invalid_email', message: COPY.invalidEmail };
    case 'network':
      track('network');
      return { ok: false, code: 'network', message: COPY.network };
    default:
      track('error', { status: error.status ?? null, error_code: error.code ?? null });
      return { ok: false, code: 'network', message: COPY.sendFailed };
  }
}

/** True when the account's email was confirmed by this very verify. */
function confirmedJustNow(user: User, startedAt: number): boolean {
  const confirmed = Date.parse(user.email_confirmed_at ?? user.confirmed_at ?? '');
  return Number.isFinite(confirmed) && confirmed >= startedAt - 5 * 60_000;
}

/**
 * Does this account owe the new-account step? Only email accounts made outside
 * the ChatGPT login that have NEVER accepted any Terms version: a new account,
 * or one created by an earlier code request that never finished. Google and
 * ChatGPT accounts keep the flow they had (the app's Terms gate). If the check
 * cannot reach the database, a just-confirmed address counts as new.
 */
async function owesProfile(client: SupabaseClient, user: User, isNewUser: boolean): Promise<boolean> {
  const meta = (user.app_metadata ?? {}) as { provider?: string; signup_via?: string };
  if (meta.provider && meta.provider !== 'email') return false;
  if (meta.signup_via === 'chatgpt') return false;
  const { hasAnyTosAcceptance } = await import('./tosGate');
  const any = await hasAnyTosAcceptance(user.id, client);
  if (any === 'unknown') return isNewUser;
  return any === 'no';
}

/** Hand a verified session to the app's client: the SIGNED_IN the app routes on. */
async function signInWith(session: Session): Promise<boolean> {
  try {
    const { noteSignInMethod } = await import('./authState');
    noteSignInMethod('email_code');
  } catch {
    /* analytics label only */
  }
  const supabase = getClient();
  try {
    const result = await withTimeout(
      supabase.auth.setSession({ access_token: session.access_token, refresh_token: session.refresh_token }),
      AUTH_CALL_TIMEOUT_MS,
      () =>
        ({
          data: { user: null, session: null },
          error: { message: 'timeout', status: 0 },
        }) as unknown as Awaited<ReturnType<typeof supabase.auth.setSession>>,
    );
    if (result.error || !result.data.session) {
      logger.warn(`email code setSession failed: ${result.error?.message ?? 'no session'}`);
      return false;
    }
    return true;
  } catch (err) {
    logger.warn(`email code setSession threw: ${(err as Error).message}`);
    return false;
  }
}

/** Step 2: redeem the code. */
export async function verifyEmailLogin(args: { email: string; code: string }): Promise<EmailLoginVerifyResult> {
  const email = args.email.trim();
  // Mail clients copy "123 456" or "123-456".
  const token = args.code.replace(/\D/g, '');
  if (token.length === 0) {
    return { ok: false, code: 'invalid_code', message: COPY.enterCode };
  }
  const key = keyFor(email);
  const record = sent.get(key);
  const fail = (code: 'invalid_code' | 'expired_code' | 'rate_limited' | 'network', message: string, reason: string): EmailLoginVerifyResult => {
    if (record && (code === 'invalid_code' || code === 'expired_code')) record.failedAttempts += 1;
    capture('auth_code_failed', { reason });
    return { ok: false, code, message };
  };

  const client = createEphemeralAuthClient();
  const startedAt = Date.now();
  let error: AuthErrLike | null = null;
  let session: Session | null = null;
  let user: User | null = null;
  try {
    const result = await withTimeout(
      client.auth.verifyOtp({ email, token, type: 'email' }),
      AUTH_CALL_TIMEOUT_MS,
      () =>
        ({
          data: { user: null, session: null },
          error: { message: 'timeout', status: 0 },
        }) as unknown as Awaited<ReturnType<typeof client.auth.verifyOtp>>,
    );
    if (result.error) error = errShape(result.error);
    else {
      session = result.data.session;
      user = result.data.user ?? session?.user ?? null;
    }
  } catch (err) {
    error = errShape(err);
  }

  if (error || !session || !user) {
    const e = error ?? { message: 'no session' };
    const m = (e.message ?? '').toLowerCase();
    if (e.status === 429 || e.code === 'over_request_rate_limit' || m.includes('rate limit') || m.includes('too many')) {
      return fail('rate_limited', COPY.tooManyTries, 'rate_limited');
    }
    if (isNetworkError(e)) return fail('network', COPY.verifyNetwork, 'network');
    if (
      e.code === 'otp_expired' ||
      m.includes('expired') ||
      m.includes('invalid') ||
      m.includes('not found') ||
      e.status === 400 ||
      e.status === 401 ||
      e.status === 403 ||
      e.status === 404
    ) {
      // GoTrue says "Token has expired or is invalid" for both. Call it
      // expired only when the code we sent is past its lifetime.
      const expired = record !== undefined && Date.now() - record.at > CODE_LIFETIME_S * 1000;
      return expired
        ? fail('expired_code', COPY.expiredCode, 'expired')
        : fail('invalid_code', COPY.wrongCode, 'invalid');
    }
    logger.warn(`email code verify failed: ${e.status ?? '?'} ${e.code ?? ''}`);
    return fail('network', COPY.verifyNetwork, 'error');
  }

  const isNewUser = confirmedJustNow(user, startedAt);
  const needsProfile = await owesProfile(client, user, isNewUser);
  capture('auth_code_verified', {
    is_new_user: isNewUser,
    needs_profile: needsProfile,
    failed_attempts: record?.failedAttempts ?? 0,
    s_since_sent: record ? Math.round((Date.now() - record.at) / 1000) : null,
  });
  sent.delete(key);

  if (needsProfile) {
    pending = {
      session,
      userId: user.id,
      email,
      client,
      isNewUser,
      createdAt: Date.parse(user.created_at ?? ''),
      at: Date.now(),
    };
    return { ok: true, needsProfile: true, isNewUser };
  }
  if (!(await signInWith(session))) {
    capture('auth_code_failed', { reason: 'set_session' });
    return { ok: false, code: 'network', message: COPY.finishFailed };
  }
  return { ok: true, needsProfile: false, isNewUser };
}

/** Step 3 (new accounts): date of birth and Terms, then sign in. */
export async function completeEmailSignup(args: {
  dobYear: number;
  dobMonth: number;
  dobDay: number;
}): Promise<EmailSignupCompleteResult> {
  const p = pending;
  if (!p || Date.now() - p.at > PENDING_TTL_MS) {
    pending = null;
    capture('auth_profile_completed', { result: 'expired' });
    return { ok: false, code: 'expired', message: COPY.pendingExpired };
  }
  if (isUnder13(args.dobYear, args.dobMonth, args.dobDay)) {
    pending = null;
    // Never signed in here. Remove the account only when this login made it
    // (confirmed by this verify, or created in the last day by an earlier
    // code request that never finished): an older email account with no
    // Terms row on record (made before the Terms table existed) is refused
    // but never deleted from this screen.
    const madeByThisLogin =
      p.isNewUser || (Number.isFinite(p.createdAt) && Date.now() - p.createdAt < 24 * 3600_000);
    if (!madeByThisLogin) {
      capture('auth_profile_completed', { result: 'under_13', deleted: false });
      return { ok: false, code: 'under_13', message: UNDER_13_COPY };
    }
    try {
      const { callEdgeFunction } = await import('./edgeFunctionClient');
      const res = await callEdgeFunction('delete-me', { jwt: p.session.access_token, method: 'POST' });
      if (!res.ok) logger.warn(`under-13 account delete failed: ${res.status}`);
    } catch (err) {
      logger.warn(`under-13 account delete threw: ${(err as Error).message}`);
    }
    capture('auth_profile_completed', { result: 'under_13', deleted: true });
    return { ok: false, code: 'under_13', message: UNDER_13_COPY };
  }
  // The Terms checkbox was required to submit; record it under the held
  // session BEFORE signing in, so the app's own Terms gate does not ask again.
  // A failed record is not fatal: that gate re-asks on the next check.
  try {
    const { recordAcceptance } = await import('./tosGate');
    await recordAcceptance(p.userId, p.client);
  } catch (err) {
    logger.warn(`email signup Terms record failed: ${(err as Error).message}`);
  }
  if (!(await signInWith(p.session))) {
    capture('auth_profile_completed', { result: 'set_session_failed' });
    return { ok: false, code: 'network', message: COPY.finishFailed };
  }
  pending = null;
  try {
    const { invalidateTosCache } = await import('./authState');
    invalidateTosCache();
  } catch {
    /* the cache expires on its own */
  }
  capture('auth_profile_completed', { result: 'ok', is_new_user: p.isNewUser });
  return { ok: true };
}

/** Drop a held new-account session (back, different email, panel closed). */
export function cancelEmailSignup(): void {
  if (pending) capture('auth_profile_completed', { result: 'abandoned' });
  pending = null;
}

/** TEST-ONLY. */
export function _resetEmailCodeLoginForTests(): void {
  sent.clear();
  pending = null;
}
