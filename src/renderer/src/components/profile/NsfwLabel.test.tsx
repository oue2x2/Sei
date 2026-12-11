/**
 * World NSFW label popover (261207, product call msgs 3848/3850),
 * server-rendered: the reason line for everyone, the appeal button for the
 * owner only, and its sent state.
 */
import React from 'react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/ipcClient', () => ({ sei: {} }));

const { NsfwPopoverBody, NsfwLabel } = await import('./NsfwLabel');
const { useLangStore, DICTIONARIES } = await import('../../lib/i18n');

const noop = (): void => {};
const body = (over: Partial<React.ComponentProps<typeof NsfwPopoverBody>> = {}): string =>
  renderToStaticMarkup(<NsfwPopoverBody reason_code="explicit" isOwner phase="idle" justSent={false} onAppeal={noop} {...over} />);

afterEach(() => useLangStore.getState().setLang('en'));

describe('NsfwPopoverBody', () => {
  it('the owner: the reason line and "I believe there\'s a mistake"', () => {
    const html = body();
    expect(html).toContain('Our system flagged this character as NSFW (explicit sexual content).');
    expect(html).toContain('data-nsfw="appeal"');
    expect(html).toContain('I believe there&#x27;s a mistake');
    expect(html).not.toContain('disabled');
    expect(html).not.toContain('data-nsfw="thanks"');
  });

  it('anyone else: the reason only, no button', () => {
    const html = body({ isOwner: false, reason_code: 'non_consent' });
    expect(html).toContain('Our system flagged this character as NSFW (non-consensual sexual content).');
    expect(html).not.toContain('data-nsfw="appeal"');
    expect(html).not.toContain('mistake');
  });

  it('no reason code: the plain line', () => {
    expect(body({ isOwner: false, reason_code: null })).toContain('Our system flagged this character as NSFW.</p>');
  });

  it('just sent: "Appeal sent" (disabled) and the thank-you line', () => {
    const html = body({ phase: 'sent', justSent: true });
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Appeal sent<\/button>/);
    expect(html).toContain('Thanks. We&#x27;ll take another look.');
  });

  it('sent earlier (reopened later): "Appeal sent" without the thank-you line', () => {
    const html = body({ phase: 'sent', justSent: false });
    expect(html).toContain('>Appeal sent</button>');
    expect(html).not.toContain('data-nsfw="thanks"');
  });

  it('a failed send: one soft line, the button stays usable', () => {
    const html = body({ phase: 'error' });
    expect(html).toContain('Couldn&#x27;t send. Try again later.');
    expect(html).not.toContain('disabled');
  });

  it('every line is in every dictionary (server rendering is always English)', () => {
    const lines = [
      'Our system flagged this character as NSFW ({reason}).',
      'Our system flagged this character as NSFW.',
      "I believe there's a mistake",
      'Appeal sent',
      "Thanks. We'll take another look.",
      "Couldn't send. Try again later.",
    ];
    for (const [lang, dict] of Object.entries(DICTIONARIES)) {
      for (const en of lines) expect(dict[en], `${lang}: ${en}`).toBeTruthy();
      expect(dict['Our system flagged this character as NSFW ({reason}).'], lang).toContain('{reason}');
    }
  });
});

describe('NsfwLabel', () => {
  it('renders nothing until the state says flagged (first paint is empty)', () => {
    expect(renderToStaticMarkup(<NsfwLabel characterId="c1" />)).toBe('');
  });

  it('house rules: no border lines, tokens only, "NSFW" never translated', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(resolve(here, 'NsfwLabel.module.css'), 'utf8');
    expect(css).not.toMatch(/border:(?!\s*none)/);
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    const src = readFileSync(resolve(here, 'NsfwLabel.tsx'), 'utf8');
    expect(src).toContain('</span> NSFW');
    expect(src).not.toMatch(/t\(['"]NSFW['"]\)/);
  });
});
