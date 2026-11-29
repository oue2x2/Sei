/**
 * World wait (261130): a summon into a game whose world is not open yet waits
 * for the world instead of failing with LAN_NOT_OPEN / GAME_WORLD_NOT_OPEN,
 * and a live session whose world closed (the player quit to the title screen,
 * closed the farm, stopped hosting) goes back to waiting and rejoins when it
 * opens again.
 *
 * Why: these were the most frequent session-ending errors for the players who
 * play in-game the most, and nearly all of the post-join cases in 30 days were
 * `world_closed` (the bot was in the world and the world went away). About
 * half of those players summoned again by hand within 10 minutes. The
 * Minecraft "open to LAN" window, the only pre-join wait, dropped the summon
 * when it was closed, which is how most of those waits ended.
 *
 * This module is the pure part: the poll loop with backoff, the cap and
 * cancellation. The supervisor owns the status pushes and the summon.
 */

/** Give up after this long with the existing "open your world" message. */
export const WORLD_WAIT_MAX_MS = 10 * 60_000;
/** First re-check after a closed read; grows by WORLD_WAIT_BACKOFF up to the max. */
export const WORLD_WAIT_FIRST_POLL_MS = 1_000;
export const WORLD_WAIT_MAX_POLL_MS = 3_000;
export const WORLD_WAIT_BACKOFF = 1.5;
/** A fresh detection pass that hangs must not hold the wait. */
export const WORLD_WAIT_REFRESH_TIMEOUT_MS = 5_000;

/** What started the wait: a summon with no world, or a live world closing. */
export type WorldWaitTrigger = 'summon' | 'world_closed';

/** How a wait ended (analytics `outcome`). */
export type WorldWaitOutcome = 'joined' | 'gave_up' | 'cancelled' | 'join_failed';

export type WorldWaitResult<T> =
  | { kind: 'open'; target: T; waitedMs: number }
  | { kind: 'gave_up'; waitedMs: number }
  | { kind: 'cancelled'; waitedMs: number };

export interface WaitForWorldOptions<T> {
  /** The cached join target, or null while there is nothing to join. Cheap. */
  probe: () => T | null;
  /**
   * One fresh detection pass (GameWatcher.checkNow). Run once before the
   * first probe, so a stale cached "open" (the world that just closed) is
   * never joined. The background watchers keep polling on their own after.
   */
  refresh?: () => Promise<unknown>;
  maxMs: number;
  /**
   * Called once, synchronously, with the function that cancels this wait.
   * The supervisor stores it on the summon's cancel handle so a stop aborts
   * the wait at once (stop must abort in-flight work, not wait it out).
   */
  armCancel: (cancel: () => void) => void;
  /** Fires once, the first time a probe finds nothing (the wait is real). */
  onWaiting?: () => void;
  now?: () => number;
  /** Test seam. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

/** Next poll gap after `prev` (backoff, capped). */
export function nextPollMs(prev: number): number {
  return Math.min(WORLD_WAIT_MAX_POLL_MS, Math.round(prev * WORLD_WAIT_BACKOFF));
}

/**
 * Wait until `probe` returns a join target, the cap runs out, or the wait is
 * cancelled. Never throws: a probe or refresh that throws reads as "still
 * closed" for that tick.
 */
export function waitForWorld<T>(opts: WaitForWorldOptions<T>): Promise<WorldWaitResult<T>> {
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const startedAt = now();
  return new Promise<WorldWaitResult<T>>((resolve) => {
    let done = false;
    let timer: unknown = null;
    let announced = false;
    const finish = (r: WorldWaitResult<T>): void => {
      if (done) return;
      done = true;
      if (timer != null) clearTimer(timer);
      timer = null;
      resolve(r);
    };
    opts.armCancel(() => finish({ kind: 'cancelled', waitedMs: now() - startedAt }));

    const read = (): T | null => {
      try {
        return opts.probe();
      } catch {
        return null;
      }
    };
    const tick = (gap: number): void => {
      if (done) return;
      const target = read();
      if (target != null) {
        finish({ kind: 'open', target, waitedMs: now() - startedAt });
        return;
      }
      if (!announced) {
        announced = true;
        try { opts.onWaiting?.(); } catch { /* status push is best-effort */ }
      }
      const left = opts.maxMs - (now() - startedAt);
      if (left <= 0) {
        finish({ kind: 'gave_up', waitedMs: now() - startedAt });
        return;
      }
      timer = setTimer(() => {
        timer = null;
        tick(nextPollMs(gap));
      }, Math.min(gap, left));
    };

    const first = async (): Promise<void> => {
      if (opts.refresh) {
        let refreshTimer: unknown = null;
        try {
          await Promise.race([
            opts.refresh(),
            new Promise<void>((r) => { refreshTimer = setTimer(r, WORLD_WAIT_REFRESH_TIMEOUT_MS); }),
          ]);
        } catch {
          /* a failed fresh read falls back on the cached state */
        } finally {
          if (refreshTimer != null) clearTimer(refreshTimer);
        }
      }
      tick(WORLD_WAIT_FIRST_POLL_MS);
    };
    void first();
  });
}

/** Coarse wait-duration bucket for analytics (shape only). */
export function worldWaitBucket(ms: number): string {
  if (ms < 10_000) return 'lt_10s';
  if (ms < 60_000) return '10s_1m';
  if (ms < 3 * 60_000) return '1_3m';
  if (ms < 6 * 60_000) return '3_6m';
  return '6m_plus';
}

/**
 * Is this live-session lifecycle error the world going away (as opposed to a
 * kick, a crash or a refused join)? Only these go back to waiting. The bots
 * tag a closed world with endReason 'world_closed': Minecraft when the LAN
 * port stops answering after a drop, Stardew when the farm unloads, Don't
 * Starve Together when the host's heartbeat stops.
 */
export function isWorldClosedError(e: { error?: unknown; endReason?: unknown }): boolean {
  return (
    e.endReason === 'world_closed' &&
    (e.error === 'LAN_NOT_OPEN' || e.error === 'GAME_WORLD_NOT_OPEN')
  );
}

/** The error classes a world wait replaces (no open world to join). */
export const WORLD_NOT_OPEN_CLASSES: ReadonlySet<string> = new Set(['LAN_NOT_OPEN', 'GAME_WORLD_NOT_OPEN']);
