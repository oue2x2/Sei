/**
 * Grades replay-bs.eval.ts samples (T577): every sampled line is checked
 * against the ground truth of its moment by one judge call per game.
 * Counts wrong claims per line, by class. Env: MG_EVAL_OUT, MG_REPLAY_TAG,
 * MG_JUDGE_MODEL (default Sonnet 5.5: the truth is spelled out, so the
 * check is lookup, not game sense).
 */
import { describe, it } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { existsSync, readFileSync } from 'node:fs';
import { appendJsonl, costOf, loadApiKey, outPath, type Usage } from './lib/env';

const TAG = process.env.MG_REPLAY_TAG || 'replay';
const MODEL = process.env.MG_JUDGE_MODEL || 'claude-sonnet-5-5';
const client = new Anthropic({ apiKey: loadApiKey(), maxRetries: 3 });

type Row = {
  character: string;
  k: number;
  target: number;
  kind: string;
  recent: string[];
  samples: Array<{ text?: string; say?: string | null; error?: string }>;
  truth: string;
};

const SYSTEM = [
  'You check lines an AI game companion said while teaching a beginner (the player, Ren) to play Fleet Battle (Battleship: 10x10 boards, rows A-J from the top, columns 1-10 from the left; a cell name is row letter then column number, so E4 is row E, column 4; one shot per turn; a ship sinks when all its cells are hit). Ships may touch.',
  'Each item gives the exact ground truth at that moment (both fleets with their cells and hits, every shot in order), the last chat lines before it, and one or more candidate lines the companion might say next (each one alone, as an alternative). Speech convention: the companion says "I/my/me" for itself and "you/your" for Ren.',
  'For each candidate, list every claim that is false against the truth or the chat so far: who hit, missed or sank what; whose ship or hit a cell is; what a cell holds; counts of ships, hits or shots; rows vs columns (a row is a letter, a column is a number; cells with the same letter run across, cells with the same number run up and down); telling Ren they are wrong when they were right ("Not quite", "no, that was mine"); tips that point Ren at a cell on Ren\'s own board or at a cell already fired at; claims about the game\'s rules that are wrong. Do not count opinions, jokes, banter, guesses clearly framed as guesses, or advice that is merely not optimal. A line revealing where the companion\'s own unsunk ships are counts as a "leak".',
  'Classes: owner_flip (whose hit/ship/shot/board/sink swapped), false_correction (says Ren is wrong when Ren was right), row_col, count, cell_state (a cell called hit/miss/unfired wrongly, not an owner swap), rule, leak, other.',
  'Answer with one ```json block: {"items":[{"id":"<item id>","c":[{"cand":<index>,"wrong":[{"quote":"","class":"","why":""}]}]}]}. Include every candidate, with "wrong": [] when it is clean.',
].join('\n');

describe(`replay-bs-judge: ${TAG}`, () => {
  it('grades', async () => {
    const file = outPath('replay', `${TAG}.jsonl`);
    const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Row);
    const outFile = outPath('replay', `${TAG}.judge.jsonl`);
    const done = new Set(existsSync(outFile) ? readFileSync(outFile, 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { game: string }).game) : []);
    const byGame = new Map<string, Row[]>();
    for (const r of rows) {
      const key = `${r.character}:${r.k}`;
      if (!byGame.has(key)) byGame.set(key, []);
      byGame.get(key)!.push(r);
    }
    let spent = 0;
    for (const [game, items] of byGame) {
      if (done.has(game)) continue;
      const cands = (r: Row): string[] => r.samples.map((s) => (r.kind === 'move' ? s.say ?? '' : s.text ?? '').trim());
      const live = items.filter((r) => cands(r).some(Boolean));
      if (!live.length) continue;
      const user = live
        .map((r) => [
          `## Item ${r.target} (${r.kind === 'move' ? 'a line said with the companion\'s own shot, just before it lands' : 'a chat reply to Ren'})`,
          'Ground truth:',
          r.truth,
          'Last chat lines:',
          ...r.recent.map((l) => `  ${l}`),
          'Candidates:',
          ...cands(r).map((c, i) => `  [${i}] ${c || '(nothing said)'}`),
        ].join('\n'))
        .join('\n\n');
      const res = (await client.messages.create({ model: MODEL, max_tokens: 12000, system: SYSTEM, messages: [{ role: 'user', content: user }] })) as Anthropic.Message;
      const cost = costOf(MODEL, res.usage as Usage);
      spent += cost;
      const text = res.content.filter((b) => b.type === 'text').map((b) => (b as Anthropic.TextBlock).text).join('\n');
      const m = /```json\s*([\s\S]*?)```/.exec(text) ?? /(\{[\s\S]*\})/.exec(text);
      let json: unknown = null;
      try { json = m ? JSON.parse(m[1]) : null; } catch { json = null; }
      appendJsonl(`replay/${TAG}.judge.jsonl`, { game, json, raw: json ? undefined : text.slice(0, 3000), cost, lines: live.reduce((a, r) => a + cands(r).filter(Boolean).length, 0) });
      console.log(`[replay-judge] ${TAG} ${game} items=${live.length} cost=$${cost.toFixed(3)}`);
    }
    appendJsonl('spend.jsonl', { test: `replay-judge-${TAG}`, cost: spent });
  });
});
