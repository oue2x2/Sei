/**
 * 261213 (QA R8): hold a filler-only utterance ("so", "um", "so um") for a
 * moment and join it to whatever the player says next.
 *
 * People pause after a filler. The mic's end-of-speech timer closes the
 * utterance in that pause, and the filler alone went out as a turn: the
 * companion answered "so um" with two lines while the player was still saying
 * the actual question, then answered the question late. dictation.ts already
 * merges a continuation that starts before the first half is transcribed;
 * this catches the pause that is longer than that.
 *
 * A held filler waits FILLER_HOLD_MS, and keeps waiting while the player is
 * still talking and for FILLER_HOLD_MS after they stop (their next sentence
 * still has to be transcribed), up to FILLER_HOLD_MAX_MS in all. If another utterance comes in, the
 * two go out as one, spanning both. If nothing does, the filler is dropped:
 * on its own it is not a line anyone needs answered.
 *
 * Words that can be a whole answer ("okay", "yeah", "no", "wait") are never
 * fillers here. Pure over injected timers so it can be tested.
 */

export const FILLER_HOLD_MS = 1_500;
export const FILLER_HOLD_MAX_MS = 10_000;
const FILLER_RECHECK_MS = 250;
/** Hesitation words only, lower case, no punctuation. */
const FILLERS = new Set(['so', 'um', 'umm', 'uh', 'uhh', 'uhm', 'er', 'erm', 'ah', 'ahh', 'hmm', 'hm', 'mm', 'mmm', 'like', 'well', 'and', 'but']);

/** One or two words, every one of them a hesitation word. */
export function isFillerOnly(text: string): boolean {
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
  return words.length >= 1 && words.length <= 2 && words.every((w) => FILLERS.has(w));
}

export interface Span {
  t0: number;
  t1: number;
  speechEnd?: number;
}

export interface FillerHold {
  /** An utterance arrived. Delivered now, held, or merged with a held one. */
  offer(text: string, span?: Span): void;
  /** Drop anything held without delivering it (call ended, share stopped). */
  cancel(): void;
  held(): boolean;
}

export function createFillerHold(opts: {
  deliver: (text: string, span?: Span) => void;
  /** A held filler was dropped with nothing after it. */
  onDrop?: () => void;
  /** Whether the player is talking right now (keeps a hold open). */
  speaking?: () => boolean;
  /** Whether holding applies at all right now (e.g. only during a share). */
  enabled?: () => boolean;
  holdMs?: number;
  maxMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
}): FillerHold {
  const now = opts.now ?? Date.now;
  const setT: (fn: () => void, ms: number) => unknown = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT: (id: unknown) => void = opts.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
  const holdMs = opts.holdMs ?? FILLER_HOLD_MS;
  const maxMs = opts.maxMs ?? FILLER_HOLD_MAX_MS;
  let held: { text: string; span?: Span; at: number; heardAt: number } | null = null;
  let timer: unknown = null;

  const clear = (): void => {
    if (timer !== null) clearT(timer);
    timer = null;
  };
  const check = (): void => {
    timer = null;
    if (!held) return;
    const t = now();
    if (opts.speaking?.()) held.heardAt = t;
    if (t - held.at < maxMs && t - held.heardAt < holdMs) {
      timer = setT(check, Math.min(FILLER_RECHECK_MS, holdMs - (t - held.heardAt)));
      return;
    }
    held = null;
    opts.onDrop?.();
  };

  return {
    offer(text, span) {
      if (held) {
        const merged = `${held.text.trim()} ${text.trim()}`.trim();
        const mergedSpan: Span | undefined =
          held.span && span ? { ...span, t0: Math.min(held.span.t0, span.t0) } : (span ?? held.span);
        const at = held.at;
        held = null;
        clear();
        if (isFillerOnly(merged) || merged.split(/\s+/).every((w) => isFillerOnly(w))) {
          held = { text: merged, span: mergedSpan, at, heardAt: now() };
          timer = setT(check, holdMs);
          return;
        }
        opts.deliver(merged, mergedSpan);
        return;
      }
      if ((opts.enabled?.() ?? true) && isFillerOnly(text)) {
        held = { text, span, at: now(), heardAt: now() };
        timer = setT(check, holdMs);
        return;
      }
      opts.deliver(text, span);
    },
    cancel() {
      held = null;
      clear();
    },
    held() {
      return held !== null;
    },
  };
}
