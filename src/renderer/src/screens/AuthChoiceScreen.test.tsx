/**
 * Tests for AuthChoiceScreen — B2 (embedded sign-in surface).
 *
 * Project convention (no @testing-library/react installed): exercise the
 * source contract via grep-style file presence checks plus module-import
 * smoke tests. Mirrors src/renderer/src/screens/ReceiptScreen.test.tsx.
 *
 * Invariants under test (261206: email + code login):
 *   1. Module exports an AuthChoiceScreen symbol with prop onChooseLocal.
 *   2. Source embeds the email field inline (no modal scrim), and no password.
 *   3. Source surfaces the Continue CTA, the official Google button and
 *      "Continue with ChatGPT".
 *   4. Source surfaces the "Continue locally" text link at the bottom.
 *   5. One flow for sign-in and sign-up: no mode toggle, no forgot-password.
 *   6. Source mounts OAuthInterstitialModal on the Google flow.
 *   7. The F-10 DOB triple + ToS checkbox live in the new-account step.
 *   8. The code step: auto-submit, resend behind a cooldown, change email.
 *   9. CSS module does NOT define a `.scrim` class — the form is embedded,
 *      not a modal.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TSX_PATH = resolve(__dirname, 'AuthChoiceScreen.tsx');
const CSS_PATH = resolve(__dirname, 'AuthChoiceScreen.module.css');

// ipcClient.ts reads `window.sei` at module init; stub a minimal window so
// the import chain works in the node-environment vitest run.
beforeEach(() => {
  (globalThis as unknown as { window: unknown }).window = {
    sei: {
      requestEmailCode: async () => ({ ok: true, cooldownSeconds: 60, alreadySent: false }),
      verifyEmailLogin: async () => ({ ok: true, needsProfile: false, isNewUser: false }),
      completeEmailSignup: async () => ({ ok: true }),
      cancelEmailSignup: async () => undefined,
      openExternal: async () => undefined,
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
});

describe('AuthChoiceScreen (B2 embedded sign-in)', () => {
  it('Test 1: exports AuthChoiceScreen function and accepts onChooseLocal prop', async () => {
    const mod = await import('./AuthChoiceScreen');
    expect(mod.AuthChoiceScreen).toBeDefined();
    expect(typeof mod.AuthChoiceScreen).toBe('function');
    const source = readFileSync(TSX_PATH, 'utf-8');
    expect(source.includes('onChooseLocal')).toBe(true);
  });

  it('Test 2: embeds the email TextField inline (no SignInModal mount, no password)', () => {
    const source = readFileSync(TSX_PATH, 'utf-8');
    expect(source.includes("import { TextField } from '../components/TextField'")).toBe(true);
    expect(source.includes('<SignInModal')).toBe(false);
    expect(source.includes('type="password"')).toBe(false);
    expect(source.includes('signInPassword')).toBe(false);
    expect(source.includes('signUpPassword')).toBe(false);
  });

  it('Test 3: surfaces the Continue CTA, the official Google button and ChatGPT', () => {
    const source = readFileSync(TSX_PATH, 'utf-8');
    expect(source.includes("t('Continue')")).toBe(true);
    expect(source.includes('login.submitEmail()')).toBe(true);
    expect(source.includes('GoogleSignInButton')).toBe(true);
    expect(source.includes('label="Continue with Google"')).toBe(true);
    expect(source.includes('ContinueWithChatGPTButton')).toBe(true);
    expect(source.includes('fullWidth')).toBe(true);
  });

  it('Test 4: surfaces the Continue locally text link at the bottom', () => {
    const source = readFileSync(TSX_PATH, 'utf-8');
    expect(source.includes('Continue locally')).toBe(true);
    expect(source.includes('onChooseLocal')).toBe(true);
  });

  it('Test 5: one flow for sign-in and sign-up (no mode toggle, no forgot link)', () => {
    const source = readFileSync(TSX_PATH, 'utf-8');
    expect(source.includes('New here? Create an account')).toBe(false);
    expect(source.includes('Already have an account? Sign in')).toBe(false);
    expect(source.includes('Forgot your password?')).toBe(false);
    expect(source.includes('sendPasswordReset')).toBe(false);
  });

  it('Test 6: mounts OAuthInterstitialModal for the Google flow', () => {
    const source = readFileSync(TSX_PATH, 'utf-8');
    expect(source.includes('OAuthInterstitialModal')).toBe(true);
    expect(source.includes('oauthInFlight')).toBe(true);
  });

  it('Test 7: the F-10 DOB triple + ToS checkbox are the new-account step', () => {
    const source = readFileSync(TSX_PATH, 'utf-8');
    expect(source.includes("login.step === 'profile'")).toBe(true);
    expect(source.includes('<BirthdayAndTerms')).toBe(true);
    expect(source.includes('disabled={!login.canFinish}')).toBe(true);
    const parts = readFileSync(resolve(__dirname, '../components/EmailLoginParts.tsx'), 'utf-8');
    for (const k of ["setDob('year'", "setDob('month'", "setDob('day'", 'setTosChecked']) {
      expect(parts.includes(k)).toBe(true);
    }
  });

  it('Test 8: the code step auto-submits, resends behind the cooldown, changes email', () => {
    const source = readFileSync(TSX_PATH, 'utf-8');
    expect(source.includes("login.step === 'code'")).toBe(true);
    expect(source.includes('Enter your code')).toBe(true);
    expect(source.includes('onComplete={(v) => void login.verify(v)}')).toBe(true);
    expect(source.includes('disabled={login.resending || login.cooldownLeft > 0}')).toBe(true);
    expect(source.includes("t('Use a different email')")).toBe(true);
  });

  /**
   * The code step is the same for a new and an existing address: copy that
   * differed would tell anyone typing an address whether it has an account.
   */
  it('Test 8b: the code step does not distinguish new and existing addresses', () => {
    const source = readFileSync(TSX_PATH, 'utf-8');
    const codeStep = source.slice(source.indexOf("login.step === 'code'"), source.indexOf("login.step === 'profile'"));
    expect(codeStep.includes('isNewUser')).toBe(false);
    expect(codeStep.includes('new to Sei')).toBe(false);
    expect(source.includes('verification link')).toBe(false);
  });

  it('Test 9: CSS module ships no .scrim class — the form is embedded, not modal', () => {
    const css = readFileSync(CSS_PATH, 'utf-8');
    expect(css.includes('.scrim')).toBe(false);
    expect(css.includes('.formPanel')).toBe(true);
    expect(css.includes('.localLink')).toBe(true);
  });

  it('Test 10: both surfaces share the email login hook and drop the password form', () => {
    // 261207: SignInModal and onboarding share the light blue LoginCard.
    const cardPath = resolve(__dirname, '../onboard/LoginCard.tsx');
    for (const path of [TSX_PATH, cardPath]) {
      const source = readFileSync(path, 'utf-8');
      expect(source.includes('useEmailLogin(')).toBe(true);
      expect(source.includes('type="password"')).toBe(false);
      expect(source.includes('Forgot your password?')).toBe(false);
      expect(source.includes("trackAuthMethod('google'")).toBe(true);
      expect(source.includes("trackAuthMethod('chatgpt'")).toBe(true);
    }
  });
});
