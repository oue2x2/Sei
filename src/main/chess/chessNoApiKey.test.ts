/**
 * Chess with no API key (261203): own-key mode with no saved key used to
 * re-run the doomed LLM call on every AI move and send one surface_error per
 * move (51 in one 0.7.1 game) while the companion just played in silence. Now
 * the first LOCAL_NO_API_KEY latches quiet: the engine plays on, no further
 * LLM turn runs, the state carries aiSetup:'no_api_key' (the panel's one-line
 * notice with the Add key action), the error is reported once per game, and
 * adding a key brings the character back.
 *
 * Same harness as chessCreditWall.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Chess } from 'chess.js';
import { _setUserDataOverride } from '../paths';
import { drainScopedWrites } from '../profile/scopeBarrier';
import type { ChatMessage } from '../../shared/ipc';
import type { ChessGameState } from '../../shared/chessIpc';

const { createSpy, getCharacterSpy, patchCharacterSpy, popupSpy, captureSpy, surfaceErrSpy, keyState } = vi.hoisted(() => ({
  surfaceErrSpy: vi.fn(),
  keyState: { missing: true },
  createSpy: vi.fn(),
  getCharacterSpy: vi.fn(),
  patchCharacterSpy: vi.fn(),
  popupSpy: vi.fn(),
  captureSpy: vi.fn(),
}));
vi.mock('../chat/sdk', () => ({
  CHAT_TIMEOUT_MS: 30_000,
  buildChatSdk: vi.fn(async () => {
    if (keyState.missing) {
      throw new Error('LOCAL_NO_API_KEY: Local mode is on but no API key is saved.');
    }
    return { client: { messages: { create: createSpy } }, model: 'test-model' };
  }),
}));
vi.mock('../characterStore', () => ({
  getCharacter: getCharacterSpy,
  patchCharacter: patchCharacterSpy,
}));
vi.mock('../configStore', () => ({
  loadConfig: vi.fn(async () => ({ preferred_name: 'Player' })),
}));
vi.mock('./modelStore', () => ({
  ensureModel: vi.fn(async () => '/fake/model.onnx'),
  modelReady: vi.fn(async () => true),
}));
vi.mock('./chessProfile', () => ({
  getOrCreateChessProfile: vi.fn(async () => ({ elo: 900, styleNote: 'testy', source: 'auto' })),
}));
vi.mock('../chat/usageLimit', () => ({
  raiseUsageLimitPopup: popupSpy,
  classifyUsageLimit: (err: { status?: number }) =>
    err?.status === 402 ? 'depleted' : err?.status === 429 ? 'rate_limited' : null,
}));
vi.mock('../analytics', () => ({
  capture: captureSpy,
  captureSurfaceError: surfaceErrSpy,
  surfaceErrorClass: (err: Error) => (/LOCAL_NO_API_KEY/.test(err?.message ?? '') ? 'no_api_key' : 'unknown'),
}));
vi.mock('cce-1', () => ({
  CharacterChessEngine: {
    create: vi.fn(async () => ({
      candidateSet: vi.fn(async (fen: string) => {
        const chess = new Chess(fen);
        const legal = chess.moves({ verbose: true }).slice(0, 4);
        return {
          macro: { text: 'Material is even.' },
          candidates: legal.map((m) => ({
            uci: m.from + m.to + (m.promotion ?? ''),
            san: m.san,
            sentence: `You move ${m.san}.`,
            tags: [],
            line: null,
          })),
        };
      }),
      dispose: vi.fn(),
    })),
  },
}));

import {
  initChessService,
  startChess,
  playerMove,
  ackReveal,
  handlePlayerChat,
  endChess,
  resign,
  rematch,
  shutdownChess,
  CHESS_TIMING,
  type ChessCreditsSnapshot,
} from './chessService';

const CHAR = '77777777-7777-4777-8777-777777777777';
let dir: string;
let pushed: ChessGameState[];
let chatPushed: ChatMessage[];
let snapshot: ChessCreditsSnapshot | null;
/** > 0 makes the credits read hang that long (the hung-network case). */
let snapshotDelayMs = 0;

async function waitFor<T>(fn: () => T | undefined, ms = 4000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() - t0 > ms) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Wait for the AI's pending move after `after` pushes, then ack it. */
async function ackNextAiMove(after: number): Promise<ChessGameState> {
  const pending = await waitFor(() => pushed.slice(after).find((s) => s.pendingAiMove !== null));
  return ackReveal(CHAR, pending.pendingAiMove!.uci);
}

