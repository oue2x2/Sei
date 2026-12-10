/**
 * 261207 (T651): the preload stamps its launch phases on the page timeline,
 * where the renderer reads them for app_first_view (renderer_<phase>_ms).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { markPreloadDone, markPreloadStart, nodePhasesOnPageClock, processStartOnPageClock, stampPreloadPhase } from './launchMarks';
import { rendererMarkName } from '../shared/firstViewMarks';

function markTime(phase: Parameters<typeof rendererMarkName>[0]): number | undefined {
  return performance.getEntriesByName(rendererMarkName(phase), 'mark')[0]?.startTime;
}

beforeEach(() => {
  for (const p of ['preload_start', 'preload_done', 'process_start', 'node_init', 'node_env'] as const) performance.clearMarks(rendererMarkName(p));
});

describe('preload launch marks (T651)', () => {
  it('stamps preload_start and preload_done in order, first stamp wins', async () => {
    markPreloadStart();
    const start = markTime('preload_start');
    expect(start).toEqual(expect.any(Number));
    await new Promise((r) => setTimeout(r, 5));
    markPreloadDone();
    markPreloadStart();
    expect(markTime('preload_start')).toBe(start);
    expect(markTime('preload_done')).toBeGreaterThanOrEqual(start!);
    expect(performance.getEntriesByName(rendererMarkName('preload_start'), 'mark')).toHaveLength(1);
  });

  it('places a phase at a given page-clock time', () => {
    stampPreloadPhase('node_init', 42.5);
    expect(markTime('node_init')).toBe(42.5);
  });

  it('leaves out a phase from before the navigation start instead of clamping it', () => {
    stampPreloadPhase('node_init', -30);
    stampPreloadPhase('node_env', Number.NaN);
    expect(markTime('node_init')).toBeUndefined();
    expect(markTime('node_env')).toBeUndefined();
  });

  it('moves the renderer Node clock onto the page clock', () => {
    // Node's origin 50 ms after the page's; its environment 160 ms after that.
    expect(nodePhasesOnPageClock({ timeOrigin: 1_000_050, nodeStart: 160 }, 1_000_000)).toEqual({ node_init: 50, node_env: 210 });
  });

  it('puts the renderer process creation time on the page clock (T667, works sandboxed)', () => {
    expect(processStartOnPageClock({ platform: 'win32', getCreationTime: () => 1_000_120 }, 1_000_000)).toBe(120);
    // Before the navigation start: negative here, left out when stamped.
    expect(processStartOnPageClock({ platform: 'darwin', getCreationTime: () => 999_900 }, 1_000_000)).toBe(-100);
  });

  it('leaves out the process start where it is missing or unreliable', () => {
    // Linux builds it from a whole-second boot clock.
    expect(processStartOnPageClock({ platform: 'linux', getCreationTime: () => 1_000_120 }, 1_000_000)).toBeUndefined();
    expect(processStartOnPageClock({ platform: 'win32', getCreationTime: () => null }, 1_000_000)).toBeUndefined();
    expect(processStartOnPageClock({ platform: 'win32' }, 1_000_000)).toBeUndefined();
    expect(
      processStartOnPageClock(
        {
          platform: 'win32',
          getCreationTime: () => {
            throw new Error('unavailable');
          },
        },
        1_000_000,
      ),
    ).toBeUndefined();
  });

  it('stamps no Node phases in a sandboxed preload (T667)', () => {
    const proc = process as { sandboxed?: boolean };
    const was = proc.sandboxed;
    proc.sandboxed = true;
    try {
      markPreloadStart();
      expect(markTime('preload_start')).toEqual(expect.any(Number));
      expect(markTime('node_init')).toBeUndefined();
      expect(markTime('node_env')).toBeUndefined();
    } finally {
      proc.sandboxed = was;
    }
  });

  it('never throws without a performance timeline', () => {
    const spy = vi.spyOn(performance, 'mark').mockImplementation(() => {
      throw new Error('no timeline');
    });
    try {
      expect(() => markPreloadStart()).not.toThrow();
      expect(() => markPreloadDone()).not.toThrow();
      expect(() => stampPreloadPhase('node_env', 12)).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });
});
