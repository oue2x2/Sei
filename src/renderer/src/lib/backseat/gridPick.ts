/**
 * Which ring samples make the grid (261213). Pure over the ring so the worker,
 * the QA replay and the tests all run the same rule.
 *
 * One cell per GRID_OFFSETS_S entry, oldest first, each resolved against
 * wall-clock time (a capture hiccup leaves a cell out, it never shifts one).
 *
 * Near-duplicate runs collapse to one cell, and since 261213 the run is shown
 * by its NEWEST member. It used to be the oldest ("preserves when the state
 * began"), which on a still screen shipped a single cell six seconds old with
 * capturedAt set to it: the companion was told it was looking at the present
 * while holding a frame from before the boss walked in (QA 261213, R2). The
 * comparison is still against the run's FIRST frame, so a slow drift breaks
 * into a new cell once it has moved past the bar, exactly as before.
 *
 * `anchorAt` (the player's speech onset, or when they started typing) pulls
 * the oldest cell back to that moment when it is older than the oldest offset,
 * so a long sentence still shows what they were looking at when they began,
 * as history, while the newest cell is the screen as they finished. If the
 * ring no longer reaches that far, `pinned` (the sample the worker kept at
 * onset) stands in for it.
 */
import { GRID_DUPLICATE_DELTA, GRID_OFFSETS_S, SAMPLE_TOLERANCE_MS } from '../../../../shared/backseatIpc';
import { blockMaxDelta } from './signals';

export interface GridSample {
  at: number;
  thumb: Uint8ClampedArray;
}

/** A pinned onset sample counts for the anchor only this close to it. */
export const PIN_MATCH_MS = 1_500;

export function pickGridSamples<S extends GridSample>(
  ring: readonly S[],
  now: number,
  opts: { anchorAt?: number | null; pinned?: S | null; offsetsS?: readonly number[]; dupDelta?: number } = {},
): S[] {
  const offsets = opts.offsetsS ?? GRID_OFFSETS_S;
  const dupDelta = opts.dupDelta ?? GRID_DUPLICATE_DELTA;
  const candidates: S[] = [];
  const push = (s: S | null): void => {
    if (!s) return;
    // The same sample winning two adjacent offsets is a duplicate by identity.
    if (candidates.length && candidates[candidates.length - 1].at >= s.at) return;
    candidates.push(s);
  };

  let targets = offsets.map((o) => now - o * 1000);
  const anchor = opts.anchorAt ?? null;
  if (anchor !== null && anchor < targets[0]) {
    if (ring.length && ring[0].at <= anchor + SAMPLE_TOLERANCE_MS) {
      targets = [anchor, ...targets.slice(1)];
    } else if (opts.pinned && Math.abs(opts.pinned.at - anchor) <= PIN_MATCH_MS) {
      push(opts.pinned);
      targets = targets.slice(1);
    }
  }
  for (const target of targets) {
    const hit = nearest(ring, target);
    if (!hit || Math.abs(hit.at - target) > SAMPLE_TOLERANCE_MS) continue;
    push(hit);
  }

  // Collapse runs of the same picture: compare against the run's first frame,
  // show the run by its newest.
  const out: S[] = [];
  let head: S | null = null;
  for (const s of candidates) {
    if (head && blockMaxDelta(head.thumb, s.thumb) <= dupDelta) {
      out[out.length - 1] = s;
      continue;
    }
    head = s;
    out.push(s);
  }
  return out;
}

function nearest<S extends GridSample>(ring: readonly S[], target: number): S | null {
  let best: S | null = null;
  let bestGap = Infinity;
  for (const s of ring) {
    const gap = Math.abs(s.at - target);
    if (gap > bestGap) break;
    best = s;
    bestGap = gap;
  }
  return best;
}

/**
 * 261213 (QA R1): how far back the player's grid may reach to show the moment
 * they started typing. A typed start older than this is not about the same
 * moment any more, and the grid is the ordinary one.
 */
export const USER_ANCHOR_MAX_AGE_MS = 20_000;

/**
 * Where the player's grid opens. A spoken line uses its OWN start (mic.t0):
 * nothing armed by an earlier sound (a cough thrown away as junk, a filler
 * that never got its second half) can stand in for it, which is how a 20 s
 * old trench used to answer a question asked in the open. A typed line uses
 * the first keystroke. Null when too old: the grid is then the ordinary one,
 * newest frame first in importance either way.
 */
export function userGridAnchor(
  mic: { t0: number } | undefined | null,
  typedStartAt: number | null,
  now: number,
): number | null {
  const startedAt = mic ? mic.t0 : typedStartAt;
  if (startedAt === null || now - startedAt > USER_ANCHOR_MAX_AGE_MS) return null;
  return startedAt;
}
