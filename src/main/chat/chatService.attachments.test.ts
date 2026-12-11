/**
 * Chat attachments in main (T630, issue #60): the payload rides only the turn
 * it was sent on, after the cache breakpoint; the transcript row keeps names
 * and the thumbnail, never the payload; later turns, folds and memory see the
 * attachment note only.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { drainScopedWrites } from '../profile/scopeBarrier';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { _setUserDataOverride } from '../paths';

const { createSpy, streamSpy, getCharacterSpy, patchCharacterSpy, captureSpy, visionSpy } = vi.hoisted(() => ({
  captureSpy: vi.fn(),
  createSpy: vi.fn(),
  streamSpy: vi.fn(),
  getCharacterSpy: vi.fn(),
  patchCharacterSpy: vi.fn(),
  visionSpy: vi.fn(async () => 'yes' as 'yes' | 'no' | 'unknown'),
}));
vi.mock('../analytics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../analytics')>()),
  capture: captureSpy,
}));
vi.mock('./sdk', () => ({
  CHAT_TIMEOUT_MS: 30_000,
  buildChatSdk: vi.fn(async () => ({
    client: { messages: { create: createSpy, stream: streamSpy } },
    model: 'test-model',
  })),
}));
vi.mock('../llm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../llm')>()),
  activeLlmVision: visionSpy,
}));
vi.mock('../characterStore', () => ({
  getCharacter: getCharacterSpy,
  patchCharacter: patchCharacterSpy,
}));
vi.mock('../configStore', () => ({
  loadConfig: vi.fn(async () => ({ preferred_name: 'Player' })),
}));
vi.mock('../llm/webSearchSettings', () => ({
  resolveWebSearchSettings: () => ({ provider: 'auto', api_key: '' }),
  getChatWebSession: () => ({ lastProvider: 'fake', beginTurn() {}, async runTool() { return { content: '', is_error: false }; } }),
}));

import type { ChatDeps } from './chatService';
import { sendChatMessage } from './chatService';
import { readAll as chatStoreRead } from './chatStore';
import { toMessages } from './transcript';
import { withAttachmentNote } from './continuityCore';
import { appendUncachedBlocks } from './chatPrompts';
import type { ChatAttachmentUpload } from '../../shared/chatAttachments';

const CHAR = '66666666-6666-4666-8666-666666666666';
let dir: string;
let character: { id: string; name: string; persona: { source: string; expanded: string }; metadata: Record<string, unknown> };

const deps = (): ChatDeps => ({
  getLanState: () => ({ kind: 'closed' }),
  summon: vi.fn(async () => undefined),
  leaveGame: vi.fn(),
});

const PAYLOAD = Buffer.alloc(900, 3).toString('base64');
const THUMB = 'data:image/jpeg;base64,/9j/AAAA';
const image = (): ChatAttachmentUpload => ({
  id: 'img1',
  kind: 'image',
  name: 'base.jpg',
  mime: 'image/jpeg',
  size: 900,
  data: PAYLOAD,
  thumb: THUMB,
});
const doc = (): ChatAttachmentUpload => ({
  id: 'doc1',
  kind: 'text',
  name: 'plan.md',
  mime: 'text/plain',
  size: 20,
  data: 'build the tower first',
});

type Req = { messages: Array<{ role: string; content: unknown }> };

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sei-chat-attach-'));
  _setUserDataOverride(dir);
  character = { id: CHAR, name: 'Marv', persona: { source: 'grumpy robot', expanded: 'PERSONA' }, metadata: {} };
  getCharacterSpy.mockImplementation(async () => structuredClone(character));
  patchCharacterSpy.mockReset();
  patchCharacterSpy.mockImplementation(async (_id: string, updater: (c: typeof character) => typeof character) => {
    character = updater(structuredClone(character));
    return structuredClone(character);
  });
  createSpy.mockReset();
  streamSpy.mockReset();
  captureSpy.mockReset();
  visionSpy.mockReset();
  visionSpy.mockResolvedValue('yes');
});
afterEach(async () => {
  await drainScopedWrites();
  _setUserDataOverride(null);
  await rm(dir, { recursive: true, force: true });
});

describe('sendChatMessage with attachments', () => {
  it('sends the image and doc on this turn only, after the cached prefix', async () => {
    createSpy.mockResolvedValue({ content: [{ type: 'text', text: 'nice base.' }] });
    await sendChatMessage({ characterId: CHAR, text: 'look at this', attachments: [image(), doc()] }, deps());

    const first = createSpy.mock.calls[0][0] as Req;
    const last = first.messages[first.messages.length - 1];
    expect(last.role).toBe('user');
    const blocks = last.content as Array<{ type: string; source?: { data?: string }; text?: string; cache_control?: unknown }>;
    const imageBlock = blocks.find((b) => b.type === 'image');
    expect(imageBlock?.source?.data).toBe(PAYLOAD);
    expect(imageBlock).not.toHaveProperty('cache_control');
    expect(blocks.some((b) => b.type === 'text' && b.text?.includes('build the tower first'))).toBe(true);
    // The image comes after the text the cache breakpoint sits on.
    const cachedAt = blocks.findIndex((b) => b.cache_control);
    if (cachedAt >= 0) expect(blocks.indexOf(imageBlock!)).toBeGreaterThan(cachedAt);

    // Next turn: the history row is the note, the payload is gone.
    createSpy.mockResolvedValue({ content: [{ type: 'text', text: 'ok.' }] });
    await sendChatMessage({ characterId: CHAR, text: 'what next?' }, deps());
    const second = JSON.stringify(createSpy.mock.calls[1][0]);
    expect(second).not.toContain(PAYLOAD);
    expect(second).not.toContain('build the tower first');
    expect(second).toContain('[attached image \\"base.jpg\\", file \\"plan.md\\"]');
  });

  it('persists names and the thumbnail, never the payload', async () => {
    createSpy.mockResolvedValue({ content: [{ type: 'text', text: 'neat.' }] });
    await sendChatMessage({ characterId: CHAR, text: '', attachments: [image()] }, deps());
    const rows = await chatStoreRead(CHAR);
    const user = rows.find((r) => r.role === 'user');
    expect(user?.attachments).toEqual([
      { id: 'img1', kind: 'image', name: 'base.jpg', mime: 'image/jpeg', size: 900, thumb: THUMB },
    ]);
    expect(JSON.stringify(rows)).not.toContain(PAYLOAD);
  });

  it('names an image the model cannot see instead of sending it', async () => {
    visionSpy.mockResolvedValue('no');
    createSpy.mockResolvedValue({ content: [{ type: 'text', text: 'hm.' }] });
    await sendChatMessage({ characterId: CHAR, text: 'see?', attachments: [image()] }, deps());
    const req = JSON.stringify(createSpy.mock.calls[0][0]);
    expect(req).not.toContain(PAYLOAD);
    expect(req).toContain('cannot open it with the current model');
    expect(captureSpy).toHaveBeenCalledWith(
      'chat_attachment_sent',
      expect.objectContaining({ count: 1, kinds: 'image', unread: 1 }),
    );
  });

  it('drops attachments on a voice-call turn', async () => {
    streamSpy.mockImplementation(() => {
      throw new Error('not used');
    });
    createSpy.mockResolvedValue({ content: [{ type: 'text', text: 'hi.' }] });
    await sendChatMessage({ characterId: CHAR, text: 'hey', attachments: [image()], voiceCall: true }, deps()).catch(
      () => undefined,
    );
    const rows = await chatStoreRead(CHAR);
    expect(rows.every((r) => !r.attachments)).toBe(true);
  });
});

describe('history and folds see names only', () => {
  it('toMessages adds the note to the row text, also on a quoted reply and with no text', () => {
    const out = toMessages([
      { id: 'a', role: 'user', text: 'look', ts: 1, attachments: [{ id: 'x', kind: 'image', name: 'a.jpg', mime: 'image/jpeg', size: 1, thumb: THUMB }] },
      { id: 'b', role: 'companion', text: 'cool', ts: 2 },
      {
        id: 'c',
        role: 'user',
        text: '',
        ts: 3,
        replyTo: { role: 'companion', text: 'cool' },
        attachments: [{ id: 'y', kind: 'pdf', name: 'g.pdf', mime: 'application/pdf', size: 1 }],
      },
    ]);
    const json = JSON.stringify(out);
    expect(json).toContain('look [attached image \\"a.jpg\\"]');
    expect(json).toContain('[attached PDF \\"g.pdf\\"]');
    expect(json).toContain('replying to your earlier message');
    expect(json).not.toContain(THUMB);
  });

  it('withAttachmentNote gives folds and the game handoff the names', () => {
    expect(withAttachmentNote({ text: 'hi', attachments: [{ id: 'x', kind: 'text', name: 'n.md', mime: 'text/plain', size: 1 }] })).toBe(
      'hi [attached file "n.md"]',
    );
    expect(withAttachmentNote({ text: 'plain' })).toBe('plain');
    expect(withAttachmentNote({ text: '', attachments: [{ id: 'x', kind: 'image', name: 'p.jpg', mime: 'image/jpeg', size: 1, thumb: THUMB }] })).toBe(
      '[attached image "p.jpg"]',
    );
  });
});

describe('appendUncachedBlocks', () => {
  it('extends the last user turn, string or blocks, and never touches an assistant turn', () => {
    const a: Array<{ role: 'user' | 'assistant'; content: unknown }> = [{ role: 'user', content: 'hi' }];
    appendUncachedBlocks(a, [{ type: 'image' }]);
    expect(a).toEqual([{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image' }] }]);

    const b: Array<{ role: 'user' | 'assistant'; content: unknown }> = [
      { role: 'user', content: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral' } }] },
    ];
    appendUncachedBlocks(b, [{ type: 'image' }]);
    expect(b[0].content).toEqual([{ type: 'text', text: 'x', cache_control: { type: 'ephemeral' } }, { type: 'image' }]);

    const c: Array<{ role: 'user' | 'assistant'; content: unknown }> = [{ role: 'assistant', content: 'yo' }];
    appendUncachedBlocks(c, [{ type: 'image' }]);
    expect(c).toEqual([{ role: 'assistant', content: 'yo' }, { role: 'user', content: [{ type: 'image' }] }]);

    const d: Array<{ role: 'user' | 'assistant'; content: unknown }> = [{ role: 'user', content: 'same' }];
    appendUncachedBlocks(d, []);
    expect(d).toEqual([{ role: 'user', content: 'same' }]);
  });
});
