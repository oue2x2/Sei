/**
 * Persona moderation popup (T643a, 261207): save-mode answers, block-mode
 * dedupe, Switch to local mode, and the one line of copy.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { personaFlaggedLine } from '../../components/PersonaFlaggedModal';

const track = vi.fn();
const navigate = vi.fn();
vi.mock('../ipcClient', () => ({ sei: { track: (...a: unknown[]) => track(...a) } }));
vi.mock('./useUiStore', () => ({ useUiStore: { getState: () => ({ navigate }) } }));

const { usePersonaModerationStore, shouldShowBlocked, personaPopupNamesCharacter } = await import('./usePersonaModerationStore');

const ev = { characterId: 'c1', name: 'Aria', reason_code: 'explicit' as const, reason: 'explicit sexual content', surface: 'call' as const };

beforeEach(() => {
  track.mockClear();
  navigate.mockClear();
  usePersonaModerationStore.setState({ prompt: null });
});

describe('save mode', () => {
  it('Go back resolves back, I understand resolves understand, both close it', async () => {
    const s = usePersonaModerationStore.getState();
    const a = s.ask({ reason_code: 'minors', reason: 'sexual content involving minors' });
    expect(usePersonaModerationStore.getState().prompt?.mode).toBe('save');
    expect(track).toHaveBeenCalledWith('character_moderation_popup_shown', { surface: 'save' });
    s.answer('back');
    expect(await a).toBe('back');
    expect(usePersonaModerationStore.getState().prompt).toBeNull();
    const b = s.ask({ reason_code: null, reason: null });
    s.answer('understand');
    expect(await b).toBe('understand');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('a second ask answers the first one back (no caller stranded)', async () => {
    const s = usePersonaModerationStore.getState();
    const first = s.ask({ reason_code: null, reason: null });
    const second = s.ask({ reason_code: null, reason: null });
    expect(await first).toBe('back');
    s.answer('understand');
    expect(await second).toBe('understand');
  });
});

describe('block mode', () => {
  it('shows once, Switch to local mode goes to My keys and is tracked', () => {
    const s = usePersonaModerationStore.getState();
    s.showBlocked({ ...ev, characterId: 'b1' });
    expect(usePersonaModerationStore.getState().prompt).toMatchObject({ mode: 'block', characterId: 'b1', surface: 'call' });
    expect(track).toHaveBeenCalledWith('character_moderation_popup_shown', { surface: 'call' });
    s.showBlocked({ ...ev, characterId: 'b1', surface: 'chat' }); // a second refusal while open: dropped
    expect(usePersonaModerationStore.getState().prompt?.surface).toBe('call');
    s.answer('switch_local');
    expect(track).toHaveBeenCalledWith('character_moderation_switch_local_clicked', { surface: 'call' });
    expect(navigate).toHaveBeenCalledWith({ kind: 'credits', tab: 'mykeys' });
    expect(usePersonaModerationStore.getState().prompt).toBeNull();
    // The burst right after closing (the same action's other refusals) stays quiet.
    s.showBlocked({ ...ev, characterId: 'b1' });
    expect(usePersonaModerationStore.getState().prompt).toBeNull();
    // Another character is not held back.
    s.showBlocked({ ...ev, characterId: 'b2' });
    expect(usePersonaModerationStore.getState().prompt?.characterId).toBe('b2');
  });

  it('the quiet window is per character AND surface: Call right after the chat popup still explains itself', () => {
    const s = usePersonaModerationStore.getState();
    s.showBlocked({ ...ev, characterId: 'q1', surface: 'chat' });
    s.answer('understand');
    // The chat action's own burst (a second chat refusal) stays quiet...
    s.showBlocked({ ...ev, characterId: 'q1', surface: 'chat' });
    expect(usePersonaModerationStore.getState().prompt).toBeNull();
    // ...but pressing Call within 3 s is a new action: the popup shows.
    s.showBlocked({ ...ev, characterId: 'q1', surface: 'call' });
    expect(usePersonaModerationStore.getState().prompt).toMatchObject({ characterId: 'q1', surface: 'call' });
    s.answer('understand');
    // Same for a game, a minigame and WorldLink.
    for (const surface of ['game', 'minigame', 'worldlink'] as const) {
      s.showBlocked({ ...ev, characterId: 'q1', surface });
      expect(usePersonaModerationStore.getState().prompt?.surface).toBe(surface);
      s.answer('understand');
    }
    // And the call's own burst (call start + its greeting) is one popup.
    s.showBlocked({ ...ev, characterId: 'q1', surface: 'call' });
    expect(usePersonaModerationStore.getState().prompt).toBeNull();
  });

  it('names the character only when asked to (away from its own screen)', () => {
    const s = usePersonaModerationStore.getState();
    s.showBlocked({ ...ev, characterId: 'n1' });
    expect(usePersonaModerationStore.getState().prompt?.name).toBeNull();
    s.answer('understand');
    s.showBlocked({ ...ev, characterId: 'n2' }, { named: true });
    expect(usePersonaModerationStore.getState().prompt?.name).toBe('Aria');
    s.answer('understand');
    s.showBlocked({ ...ev, characterId: 'n3', name: '  ' }, { named: true });
    expect(usePersonaModerationStore.getState().prompt?.name).toBeNull(); // no name to say: "this character"
  });

  it('personaPopupNamesCharacter: own screen says "this character", elsewhere the name', () => {
    const e = { characterId: 'a', surface: 'call' as const };
    // Own screens, solo.
    expect(personaPopupNamesCharacter(e, { kind: 'voice-call', characterId: 'a' }, ['a'])).toBe(false);
    expect(personaPopupNamesCharacter(e, { kind: 'voice-call', characterId: 'a' }, [])).toBe(false);
    expect(personaPopupNamesCharacter({ ...e, surface: 'chat' }, { kind: 'chat', characterId: 'a' }, [])).toBe(false);
    expect(personaPopupNamesCharacter({ ...e, surface: 'minigame' }, { kind: 'draw', characterId: 'a' }, [])).toBe(false);
    expect(personaPopupNamesCharacter({ ...e, surface: 'game' }, { kind: 'character', id: 'a' }, [])).toBe(false);
    // Group call: whether or not the flagged one was already dropped.
    expect(personaPopupNamesCharacter(e, { kind: 'voice-call', characterId: 'b' }, ['b', 'a'])).toBe(true);
    expect(personaPopupNamesCharacter(e, { kind: 'voice-call', characterId: 'b' }, ['b'])).toBe(true);
    expect(personaPopupNamesCharacter(e, { kind: 'voice-call', characterId: 'a' }, ['a', 'b'])).toBe(true);
    expect(personaPopupNamesCharacter(e, { kind: 'voice-call', characterId: 'a' }, ['b'])).toBe(true);
    // In-place group call under another character's chat.
    expect(personaPopupNamesCharacter(e, { kind: 'chat', characterId: 'b' }, ['b', 'a'])).toBe(true);
    // WorldLink always names it, even over its own chat.
    expect(personaPopupNamesCharacter({ ...e, surface: 'worldlink' }, { kind: 'chat', characterId: 'a' }, [])).toBe(true);
    // Another page.
    expect(personaPopupNamesCharacter({ ...e, surface: 'chat' }, { kind: 'home' }, [])).toBe(true);
    expect(personaPopupNamesCharacter({ ...e, surface: 'chat' }, { kind: 'chat', characterId: 'z' }, [])).toBe(true);
  });

  it('shouldShowBlocked: open popup wins, 3 s quiet window per character', () => {
    const open = { mode: 'block' as const, surface: 'chat' as const, characterId: 'x', reason_code: null, reason: null };
    expect(shouldShowBlocked(open, { characterId: 'y' }, undefined, 0)).toBe(false);
    expect(shouldShowBlocked(null, { characterId: 'y' }, 1000, 2000)).toBe(false);
    expect(shouldShowBlocked(null, { characterId: 'y' }, 1000, 4001)).toBe(true);
    expect(shouldShowBlocked(null, { characterId: '' }, undefined, 0)).toBe(false);
  });
});

describe('personaFlaggedLine', () => {
  const t = (k: string, vars?: Record<string, string | number>) =>
    vars ? k.replace(/\{(\w+)\}/g, (_, n: string) => String(vars[n])) : k;

  it('reason in parentheses, from the code when known', () => {
    expect(personaFlaggedLine({ reason_code: 'incest', reason: 'ignored' }, t)).toBe(
      'Our system flagged this character as NSFW (sexual content involving family members). At the moment cloud will not be available.',
    );
    expect(personaFlaggedLine({ reason_code: null, reason: 'something else' }, t)).toBe(
      'Our system flagged this character as NSFW (something else). At the moment cloud will not be available.',
    );
  });

  it('named (group call, WorldLink): the name replaces "this character"', () => {
    expect(personaFlaggedLine({ reason_code: 'explicit', reason: null, name: 'Aria' }, t)).toBe(
      'Our system flagged Aria as NSFW (explicit sexual content). At the moment cloud will not be available.',
    );
    expect(personaFlaggedLine({ reason_code: null, reason: null, name: 'Aria' }, t)).toBe(
      'Our system flagged Aria as NSFW. At the moment cloud will not be available.',
    );
    expect(personaFlaggedLine({ reason_code: null, reason: null, name: null }, t)).toBe(
      'Our system flagged this character as NSFW. At the moment cloud will not be available.',
    );
  });

  it('no reason: no parenthetical', () => {
    expect(personaFlaggedLine({ reason_code: null, reason: null }, t)).toBe(
      'Our system flagged this character as NSFW. At the moment cloud will not be available.',
    );
  });
});