async function rmTemp(target: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await rm(target, { recursive: true, force: true });
      return;
    } catch (err) {
      if (i >= 20) throw err;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

const noKeyErrors = (): unknown[][] => surfaceErrSpy.mock.calls.filter((c) => /no_api_key/.test(String(c[1])));
/** Let the fire-and-forget analytics imports settle. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 50));

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sei-chess-wall-'));
  _setUserDataOverride(dir);
  pushed = [];
  chatPushed = [];
  // An own-key user: never on the credit wall.
  snapshot = {
    plan: 'free',
    over_limit: false,
    usage_pct: 0,
    extra_credits_total: 0,
    resets_at: '',
    ai_backend_kind: 'local',
  };
  snapshotDelayMs = 0;
  initChessService({
    pushState: (s) => pushed.push(s),
    pushDownload: () => {},
    pushChatMessage: (_id, msg) => chatPushed.push(msg),
    isSummoned: () => false,
    creditsSnapshot: async () => {
      if (snapshotDelayMs > 0) await new Promise((r) => setTimeout(r, snapshotDelayMs));
      return snapshot;
    },
  });
  getCharacterSpy.mockImplementation(async () => ({
    id: CHAR,
    name: 'Marv',
    persona: { source: 'grumpy robot', expanded: 'PERSONA' },
    metadata: {},
  }));
  patchCharacterSpy.mockImplementation(async () => ({}));
  createSpy.mockReset();
  popupSpy.mockReset();
  captureSpy.mockReset();
  surfaceErrSpy.mockReset();
  keyState.missing = true;
  createSpy.mockResolvedValue({ content: [{ type: 'text', text: 'hm' }], usage: {} });
  popupSpy.mockImplementation(async () => null);
  CHESS_TIMING.idleMinMs = 120_000;
  CHESS_TIMING.idleMaxMs = 120_000;
  CHESS_TIMING.capMs = 45_000;
  CHESS_TIMING.capReplyCycles = 4;
  CHESS_TIMING.creditProbeMs = 60_000;
  CHESS_TIMING.creditReadTimeoutMs = 4_000;
});

afterEach(async () => {
  await endChess(CHAR);
  await shutdownChess();
  // A finished LLM call records its tokens in the profile's usage ledger
  // (usage/llmUsageLedger.ts) a moment later, fire-and-forget. Let those
  // tracked writes land before the profile dir goes (under CI load they raced
  // the rm: ENOTEMPTY, or wrote after the override was cleared).
  await drainScopedWrites();
  _setUserDataOverride(null);
  await rmTemp(dir);
});

describe('chess with no API key', () => {
  it('plays engine moves with no LLM retry per move, flags aiSetup, and reports once', async () => {
    await startChess(CHAR, { playerColor: 'w' });

    // Move 1: the turn fails on the missing key, the engine plays instead.
    await playerMove(CHAR, 'e2e4');
    let state = await ackNextAiMove(0);
    expect(state.status).toBe('active');
    expect(state.history).toHaveLength(2);
    expect(state.aiSetup).toBe('no_api_key');

    // Moves 2 to 4, a chat line and an idle-ish wait: no further turn reaches
    // the LLM layer and nothing else is reported.
    for (const uci of ['d2d4', 'g1f3', 'b1c3']) {
      const mark = pushed.length;
      await playerMove(CHAR, uci);
      state = await ackNextAiMove(mark);
    }
    expect(state.status).toBe('active');
    expect(state.history).toHaveLength(8);
    expect(state.aiSetup).toBe('no_api_key');
    const res = await handlePlayerChat({ characterId: CHAR, text: 'you there?' });
    expect(res?.replies ?? []).toEqual([]);
    await settle();

    expect(noKeyErrors()).toHaveLength(1);
    expect(noKeyErrors()[0]).toEqual(['chess', 'move_turn_no_api_key', CHAR]);
    expect(createSpy).not.toHaveBeenCalled();
    // No usage-limit popup for a setup problem.
    expect(popupSpy).not.toHaveBeenCalled();
  });

  it('adding a key brings the character back and clears aiSetup', async () => {
    await startChess(CHAR, { playerColor: 'w' });
    await playerMove(CHAR, 'e2e4');
    await ackNextAiMove(0);

    keyState.missing = false;
    createSpy.mockImplementation(async (params: { tools?: { name: string }[] }) => {
      if (params.tools?.some((t) => t.name === 'play')) {
        return {
          content: [
            { type: 'text', text: 'there we go' },
            { type: 'tool_use', id: 'tu1', name: 'play', input: { move: 'h6' } },
          ],
          usage: {},
        };
      }
      return { content: [{ type: 'text', text: 'gg' }], usage: {} };
    });
    const mark = pushed.length;
    await playerMove(CHAR, 'd2d4');
    const pending = await waitFor(() => pushed.slice(mark).find((s) => s.pendingAiMove !== null));
    expect(pending.pendingAiMove!.san).toBe('h6');
    expect(pending.aiSetup).toBeNull();
    expect(createSpy).toHaveBeenCalled();
  });

  it('a rematch reports the missing key once more (once per game)', async () => {
    await startChess(CHAR, { playerColor: 'w' });
    await playerMove(CHAR, 'e2e4');
    await ackNextAiMove(0);
    await settle();
    expect(noKeyErrors()).toHaveLength(1);

    await resign(CHAR);
    await rematch(CHAR);
    // Rematch flips colors: the AI is White and moves first.
    const first = await waitFor(() => pushed.find((s) => s.playerColor === 'b' && s.pendingAiMove !== null));
    await ackReveal(CHAR, first.pendingAiMove!.uci);
    await settle();
    expect(noKeyErrors()).toHaveLength(2);
  });
});
