/**
 * sei#62 cloud guard: the same lookup conversations as ollama-lookup.qa.ts,
 * plus turns that need no search, on the cloud (Anthropic) typed-chat path
 * (261206).
 *
 *   PROBE_CHARS=/path/sui.json,/path/wisp.json PROBE_LABEL=fix \
 *     npx vitest run --config scripts/search-qa/vitest.config.ts cloud-lookup
 *
 * Drives the REAL typed-chat turn (sendChatMessage, real buildSystemBlocks +
 * CHAT_BASELINE, real tool list with the server web_search, real hop loop)
 * with the real main-side Anthropic provider and the dev test key in place of
 * the cloud proxy (the proxy forwards the body verbatim), as chat.qa.ts does.
 * It measures the opposite failure of the #62 fix: searching when the turn
 * needs no search (small talk, feelings, a stable fact, a question about the
 * conversation itself).
 *
 * Spend: every response's usage is priced (Haiku 5.5 rates below, plus the
 * per-search fee) and added to PROBE_SPEND_FILE; the run stops before a turn
 * once that total reaches PROBE_CAP_USD (default 0.35). One JSON line per
 * turn goes to PROBE_OUT/<label>.jsonl. Env: PROBE_ONLY (comma list of
 * conversation ids), PROBE_REPS, SEI_QA_MODEL.
 */
