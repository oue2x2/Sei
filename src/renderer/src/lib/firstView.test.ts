/**
 * 261123 launch timing: app_first_view is sent once, with the boot routing's
 * auth wait. 261205 (T627): and the renderer's boot phases.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const bridge = vi.hoisted(() => ({ track: vi.fn() }));
vi.mock('./ipcClient', () => ({ sei: bridge }));

import { FIRST_VIEW_EVENT, reportFirstView, resetFirstViewForTest, timeAuthWait } from './firstView';
import { clearRendererMarksForTest, markRenderer, rendererMark, rendererMarkProps } from './rendererMarks';
import { RENDERER_PHASES, rendererMarkName, rendererPhaseKey } from '@shared/firstViewMarks';

beforeEach(() => {
  resetFirstViewForTest();
  clearRendererMarksForTest();
  bridge.track.mockReset();
});

describe('reportFirstView', () => {
  it('sends once per renderer load', () => {
    reportFirstView('home');
    reportFirstView('settings');
    expect(bridge.track).toHaveBeenCalledTimes(1);
    expect(bridge.track).toHaveBeenCalledWith(
      FIRST_VIEW_EVENT,
      expect.objectContaining({ view_kind: 'home', waited_auth_ms: 0, renderer_ms: expect.any(Number) }),
    );
  });

  it('names the onboarding sign-in panel signin', () => {
    reportFirstView('onboard', { signin: true });
    expect(bridge.track.mock.calls[0][1]).toMatchObject({ view_kind: 'signin' });
  });

  it('carries the auth wait', async () => {
    vi.useFakeTimers();
    try {
      const p = timeAuthWait(() => new Promise<string>((r) => setTimeout(() => r('ok'), 250)));
      await vi.advanceTimersByTimeAsync(250);
      await expect(p).resolves.toBe('ok');
    } finally {
      vi.useRealTimers();
    }
    reportFirstView('home');
    expect(bridge.track.mock.calls[0][1].waited_auth_ms).toBeGreaterThanOrEqual(0);
  });

  it('never throws when the bridge does', () => {
    bridge.track.mockImplementation(() => {
      throw new Error('gone');
    });
    expect(() => reportFirstView('home')).not.toThrow();
  });
});

describe('renderer boot phases (T627)', () => {
  it('carries each stamped phase as renderer_<phase>_ms on the renderer_ms clock', () => {
    markRenderer('script_start');
    markRenderer('render_called');
    markRenderer('shell_commit');
    markRenderer('config');
    reportFirstView('home');
    const props = bridge.track.mock.calls[0][1] as Record<string, number>;
    for (const key of ['renderer_script_start_ms', 'renderer_render_called_ms', 'renderer_shell_commit_ms', 'renderer_config_ms']) {
      expect(Number.isInteger(props[key])).toBe(true);
      expect(props[key]).toBeLessThanOrEqual(props.renderer_ms);
    }
    expect(props.renderer_script_start_ms).toBeLessThanOrEqual(props.renderer_render_called_ms);
    expect(props.renderer_render_called_ms).toBeLessThanOrEqual(props.renderer_config_ms);
    // Phases that never happened are left out.
    expect(props).not.toHaveProperty('renderer_route_ms');
    expect(props).not.toHaveProperty('renderer_navigate_ms');
  });

  it('keeps the first stamp of a phase', async () => {
    markRenderer('route');
    const first = rendererMark('route');
    await new Promise((r) => setTimeout(r, 5));
    markRenderer('route');
    expect(rendererMark('route')).toBe(first);
    expect(performance.getEntriesByName(rendererMarkName('route'), 'mark')).toHaveLength(1);
  });

  it('reads a phase the preload stamped on the same timeline (ipc_ready)', () => {
    performance.mark(rendererMarkName('ipc_ready'));
    expect(rendererMarkProps()).toHaveProperty('renderer_ipc_ready_ms');
  });

  it('reads the phases the preload stamps, at their own start times (T651)', () => {
    performance.mark(rendererMarkName('node_init'), { startTime: 48.4 });
    performance.mark(rendererMarkName('node_env'), { startTime: 206.6 });
    performance.mark(rendererMarkName('preload_start'));
    performance.mark(rendererMarkName('preload_done'));
    const props = rendererMarkProps();
    expect(props).toMatchObject({ renderer_node_init_ms: 48, renderer_node_env_ms: 207 });
    expect(props.renderer_preload_start_ms).toBeLessThanOrEqual(props.renderer_preload_done_ms);
  });

  it('names every phase with a renderer_ prefix that main does not use', () => {
    const keys = RENDERER_PHASES.map(rendererPhaseKey);
    expect(new Set(keys).size).toBe(keys.length);
    for (const k of keys) expect(k).toMatch(/^renderer_[a-z_]+_ms$/);
  });

  it('reads the HTML and first-paint phases from the browser timing', () => {
    const spy = vi.spyOn(performance, 'getEntriesByType').mockImplementation(((type: string) => {
      if (type === 'navigation') return [{ fetchStart: 9.6, responseStart: 10.2, responseEnd: 180.4, domInteractive: 441.2 }];
      if (type === 'paint') return [{ name: 'first-contentful-paint', startTime: 500 }, { name: 'first-paint', startTime: 496.3 }];
      return [];
    }) as unknown as typeof performance.getEntriesByType);
    try {
      expect(rendererMarkProps()).toMatchObject({
        renderer_fetch_start_ms: 10,
        renderer_response_start_ms: 10,
        renderer_html_loaded_ms: 180,
        renderer_html_parsed_ms: 441,
        renderer_first_paint_ms: 496,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('leaves the browser-timed phases out when the timeline has none', () => {
    const spy = vi.spyOn(performance, 'getEntriesByType').mockImplementation((() => []) as unknown as typeof performance.getEntriesByType);
    try {
      const props = rendererMarkProps();
      expect(props).not.toHaveProperty('renderer_html_loaded_ms');
      expect(props).not.toHaveProperty('renderer_first_paint_ms');
    } finally {
      spy.mockRestore();
    }
  });

  it('never throws without a performance timeline', () => {
    const spy = vi.spyOn(performance, 'mark').mockImplementation(() => {
      throw new Error('no timeline');
    });
    try {
      expect(() => markRenderer('warnings')).not.toThrow();
      expect(() => reportFirstView('home')).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });
});
