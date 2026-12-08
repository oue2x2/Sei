/**
 * 261207 (T651): the preload's launch phases for `app_first_view`
 * (shared/firstViewMarks.ts). The preload runs in its own JS world on the
 * same page, so its `performance` is the page's timeline: a mark stamped here
 * is read by the renderer (lib/rendererMarks.ts) on the same clock as every
 * other `renderer_<phase>_ms` (checked 261207: both worlds report the same
 * timeOrigin and see each other's marks).
 *
 * index.ts imports preloadStart.ts FIRST, so `preload_start` is stamped before
 * the rest of the preload evaluates (only the `electron` require runs ahead
 * of it). Also stamped here, from the renderer's Node clock:
 *   node_init      Node's timeOrigin, its per-process init in this renderer
 *                  (soon after the process started)
 *   node_env       Node's nodeStart milestone, when Electron created the
 *                  renderer's Node environment for the preload
 * both moved onto the page's clock (epoch difference of the two origins).
 *
 * Timing only: never throws, and a sandboxed preload (no Node `require`)
 * simply leaves the two Node phases out.
 */
import { rendererMarkName, type StampedPhase } from '../shared/firstViewMarks';

type NodeClock = { timeOrigin: number; nodeStart: number };

/** The renderer's Node clock, if this preload has Node (sandbox off). */
function nodeClock(): NodeClock | undefined {
  try {
    if (typeof require !== 'function') return undefined;
    const perf = (require('node:perf_hooks') as typeof import('node:perf_hooks')).performance;
    const nodeStart = perf.nodeTiming?.nodeStart;
    if (!Number.isFinite(perf.timeOrigin) || typeof nodeStart !== 'number' || !Number.isFinite(nodeStart)) return undefined;
    return { timeOrigin: perf.timeOrigin, nodeStart };
  } catch {
    return undefined;
  }
}

/** Stamp `phase` on the page timeline, at `startTime` (page clock) when given. First stamp wins. */
export function stampPreloadPhase(phase: StampedPhase, startTime?: number): void {
  try {
    const name = rendererMarkName(phase);
    if (performance.getEntriesByName(name, 'mark').length > 0) return;
    if (startTime === undefined) {
      performance.mark(name);
      return;
    }
    // A negative start (a process that predates the navigation) cannot be a
    // mark; leave the phase out rather than clamp it to the navigation start.
    if (!Number.isFinite(startTime) || startTime < 0) return;
    performance.mark(name, { startTime });
  } catch {
    /* timing never breaks the preload */
  }
}

/**
 * The two Node phases on the page clock, from `clock` (the renderer's Node
 * performance) and the page's timeOrigin. Exported for tests.
 */
export function nodePhasesOnPageClock(clock: NodeClock, pageTimeOrigin: number): { node_init: number; node_env: number } {
  const offset = clock.timeOrigin - pageTimeOrigin;
  return { node_init: offset, node_env: offset + clock.nodeStart };
}

/** Stamp preload_start, node_init and node_env. Called once, first thing. */
export function markPreloadStart(): void {
  stampPreloadPhase('preload_start');
  try {
    const clock = nodeClock();
    if (!clock) return;
    const phases = nodePhasesOnPageClock(clock, performance.timeOrigin);
    stampPreloadPhase('node_init', phases.node_init);
    stampPreloadPhase('node_env', phases.node_env);
  } catch {
    /* timing only */
  }
}

/** Stamp preload_done (window.sei exposed). */
export function markPreloadDone(): void {
  stampPreloadPhase('preload_done');
}