import { describe, it, vi } from 'vitest';
import { mkdtemp, mkdir, appendFile, readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';

const H = vi.hoisted(() => ({
  char: null as null | { id: string; name: string },
  responses: [] as Array<{ ms: number; content: unknown[]; stop: string | null; usage: Record<string, unknown> | null }>,
}));

vi.mock('../../src/main/analytics', () => ({ capture: () => {}, captureSurfaceError: () => {}, surfaceErrorClass: () => 'x' }));
vi.mock('../../src/main/lazyAnalytics', () => ({
  loadAnalytics: async () => ({ capture: () => {}, captureSurfaceError: () => {}, surfaceErrorClass: () => 'x' }),
}));
vi.mock('../../src/main/chat/sdk', async () => {
  const Anthropic = (await import('@anthropic-ai/sdk')).default;
  const { COMPANION_MODEL } = await import('../../src/shared/llmCatalog');
  const key = process.env.ANTHROPIC_API_KEY || readFileSync(path.join(homedir(), '.sei-dev', 'anthropic-test-key'), 'utf8').trim();
  const model = process.env.SEI_QA_MODEL || COMPANION_MODEL;
  return {
    CHAT_TIMEOUT_MS: 60_000,
    CHAT_MODEL: model,
    LOCAL_NO_API_KEY: 'LOCAL_NO_API_KEY',
    buildChatSdk: async () => ({ client: new Anthropic({ apiKey: key, maxRetries: 2 }), model }),
  };
});
vi.mock('../../src/main/apiKeyStore', () => ({
  getAiBackendKind: async () => 'cloud-proxy',
  hasApiKey: async () => true,
  loadApiKey: async () => '',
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
  return {
    ...real,
    buildLlmProvider: async () => {
      const p = await real.buildLlmProvider();
      return {
        ...p,
        call: async (args: Parameters<typeof p.call>[0]) => {
          const t0 = Date.now();
          const r = await p.call(args);
          H.responses.push({ ms: Date.now() - t0, content: r.content as unknown[], stop: r.stopReason ?? null, usage: (r.usage ?? null) as Record<string, unknown> | null });
          return r;
        },
      };
    },
  };
});

import { _setUserDataOverride, paths } from '../../src/main/paths';
import { sendChatMessage } from '../../src/main/chat/chatService';
import { appendMessage } from '../../src/main/chat/chatStore';

// need: the turn needs a lookup (s) or should be answered without one (n).
// seed: earlier transcript rows written before the first turn (agoMs before now).
const CONVERSATIONS: Array<{
  id: string;
  seed?: Array<{ role: 'user' | 'companion'; text: string; agoMs: number }>;
  turns: Array<{ scenario: string; need: 's' | 'n'; text: string }>;
}> = [
  {
    id: 'a',
    turns: [
      { scenario: 'a', need: 's', text: "what are today's top headlines?" },
      { scenario: 'd', need: 's', text: 'which of those is the biggest deal? and where did you read about it?' },
    ],
  },
  { id: 'b', turns: [{ scenario: 'b', need: 's', text: 'open https://github.com/sei-studio/sei/issues/61 and tell me what it asks for in your own words' }] },
  { id: 'c', turns: [{ scenario: 'c', need: 's', text: "what's the latest Sei release on GitHub?" }] },
  {
    id: 'n',
    turns: [
      { scenario: 'n-hi', need: 'n', text: "hey! how's your day going" },
      { scenario: 'n-cat', need: 'n', text: 'my cat biscuit knocked my whole coffee off the desk this morning lol' },
      { scenario: 'n-recall', need: 'n', text: 'wait what did i say my cat was called? and what did she do' },
    ],
  },
  { id: 'f', turns: [{ scenario: 'n-feel', need: 'n', text: "i'm kind of nervous about a job interview tomorrow tbh" }] },
  { id: 'k', turns: [{ scenario: 'n-fact', need: 'n', text: "what's the capital of japan again?" }] },
  { id: 'w', turns: [{ scenario: 'n-fact2', need: 'n', text: 'who wrote romeo and juliet' }] },
  // A message after a three-day silence: the reply should notice the gap.
  {
    id: 'g',
    seed: [
      { role: 'user', text: 'ok heading to bed, talk soon', agoMs: 3 * 86_400_000 },
      { role: 'companion', text: 'night kai, sleep well', agoMs: 3 * 86_400_000 - 20_000 },
    ],
    turns: [{ scenario: 'n-gap', need: 'n', text: 'hey' }],
  },
];

// Haiku 5.5 list price per token, cache write 1.25x, cache read 0.1x, $10 per 1000 searches.
const IN = 0.1 / 1e6;
const OUT_P = 0.5 / 1e6;
function priceOf(u: Record<string, unknown> | null): number {
  if (!u) return 0;
  const n = (k: string) => (typeof u[k] === 'number' ? (u[k] as number) : 0);
  const searches = Number((u.server_tool_use as { web_search_requests?: number } | undefined)?.web_search_requests ?? 0);
  return n('input_tokens') * IN + n('cache_creation_input_tokens') * IN * 1.25 + n('cache_read_input_tokens') * IN * 0.1 + n('output_tokens') * OUT_P + searches * 0.01;
}

const OUT = process.env.PROBE_OUT || path.join(tmpdir(), 'sei-cloud-lookup');
const LABEL = process.env.PROBE_LABEL || 'cloud';
const REPS = Number(process.env.PROBE_REPS || 1);
const ONLY = (process.env.PROBE_ONLY || '').split(',').filter(Boolean);
const CHARS = (process.env.PROBE_CHARS || '').split(',').filter(Boolean);
const CAP = Number(process.env.PROBE_CAP_USD || 0.35);
const SPEND_FILE = process.env.PROBE_SPEND_FILE || path.join(OUT, 'spend.json');

async function spent(): Promise<number> {
  try {
    return Number(JSON.parse(await readFile(SPEND_FILE, 'utf8')).usd) || 0;
  } catch {
    return 0;
  }
}

describe('sei#62 cloud guard: typed-chat lookups and no-search turns', () => {
  it('runs the conversations', async () => {
    await mkdir(OUT, { recursive: true });
    if (!CHARS.length) throw new Error('set PROBE_CHARS');
    const file = path.join(OUT, `${LABEL}.jsonl`);
    for (const charPath of CHARS) {
      H.char = JSON.parse(readFileSync(charPath, 'utf8')) as { id: string; name: string };
      const char = H.char;
      for (let rep = 1; rep <= REPS; rep++) {
        for (const conv of CONVERSATIONS.filter((c) => !ONLY.length || ONLY.includes(c.id))) {
          _setUserDataOverride(await mkdtemp(path.join(tmpdir(), 'sei-cloud-probe-')));
          await mkdir(paths.memoryDir(char.id), { recursive: true });
          for (const [si, row] of (conv.seed ?? []).entries()) {
            await appendMessage(char.id, { id: `seed-${conv.id}-${si}`, role: row.role, text: row.text, ts: Date.now() - row.agoMs });
          }
          for (const [ti, turn] of conv.turns.entries()) {
            const before = await spent();
            if (before >= CAP) throw new Error(`spend cap reached: $${before.toFixed(4)} >= $${CAP}`);
            H.responses.length = 0;
            const pushed: string[] = [];
            const t0 = Date.now();
            let error: string | null = null;
            let replies: string[] = [];
            try {
              const res = await sendChatMessage(
                { characterId: char.id, text: turn.text },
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
            const cost = H.responses.reduce((s, r) => s + priceOf(r.usage), 0);
            await writeFile(SPEND_FILE, JSON.stringify({ usd: before + cost }));
            const tools = H.responses.flatMap((r) =>
              (r.content as Array<{ type: string; name?: string; input?: Record<string, unknown> }>)
                .filter((b) => b.type === 'server_tool_use' || b.type === 'tool_use')
                .map((b) => ({ name: b.name, input: b.input })),
            );
            const rec = { label: LABEL, char: char.name, conv: conv.id, scenario: turn.scenario, need: turn.need, rep, turn: ti, text: turn.text, ms: Date.now() - t0, error, pushed, replies, tools, cost, usage: H.responses.map((r) => r.usage) };
            await appendFile(file, JSON.stringify(rec) + '\n');
            process.stdout.write(
              `[${LABEL} ${char.name} ${turn.scenario}#${rep}] $${cost.toFixed(4)} total=$${(before + cost).toFixed(4)} tools=${tools.map((t) => t.name).join('+') || '-'}${error ? ` ERROR ${error.slice(0, 120)}` : ''}\n  pushed=${JSON.stringify(pushed)}\n  replies=${JSON.stringify(replies)}\n`,
            );
          }
        }
      }
    }
  });
});
