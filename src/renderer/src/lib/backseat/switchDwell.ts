/**
 * The switch dwell (260806) — the restartable clock behind the 'switch' wake.
 *
 * Feed it a change signal (a colour jolt from the worker, a share-label change
 * from the poll) and it fires ONCE, dwellMs after the LAST signal. A further
 * signal inside the window restarts the clock, so a fast scroll through five
 * reels produces one wake after the player settles rather than five reactions
 * to clips they already left. See SWITCH_DWELL_MS in shared/backseatIpc.ts for
 * the design reasoning; this file is just the mechanism, pure over injected
 * timers so it can be tested without a session.
 */

export interface SwitchDwell {
  /** A content-change signal landed. Arms the clock, or restarts it.
   *  `dwellMs` overrides the default for this change (261213 fast dwell). */
  change(dwellMs?: number): void;
  /** Drop any pending fire (pause, stop). The next change() re-arms. */
  cancel(): void;
  /** True while a fire is armed and waiting out the dwell. */
  pending(): boolean;
}

export function createSwitchDwell(opts: {
  dwellMs: number;
  /** Called once per settled change; `sinceChangeMs` is the time since the
   *  LAST change signal (≈ dwellMs plus timer drift). */
  onFire: (sinceChangeMs: number) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
}): SwitchDwell {
  const now = opts.now ?? Date.now;
  // The timer id is opaque: window setTimeout returns number, Node's returns
  // Timeout, and injected fakes return whatever they like — this code only
  // ever hands it back to the matching clear.
  const setT: (fn: () => void, ms: number) => unknown =
    opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT: (id: unknown) => void =
    opts.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
  let timer: unknown = null;
  let lastChangeAt = 0;

  return {
    change(dwellMs?: number) {
      lastChangeAt = now();
      if (timer !== null) clearT(timer);
      timer = setT(() => {
        timer = null;
        opts.onFire(now() - lastChangeAt);
      }, dwellMs ?? opts.dwellMs);
    },
    cancel() {
      if (timer !== null) clearT(timer);
      timer = null;
    },
    pending() {
      return timer !== null;
    },
  };
}

/** 261213: a change this far over the colour bar is a hard cut... */
export const FAST_SWITCH_MIN_DELTA = 0.45;
/** ...and this many times the bar it had to clear. 2.5 left a cut to a
 *  full-screen victory card on the edge (0.47 over a 0.19 bar). On busy real
 *  footage (Elden Ring, Minecraft, Roblox clips) the bar sits at 0.2-0.7 and
 *  every colour jolt was within 1.3x of it, so 2.0 adds no fast switches
 *  there: this only shortens the wait for a cut out of a calm screen. */
export const FAST_SWITCH_BAR_RATIO = 2.0;
/** The settle time for such a cut, instead of SWITCH_DWELL_MS. */
export const FAST_SWITCH_DWELL_MS = 1_500;
/** No fast dwell when the previous colour change was this recent: a run of
 *  hard cuts is a trailer, a montage or a fast scroll, which the full dwell
 *  exists to sit out. */
export const FAST_SWITCH_QUIET_MS = 10_000;

/**
 * 261213 (QA R6): how long a content change has to hold before the companion
 * looks. Six seconds is right for a feed being scrolled, and far too long for
 * a death screen, a match starting, a boss arena: the player has already
 * reacted by the time she does. A single change far over the bar, after a
 * calm stretch, gets the short dwell; anything else keeps the full one.
 */
export function switchDwellFor(
  colorDelta: number | null,
  colorThr: number | null,
  sincePrevChangeMs: number,
  fullDwellMs: number,
): { dwellMs: number; fast: boolean } {
  const fast =
    colorDelta !== null &&
    colorThr !== null &&
    colorDelta >= FAST_SWITCH_MIN_DELTA &&
    colorDelta >= FAST_SWITCH_BAR_RATIO * colorThr &&
    sincePrevChangeMs >= FAST_SWITCH_QUIET_MS;
  return fast ? { dwellMs: FAST_SWITCH_DWELL_MS, fast } : { dwellMs: fullDwellMs, fast };
}
