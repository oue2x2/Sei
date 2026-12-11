/**
 * sei#62 probe: typed-chat web lookups on a REAL local Ollama model (261206).
 *
 *   PROBE_MODEL=qwen3.5:4b PROBE_CHARS=/path/sui.json,/path/lyra.json \
 *     npx vitest run --config scripts/search-qa/vitest.config.ts ollama-lookup
 *
 * Drives the REAL typed-chat turn (sendChatMessage: real buildSystemBlocks +
 * CHAT_BASELINE, real chat tool list, real hop loop, real transcript) with
 * the REAL Ollama provider (createOllamaProvider, the same call
 * buildLocalProviderFor makes) against a live Ollama server, and the REAL web
 * session (keyless DDG -> Bing -> Wikipedia chain, real pages; under Node the
 * session uses Node fetch instead of Electron's net). Swapped: storage (a
 * fresh temp userData dir per conversation), the character (a card JSON
 * {id,name,persona,metadata} from PROBE_CHARS), analytics (off), and the
 * provider's request deadline (raised, because a CPU-only box evaluates the
 * prompt far slower than a GPU; the reported failure is not a timeout).
 *
 * The fetch passed to the provider and the web session are wrapped only to
 * record what went over the wire: every /api/chat request (num_ctx, tools,
 * prompt size) and the raw response body, and every web tool run. One JSON
 * line per turn goes to PROBE_OUT/<label>.jsonl; score with
 * scripts/search-qa/ollama-lookup-score.mjs.
 *
 * Conversations: (a) headlines then (d) a follow-up on them; (b) open issue
 * #61 by link; (c) the latest Sei release; (e)-(h) the sei#62 follow-up
 * prompts (multi-part release lookup, a preference to remember, a visit then
 * the release lookup, ending a voice call). Env: PROBE_BASE (default
 * http://127.0.0.1:11434), PROBE_REPS (per character, default 1),
 * PROBE_REP_START (first rep number, to add reps to a file), PROBE_ONLY (comma
 * list of a..h), PROBE_DUMP (dir: save each full /api/chat request body
 * for replay), PROBE_LABEL, PROBE_TIMEOUT_MS. Long runs need --testTimeout 0.
 */
