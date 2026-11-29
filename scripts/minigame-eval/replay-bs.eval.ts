/**
 * Fleet Battle transcript replay probe (T577). Replays a recorded teaching
 * game (teach/games.jsonl + the MG_DUMP_PROMPTS dump of the same run)
 * through the REAL service with a scripted provider: every companion call
 * gets the response it got in the recorded game, so the game, the chat
 * transcript and the move log come out the same. At each target turn
 * (chat replies, and optionally move turns) the request the service built
 * with THIS worktree's code is also sent to the real model MG_REPLAY_K
 * times; those samples are recorded with the ground truth of the moment
 * (both fleets, every shot). The recorded response is then returned, so
 * the game goes on as recorded.
 *
 * Same prefix, same targets, different product code = a paired comparison
 * of the wording a turn is given, at a fraction of a full judged game.
 * Grade the samples with replay-bs-judge.eval.ts.
 *
 * Env: MG_REPLAY_SRC (a teach run's per-character dir), MG_REPLAY_GAMES
 * ("1,2"), MG_REPLAY_K (2), MG_REPLAY_TAG (label), MG_REPLAY_KINDS
 * ("chat-reply" or "chat-reply,move"), MG_EVAL_OUT.
 */
import { describe, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { ChatMessage } from '../../src/shared/ipc';
import type { LlmCallParams, LlmProvider, LlmResult } from '../../src/main/llm/types';
import {
  initBATTLESHIPService,
  startBATTLESHIP,
  placeFleet,
  playerMove,
  retryAiTurn,
  getBATTLESHIPState,
  endBATTLESHIP,
  handlePlayerChat,
  __setBattleshipTestHooks,
} from '../../src/main/battleship/battleshipService';
import { createAnthropicProvider } from '../../src/main/llm/anthropic';
import type { BATTLESHIPPlacement, BATTLESHIPShotRecord } from '../../src/shared/battleshipIpc';
import { placementCells, battleshipCellName } from '../../src/shared/battleshipIpc';
import { appendJsonl, characterRow, costOf, installGlobals, registerGameCharacter, rng, sleep, waitUntil, type Usage } from './lib/env';
import { seededFleet } from './lib/battleship';

const SRC = process.env.MG_REPLAY_SRC || '';
const GAMES = (process.env.MG_REPLAY_GAMES || '1').split(',').map(Number);
const K = Number(process.env.MG_REPLAY_K || 2);
const TAG = process.env.MG_REPLAY_TAG || 'replay';
const KINDS = new Set((process.env.MG_REPLAY_KINDS || 'chat-reply').split(','));
const PLAYER = 'Ren';

type Rec = { kind: string; stop: string | null; text: string; tools: Array<{ name: string; input: unknown }>; error?: string };
type Ev = { ts: number; who: string; text: string };

function lastUserText(p: { messages: Array<{ content: unknown }> }): string {
  const m = p.messages[p.messages.length - 1];
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  return (m.content as Array<{ type: string; text?: string; content?: unknown }>)
    .map((b) => (b.type === 'text' ? b.text ?? '' : b.type === 'tool_result' ? String(b.content ?? '') : ''))
    .join('\n');
}
function rawKind(p: { messages: Array<{ content: unknown }> }): string {
  const t = lastUserText(p);
  if (/The game is over\./.test(t)) return 'game-over';
  if (/They just said/.test(t)) return 'chat-reply';
  if (/Place your fleet now|place_fleet\(\) with all five/.test(t)) return 'place';
  if (/It is YOUR (shot|move)/.test(t)) return 'move';
  return 'hop';
}

/** Ground truth in names, for the grader. */
function truthText(me: string, aiFleet: BATTLESHIPPlacement[], playerFleet: BATTLESHIPPlacement[], hist: ReadonlyArray<BATTLESHIPShotRecord>): string {
  const fleetLines = (owner: string, fleet: BATTLESHIPPlacement[], shooter: 'player' | 'ai'): string[] =>
    fleet.map((p) => {
      const cells = placementCells(p).map(({ row: r, col: c }) => battleshipCellName(r, c));
      const hits = hist.filter((h) => h.by === shooter && h.hit && cells.includes(battleshipCellName(h.row, h.col))).map((h) => battleshipCellName(h.row, h.col));
      const sunk = hits.length === cells.length;
      return `  ${owner}'s ${p.name}: ${cells.join(' ')}; hit at ${hits.join(' ') || 'nothing yet'}; ${sunk ? 'SUNK' : 'afloat'}`;
    });
  const shipOf = (fleet: BATTLESHIPPlacement[], r: number, c: number): string =>
    fleet.find((p) => placementCells(p).some(({ row: pr, col: pc }) => pr === r && pc === c))?.name ?? '';
  const shots = (by: 'player' | 'ai'): string =>
    hist
      .filter((h) => h.by === by)
      .map((h) => `${battleshipCellName(h.row, h.col)} ${h.sunkShip ? `hit+sank ${h.sunkShip}` : h.hit ? `hit (${shipOf(by === 'player' ? aiFleet : playerFleet, h.row, h.col)})` : 'miss'}`)
      .join(', ') || 'none';
  const last = hist[hist.length - 1];
  return [
    `${me}'s fleet (on ${me}'s board; ${PLAYER} fires at it):`,
    ...fleetLines(me, aiFleet, 'player'),
    `${PLAYER}'s fleet (on ${PLAYER}'s board; ${me} fires at it):`,
    ...fleetLines(PLAYER, playerFleet, 'ai'),
    `${PLAYER}'s shots at ${me}'s board, in order: ${shots('player')}`,
    `${me}'s shots at ${PLAYER}'s board, in order: ${shots('ai')}`,
    `Shot counts: ${PLAYER} ${hist.filter((h) => h.by === 'player').length}, ${me} ${hist.filter((h) => h.by === 'ai').length}. Last shot overall: ${last ? `${last.by === 'player' ? PLAYER : me} at ${battleshipCellName(last.row, last.col)}` : 'none'}.`,
  ].join('\n');
}

describe(`replay-bs: ${TAG}`, () => {
  it('replays', async () => {
    const games = readFileSync(path.join(SRC, 'teach', 'games.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((g) => g.game === 'bs');
    const dumps = readFileSync(path.join(SRC, 'prompts.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { messages: Array<{ content: unknown }> });
    const gl = installGlobals(PLAYER);
    const real = await createAnthropicProvider('local' as never);
    let spent = 0;
    // Dumps run in game order; game i owns as many dump lines as it has recorded calls.
    let dumpAt = 0;
    const gameDumps: Record<number, string[]> = {};
    const allBs = readFileSync(path.join(SRC, 'teach', 'games.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    for (const g of allBs) {
      const n = g.companionCalls.length;
      gameDumps[g.k + (g.game === 'bs' ? 0 : 1000)] = dumps.slice(dumpAt, dumpAt + n).map(rawKind);
      dumpAt += n;
    }

    for (const g of games.filter((x) => GAMES.includes(x.k))) {
      const row = await characterRow(g.character);
      const me = String(row.name);
      const id = registerGameCharacter(gl, row);
      const kinds = gameDumps[g.k];
      // Group the recorded calls into turns: a turn is a non-hop call plus the hops after it.
      const queues: Record<string, Rec[][]> = {};
      let open: Rec[] | null = null;
      g.companionCalls.forEach((c: Rec, i: number) => {
        if (kinds[i] !== 'hop' || !open) {
          open = [c];
          (queues[kinds[i] === 'hop' ? c.kind : kinds[i]] ??= []).push(open);
        } else open.push(c);
      });
      let cur: Rec[] = [];
      let hop = 0;
      let divergence = '';
      const events: Ev[] = [];
      let targets = 0;
      const scripted: LlmProvider = {
        ...real,
        call: async (params: LlmCallParams): Promise<LlmResult> => {
          const k = rawKind(params);
          if (k === 'hop') {
            hop++;
          } else {
            cur = queues[k]?.shift() ?? [];
            hop = 0;
            if (!cur.length) divergence ||= `no recorded ${k} turn left`;
            if (KINDS.has(k) && cur.length && !divergence) {
              targets++;
              const st = getBATTLESHIPState(id)!;
              const recent = events.filter((e) => e.who !== 'note').slice(-8).map((e) => `${e.who === 'player' ? PLAYER : e.who === 'companion' ? me : '[screen]'}: ${e.text}`);
              const samples = await Promise.all(
                Array.from({ length: K }, async () => {
                  try {
                    const r = await real.call({ ...params, signal: undefined });
                    spent += costOf(real.model ?? 'claude-haiku-5-5', r.usage as Usage);
                    const fire = r.toolUses.find((t) => t.name === 'fire');
                    return { text: r.text, say: fire ? (fire.input as { say?: string }).say ?? '' : null, cell: fire ? (fire.input as { cell?: string }).cell ?? '' : null };
                  } catch (err) {
                    return { error: String((err as Error).message).slice(0, 200) };
                  }
                }),
              );
              const recorded = cur[0];
              appendJsonl(`replay/${TAG}.jsonl`, {
                tag: TAG,
                character: g.character,
                k: g.k,
                target: targets,
                kind: k,
                shot: st.history.length,
                recent,
                recorded: { text: recorded.text, say: (recorded.tools.find((t) => t.name === 'fire')?.input as { say?: string } | undefined)?.say ?? null },
                samples,
                truth: truthText(me, g.aiFleet, g.playerFleet, st.history),
                turnBlock: lastUserText(params).slice(-6000),
              });
            }
          }
          const rec = cur[hop];
          if (!rec) {
            divergence ||= `turn ${k} ran past its recorded hops`;
            return { content: [{ type: 'text', text: '...' } as never], toolUses: [], text: '...', usage: {}, stopReason: 'end_turn' };
          }
          if (rec.error) throw new Error(rec.error);
          const content: unknown[] = [];
          if (rec.text) content.push({ type: 'text', text: rec.text, citations: null });
          const toolUses = rec.tools.map((t, i) => ({ id: `toolu_replay_${Date.now()}_${hop}_${i}`, name: t.name, input: t.input as Record<string, unknown> }));
          for (const t of toolUses) content.push({ type: 'tool_use', ...t });
          return { content: content as never, toolUses, text: rec.text, usage: {}, stopReason: rec.stop ?? (toolUses.length ? 'tool_use' : 'end_turn') };
        },
      };
      initBATTLESHIPService({
        pushState: () => {},
        pushChatMessage: (cid: string, msg: ChatMessage) => {
          if (cid === id && msg.role === 'companion') events.push({ ts: Date.now(), who: 'companion', text: msg.text });
        },
        isSummoned: () => false,
      });
      let seed = rng(77 + g.k);
      __setBattleshipTestHooks({ provider: scripted, random: () => seed() });
      const quiet = async (): Promise<void> => {
        await waitUntil(() => {
          const s = getBATTLESHIPState(id);
          return !s || s.status === 'ended' || s.aiTurnFailed || (s.status === 'active' && s.turn === 'player' && !s.aiThinking) || (s.status === 'preparing' && s.aiFleet !== 'placing');
        }, 120_000);
        await sleep(150);
      };
      await startBATTLESHIP(id, { playerStarts: true });
      for (const e of g.events as Ev[]) {
        if (divergence) break;
        if (getBATTLESHIPState(id)?.status === 'ended') break;
        if (e.who === 'player') {
          events.push(e);
          await handlePlayerChat({ characterId: id, text: e.text });
          await quiet();
        } else if (e.who === 'game' && e.text.startsWith('Place your ships')) {
          await placeFleet(id, seededFleet(1000 + g.k));
          await waitUntil(() => getBATTLESHIPState(id)?.status === 'active' || getBATTLESHIPState(id)?.aiTurnFailed, 120_000);
          await quiet();
        } else if (e.who === 'game' && e.text === 'Try again') {
          await retryAiTurn(id);
          await quiet();
        } else if (e.who === 'game') {
          events.push(e);
          const m = /^You fired at ([A-J])(10|[1-9]):/.exec(e.text);
          if (m) {
            await quiet();
            const res = await playerMove(id, m[1].charCodeAt(0) - 65, Number(m[2]) - 1);
            if (!res.ok) { divergence = `player shot ${m[1]}${m[2]} refused`; break; }
            await quiet();
          }
        }
      }
      seed = rng(1);
      const st = getBATTLESHIPState(id);
      console.log(`[replay] ${g.character} k=${g.k} targets=${targets} shots=${st?.history.length}/${g.history.length} divergence=${divergence || 'none'} spent=$${spent.toFixed(4)}`);
      appendJsonl(`replay/${TAG}.meta.jsonl`, { character: g.character, k: g.k, targets, shots: st?.history.length, recordedShots: g.history.length, divergence, spent });
      if (st && st.status !== 'ended') await endBATTLESHIP(id);
    }
    appendJsonl('spend.jsonl', { test: `replay-${TAG}`, companion: spent, learner: 0 });
  });
});
