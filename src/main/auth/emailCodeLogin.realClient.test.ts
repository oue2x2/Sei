/**
 * Email + code login (261206) on the REAL supabase-js client, through main's
 * auth state (same fake-GoTrue approach as loginLockOnRestart.test.ts).
 *
 * The verify runs on a throwaway client and the session is then handed to the
 * app's client with setSession. These tests pin that the hand-off is a REAL
 * sign-in for authState (a SIGNED_IN with an access token it has never seen):
 * the scope moves to the account, the sign-in steps run once, and
 * `signed_in` is captured with method 'email_code'. And that a new account is
 * NOT signed in until the birthday + Terms step, with the Terms row written
 * under the held session's token before the app sees the account.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/tmp' } }));
const switchScopeMock = vi.fn();
vi.mock('../profile/profileScope', () => ({
  switchScopeForAuth: (...a: unknown[]) => switchScopeMock(...a),
}));
vi.mock('../apiKeyStore', () => ({ applyCloudDefaultForSignIn: vi.fn(async () => {}) }));
vi.mock('../cloud/reconcileLocalOwnership', () => ({ reconcileLocalOwnershipOnSignIn: vi.fn(async () => {}) }));
vi.mock('../ipc', () => ({ remoderateResetSharedCharactersOnSignIn: vi.fn(async () => {}) }));
vi.mock('../configStore', () => ({ loadConfig: vi.fn(async () => ({})) }));
vi.mock('../cloud/cloudCharacterClient', () => ({ upsertMyProfile: vi.fn(async () => {}) }));
vi.mock('../analytics', () => ({ identifyUser: vi.fn(), capture: vi.fn(), resetUser: vi.fn() }));
vi.mock('../cloud/librarySync', () => ({ syncLibraryRoster: vi.fn(async () => {}) }));
vi.mock('./captcha', () => ({ consumeCaptchaToken: () => undefined }));
const edgeMock = vi.fn(async () => ({ ok: true, status: 200 }));
vi.mock('./edgeFunctionClient', () => ({ callEdgeFunction: (...a: unknown[]) => edgeMock(...(a as [])) }));

const URL_BASE = 'https://proj.supabase.co';
let client: SupabaseClient;
let server: FakeServer;
vi.mock('./supabaseClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./supabaseClient')>()),
  getClient: () => client,
  createEphemeralAuthClient: () =>
    createClient(URL_BASE, 'sb_publishable_test', {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: server.fetch },
    }),
}));
vi.mock('./authHandlers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./authHandlers')>()),
  callSignupGuard: async () => ({ rateLimited: false }),
  isCloudAuthRegionBlocked: async () => false,
}));

import { setActiveScope, getActiveScope } from '../paths';
import { capture } from '../analytics';
import { applyCloudDefaultForSignIn } from '../apiKeyStore';
import { initAuthState, getCurrentAuthState, _disposeForTests, _scopeSwitchSettledForTests } from './authState';
import {
  _resetEmailCodeLoginForTests,
  completeEmailSignup,
  requestEmailCode,
  verifyEmailLogin,
} from './emailCodeLogin';

const USER_ID = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
const EMAIL = 'player@example.com';

let jwtSerial = 0;
function fakeJwt(sub: string, exp: number): string {
  const b64 = (o: object): string => Buffer.from(JSON.stringify(o)).toString('base64url');
  jwtSerial += 1;
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, exp, role: 'authenticated', session_id: `s-${jwtSerial}` })}.sig`;
}

interface FakeServer {
  /** The account is brand new: confirmed by this verify, no Terms row. */
  newAccount: boolean;
  tosRows: string[];
  otpCalls: number;
  verifyBodies: Array<Record<string, unknown>>;
  /** Bearer tokens seen on PostgREST calls, by method. */
  restAuth: Array<[string, string]>;
  issued: string[];
  fetch: typeof fetch;
}

function fakeServer(): FakeServer {
  const userBody = (): Record<string, unknown> => {
    const at = s.newAccount ? new Date().toISOString() : '2026-05-01T00:00:00Z';
    return {
      id: USER_ID,
      aud: 'authenticated',
      role: 'authenticated',
      email: EMAIL,
      email_confirmed_at: at,
      created_at: at,
      app_metadata: { provider: 'email', providers: ['email'] },
      user_metadata: {},
    };
  };
  const s: FakeServer = {
    newAccount: false,
    tosRows: [],
    otpCalls: 0,
    verifyBodies: [],
    restAuth: [],
    issued: [],
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      const json = (body: unknown, status = 200): Response =>
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (url.includes('/auth/v1/otp')) {
        s.otpCalls += 1;
        return json({});
      }
      if (url.endsWith('/auth/v1/verify')) {
        s.verifyBodies.push(JSON.parse(String(init?.body ?? '{}')));
        const now = Math.floor(Date.now() / 1000);
        const access = fakeJwt(USER_ID, now + 3600);
        s.issued.push(access);
        return json({
          access_token: access,
          token_type: 'bearer',
          expires_in: 3600,
          expires_at: now + 3600,
          refresh_token: `rt-${s.issued.length}`,
          user: userBody(),
        });
      }
      if (url.endsWith('/auth/v1/user')) return json(userBody());
      if (url.includes('/rest/v1/tos_acceptance')) {
        s.restAuth.push([method, headers.get('authorization') ?? '']);
        if (method === 'POST') {
          s.tosRows.push(USER_ID);
          return new Response(null, { status: 201 });
        }
        return json(s.tosRows.map((id) => ({ user_id: id })));
      }
      return json({ msg: 'not found' }, 404);
    }) as typeof fetch,
  };
  return s;
}

