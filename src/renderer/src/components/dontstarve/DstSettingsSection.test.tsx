/**
 * DstSettingsSection (261212): the "When a companion dies" selector. Static
 * renders over a mocked install store; the Seg is mocked to capture its
 * props so a pick can be driven without a DOM. Invariants:
 *   1. No stored mode = "Come back on their own" (respawn), both options shown.
 *   2. A stored 'ghost' shows as picked.
 *   3. Picking the other option writes UserConfig.dst_death_mode; picking
 *      the current one writes nothing.
 *   4. Every new t() key has a zh entry, no em dash, and never says "friend".
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { UserConfig } from '@shared/characterSchema';

interface SegProps {
  value: string;
  options: { value: string; label: string }[];
  onChange: (v: string) => void;
  'aria-label': string;
}

let seg: SegProps | null = null;

beforeEach(() => {
  vi.resetModules();
  seg = null;
  const dst = { install: null, installBusy: false, refreshInstall: vi.fn(async () => null), runInstall: vi.fn() };
  vi.doMock('./useDstStore', () => ({
    useDstStore: Object.assign((selector: (s: typeof dst) => unknown) => selector(dst), { getState: () => dst }),
  }));
  vi.doMock('../Seg', () => ({
    Seg: (props: SegProps) => {
      seg = props;
      return React.createElement('div', { 'data-seg': props['aria-label'], 'data-value': props.value }, props.options.map((o) => o.label).join('|'));
    },
  }));
});

async function render(config: Partial<UserConfig> | null): Promise<{ html: string; writeConfig: ReturnType<typeof vi.fn> }> {
  const { DstSettingsSection } = await import('./DstSettingsSection');
  const writeConfig = vi.fn(async () => undefined);
  const html = renderToStaticMarkup(
    React.createElement(DstSettingsSection, { config: config as UserConfig | null, writeConfig } as never),
  );
  return { html, writeConfig };
}

describe('DstSettingsSection: when a companion dies', () => {
  it('defaults to coming back on their own and shows both options', async () => {
    const { html } = await render({});
    expect(html).toContain('When a companion dies');
    expect(html).toContain('data-value="respawn"');
    expect(html).toContain('Come back on their own|Stay a ghost until revived');
  });

  it('shows a stored ghost pick and writes a new pick through', async () => {
    const { html, writeConfig } = await render({ dst_death_mode: 'ghost' });
    expect(html).toContain('data-value="ghost"');
    seg!.onChange('ghost');
    expect(writeConfig).not.toHaveBeenCalled();
    seg!.onChange('respawn');
    expect(writeConfig).toHaveBeenCalledWith({ dst_death_mode: 'respawn' });
    const again = await render(null);
    seg!.onChange('ghost');
    expect(again.writeConfig).toHaveBeenCalledWith({ dst_death_mode: 'ghost' });
  });

  it('has zh entries for the new copy, with no em dash and no "friend"', async () => {
    const { ZH } = await import('../../lib/i18n/zh');
    const keys = [
      'When a companion dies',
      'About ghosts',
      'As a ghost they stay in your world until you bring them back like a player: a telltale heart, a touch stone, a Meat Effigy or a Life Giving Amulet. Takes effect the next time you press Play.',
      'Come back on their own',
      'Stay a ghost until revived',
    ];
    for (const k of keys) {
      expect(ZH[k], k).toBeTypeOf('string');
      expect(k).not.toMatch(/—|friend/i);
      expect(ZH[k]).not.toMatch(/—/);
    }
  });
});
