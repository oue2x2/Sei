/**
 * LoginCard (261207): the light blue login card shared by onboarding and the
 * in-app SignInModal, with the minimal copy from the product call.
 *
 * Project convention (no @testing-library/react): the email step renders
 * statically; the later steps are held by the source contract.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const card = readFileSync(resolve(here, 'LoginCard.tsx'), 'utf-8');
const modal = readFileSync(resolve(here, '../components/SignInModal.tsx'), 'utf-8');

beforeAll(() => {
  // ipcClient.ts reads `window.sei` at module init.
  (globalThis as unknown as { window: unknown }).window = {
    sei: new Proxy({}, { get: () => () => new Promise(() => undefined) }),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
});

async function render(props: Record<string, unknown>): Promise<string> {
  const { LoginCard } = await import('./LoginCard');
  return renderToStaticMarkup(React.createElement(LoginCard, props as never));
}

describe('LoginCard', () => {
  it('onboarding: email, Continue, Google, ChatGPT and the own-key link, no close X', async () => {
    const html = await render({ surface: 'onboarding', onLocal: () => undefined });
    expect(html).toContain('type="email"');
    expect(html).toContain('Continue with Google');
    expect(html).toContain('ChatGPT');
    expect(html).toContain('Use my own API key');
    expect(html).not.toContain('aria-label="Close"');
  });

  it('in the app: the same card with a close X, the framing line, and no own-key link', async () => {
    const html = await render({ surface: 'modal', framing: 'share this companion', onClose: () => undefined });
    expect(html).toContain('type="email"');
    expect(html).toContain('Continue with Google');
    expect(html).toContain('aria-label="Close"');
    expect(html).toContain('Sign in to share this companion');
    expect(html).not.toContain('Use my own API key');
  });

  it('SignInModal renders the card over ModalShell, without onLocal', () => {
    expect(modal).toContain('<LoginCard surface="modal"');
    expect(modal).toContain('<ModalShell');
    expect(modal).not.toContain('onLocal');
    // The card owns Esc so it can refuse mid-request.
    expect(modal).toContain('escClose={false}');
    expect(card).toMatch(/if \(!onClose \|\| busy\) return;/);
  });

  it('the code step is one line with the masked address: no explainer, no spam hint', () => {
    const code = card.slice(card.indexOf("if (login.step === 'code')"), card.indexOf("if (login.step === 'profile')"));
    expect(code).toContain("tt('Check your email ({email}) for the code.', { email: maskEmail(login.email) })");
    // The full address never renders on this step.
    expect(code).not.toContain('{login.email.trim()}');
    expect(code).not.toContain('We sent a 6-digit code');
    expect(card).not.toContain('Check spam');
  });

  it('the new-account step is only its fields: no "new to Sei" line', () => {
    const profile = card.slice(card.indexOf("if (login.step === 'profile')"), card.indexOf('<GoogleWaitPanel'));
    expect(profile).toContain('<BirthdayAndTerms');
    expect(profile).toContain("tt('Create account')");
    expect(profile).not.toContain('panelText');
    expect(card).not.toContain('new to Sei');
  });
});
