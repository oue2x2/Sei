/**
 * 261207 (T643a): raiseUsageLimitPopup's persona backstop. A proxy 403
 * persona_flagged on a chat-family turn records the verdict and raises the
 * persona popup (not the credit wall), on the right surface.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const note = vi.fn(async () => {});
vi.mock('../apiKeyStore', () => ({ getAiBackendKind: vi.fn(async () => 'cloud-proxy') }));
const emitCreditsHardStop = vi.fn();
vi.mock('../ipc', () => ({ emitCreditsHardStop }));
vi.mock('../cloud/personaModeration', async (orig) => ({
  ...(await orig<typeof import('../cloud/personaModeration')>()),
  notePersonaFlaggedByProxy: note,
}));

const { raiseUsageLimitPopup } = await import('./usageLimit');

const refusal = { status: 403, error: { error: 'persona_flagged', reason_code: 'explicit', reason: 'explicit sexual content' } };

beforeEach(() => {
  note.mockClear();
  emitCreditsHardStop.mockClear();
});

describe('persona backstop', () => {
  it('a 403 persona_flagged raises the persona popup, never the credit wall', async () => {
    expect(await raiseUsageLimitPopup(refusal, 'voice', 'c1')).toBeNull();
    expect(note).toHaveBeenCalledWith('c1', refusal.error, 'call');
    expect(emitCreditsHardStop).not.toHaveBeenCalled();
  });

  it('maps surfaces: chess/draw minigame, backseat, chat', async () => {
    await raiseUsageLimitPopup(refusal, 'chess', 'c1');
    await raiseUsageLimitPopup(refusal, 'draw', 'c1');
    await raiseUsageLimitPopup(refusal, 'backseat', 'c1');
    await raiseUsageLimitPopup(refusal, 'chat', 'c1');
    expect(note.mock.calls.map((c) => (c as unknown[])[2])).toEqual(['minigame', 'minigame', 'backseat', 'chat']);
  });

  it('a 402 still raises the credit wall', async () => {
    expect(await raiseUsageLimitPopup({ status: 402 }, 'chat', 'c1')).toBe('depleted');
    expect(note).not.toHaveBeenCalled();
    expect(emitCreditsHardStop).toHaveBeenCalled();
  });

  it('without a character id the 403 is left alone', async () => {
    expect(await raiseUsageLimitPopup(refusal, 'chat')).toBeNull();
    expect(note).not.toHaveBeenCalled();
  });
});
