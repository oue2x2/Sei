/**
 * DstDeathModeControl (261212): "When a companion dies" on the DST game page.
 * Static renders over a mocked store. Invariants:
 *   1. Both choices show, the stored one pressed; nothing pressed (and the
 *      choices disabled) until the config has loaded.
 *   2. The "applies next Launch" line shows only while a session is starting
 *      or running (`pending`).
 *   3. The choices carry no border (261103 button rule) in the stylesheet.
 *   4. Both panels mount it: the launch panel before Launch, the dashboard
 *      during a session on the portrait card (always pending there).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';

let state: { deathMode: 'respawn' | 'ghost' | null; loadDeathMode: () => Promise<null>; setDeathMode: () => Promise<void> };

beforeEach(() => {
  vi.resetModules();
  state = { deathMode: 'respawn', loadDeathMode: vi.fn(async () => null), setDeathMode: vi.fn(async () => undefined) };
  vi.doMock('./useDstStore', () => ({
    useDstStore: (selector: (s: typeof state) => unknown) => selector(state),
  }));
});

async function render(pending: boolean, align: 'center' | 'start' = 'center'): Promise<string> {
  const { DstDeathModeControl } = await import('./DstDeathModeControl');
  return renderToStaticMarkup(React.createElement(DstDeathModeControl, { align, pending }));
}

function pressed(html: string): string[] {
  return [...html.matchAll(/aria-pressed="true"[^>]*>([^<]+)</g)].map((m) => m[1]);
}

describe('DstDeathModeControl', () => {
  it('shows both choices with the stored one pressed', async () => {
    let html = await render(false);
    expect(html).toContain('When a companion dies');
    expect(html).toContain('Come back on their own');
    expect(html).toContain('Stay a ghost until revived');
    expect(pressed(html)).toEqual(['Come back on their own']);
    state.deathMode = 'ghost';
    html = await render(false);
    expect(pressed(html)).toEqual(['Stay a ghost until revived']);
  });

  it('presses nothing and disables the choices until loaded', async () => {
    state.deathMode = null;
    const html = await render(false);
    expect(pressed(html)).toEqual([]);
    expect(html.match(/disabled=""/g)?.length).toBe(2);
  });

  it('says the pick applies from the next Launch only while pending', async () => {
    expect(await render(false)).not.toContain('Applies the next time you press Launch.');
    expect(await render(true, 'start')).toContain('Applies the next time you press Launch.');
  });

  it('the choices have no border line', () => {
    const css = readFileSync(new URL('./DstDeathModeControl.module.css', import.meta.url), 'utf8');
    const choice = css.match(/\n\.choice \{([^}]*)\}/)?.[1] ?? '';
    expect(choice).toMatch(/border:\s*none/);
    expect(choice).toMatch(/background:\s*transparent/);
  });

  it('both DST panels mount it', () => {
    const launch = readFileSync(new URL('./DstLaunchPanel.tsx', import.meta.url), 'utf8');
    const dash = readFileSync(new URL('./DstDashboardPanel.tsx', import.meta.url), 'utf8');
    expect(launch).toMatch(/<DstDeathModeControl align="center" pending=\{connecting\} \/>/);
    expect(dash).toMatch(/<DstDeathModeControl align="start" pending \/>/);
    const settings = readFileSync(new URL('./DstSettingsSection.tsx', import.meta.url), 'utf8');
    expect(settings).not.toContain('dst_death_mode');
  });
});
