// Save / publish moderation status (World NSFW label, 261207). Synthetic characters only.
import { describe, expect, it, vi } from 'vitest';
import { publishModerationStatus, writePublishModerationStatus, type StatusWriteClient } from './publishModerationStatus';
import type { PersonaCharacter, PersonaPublishStamp } from './personaModeration';

const C: PersonaCharacter = { id: 'c1', name: 'Aria', description: null, persona: { source: 'kind', expanded: null } };
const FLAG: PersonaPublishStamp = { moderation_status: 'soft_flagged', moderation_text_provider: 'persona:v1:0123456789abcdef:explicit' };
const CLEAN: PersonaPublishStamp = { moderation_status: 'clean', moderation_text_provider: 'persona:v1:0123456789abcdef:clean' };

describe('publishModerationStatus', () => {
  it('passes the persona stamp through: soft_flagged, clean, or nothing on a check error', async () => {
    for (const s of [FLAG, CLEAN, null]) {
      expect(await publishModerationStatus('c1', false, { getCharacter: async () => C, stamp: async () => s })).toEqual(s);
    }
  });

  it("first-party defaults keep a plain 'clean' without a check", async () => {
    const stamp = vi.fn(async () => FLAG);
    expect(await publishModerationStatus('c1', true, { getCharacter: async () => C, stamp })).toEqual({ moderation_status: 'clean' });
    expect(stamp).not.toHaveBeenCalled();
  });

  it('a missing character or a throw writes nothing', async () => {
    expect(await publishModerationStatus('c1', false, { getCharacter: async () => null, stamp: async () => FLAG })).toBeNull();
    expect(
      await publishModerationStatus('c1', false, {
        getCharacter: async () => {
          throw new Error('disk');
        },
        stamp: async () => FLAG,
      }),
    ).toBeNull();
  });
});

function fakeClient(result: { error: { message: string } | null } | Error) {
  const calls: Array<[string, ...unknown[]]> = [];
  const builder = {
    eq(col: string, v: string) {
      calls.push(['eq', col, v]);
      return builder;
    },
    or(filter: string) {
      calls.push(['or', filter]);
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
  };
  const client: StatusWriteClient = {
    from(table) {
      calls.push(['from', table]);
      return {
        update(values) {
          calls.push(['update', values]);
          return builder;
        },
      };
    },
  };
  return { client, calls };
}

describe('writePublishModerationStatus', () => {
  it('writes status + stamp, filtered so an admin-hidden (flagged) row is never overwritten', async () => {
    const { client, calls } = fakeClient({ error: null });
    await writePublishModerationStatus(client, 'c1', FLAG);
    expect(calls).toEqual([
      ['from', 'characters'],
      ['update', { moderation_status: 'soft_flagged', moderation_text_provider: 'persona:v1:0123456789abcdef:explicit' }],
      ['eq', 'id', 'c1'],
      ['or', 'moderation_status.is.null,moderation_status.neq.flagged'],
    ]);
  });

  it('a clean edit writes clean (removes the label)', async () => {
    const { client, calls } = fakeClient({ error: null });
    await writePublishModerationStatus(client, 'c1', CLEAN);
    expect(calls[1]).toEqual(['update', CLEAN]);
  });

  it('null (check error) leaves the row as it is: no write at all', async () => {
    const { client, calls } = fakeClient({ error: null });
    await writePublishModerationStatus(client, 'c1', null);
    expect(calls).toEqual([]);
  });

  it('never throws on a DB error or a rejected request', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(writePublishModerationStatus(fakeClient({ error: { message: 'rls' } }).client, 'c1', FLAG)).resolves.toBeUndefined();
    await expect(writePublishModerationStatus(fakeClient(new Error('offline')).client, 'c1', FLAG)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
