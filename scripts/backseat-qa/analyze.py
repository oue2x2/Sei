#!/usr/bin/env python3
"""scripts/backseat-qa/analyze.py <workDir> — score every run under
<workDir>/runs against the scenario ground truth (scenarios.json, written by
export-scenarios.ts). Prints markdown and writes <workDir>/results.json.

Keyword verdicts are a first pass only; every user reply is printed so a
person can read it against the screen it was written from."""
import json, os, re, sys, glob, statistics

W = sys.argv[1]
SC = {s['id']: s for s in json.load(open(os.path.join(W, 'scenarios.json')))}
# Optional <workDir>/prices.json: {"name": [input, cacheWrite, cacheRead, output]}
# per million tokens. Rates live outside the repo.
_pp = os.path.join(W, 'prices.json')
PRICES = json.load(open(_pp)) if os.path.exists(_pp) else {'table': (0, 0, 0, 0), 'ceiling': (0, 0, 0, 0)}
REACT_WINDOW_S = 20

def truth(s, t):
    seg = s['segs'][0]
    for g in s['segs']:
        if g['t0'] <= t: seg = g
    return seg['scene'] + ''.join('+' + o['kind'] for o in s.get('ovs', []) if o['t0'] <= t < o['t1'])

def load(run):
    ev = [json.loads(l) for l in open(os.path.join(run, 'events.jsonl'))]
    return ev

out = {'runs': []}
cost = {'table': 0.0, 'ceiling': 0.0}
for run in sorted(glob.glob(os.path.join(W, 'runs', '*'))):
    if not os.path.exists(os.path.join(run, 'lines.json')): continue
    name = os.path.basename(run)
    ev = load(run)
    meta = next(e for e in ev if e['type'] == 'meta')
    s = SC[meta['scenario']]
    lines = json.load(open(os.path.join(run, 'lines.json')))
    ticks = {e['n']: e for e in ev if e['type'] == 'tick'}
    dones = {e['n']: e for e in ev if e['type'] == 'tickDone'}
    apis = [e for e in ev if e['type'] == 'api']
    for e in apis:
        u = e.get('usage', {})
        for k, (pi, pw, pr, po) in PRICES.items():
            cost[k] += (u.get('input_tokens', 0) * pi + u.get('cache_creation_input_tokens', 0) * pw + u.get('cache_read_input_tokens', 0) * pr + u.get('output_tokens', 0) * po) / 1e6
    logs = [e for e in ev if e['type'] == 'log']
    r = {'run': name, 'scenario': s['id'], 'group': s['group'], 'title': s['title'], 'character': meta['character'], 'seed': meta['seed'], 'userGrid': meta['userGrid'], 'dur': s['dur']}
    # ── user replies ──
    ur = []
    for i, u in enumerate(s.get('utter', [])):
        if u.get('phantom') or not u.get('current'): continue
        end = u['at'] + u['dur']
        tick = next((t for t in ticks.values() if t['kind'] == 'user' and t.get('utter') == i), None)
        mine = [l for l in lines if l['kind'] == 'user' and l.get('utter') == i]
        text = ' '.join(l['text'] for l in mine)
        low = text.lower()
        cur = bool(re.search(u['current'], low)) if text else False
        stale = bool(re.search(u.get('stale', 'zzz'), low)) if text else False
        first = mine[0] if mine else None
        ur.append({
            'utter': i, 'q': u['text'], 'onset': u['at'], 'speechEnd': end,
            'screenAtOnset': truth(s, u['at']), 'screenAtEnd': truth(s, end),
            'gridCells': tick.get('truthCells') if tick else None, 'gridCapturedVt': tick.get('capturedVt') if tick else None,
            'gridAgeAtSendS': tick.get('gridAgeAtSendS') if tick else None,
            'gridAgeAtHeardS': round(first['heardVt'] - tick['capturedVt'], 1) if first and tick else None,
            'outcome': dones.get(tick['n'], {}).get('outcome') if tick else 'no tick',
            'reply': text, 'llmMs': first.get('llmMs') if first else None,
            'heardVt': first['heardVt'] if first else None,
            'latencyS': round(first['heardVt'] - end, 2) if first else None,
            'screenAtHeard': first.get('truthAtHeard') if first else None,
            'kwCurrent': cur, 'kwStale': stale,
        })
    r['userReplies'] = ur
    # ── screen lines ──
    amb = [l for l in lines if l['kind'] != 'user']
    heard = [l for l in amb if not l.get('dropped')]
    r['ambient'] = {'generated': len(amb), 'heard': len(heard), 'dropped': len(amb) - len(heard),
                    'perMin': round(len(heard) / (s['dur'] / 60), 2),
                    'byKind': {k: sum(1 for l in heard if l['kind'] == k) for k in ('start', 'idle', 'jolt')}}
    allheard = sorted([l['heardVt'] for l in lines if not l.get('dropped')])
    gaps = [b - a for a, b in zip([0] + allheard, allheard + [s['dur']])]
    r['longestSilenceS'] = round(max(gaps), 1) if gaps else s['dur']
    r['tickDrops'] = [l['msg'] for l in logs if ' dropped (' in l['msg']]
    r['preempts'] = sum(1 for l in logs if 'preempts' in l['msg'])
    r['skips'] = [f"{e['what']}: {e['why']}" for e in ev if e['type'] == 'skip']
    r['jolts'] = [(e['vt'], e['reason']) for e in ev if e['type'] == 'jolt']
    r['llmMs'] = [e['ms'] for e in apis if e.get('status') == 200]
    # ── events ──
    er = []
    for e in s.get('events', []):
        t = e['t']
        hit = None
        saw = None
        for l in lines:
            if l.get('dropped'): continue
            tk = ticks.get(l.get('tickN'))
            if not tk: continue
            covers = any(c >= t for c in tk['cellsVt']) and tk['capturedVt'] <= t + REACT_WINDOW_S
            if not covers: continue
            if saw is None: saw = l
            if re.search(e['keys'], l['text'].lower()) and l['heardVt'] - t <= REACT_WINDOW_S + 3:
                hit = l; break
        firstTick = next((tk for tk in sorted(ticks.values(), key=lambda x: x['n']) if any(c >= t for c in tk['cellsVt'])), None)
        er.append({'t': t, 'name': e['name'], 'reacted': hit is not None, 'delayS': round(hit['heardVt'] - t, 1) if hit else None,
                   'line': hit['text'] if hit else None, 'lineKind': hit['kind'] if hit else None,
                   'firstLookAfterS': round(firstTick['sentVt'] - t, 1) if firstTick else None,
                   'firstLookKind': (firstTick['kind'] + (':' + firstTick['joltReason'] if firstTick.get('joltReason') else '')) if firstTick else None,
                   'firstLookOutcome': dones.get(firstTick['n'], {}).get('outcome') if firstTick else None,
                   'firstLineAfter': saw['text'] if saw else None, 'firstLineAfterS': round(saw['heardVt'] - t, 1) if saw else None})
    r['events'] = er
    r['lines'] = [{'vt': l['vt'], 'kind': l['kind'], 'capturedVt': l.get('capturedVt'), 'screenInGrid': l.get('truthCells'), 'screenAtHeard': l.get('truthAtHeard'), 'dropped': l.get('dropped'), 'text': l['text']} for l in lines]
    out['runs'].append(r)

