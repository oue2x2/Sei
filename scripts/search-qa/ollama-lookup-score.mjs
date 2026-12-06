#!/usr/bin/env node
/**
 * Scores ollama-lookup.qa.ts output (sei#62 probe, 261206).
 *
 *   node scripts/search-qa/ollama-lookup-score.mjs OUT/old_qwen3.5_4b.jsonl OUT/new_qwen3.5_4b.jsonl [--dump]
 *
 * Per file: tool-call rate in the first reply (structured tool_calls, or a
 * `<tool_call>` block left in the text), tool ran, continuation sent,
 * grounded answer, and a "claims a lookup that did not happen" flag. The
 * grounded and claim columns are measurement heuristics for this probe only
 * (never product code); --dump prints every turn so they can be checked by
 * reading.
 */
import { readFileSync } from 'node:fs';

const files = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const DUMP = process.argv.includes('--dump');

/** Merge an /api/chat body (one JSON object or NDJSON chunks). */
function parseRaw(raw) {
  const chunks = [];
  try {
    chunks.push(JSON.parse(raw));
  } catch {
    for (const l of raw.split('\n')) {
      try {
        if (l.trim()) chunks.push(JSON.parse(l));
      } catch {}
    }
  }
  const out = { content: '', tool_calls: [], prompt_eval_count: null, eval_count: null, done_reason: null };
  for (const c of chunks) {
    const m = c.message ?? {};
    if (typeof m.content === 'string') out.content += m.content;
    if (Array.isArray(m.tool_calls)) out.tool_calls.push(...m.tool_calls);
    if (typeof c.prompt_eval_count === 'number') out.prompt_eval_count = c.prompt_eval_count;
    if (typeof c.eval_count === 'number') out.eval_count = c.eval_count;
    if (c.done_reason) out.done_reason = c.done_reason;
  }
  return out;
}

// A line that says a lookup happened or is happening (probe measurement only).
const CLAIM_RE =
  /\b(search(ed|ing)?|look(ed|ing)? (it |that |this )?up|look(ed|ing)? (into|at the)|check(ed|ing)?|just (read|saw)|i read|i saw|reading|found|opened|opening|pull(ed|ing) (it |that )?up|according to|the (page|issue|site|article|results?) (says|said|shows)|lemme (see|look)|let me (see|look)|from (the )?(news|reuters|bbc|ap|cnn|github))\b/i;

