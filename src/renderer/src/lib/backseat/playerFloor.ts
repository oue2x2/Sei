/**
 * Who has the floor on a shared screen (261204, renderer side).
 *
 * In-app feedback (Resident Evil 2, Backseat on a call): when the player
 * spoke, the companion often went on about the game before answering. Two
 * mechanical causes, both fixed with this state:
 *   - an unprompted look (idle, gain jolt, content switch) could start while
 *     the player was mid-sentence, and its line then played over them or
 *     right after them, ahead of the answer. `holding()` says to skip or
 *     defer such a look while they talk and for a short tail after, which is
 *     where their words are still being transcribed.
 *   - a screen line already generated or queued when the player spoke still
 *     played first. `lastUserLineAt()` feeds the staleness gate, which drops
 *     a screen line whose frame is older than the player's newest line.
 *
 * The hold is bounded (PLAYER_HOLD_MAX_MS): on speakers the mic can hear the
 * game as speech for a long stretch, and that must not mute her. Pure and
 * clock-injected so it is tested without a capture.
 */

/** Longest a single stretch of speech can hold the screen looks back. */
export const PLAYER_HOLD_MAX_MS = 10_000;
/** After speech ends: the utterance is still being transcribed and sent. */
export const PLAYER_HOLD_TAIL_MS = 2_000;

export interface PlayerFloor {
  /** The mic's voice activity opened (true) or closed (false). */
  setSpeaking(active: boolean): void;
  /** The player sent a line (spoken or typed) to this share. */
  noteUserLine(): void;
  /** When that last happened, or null. Same clock as a tick's capturedAt. */
  lastUserLineAt(): number | null;
  /** True while an unprompted look should wait for the player. */
  holding(): boolean;
}

export function createPlayerFloor(now: () => number = Date.now): PlayerFloor {
  let speakingSince: number | null = null;
  let quietSince: number | null = null;
  let lastLine: number | null = null;
  return {
    setSpeaking(active) {
      if (active) {
        if (speakingSince === null) speakingSince = now();
        quietSince = null;
      } else if (speakingSince !== null) {
        // The tail only follows speech that was still inside the hold.
        quietSince = now() - speakingSince < PLAYER_HOLD_MAX_MS ? now() : null;
        speakingSince = null;
      }
    },
    noteUserLine() {
      lastLine = now();
      // Their line is out: main has the floor for the answer from here.
      quietSince = null;
    },
    lastUserLineAt: () => lastLine,
    holding() {
      const t = now();
      if (speakingSince !== null) return t - speakingSince < PLAYER_HOLD_MAX_MS;
      return quietSince !== null && t - quietSince < PLAYER_HOLD_TAIL_MS;
    },
  };
}