out['cost'] = {k: round(v, 4) for k, v in cost.items()}
json.dump(out, open(os.path.join(W, 'results.json'), 'w'), indent=1)

mode = sys.argv[2] if len(sys.argv) > 2 else 'summary'
print(f"runs {len(out['runs'])}  cost table ${cost['table']:.3f}  ceiling ${cost['ceiling']:.3f}")
for r in out['runs']:
    print(f"\n## {r['run']}  [{r['title']}]")
    a = r['ambient']
    print(f"screen lines heard {a['heard']} ({a['perMin']}/min, {a['byKind']}), dropped stale {a['dropped']}, preempts {r['preempts']}, longest silence {r['longestSilenceS']}s, tick drops {len(r['tickDrops'])}, skips {len(r['skips'])}")
    for u in r['userReplies']:
        print(f"- Q{u['utter']} \"{u['q']}\" onset {u['onset']} end {u['speechEnd']} | screen onset={u['screenAtOnset']} end={u['screenAtEnd']} heard={u['screenAtHeard']} | grid={u['gridCells']} age@send {u['gridAgeAtSendS']}s age@heard {u['gridAgeAtHeardS']}s | latency {u['latencyS']}s (llm {u['llmMs']}ms) | kw cur={u['kwCurrent']} stale={u['kwStale']} | {u['outcome']}")
        print(f"    reply: {u['reply']}")
    for e in r['events']:
        print(f"- EVENT {e['name']} @{e['t']}: reacted={e['reacted']} delay={e['delayS']} | first look +{e['firstLookAfterS']}s {e['firstLookKind']} -> {e['firstLookOutcome']} | line: {e['line'] or ('(first line after, +' + str(e['firstLineAfterS']) + 's) ' + str(e['firstLineAfter']))}")
    if mode == 'full':
        for l in r['lines']:
            print(f"    {l['vt']:7.1f} {l['kind']:5} grid={l['screenInGrid']} {'DROPPED ' if l['dropped'] else ''}{l['text']}")
        for d in r['tickDrops']: print('    drop:', d)
        for d in r['skips']: print('    skip:', d)
        print('    jolts:', r['jolts'])
