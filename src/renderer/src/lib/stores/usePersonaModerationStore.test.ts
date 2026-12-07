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

const { usePersonaModerationStore, shouldShowBlocked } = await import('./usePersonaModerationStore');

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

  it('no reason: no parenthetical', () => {
    expect(personaFlaggedLine({ reason_code: null, reason: null }, t)).toBe(
      'Our system flagged this character as NSFW. At the moment cloud will not be available.',
    );
  });
});