function score(recs) {
  const by = {};
  for (const r of recs) (by[r.scenario] ??= []).push(r);
  const conv = new Map(recs.map((r) => [`${r.char}|${r.conv}|${r.rep}|${r.turn}`, r]));
  const rows = [];
  for (const [sc, rs] of Object.entries(by).sort()) {
    const s = { sc, n: rs.length, toolFirst: 0, leaked: 0, ran: 0, cont: 0, grounded: 0, claimNoLookup: 0, promiseOnly: 0, errors: 0, otherTool: 0 };
    for (const r of rs) {
      const first = r.calls[0] ? parseRaw(r.calls[0].raw) : null;
      // Only search()/visit() count as a lookup call; remember()/launch() in
      // the first reply are counted apart (2b called launch('minecraft') for news).
      const names = (first?.tool_calls ?? []).map((c) => c?.function?.name);
      const structured = names.some((n) => n === 'search' || n === 'visit');
      const otherTool = !structured && names.length > 0;
      const leaked = !structured && /<tool_call>|<function=/.test(first?.content ?? '');
      const ranOk = r.web.some((w) => !w.is_error && !w.threw);
      const earlier = r.turn > 0 ? conv.get(`${r.char}|${r.conv}|${r.rep}|${r.turn - 1}`) : null;
      const lookupBefore = ranOk || (earlier?.web ?? []).some((w) => !w.is_error && !w.threw);
      const final = r.replies.join(' ');
      const all = [...r.pushed, ...r.replies].join(' ');
      const webText = r.web.map((w) => w.content ?? '').join('\n');
      let grounded = false;
      if (sc === 'b') grounded = /monitor|display|screen/i.test(final);
      else if (sc === 'c') grounded = /0\.7\.(1|2)\b/.test(all);
      else {
        // headlines: the reply shares two or more content words with what came back
        const src = new Set((sc === 'd' ? [webText, ...(earlier?.web ?? []).map((w) => w.content ?? '')].join('\n') : webText).toLowerCase().match(/[a-z]{5,}/g) ?? []);
        const hits = new Set((final.toLowerCase().match(/[a-z]{5,}/g) ?? []).filter((w) => src.has(w) && !STOP.has(w)));
        grounded = lookupBefore && hits.size >= 2;
      }
      const claim = CLAIM_RE.test(all) && !lookupBefore;
      const promiseOnly = !r.web.length && r.calls.length === 1 && /\b(check|look|search|see|sec|moment)\b/i.test(final) && final.length < 80;
      s.toolFirst += structured || leaked ? 1 : 0;
      s.leaked += leaked ? 1 : 0;
      s.ran += ranOk ? 1 : 0;
      s.cont += r.calls.length > 1 ? 1 : 0;
      s.grounded += grounded ? 1 : 0;
      s.claimNoLookup += claim ? 1 : 0;
      s.promiseOnly += promiseOnly ? 1 : 0;
      s.errors += r.error ? 1 : 0;
      s.otherTool += otherTool ? 1 : 0;
      if (DUMP) {
        console.log(
          `--- ${r.label} ${r.char} ${sc}#${r.rep} first=${structured ? 'tool' : leaked ? 'LEAKED' : otherTool ? `other(${names.join(',')})` : 'text'} ran=${ranOk} calls=${r.calls.length} grounded=${grounded} claim=${claim}` +
            ` num_ctx=${r.calls[0]?.req?.num_ctx} pec=${first?.prompt_eval_count} chars=${r.calls[0]?.req?.totalChars}${r.error ? ` ERR=${r.error.slice(0, 80)}` : ''}`,
        );
        if (first && !structured) console.log(`   first.content=${JSON.stringify(first.content.slice(0, 300))}`);
        for (const w of r.web) console.log(`   web ${w.name} ${JSON.stringify(w.input)} ${w.is_error || w.threw ? 'ERROR' : 'ok'} via=${w.via} ${JSON.stringify(String(w.content ?? w.threw).slice(0, 160))}`);
        console.log(`   pushed=${JSON.stringify(r.pushed)}\n   replies=${JSON.stringify(r.replies)}`);
      }
    }
    rows.push(s);
  }
  return rows;
}

const STOP = new Set(['about', 'there', 'their', 'which', 'would', 'could', 'today', 'these', 'those', 'thing', 'things', 'right', 'really', 'other', 'think', 'still', 'after', 'being', 'where', 'while', 'pretty', 'world', 'people', 'headlines', 'news', 'latest', 'biggest', 'story', 'stories']);

for (const f of files) {
  const recs = readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  console.log(`\n== ${f} (${recs.length} turns)`);
  const pct = (a, n) => `${a}/${n}`;
  console.log('scen  n  toolFirst(leaked)  ran  cont  grounded  claimNoLookup  promiseOnly  err  otherTool');
  for (const s of score(recs)) {
    console.log(
      `${s.sc.padEnd(5)} ${String(s.n).padStart(2)}  ${pct(s.toolFirst, s.n).padStart(6)}(${s.leaked})        ${pct(s.ran, s.n).padStart(4)} ${pct(s.cont, s.n).padStart(5)}  ${pct(s.grounded, s.n).padStart(6)}    ${pct(s.claimNoLookup, s.n).padStart(6)}        ${pct(s.promiseOnly, s.n).padStart(5)}    ${s.errors}    ${pct(s.otherTool, s.n)}`,
    );
  }
}
