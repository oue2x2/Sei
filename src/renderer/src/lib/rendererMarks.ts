/**
 * Renderer launch phase marks (261205, T627; phases in shared/firstViewMarks.ts).
 * Each phase is a native performance mark, so it also shows in DevTools'
 * performance panel, and the preload (a separate JS world on the same page)
 * can stamp one too. Only the first stamp of a phase counts.
 *
 * Imported by main.tsx ahead of the app graph (lib/scriptStart.ts): keep it
 * free of imports that reach ipcClient or any store.
 */
import {
  RENDERER_PHASES,
  rendererMarkName,
  rendererPhaseKey,
  type BrowserTimedPhase,
  type RendererPhase,
  type StampedPhase,
} from '@shared/firstViewMarks';

/** Stamp `phase` (first call only). Never throws. */
export function markRenderer(phase: StampedPhase): void {
  try {
    const name = rendererMarkName(phase);
    if (performance.getEntriesByName(name, 'mark').length > 0) return;
    performance.mark(name);
  } catch {
    /* timing never breaks a start */
  }
}

/** The phases read from the navigation timing entry, and its field for each. */
type NavTimedPhase = Exclude<BrowserTimedPhase, 'first_paint'>;
const NAV_TIMING_FIELD: Record<NavTimedPhase, 'fetchStart' | 'responseStart' | 'responseEnd' | 'domInteractive'> = {
  fetch_start: 'fetchStart',
  response_start: 'responseStart',
  html_loaded: 'responseEnd',
  html_parsed: 'domInteractive',
};

function isNavTimed(phase: RendererPhase): phase is NavTimedPhase {
  return Object.prototype.hasOwnProperty.call(NAV_TIMING_FIELD, phase);
}

/** The stamp of `phase` in ms since navigation start, if it happened. */
export function rendererMark(phase: RendererPhase): number | undefined {
  try {
    if (isNavTimed(phase)) {
      const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
      const ms = nav ? nav[NAV_TIMING_FIELD[phase]] : 0;
      return typeof ms === 'number' && ms > 0 ? ms : undefined;
    }
    if (phase === 'first_paint') {
      return performance.getEntriesByType('paint').find((e) => e.name === 'first-paint')?.startTime;
    }
    return performance.getEntriesByName(rendererMarkName(phase), 'mark')[0]?.startTime;
  } catch {
    return undefined;
  }
}

/** Every phase stamped so far as `renderer_<phase>_ms` props. Shape only. */
export function rendererMarkProps(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const phase of RENDERER_PHASES) {
    const ms = rendererMark(phase);
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) out[rendererPhaseKey(phase)] = Math.round(ms);
  }
  return out;
}

/** Tests only. */
export function clearRendererMarksForTest(): void {
  try {
    for (const phase of RENDERER_PHASES) performance.clearMarks(`sei:${phase}`);
  } catch {
    /* no timeline */
  }
}