import { describe, it, vi } from 'vitest';
import { mkdtemp, mkdir, appendFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const H = vi.hoisted(() => ({
  char: null as null | { id: string; name: string },
  calls: [] as Array<Record<string, unknown>>,
  web: [] as Array<Record<string, unknown>>,
  /** PROBE_DUMP: path prefix for this turn's full /api/chat request bodies (replay input). */
  dump: '' as string,
}));

vi.mock('../../src/main/analytics', () => ({ capture: () => {}, captureSurfaceError: () => {}, surfaceErrorClass: () => 'x' }));
vi.mock('../../src/main/lazyAnalytics', () => ({
  loadAnalytics: async () => ({ capture: () => {}, captureSurfaceError: () => {}, surfaceErrorClass: () => 'x' }),
}));
vi.mock('../../src/main/chat/sdk', () => ({
  CHAT_TIMEOUT_MS: 30_000,
  buildChatSdk: async () => {
    throw new Error('the Anthropic SDK must not be used on an Ollama turn');
  },
}));
vi.mock('../../src/main/configStore', () => ({ loadConfig: async () => ({ preferred_name: 'Kai' }) }));
vi.mock('../../src/main/characterStore', () => ({
  getCharacter: async () => structuredClone(H.char),
  patchCharacter: async () => structuredClone(H.char),
}));
vi.mock('../../src/main/chat/continuity', async (orig) => ({
  ...(await orig<typeof import('../../src/main/chat/continuity')>()),
  foldIfDue: async () => {},
}));
vi.mock('../../src/main/llm', async (orig) => {
  const real = await orig<typeof import('../../src/main/llm')>();
  const { createOllamaProvider } = await import('../../src/main/llm/ollama');
  const baseUrl = process.env.PROBE_BASE || 'http://127.0.0.1:11434';
  const model = process.env.PROBE_MODEL || 'qwen3.5:4b';
  const deadline = Number(process.env.PROBE_TIMEOUT_MS || 900_000);
  // A stream:false reply sends no headers until the whole turn is generated,
  // and undici gives up on headers after 300 s by default. A cold prompt on a
  // CPU-only box takes longer than that, so this probe lifts undici's clock
  // (the provider deadline above still applies).
  const { Agent, fetch: undiciFetch } = await import('undici');
  const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });
  /** Records each /api/chat exchange and hands back an identical Response. */
  const recordingFetch = (async (url: string, init?: RequestInit) => {
    const t0 = Date.now();
    const r = await undiciFetch(url, { ...(init as object), dispatcher } as Parameters<typeof undiciFetch>[1]);
    if (!String(url).endsWith('/api/chat')) return new Response(await r.text(), { status: r.status, statusText: r.statusText });
    const text = await r.text();
    if (H.dump) {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(`${H.dump}-c${H.calls.length}.json`, String(init?.body ?? '{}'));
    }
    const req = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ role: string; content?: string }>;
      tools?: Array<{ function: { name: string } }>;
      options?: { num_ctx?: number; num_predict?: number };
      think?: unknown;
      stream?: unknown;
    };
    H.calls.push({
      ms: Date.now() - t0,
      status: r.status,
      req: {
        num_ctx: req.options?.num_ctx,
        num_predict: req.options?.num_predict,
        think: req.think,
        stream: req.stream,
        tools: (req.tools ?? []).map((t) => t.function.name),
        roles: (req.messages ?? []).map((m) => m.role),
        systemChars: String(req.messages?.[0]?.role === 'system' ? req.messages[0].content : '').length,
        totalChars: JSON.stringify(req.messages ?? []).length + JSON.stringify(req.tools ?? []).length,
        lastUser: String([...(req.messages ?? [])].reverse().find((m) => m.role === 'user' || m.role === 'tool')?.content ?? '').slice(0, 300),
      },
      raw: text.slice(0, 6000),
    });
    return new Response(text, { status: r.status, statusText: r.statusText });
  }) as typeof fetch;
  return {
    ...real,
    activeLlmVision: async () => 'no',
    buildLlmProvider: async () => {
      const p = createOllamaProvider({ model, baseUrl, fetchImpl: recordingFetch });
      return { ...p, call: (args: Parameters<typeof p.call>[0]) => p.call({ ...args, timeoutMs: deadline }) };
    },
  };
});
vi.mock('../../src/main/llm/webSearchSettings', async (orig) => {
  const real = await orig<typeof import('../../src/main/llm/webSearchSettings')>();
  return {
    ...real,
    getChatWebSession: (id: string, settings: Parameters<typeof real.getChatWebSession>[1]) => {
      const s = real.getChatWebSession(id, settings);
      if (!(s as { __probe?: boolean }).__probe) {
        const run = s.runTool.bind(s);
        Object.assign(s, {
          __probe: true,
          runTool: async (name: string, input: Record<string, unknown>, o?: unknown) => {
            const t0 = Date.now();
            try {
              const r = await run(name, input, o as never);
              H.web.push({ name, input, ms: Date.now() - t0, is_error: !!r.is_error, via: s.lastProvider ?? null, content: String(r.content).slice(0, 3000) });
              return r;
            } catch (err) {
              H.web.push({ name, input, ms: Date.now() - t0, threw: (err as Error).message });
              throw err;
            }
          },
        });
      }
      return s;
    },
  };
});

import { _setUserDataOverride, paths } from '../../src/main/paths';
import { sendChatMessage } from '../../src/main/chat/chatService';
import { readAll as chatStoreRead } from '../../src/main/chat/chatStore';

const CONVERSATIONS: Array<{ id: string; voice?: boolean; turns: Array<{ scenario: string; text: string }> }> = [
  {
    id: 'a',
    turns: [
      { scenario: 'a', text: "what are today's top headlines?" },
      { scenario: 'd', text: 'which of those is the biggest deal? and where did you read about it?' },
    ],
  },
  { id: 'b', turns: [{ scenario: 'b', text: 'open https://github.com/sei-studio/sei/issues/61 and tell me what it asks for in your own words' }] },
  { id: 'c', turns: [{ scenario: 'c', text: "what's the latest Sei release on GitHub?" }] },
  // sei#62 follow-up (261209): the reporter's prompts. (e) a multi-part
  // release lookup, (f) a preference to remember(), (g) a page visit and
  // then the release lookup in the same chat (their order), (h) a voice
  // call the player asks her to end (end_call()).
  {
    id: 'e',
    turns: [
      {
        scenario: 'e',
        text: "what's Sei's latest stable release on GitHub and when did it come out? also what's the newest prerelease, and which commit bumped its version?",
      },
    ],
  },
  { id: 'f', turns: [{ scenario: 'f', text: 'remember that I prefer short answers and I hate spoilers, ok?' }] },
  {
    id: 'g',
    turns: [
      { scenario: 'b', text: 'open https://github.com/sei-studio/sei/issues/61 and tell me what it asks for in your own words' },
      {
        scenario: 'e',
        text: "nice. now what's Sei's latest stable release and its date, the newest prerelease, and the commit that bumped its version?",
      },
    ],
  },
  { id: 'h', voice: true, turns: [{ scenario: 'h', text: "ok i have to go now, can you end the call? bye!" }] },
];
const DUMP = process.env.PROBE_DUMP || '';

