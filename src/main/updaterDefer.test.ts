import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferUntilRendererReady, UPDATER_BACKEND_FALLBACK_MS, UPDATER_BACKEND_SETTLE_MS } from './updaterDefer';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('deferUntilRendererReady (T614)', () => {
  it('runs nothing synchronously', () => {
    const run = vi.fn();
    deferUntilRendererReady(run);
    expect(run).not.toHaveBeenCalled();
  });

  it('runs the settle time after the renderer is ready, once', () => {
    const run = vi.fn();
    const d = deferUntilRendererReady(run);
    vi.advanceTimersByTime(1_000);
    d.rendererReady();
    vi.advanceTimersByTime(UPDATER_BACKEND_SETTLE_MS - 1);
    expect(run).not.toHaveBeenCalled();
    d.rendererReady(); // a second ping (renderer reload) does not restart or double it
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('renderer_ready');
    vi.advanceTimersByTime(UPDATER_BACKEND_FALLBACK_MS * 2);
    d.rendererReady();
    vi.advanceTimersByTime(UPDATER_BACKEND_SETTLE_MS * 2);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('falls back when the renderer never reports ready', () => {
    const run = vi.fn();
    deferUntilRendererReady(run);
    vi.advanceTimersByTime(UPDATER_BACKEND_FALLBACK_MS - 1);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledWith('fallback');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('a ready ping close to the fallback runs it once', () => {
    const run = vi.fn();
    const d = deferUntilRendererReady(run, { settleMs: 3_000, fallbackMs: 10_000 });
    vi.advanceTimersByTime(9_000);
    d.rendererReady();
    vi.advanceTimersByTime(10_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('fallback');
  });
});
