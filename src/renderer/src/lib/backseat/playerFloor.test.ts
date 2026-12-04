import { describe, it, expect } from 'vitest';
import { createPlayerFloor, PLAYER_HOLD_MAX_MS, PLAYER_HOLD_TAIL_MS } from './playerFloor';

describe('playerFloor (261204)', () => {
  it('holds the screen looks while the player talks and for a short tail after', () => {
    let t = 1_000;
    const f = createPlayerFloor(() => t);
    expect(f.holding()).toBe(false);
    f.setSpeaking(true);
    t += 3_000;
    expect(f.holding()).toBe(true);
    f.setSpeaking(false);
    t += PLAYER_HOLD_TAIL_MS - 1;
    expect(f.holding()).toBe(true);
    t += 1;
    expect(f.holding()).toBe(false);
  });

  it('lets go after the cap, so a mic hearing the game cannot mute her', () => {
    let t = 0;
    const f = createPlayerFloor(() => t);
    f.setSpeaking(true);
    t = PLAYER_HOLD_MAX_MS - 1;
    expect(f.holding()).toBe(true);
    t = PLAYER_HOLD_MAX_MS;
    expect(f.holding()).toBe(false);
    // A repeated "still active" does not restart the clock.
    f.setSpeaking(true);
    expect(f.holding()).toBe(false);
    // And the end of that long stretch adds no tail.
    f.setSpeaking(false);
    expect(f.holding()).toBe(false);
  });

  it('records the player line and ends the tail once it is sent', () => {
    let t = 500;
    const f = createPlayerFloor(() => t);
    expect(f.lastUserLineAt()).toBeNull();
    f.setSpeaking(true);
    t = 2_000;
    f.setSpeaking(false);
    t = 2_400;
    f.noteUserLine();
    expect(f.lastUserLineAt()).toBe(2_400);
    expect(f.holding()).toBe(false);
  });
});
