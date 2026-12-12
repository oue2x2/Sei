#!/usr/bin/env python3
"""scripts/backseat-qa/summarize.py <workDir> — tables for the QA report from
results.json (analyze.py) and the hand labels in labels.json."""
import json, os, sys, statistics as st
W = sys.argv[1]
R = json.load(open(os.path.join(W, 'results.json')))
L = json.load(open(os.path.join(W, 'labels.json')))
def label(run, i):
    k = f'{run}|{i}'
    for name in ('stale', 'bluff', 'weak'):
        if k in L[name]: return name
    return 'current'
rows = []
for r in R['runs']:
    for u in r['userReplies']:
        rows.append({**u, 'run': r['run'], 'scenario': r['scenario'], 'arm': r['userGrid'], 'label': label(r['run'], u['utter']),
                     'moved': u['screenAtOnset'] != u['screenAtEnd'] or (u['gridCells'] or [''])[0] != u['screenAtEnd']})
print('## user replies per scenario question (latched = shipped behaviour)')
print('| scenario | Q | arm | n | current | stale | other | grid age at send s | latency s (harness) |')
print('|---|---|---|---|---|---|---|---|---|')
keys = sorted({(x['scenario'], x['utter'], x['arm']) for x in rows})
for sc, i, arm in keys:
    g = [x for x in rows if (x['scenario'], x['utter'], x['arm']) == (sc, i, arm)]
    c = sum(x['label'] == 'current' for x in g); s = sum(x['label'] == 'stale' for x in g)
    print(f"| {sc} | {i}: {g[0]['q'][:48]} | {arm} | {len(g)} | {c} | {s} | {len(g)-c-s} | {st.median(x['gridAgeAtSendS'] for x in g)} | {st.median(x['latencyS'] for x in g)} |")
for arm in ('latched', 'fresh'):
    g = [x for x in rows if x['arm'] == arm]
    print(f"\n{arm}: {len(g)} replies, current {sum(x['label']=='current' for x in g)}, stale {sum(x['label']=='stale' for x in g)}, bluff/weak {sum(x['label'] in ('bluff','weak') for x in g)}")
    lat = sorted(x['latencyS'] for x in g); llm = sorted(x['llmMs'] for x in g); age = sorted(x['gridAgeAtHeardS'] for x in g)
    q = lambda a, p: a[min(len(a) - 1, int(p * len(a)))]
    print(f"  latency speech end to first audio (modelled): median {st.median(lat)} p90 {q(lat,.9)} max {lat[-1]};  model call ms: median {st.median(llm)} p90 {q(llm,.9)} max {llm[-1]}")
    print(f"  newest grid frame age when the reply is heard: median {st.median(age)} p90 {q(age,.9)} max {age[-1]}")
print('\n## screen lines')
tot = {'gen': 0, 'heard': 0, 'dropped': 0, 'pre': 0}
for r in R['runs']:
    tot['gen'] += r['ambient']['generated']; tot['heard'] += r['ambient']['heard']; tot['dropped'] += r['ambient']['dropped']; tot['pre'] += r['preempts']
print(tot, 'tick drops', sum(len(r['tickDrops']) for r in R['runs']), 'skips', sum(len(r['skips']) for r in R['runs']))
print('| run | min | screen lines heard | per min | longest silence s | jolt ticks dropped by the gap |')
print('|---|---|---|---|---|---|')
for r in R['runs']:
    if r['group'] != 'events': continue
    print(f"| {r['run']} | {r['dur']/60:.1f} | {r['ambient']['heard']} | {r['ambient']['perMin']} | {r['longestSilenceS']} | {sum('gap' in d for d in r['tickDrops'])} |")
print('\ncost', R['cost'], 'api calls', sum(len(r['llmMs']) for r in R['runs']), 'runs', len(R['runs']))