function memoryStorage(): { getItem(k: string): Promise<string | null>; setItem(k: string, v: string): Promise<void>; removeItem(k: string): Promise<void> } {
  const m = new Map<string, string>();
  return {
    getItem: async (k) => m.get(k) ?? null,
    setItem: async (k, v) => void m.set(k, v),
    removeItem: async (k) => void m.delete(k),
  };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

async function bootSignedOut(): Promise<void> {
  client = createClient(URL_BASE, 'sb_publishable_test', {
    auth: { storage: memoryStorage(), autoRefreshToken: false, persistSession: true, detectSessionInUrl: false, flowType: 'pkce' },
    global: { fetch: server.fetch },
  });
  const win = {
    isDestroyed: () => false,
    webContents: { send: () => {}, on: () => {}, removeListener: () => {} },
  } as unknown as Electron.BrowserWindow;
  await initAuthState(win);
  await flush();
}

const signedInCaptures = (): unknown[][] => vi.mocked(capture).mock.calls.filter(([e]) => e === 'signed_in');

beforeEach(() => {
  server = fakeServer();
  _resetEmailCodeLoginForTests();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  switchScopeMock.mockReset().mockImplementation(async (id: string | null) => setActiveScope(id));
  vi.mocked(capture).mockClear();
  vi.mocked(applyCloudDefaultForSignIn).mockClear();
  setActiveScope('local');
});

afterEach(() => {
  _disposeForTests();
  vi.restoreAllMocks();
  setActiveScope('local');
});

describe('email + code login on the real client', () => {
  it('an existing account: the verify is a real sign-in (scope moves, steps run once, method tagged)', async () => {
    server.tosRows = [USER_ID];
    await bootSignedOut();
    expect(getCurrentAuthState().kind).toBe('local');

    expect((await requestEmailCode({ email: EMAIL })).ok).toBe(true);
    expect(server.otpCalls).toBe(1);
    const res = await verifyEmailLogin({ email: EMAIL, code: '123456' });
    expect(res).toEqual({ ok: true, needsProfile: false, isNewUser: false });
    expect(server.verifyBodies[0]).toMatchObject({ email: EMAIL, token: '123456', type: 'email' });
    await flush();
    await _scopeSwitchSettledForTests();

    expect(getCurrentAuthState().kind).toBe('signed_in');
    expect(getActiveScope()).toBe(USER_ID);
    expect(switchScopeMock).toHaveBeenCalledWith(USER_ID, { restored: false });
    expect(signedInCaptures()).toEqual([['signed_in', { method: 'email_code' }]]);
    expect(applyCloudDefaultForSignIn).toHaveBeenCalledTimes(1);
    // The app's client holds the session the code minted.
    const { data } = await client.auth.getSession();
    expect(data.session?.access_token).toBe(server.issued[0]);
  });

  it('a new account is not signed in until the birthday + Terms step, then is', async () => {
    server.newAccount = true;
    await bootSignedOut();

    await requestEmailCode({ email: EMAIL });
    const res = await verifyEmailLogin({ email: EMAIL, code: '123456' });
    expect(res).toEqual({ ok: true, needsProfile: true, isNewUser: true });
    await flush();
    await _scopeSwitchSettledForTests();
    // Held: nothing moved, nothing captured, the app's client has no session.
    expect(getCurrentAuthState().kind).toBe('local');
    expect(switchScopeMock).not.toHaveBeenCalled();
    expect(signedInCaptures()).toHaveLength(0);
    expect((await client.auth.getSession()).data.session).toBeNull();
    // The Terms lookup went out under the held session's token.
    expect(server.restAuth[0]).toEqual(['GET', `Bearer ${server.issued[0]}`]);

    const done = await completeEmailSignup({ dobYear: 1995, dobMonth: 6, dobDay: 15 });
    expect(done).toEqual({ ok: true });
    await flush();
    await _scopeSwitchSettledForTests();
    // The Terms row was written with the held token before the sign-in.
    expect(server.restAuth[1]).toEqual(['POST', `Bearer ${server.issued[0]}`]);
    expect(server.tosRows).toEqual([USER_ID]);
    expect(getCurrentAuthState().kind).toBe('signed_in');
    expect(getActiveScope()).toBe(USER_ID);
    expect(signedInCaptures()).toEqual([['signed_in', { method: 'email_code' }]]);
    expect(applyCloudDefaultForSignIn).toHaveBeenCalledTimes(1);
  });

  it('under 13: the app is never signed in', async () => {
    server.newAccount = true;
    await bootSignedOut();
    await requestEmailCode({ email: EMAIL });
    await verifyEmailLogin({ email: EMAIL, code: '123456' });
    const y = new Date().getFullYear() - 9;
    const res = await completeEmailSignup({ dobYear: y, dobMonth: 1, dobDay: 1 });
    expect(!res.ok && res.code).toBe('under_13');
    await flush();
    await _scopeSwitchSettledForTests();
    expect(getCurrentAuthState().kind).toBe('local');
    expect(switchScopeMock).not.toHaveBeenCalled();
    expect(signedInCaptures()).toHaveLength(0);
    expect(server.tosRows).toEqual([]);
    expect(edgeMock).toHaveBeenCalledWith('delete-me', { jwt: server.issued[0], method: 'POST' });
  });
});
