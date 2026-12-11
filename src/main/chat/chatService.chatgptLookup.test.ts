/**
 * sei#62 follow-up (0.7.1, "GPT-6.2 Sol", Auto search): a release lookup on
 * typed chat said its "let me check" line and then nothing happened until the
 * player sent "???". These pin the ChatGPT-plan chat path end to end through
 * sendChatMessage with the REAL ChatGPT provider and the REAL Responses wire
 * parser, fed canned SSE (no network, no live model):
 *
 *   - lead text and a search() function_call in ONE response: the lead line is
 *     pushed before the lookup, the tool runs, the follow-up request carries
 *     the function_call_output, and the answer comes back as the reply;
 *   - a terminal response.completed whose `output` leaves out a function_call
 *     the stream already completed still runs that call (the lookup is never
 *     dropped after the lead line was shown);
 *   - a text-only "let me check" reply ends the turn after ONE request (Sei does
 *     not invent a continuation: that is the model's choice, steered by the
 *     prompt, which asks for the lead line and the search in the same reply).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { drainScopedWrites } from '../profile/scopeBarrier';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { _setUserDataOverride } from '../paths';

const { getCharacterSpy, patchCharacterSpy, fetchSpy, webRuns } = vi.hoisted(() => ({
  getCharacterSpy: vi.fn(),
  patchCharacterSpy: vi.fn(),
  fetchSpy: vi.fn(),
  webRuns: [] as Array<{ name: string; input: Record<string, unknown> }>,
}));
vi.mock('../analytics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../analytics')>()),
  capture: vi.fn(),
}));
vi.mock('./sdk', () => ({
  CHAT_TIMEOUT_MS: 30_000,
  buildChatSdk: vi.fn(async () => {
    throw new Error('the Anthropic SDK must not be used on a ChatGPT turn');
  }),
}));
vi.mock('../llm', async (importOriginal) => {
  const { createChatgptProvider } = await import('../llm/chatgptResponses');
  const session = {
    assertUsable: () => {},
    getAccessToken: async () => ({ token: 'at-test', expiresAt: null, accountId: 'a' }),
    reportError: () => {},
  };
  return {
    ...(await importOriginal<typeof import('../llm')>()),
    activeLlmVision: vi.fn(async () => 'no'),
    buildLlmProvider: vi.fn(async () =>
      createChatgptProvider({
        model: 'gpt-6.2-sol',
        reasoningEffort: 'low',
        vision: 'yes',
        session: session as never,
        fetchImpl: fetchSpy as unknown as typeof fetch,
      }),
    ),
  };
});
vi.mock('../characterStore', () => ({
  getCharacter: getCharacterSpy,
  patchCharacter: patchCharacterSpy,
}));
vi.mock('../configStore', () => ({
  loadConfig: vi.fn(async () => ({ preferred_name: 'Player' })),
}));
vi.mock('../llm/webSearchSettings', () => ({
  resolveWebSearchSettings: () => ({ provider: 'auto', api_key: '' }),
  getChatWebSession: () => ({
    lastProvider: 'fake',
    refs: new Map([['a', { url: 'https://github.com/sei-studio/sei/releases' }]]),
    beginTurn() {},
    async runTool(name: string, input: Record<string, unknown>) {
      webRuns.push({ name, input });
      return { content: `results for "${String(input.query)}":\na. Releases (github.com) - v0.7.1 Latest, Dec 2`, is_error: false };
    },
  }),
}));

import type { ChatDeps } from './chatService';
import { sendChatMessage } from './chatService';
import { readAll as chatStoreRead } from './chatStore';
import type { ChatMessage } from '../../shared/ipc';

const CHAR = '88888888-8888-4888-8888-888888888888';
let dir: string;
let character: { id: string; name: string; persona: { source: string; expanded: string }; metadata: Record<string, unknown> };
let pushed: ChatMessage[];

const deps = (): ChatDeps => ({
  getLanState: () => ({ kind: 'closed' }),
  summon: vi.fn(async () => undefined),
  leaveGame: vi.fn(),
  emitReply: (_id, message) => {
    pushed.push(message);
  },
});

function sse(events: Array<Record<string, unknown>>): string {
  return events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

const usage = { input_tokens: 3000, output_tokens: 30, input_tokens_details: { cached_tokens: 0 } };

/** Reasoning item, then the lead text, then search(): the order a reasoning model writes them. */
function leadAndSearch(lead: string, query: string, opts: { completedOutput?: 'full' | 'without_call' | 'none' } = {}): string {
  const args = JSON.stringify({ query });
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [] };
  const message = { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: lead }] };
  const call = { type: 'function_call', id: 'fc_1', call_id: 'call_search_1', name: 'search', namespace: 'sei', arguments: args };
  const output = opts.completedOutput === 'without_call' ? [reasoning, message] : [reasoning, message, call];
  return sse([
    { type: 'response.created', response: { id: 'resp_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...reasoning } },
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    { type: 'response.output_item.added', output_index: 1, item: { type: 'message', id: 'msg_1', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', output_index: 1, item_id: 'msg_1', delta: lead },
    { type: 'response.output_item.done', output_index: 1, item: message },
    { type: 'response.output_item.added', output_index: 2, item: { ...call, arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 2, item_id: 'fc_1', delta: args },
    { type: 'response.function_call_arguments.done', output_index: 2, item_id: 'fc_1', arguments: args },
    { type: 'response.output_item.done', output_index: 2, item: call },
    {
      type: 'response.completed',
      response: { id: 'resp_1', usage, ...(opts.completedOutput === 'none' ? {} : { output }) },
    },
  ]);
}

function textOnly(text: string): string {
  const message = { type: 'message', id: 'msg_2', role: 'assistant', content: [{ type: 'output_text', text }] };
  return sse([
    { type: 'response.created', response: { id: 'resp_2' } },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_2', role: 'assistant', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_2', delta: text },
    { type: 'response.output_item.done', output_index: 0, item: message },
    { type: 'response.completed', response: { id: 'resp_2', usage, output: [message] } },
  ]);
}

type ResponsesReq = { instructions?: string; input: Array<Record<string, unknown>>; tools?: Array<{ tools: Array<{ name: string }> }> };

function chatgptAnswers(...bodies: string[]): ResponsesReq[] {
  const reqs: ResponsesReq[] = [];
  fetchSpy.mockImplementation(async (url: string, init?: { body?: string }) => {
    if (!String(url).includes('/responses')) throw new Error(`unexpected fetch ${url}`);
    reqs.push(JSON.parse(String(init?.body)));
    const next = bodies.shift();
    if (next === undefined) throw new Error('unexpected extra /responses request');
    return new Response(next, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  });
  return reqs;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sei-chat-chatgpt-'));
  _setUserDataOverride(dir);
  character = { id: CHAR, name: 'Sui', persona: { source: 'cheerful mage', expanded: 'PERSONA' }, metadata: {} };
  getCharacterSpy.mockImplementation(async () => structuredClone(character));
  patchCharacterSpy.mockReset();
  patchCharacterSpy.mockImplementation(async (_id: string, updater: (c: typeof character) => typeof character) => {
    character = updater(structuredClone(character));
    return structuredClone(character);
  });
  fetchSpy.mockReset();
  webRuns.length = 0;
  pushed = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await drainScopedWrites();
  _setUserDataOverride(null);
  await rm(dir, { recursive: true, force: true });
});

describe('sendChatMessage on the ChatGPT plan: lead line + search in one response (sei#62)', () => {
  for (const completedOutput of ['full', 'none'] as const) {
    it(`pushes the lead line, runs search(), sends the result and returns the answer (completed output: ${completedOutput})`, async () => {
      const reqs = chatgptAnswers(
        leadAndSearch('ooh lemme check', 'sei latest release', { completedOutput }),
        textOnly('latest stable is 0.7.1, out dec 2'),
      );
      const res = await sendChatMessage({ characterId: CHAR, text: "what's the latest sei release?" }, deps());

      // The prompt asks for the lead line and the search in the same reply.
      expect(reqs[0].instructions).toContain('call search() or visit() in that same reply');
      expect(reqs[0].tools?.[0].tools.map((t) => t.name)).toEqual(expect.arrayContaining(['search', 'visit']));
      // The lead line went out before the lookup, over the push.
      expect(pushed.map((m) => m.text)).toEqual(['ooh lemme check']);
      // The tool ran, and a second request carried its output.
      expect(webRuns).toEqual([{ name: 'search', input: { query: 'sei latest release' } }]);
      expect(reqs).toHaveLength(2);
      const tail = reqs[1].input.slice(-2);
      expect(tail[0]).toMatchObject({ type: 'function_call', call_id: 'call_search_1', name: 'search' });
      expect(tail[1]).toMatchObject({ type: 'function_call_output', call_id: 'call_search_1' });
      expect(String(tail[1].output)).toContain('v0.7.1 Latest');
      // The answer is the turn's reply, marked as written from the lookup.
      expect(res.replies.map((r) => r.text).join(' ')).toContain('0.7.1');
      const rows = await chatStoreRead(CHAR);
      expect(rows.filter((r) => r.role === 'companion').map((r) => r.text)).toEqual([
        'ooh lemme check',
        'latest stable is 0.7.1, out dec 2',
      ]);
      expect(rows.find((r) => r.text.includes('0.7.1'))?.lookup).toEqual({ queries: ['sei latest release'] });
    });
  }

  it('still runs a search the stream completed when response.completed output leaves it out', async () => {
    const reqs = chatgptAnswers(
      leadAndSearch('one sec', 'sei latest release', { completedOutput: 'without_call' }),
      textOnly('0.7.1 is the newest'),
    );
    const res = await sendChatMessage({ characterId: CHAR, text: 'newest sei version?' }, deps());
    expect(webRuns).toEqual([{ name: 'search', input: { query: 'sei latest release' } }]);
    expect(reqs).toHaveLength(2);
    expect(pushed.map((m) => m.text)).toEqual(['one sec']);
    expect(res.replies.map((r) => r.text).join(' ')).toContain('0.7.1');
  });

  it('a text-only "let me check" reply ends the turn after one request (no invented continuation)', async () => {
    const reqs = chatgptAnswers(textOnly('lemme check real quick'));
    const res = await sendChatMessage({ characterId: CHAR, text: "what's the latest sei release?" }, deps());
    expect(reqs).toHaveLength(1);
    expect(webRuns).toEqual([]);
    expect(pushed).toEqual([]);
    expect(res.replies.map((r) => r.text)).toEqual(['lemme check real quick']);
    // The log line that tells this case apart in a user's log: no tool call came back.
    const lines = (console.log as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('hop=0') && l.includes('tool_uses=0') && l.includes('stop=end_turn'))).toBe(true);
  });
});
