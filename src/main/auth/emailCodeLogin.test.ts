/**
 * emailCodeLogin (261206): the email + code login's main-process half.
 *
 * supabase-js is mocked here (the real client's SIGNED_IN routing is pinned in
 * emailCodeLogin.realClient.test.ts). What this file pins:
 *   - the email budget: one send per address per 60 s, an initial request
 *     inside the window moves on without sending, a resend inside it is
 *     refused locally, and no error path ever sends again on its own;
 *   - error classes: per-address / project / per-IP 429s, invalid, offline;
 *   - verify: wrong vs expired (GoTrue says the same thing for both), the
 *     throwaway-client redemption, new-account hold vs direct sign-in;
 *   - the new-account step: Terms recorded under the held session, the
 *     under-13 refusal (delete only accounts this login made);
 *   - analytics carry no address and no code.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  signInWithOtp: vi.fn(),
  setSession: vi.fn(),
  verifyOtp: vi.fn(),
  capture: vi.fn(),
  guard: vi.fn(),
  regionBlocked: vi.fn(),
  hasAnyTos: vi.fn(),
  recordAcceptance: vi.fn(),
  noteSignInMethod: vi.fn(),
  invalidateTosCache: vi.fn(),
  callEdgeFunction: vi.fn(),
  ephemeralClients: 0,
}));

vi.mock('./supabaseClient', () => ({
  getClient: () => ({ auth: { signInWithOtp: h.signInWithOtp, setSession: h.setSession } }),
  createEphemeralAuthClient: () => {
    h.ephemeralClients += 1;
    return { auth: { verifyOtp: h.verifyOtp }, tag: 'ephemeral' };
  },
}));
vi.mock('./authHandlers', () => ({
  callSignupGuard: () => h.guard(),
  isCloudAuthRegionBlocked: () => h.regionBlocked(),
  isUnder13: (y: number, m: number, d: number) => {
    const now = new Date();
    let age = now.getFullYear() - y;
    if (now.getMonth() + 1 < m || (now.getMonth() + 1 === m && now.getDate() < d)) age -= 1;
    return age < 13;
  },
  UNDER_13_COPY: 'Sorry, Sei accounts require you to be at least 13 years old. (COPPA compliance.)',
  withTimeout: <T,>(p: Promise<T>) => p,
}));
vi.mock('./captcha', () => ({ consumeCaptchaToken: () => undefined }));
vi.mock('./tosGate', () => ({
  hasAnyTosAcceptance: (...a: unknown[]) => h.hasAnyTos(...a),
  recordAcceptance: (...a: unknown[]) => h.recordAcceptance(...a),
}));
vi.mock('./authState', () => ({
  noteSignInMethod: (m: string) => h.noteSignInMethod(m),
  invalidateTosCache: () => h.invalidateTosCache(),
}));
vi.mock('./edgeFunctionClient', () => ({
  callEdgeFunction: (...a: unknown[]) => h.callEdgeFunction(...a),
}));
vi.mock('../lazyAnalytics', () => ({
  loadAnalytics: async () => ({ capture: h.capture }),
}));

import {
  COPY,
  _resetEmailCodeLoginForTests,
  cancelEmailSignup,
  classifyRequestError,
  completeEmailSignup,
  requestEmailCode,
  verifyEmailLogin,
} from './emailCodeLogin';

const EMAIL = 'player@example.com';
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 20));
};

function okSession(over: { confirmedAt?: string; createdAt?: string; provider?: string; signupVia?: string } = {}) {
  const now = new Date().toISOString();
  const user = {
    id: 'user-1',
    email: EMAIL,
    created_at: over.createdAt ?? now,
    email_confirmed_at: over.confirmedAt ?? now,
    app_metadata: { provider: over.provider ?? 'email', ...(over.signupVia ? { signup_via: over.signupVia } : {}) },
  };
  return {
    data: { user, session: { access_token: 'at-1', refresh_token: 'rt-1', user } },
    error: null,
  };
}

beforeEach(() => {
  vi.useRealTimers();
  _resetEmailCodeLoginForTests();
  for (const f of Object.values(h)) if (typeof f === 'function' && 'mockReset' in f) (f as ReturnType<typeof vi.fn>).mockReset();
  h.ephemeralClients = 0;
  h.signInWithOtp.mockResolvedValue({ data: { user: null, session: null }, error: null });
  h.setSession.mockResolvedValue({ data: { session: { access_token: 'at-1' }, user: {} }, error: null });
  h.guard.mockResolvedValue({ rateLimited: false });
  h.regionBlocked.mockResolvedValue(false);
  h.hasAnyTos.mockResolvedValue('yes');
  h.recordAcceptance.mockResolvedValue(undefined);
  h.callEdgeFunction.mockResolvedValue({ ok: true, status: 200 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('requestEmailCode: the email budget', () => {
  it('sends with shouldCreateUser and reports the 60 s cooldown', async () => {
    const res = await requestEmailCode({ email: `  ${EMAIL} ` });
    expect(res).toEqual({ ok: true, cooldownSeconds: 60, alreadySent: false });
    expect(h.signInWithOtp).toHaveBeenCalledTimes(1);
    expect(h.signInWithOtp).toHaveBeenCalledWith({ email: EMAIL, options: { shouldCreateUser: true } });
  });

  it('an initial request inside the window moves on without a second email', async () => {
    await requestEmailCode({ email: EMAIL });
    const again = await requestEmailCode({ email: EMAIL.toUpperCase() });
    expect(again.ok).toBe(true);
    expect(again.ok && again.alreadySent).toBe(true);
    expect(h.signInWithOtp).toHaveBeenCalledTimes(1);
  });

  it('a resend inside the window is refused locally (no request at all)', async () => {
    await requestEmailCode({ email: EMAIL });
    const res = await requestEmailCode({ email: EMAIL, resend: true });
    expect(res.ok).toBe(false);
    expect(!res.ok && res.code).toBe('cooldown');
    expect(!res.ok && res.retryAfterSeconds).toBeGreaterThan(55);
    expect(h.signInWithOtp).toHaveBeenCalledTimes(1);
  });

  it('a resend after the window sends again, and skips the per-IP guard', async () => {
    vi.useFakeTimers({ now: Date.now() });
    await requestEmailCode({ email: EMAIL });
    vi.advanceTimersByTime(61_000);
    const res = await requestEmailCode({ email: EMAIL, resend: true });
    expect(res).toEqual({ ok: true, cooldownSeconds: 60, alreadySent: false });
    expect(h.signInWithOtp).toHaveBeenCalledTimes(2);
    expect(h.guard).toHaveBeenCalledTimes(1);
  });

  it('a Supabase per-address 429 on a first request counts as already sent', async () => {
    h.signInWithOtp.mockResolvedValue({
      data: {},
      error: { status: 429, code: 'over_email_send_rate_limit', message: 'For security purposes, you can only request this after 37 seconds.' },
    });
    const res = await requestEmailCode({ email: EMAIL });
    expect(res).toEqual({ ok: true, cooldownSeconds: 37, alreadySent: true });
    // ...and the follow-up resend waits it out locally.
    const resend = await requestEmailCode({ email: EMAIL, resend: true });
    expect(!resend.ok && resend.code).toBe('cooldown');
    expect(h.signInWithOtp).toHaveBeenCalledTimes(1);
  });

  it('the project-wide hourly cap and the per-IP limit are rate_limited, never retried', async () => {
    h.signInWithOtp.mockResolvedValueOnce({
      data: {},
      error: { status: 429, code: 'over_email_send_rate_limit', message: 'email rate limit exceeded' },
    });
    const a = await requestEmailCode({ email: EMAIL });
    expect(a).toEqual({ ok: false, code: 'rate_limited', message: COPY.projectBusy });
    h.signInWithOtp.mockResolvedValueOnce({
      data: {},
      error: { status: 429, code: 'over_request_rate_limit', message: 'Request rate limit reached' },
    });
    const b = await requestEmailCode({ email: 'other@example.com' });
    expect(b).toEqual({ ok: false, code: 'rate_limited', message: COPY.ipBusy });
    expect(h.signInWithOtp).toHaveBeenCalledTimes(2);
  });

  it('the signup-guard per-IP bucket stops the send before Supabase', async () => {
    h.guard.mockResolvedValue({ rateLimited: true, retryAfterSeconds: 900 });
    const res = await requestEmailCode({ email: EMAIL });
    expect(!res.ok && res.code).toBe('rate_limited');
    expect(h.signInWithOtp).not.toHaveBeenCalled();
  });

  it('offline is network; a malformed address never reaches Supabase; region gate holds', async () => {
    h.signInWithOtp.mockRejectedValueOnce(Object.assign(new Error('fetch failed'), { name: 'AuthRetryableFetchError' }));
    const off = await requestEmailCode({ email: EMAIL });
    expect(off).toEqual({ ok: false, code: 'network', message: COPY.network });
    // A failed send leaves no window: pressing Continue again may send.
    const bad = await requestEmailCode({ email: 'not-an-email' });
    expect(!bad.ok && bad.code).toBe('invalid_email');
    h.regionBlocked.mockResolvedValueOnce(true);
    const region = await requestEmailCode({ email: EMAIL });
    expect(!region.ok && region.code).toBe('region_blocked');
    expect(h.signInWithOtp).toHaveBeenCalledTimes(1);
  });

  it('classifies the GoTrue error shapes', () => {
    expect(classifyRequestError({ status: 429, message: 'For security purposes, you can only request this after 5 seconds.' })).toEqual({ kind: 'address', seconds: 5 });
    expect(classifyRequestError({ status: 429, code: 'over_email_send_rate_limit', message: 'email rate limit exceeded' }).kind).toBe('project');
    expect(classifyRequestError({ status: 429, code: 'over_request_rate_limit', message: 'x' }).kind).toBe('ip');
    expect(classifyRequestError({ status: 400, code: 'email_address_invalid', message: 'Email address "x" is invalid' }).kind).toBe('invalid_email');
    expect(classifyRequestError({ status: 0, message: 'timeout' }).kind).toBe('network');
    expect(classifyRequestError({ status: 500, message: 'Error sending magic link email' }).kind).toBe('other');
  });
});

describe('verifyEmailLogin', () => {
  it('redeems on a throwaway client with type email, then signs the app in', async () => {
    await requestEmailCode({ email: EMAIL });
    h.verifyOtp.mockResolvedValue(okSession({ confirmedAt: '2025-01-01T00:00:00Z', createdAt: '2025-01-01T00:00:00Z' }));
    const res = await verifyEmailLogin({ email: EMAIL, code: '123 456' });
    expect(res).toEqual({ ok: true, needsProfile: false, isNewUser: false });
    expect(h.ephemeralClients).toBe(1);
    expect(h.verifyOtp).toHaveBeenCalledWith({ email: EMAIL, token: '123456', type: 'email' });
    expect(h.noteSignInMethod).toHaveBeenCalledWith('email_code');
    expect(h.setSession).toHaveBeenCalledWith({ access_token: 'at-1', refresh_token: 'rt-1' });
  });

  it('a wrong code is invalid_code; the same answer past the code lifetime is expired_code', async () => {
    vi.useFakeTimers({ now: Date.now() });
    await requestEmailCode({ email: EMAIL });
    const gotrue = { data: { user: null, session: null }, error: { status: 403, code: 'otp_expired', message: 'Token has expired or is invalid' } };
    h.verifyOtp.mockResolvedValue(gotrue);
    const wrong = await verifyEmailLogin({ email: EMAIL, code: '000000' });
    expect(wrong).toEqual({ ok: false, code: 'invalid_code', message: COPY.wrongCode });
    vi.advanceTimersByTime(3601_000);
    const old = await verifyEmailLogin({ email: EMAIL, code: '000000' });
    expect(old).toEqual({ ok: false, code: 'expired_code', message: COPY.expiredCode });
    expect(h.setSession).not.toHaveBeenCalled();
    // A failed verify never sends a new code on its own.
    expect(h.signInWithOtp).toHaveBeenCalledTimes(1);
  });

  it('429 on verify is rate_limited; offline is network; empty code never calls out', async () => {
    h.verifyOtp.mockResolvedValueOnce({ data: {}, error: { status: 429, code: 'over_request_rate_limit', message: 'too many' } });
    expect(await verifyEmailLogin({ email: EMAIL, code: '123456' })).toEqual({
      ok: false,
      code: 'rate_limited',
      message: COPY.tooManyTries,
    });
    h.verifyOtp.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await verifyEmailLogin({ email: EMAIL, code: '123456' })).toEqual({
      ok: false,
      code: 'network',
      message: COPY.verifyNetwork,
    });
    expect(await verifyEmailLogin({ email: EMAIL, code: ' - ' })).toEqual({
      ok: false,
      code: 'invalid_code',
      message: COPY.enterCode,
    });
    expect(h.verifyOtp).toHaveBeenCalledTimes(2);
  });

  it('a new email account is held (no sign-in) until the profile step', async () => {
    h.hasAnyTos.mockResolvedValue('no');
    h.verifyOtp.mockResolvedValue(okSession());
    const res = await verifyEmailLogin({ email: EMAIL, code: '123456' });
    expect(res).toEqual({ ok: true, needsProfile: true, isNewUser: true });
    expect(h.setSession).not.toHaveBeenCalled();
    // The Terms lookup ran under the held (throwaway) client.
    expect(h.hasAnyTos.mock.calls[0][0]).toBe('user-1');
    expect((h.hasAnyTos.mock.calls[0][1] as { tag?: string }).tag).toBe('ephemeral');
  });

  it('Google and ChatGPT-made accounts never get the profile step', async () => {
    h.hasAnyTos.mockResolvedValue('no');
    h.verifyOtp.mockResolvedValueOnce(okSession({ provider: 'google' }));
    expect((await verifyEmailLogin({ email: EMAIL, code: '123456' })).ok).toBe(true);
    h.verifyOtp.mockResolvedValueOnce(okSession({ signupVia: 'chatgpt' }));
    const r = await verifyEmailLogin({ email: EMAIL, code: '123456' });
    expect(r.ok && r.needsProfile).toBe(false);
    expect(h.setSession).toHaveBeenCalledTimes(2);
  });

  it('an unreachable Terms lookup falls back to "is the address new"', async () => {
    h.hasAnyTos.mockResolvedValue('unknown');
    h.verifyOtp.mockResolvedValueOnce(okSession());
    const fresh = await verifyEmailLogin({ email: EMAIL, code: '123456' });
    expect(fresh.ok && fresh.needsProfile).toBe(true);
    cancelEmailSignup();
    h.verifyOtp.mockResolvedValueOnce(okSession({ confirmedAt: '2025-01-01T00:00:00Z', createdAt: '2025-01-01T00:00:00Z' }));
    const old = await verifyEmailLogin({ email: EMAIL, code: '123456' });
    expect(old.ok && old.needsProfile).toBe(false);
  });

  it('a failed hand-off to the app client is reported, not a silent success', async () => {
    h.verifyOtp.mockResolvedValue(okSession({ confirmedAt: '2025-01-01T00:00:00Z' }));
    h.setSession.mockResolvedValue({ data: { session: null }, error: { message: 'fetch failed', status: 0 } });
    expect(await verifyEmailLogin({ email: EMAIL, code: '123456' })).toEqual({
      ok: false,
      code: 'network',
      message: COPY.finishFailed,
    });
  });
});

describe('completeEmailSignup', () => {
  async function holdNewAccount(over: Parameters<typeof okSession>[0] = {}): Promise<void> {
    h.hasAnyTos.mockResolvedValue('no');
    h.verifyOtp.mockResolvedValue(okSession(over));
    const r = await verifyEmailLogin({ email: EMAIL, code: '123456' });
    expect(r.ok && r.needsProfile).toBe(true);
  }

  it('records the Terms under the held session, then signs in', async () => {
    await holdNewAccount();
    const res = await completeEmailSignup({ dobYear: 1990, dobMonth: 5, dobDay: 4 });
    expect(res).toEqual({ ok: true });
    expect(h.recordAcceptance).toHaveBeenCalledTimes(1);
    expect(h.recordAcceptance.mock.calls[0][0]).toBe('user-1');
    expect((h.recordAcceptance.mock.calls[0][1] as { tag?: string }).tag).toBe('ephemeral');
    expect(h.recordAcceptance.mock.invocationCallOrder[0]).toBeLessThan(h.setSession.mock.invocationCallOrder[0]);
    expect(h.invalidateTosCache).toHaveBeenCalled();
    // The hold is spent.
    expect((await completeEmailSignup({ dobYear: 1990, dobMonth: 5, dobDay: 4 })).ok).toBe(false);
  });

  it('under 13: never signs in, deletes the account this login just made', async () => {
    await holdNewAccount();
    const y = new Date().getFullYear() - 10;
    const res = await completeEmailSignup({ dobYear: y, dobMonth: 1, dobDay: 1 });
    expect(!res.ok && res.code).toBe('under_13');
    expect(h.setSession).not.toHaveBeenCalled();
    expect(h.recordAcceptance).not.toHaveBeenCalled();
    expect(h.callEdgeFunction).toHaveBeenCalledWith('delete-me', { jwt: 'at-1', method: 'POST' });
  });

  it('under 13 on an older account with no Terms row: refused, never deleted', async () => {
    await holdNewAccount({ confirmedAt: '2024-01-01T00:00:00Z', createdAt: '2024-01-01T00:00:00Z' });
    const res = await completeEmailSignup({ dobYear: new Date().getFullYear() - 10, dobMonth: 1, dobDay: 1 });
    expect(!res.ok && res.code).toBe('under_13');
    expect(h.callEdgeFunction).not.toHaveBeenCalled();
    expect(h.setSession).not.toHaveBeenCalled();
  });

  it('cancel drops the hold; a later finish says the sign-in timed out', async () => {
    await holdNewAccount();
    cancelEmailSignup();
    expect(await completeEmailSignup({ dobYear: 1990, dobMonth: 1, dobDay: 1 })).toEqual({
      ok: false,
      code: 'expired',
      message: COPY.pendingExpired,
    });
    expect(h.setSession).not.toHaveBeenCalled();
  });

  it('a new code request also drops a held account', async () => {
    await holdNewAccount();
    await requestEmailCode({ email: 'someone-else@example.com' });
    expect((await completeEmailSignup({ dobYear: 1990, dobMonth: 1, dobDay: 1 })).ok).toBe(false);
  });
});

describe('analytics', () => {
  it('no event carries the address or the code', async () => {
    h.hasAnyTos.mockResolvedValue('no');
    await requestEmailCode({ email: EMAIL });
    h.verifyOtp.mockResolvedValueOnce({ data: {}, error: { status: 403, message: 'Token has expired or is invalid' } });
    await verifyEmailLogin({ email: EMAIL, code: '987654' });
    h.verifyOtp.mockResolvedValueOnce(okSession());
    await verifyEmailLogin({ email: EMAIL, code: '123456' });
    await completeEmailSignup({ dobYear: 1990, dobMonth: 1, dobDay: 1 });
    await flush();
    const events = h.capture.mock.calls.map((c) => c[0]);
    expect(events).toEqual(
      expect.arrayContaining(['auth_code_requested', 'auth_code_failed', 'auth_code_verified', 'auth_profile_completed']),
    );
    const blob = JSON.stringify(h.capture.mock.calls);
    expect(blob).not.toContain('player');
    expect(blob).not.toContain('example.com');
    expect(blob).not.toContain('987654');
    expect(blob).not.toContain('123456');
    const verified = h.capture.mock.calls.find((c) => c[0] === 'auth_code_verified')?.[1];
    expect(verified).toMatchObject({ is_new_user: true, needs_profile: true, failed_attempts: 1 });
    const failed = h.capture.mock.calls.find((c) => c[0] === 'auth_code_failed')?.[1];
    expect(failed).toEqual({ reason: 'invalid' });
  });
});
