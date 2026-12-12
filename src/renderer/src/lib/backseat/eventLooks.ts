/**
 * 261213 (QA R3-R5): when an event trigger turns into a look.
 *
 * Two arms report "something happened": the gain arm (the sound jumped) and
 * the HUD arm (something appeared in one region and stayed, hudSignal.ts).
 * They often report the SAME moment: the shot is the bang, the kill banner
 * lands a second later. Before 261213 the gain look fired on the bang, so the
 * grid held the shot and not the banner, and the companion asked what just
 * happened about a kill the player could already read.
 *
 *   gain  waits GAIN_LOOK_DELAY_MS, so whatever the bang did is in frame.
 *   hud   looks at once (the thing is on screen now), and takes over a gain
 *         look still waiting: one look, not two, for one event.
 *   Any trigger within EVENT_COALESCE_MS of the last event look is the same
 *   event and is dropped.
 *
 * Whether the look is allowed at all (the player holding the floor, a pause)
 * is the caller's: `onLook` returns false when it did not look, and a look
 * that did not happen does not start the coalescing window. Pure over
 * injected timers so it can be tested and replayed offline.
 */
import { EVENT_COALESCE_MS, GAIN_LOOK_DELAY_MS } from '../../../../shared/backseatIpc';

export type EventLookReason = 'gain' | 'hud';

export interface EventLooks {
  gain(): void;
  hud(): void;
  /** Drop a waiting gain look (pause, stop, the player started talking). */
  cancel(): void;
  pending(): boolean;
}

export function createEventLooks(opts: {
  onLook: (reason: EventLookReason) => boolean;
  gainDelayMs?: number;
  coalesceMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
}): EventLooks {
  const now = opts.now ?? Date.now;
  const setT: (fn: () => void, ms: number) => unknown = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT: (id: unknown) => void = opts.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
  const delay = opts.gainDelayMs ?? GAIN_LOOK_DELAY_MS;
  const coalesce = opts.coalesceMs ?? EVENT_COALESCE_MS;
  let timer: unknown = null;
  let lastLookAt = -Infinity;

  const cancel = (): void => {
    if (timer !== null) clearT(timer);
    timer = null;
  };
  const fire = (reason: EventLookReason): void => {
    if (opts.onLook(reason)) lastLookAt = now();
  };

  return {
    gain() {
      if (timer !== null) return;
      if (now() - lastLookAt < coalesce) return;
      timer = setT(() => {
        timer = null;
        fire('gain');
      }, delay);
    },
    hud() {
      if (now() - lastLookAt < coalesce) return;
      cancel();
      fire('hud');
    },
    cancel,
    pending() {
      return timer !== null;
    },
  };
}