const OUT = process.env.PROBE_OUT || path.join(tmpdir(), 'sei-ollama-lookup');
const LABEL = process.env.PROBE_LABEL || `${process.env.PROBE_MODEL || 'qwen3.5:4b'}`.replace(/[^a-z0-9.]+/gi, '_');
const REPS = Number(process.env.PROBE_REPS || 1);
const REP_START = Number(process.env.PROBE_REP_START || 1);
const ONLY = (process.env.PROBE_ONLY || '').split(',').filter(Boolean);
const CHARS = (process.env.PROBE_CHARS || '').split(',').filter(Boolean);

describe('sei#62 probe: Ollama typed-chat lookups', () => {
  it('runs the lookup conversations', async () => {
    await mkdir(OUT, { recursive: true });
    if (!CHARS.length) throw new Error('set PROBE_CHARS');
    const file = path.join(OUT, `${LABEL}.jsonl`);
    for (const charPath of CHARS) {
      const char = JSON.parse(readFileSync(charPath, 'utf8')) as { id: string; name: string };
      H.char = char;
      for (let rep = REP_START; rep < REP_START + REPS; rep++) {
        for (const conv of CONVERSATIONS.filter((c) => !ONLY.length || ONLY.includes(c.id))) {
          _setUserDataOverride(await mkdtemp(path.join(tmpdir(), 'sei-ollama-probe-')));
          await mkdir(paths.memoryDir(char.id), { recursive: true });
          for (const [ti, turn] of conv.turns.entries()) {
            H.calls.length = 0;
            H.web.length = 0;
            const pushed: string[] = [];
            const t0 = Date.now();
            let error: string | null = null;
            let replies: string[] = [];
            try {
              if (DUMP) H.dump = path.join(DUMP, `${char.name}-${conv.id}-${turn.scenario}-${rep}-t${ti}`);
              const res = await sendChatMessage(
                { characterId: char.id, text: turn.text, ...(conv.voice ? { voiceCall: true } : {}) },
                {
                  getLanState: () => ({ kind: 'closed' }),
                  summon: async () => undefined,
                  leaveGame: () => {},
                  emitReply: (_id, m) => {
                    pushed.push(m.text);
                  },
                },
              );
              replies = res.replies.map((r) => r.text);
            } catch (err) {
              error = (err as Error).message;
            }
            const rows = await chatStoreRead(char.id);
            const rec = {
              label: LABEL,
              model: process.env.PROBE_MODEL,
              char: char.name,
              conv: conv.id,
              scenario: turn.scenario,
              rep,
              turn: ti,
              text: turn.text,
              ms: Date.now() - t0,
              error,
              pushed,
              replies,
              rows: rows.filter((r) => r.role === 'companion').map((r) => ({ text: r.text, lookup: (r as { lookup?: unknown }).lookup ?? null })),
              calls: structuredClone(H.calls),
              web: structuredClone(H.web),
            };
            await appendFile(file, JSON.stringify(rec) + '\n');
            process.stdout.write(
              `[${LABEL} ${char.name} ${turn.scenario}#${rep}] ${Math.round(rec.ms / 1000)}s calls=${H.calls.length} web=${H.web.map((w) => `${w.name}${w.is_error || w.threw ? '!' : ''}`).join('+') || '-'}` +
                ` ${error ? `ERROR ${error.slice(0, 120)}` : ''}\n  pushed=${JSON.stringify(pushed)}\n  replies=${JSON.stringify(replies)}\n`,
            );
          }
        }
      }
    }
  });
});
