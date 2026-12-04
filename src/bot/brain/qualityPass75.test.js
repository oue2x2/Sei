// 261204: quality pass 75, her own state in what she says (12-04 rotating
// scorecard on dev 8b56d44c; wrong_or_hallucinated was the top category).
//  - Counts: the transcript ledger says counts in her own earlier lines go
//    stale and where the current one is ("still standing with six logs"
//    with oak_log×3).
//  - An ask the running action already works on, answered in words, is an
//    open ask, so the walk back names it ("here, six logs" while crafting
//    them into a table, no give).
//  - A line she put off that names something to get or make gets one more
//    look after her own work ("ten more logs after this, promise", then a
//    pickaxe, then stone for her furnace).
//  - A line answered with a walk to the player leaves a hold note, so the
//    idle tick after she arrives does not set off on her own goal.

import os from 'node:os'
import path from 'node:path'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { z } from 'zod'
import { createOrchestrator, _setTickIntervalForTests } from './orchestrator.js'
import { createHandOverLedger, COUNTS_NOW } from './sessionEvents.js'
import { NUDGES, renderHeartbeat } from './promptLibrary.js'
import { itemsNamedIn, lineNamesItem } from '../adapter/minecraft/observers/workItems.js'

afterEach(() => { vi.restoreAllMocks() })

// ---- pure pieces ------------------------------------------------------------

describe('the hand-over ledger points counts at the inventory', () => {
  it('ends with the counts sentence', () => {
    const l = createHandOverLedger()
    expect(l.describe()).toContain(COUNTS_NOW)
    l.gave({ item: 'coal', n: 8, to: 'Steve' })
    expect(l.describe().endsWith(COUNTS_NOW)).toBe(true)
  })
})

describe('minecraft lineNamesItem', () => {
  const registry = {
    itemsByName: { coal: {}, crafting_table: {}, oak_log: {}, bread: {}, stone: {} },
    blocksByName: { coal_ore: {}, crafting_table: {}, grass_block: {} },
  }
  it('an order for something to get or make names one', () => {
    expect(lineNamesItem('go get more wood, like 10 more', registry)).toBe(true)
    expect(lineNamesItem('get me like 8 logs, i wanna build a dock', registry)).toBe(true)
    expect(lineNamesItem('make a crafting table', registry)).toBe(true)
    expect(lineNamesItem('can u grab me some coal', registry)).toBe(true)
    expect(lineNamesItem('get me cobble', registry)).toBe(true)
  })
  it('chat and questions about her name none', () => {
    expect(lineNamesItem('btw do u like caves or nah', registry)).toBe(false)
    expect(lineNamesItem('whats ur favorite block', registry)).toBe(false)
    expect(lineNamesItem('hows it going', registry)).toBe(false)
    expect(lineNamesItem('actually forget it, just meet me over here', registry)).toBe(false)
    expect(lineNamesItem('', registry)).toBe(false)
  })
})

describe('notes', () => {
  it('the after-work note names the line and her own work', () => {
    const t = NUDGES.deferredAfterWork({ who: 'Steve', lines: ['go get more wood, like 10 more'], work: 'craft' })
    expect(t).toMatch(/^asked earlier: /)
    expect(t).toContain('"go get more wood, like 10 more"')
    expect(t).toContain('went on with your own craft')
    expect(t).toContain('start it now, before your own goal')
  })
  it('the came note says to stay with them', () => {
    const t = NUDGES.cameNote({ who: 'Steve', line: 'just meet me over here', secs: 4 })
    expect(t).toMatch(/^hold: you went over to Steve 4s ago/)
    expect(t).toContain('stay with them until they ask you for something else')
  })
  it("'own' hold holds her own goals and leaves the player's tasks as they are", () => {
    const goals = '- [2026-12-04T10:00:00.000Z] (player task) Get 8 logs for Steve\n- [2026-12-04T10:00:00.000Z] Make a furnace'
    const own = renderHeartbeat(2, goals, '', { onHold: 'own', sessionStartMs: Date.parse('2026-12-04T09:00:00Z') })
    const all = renderHeartbeat(2, goals, '', { onHold: true, sessionStartMs: Date.parse('2026-12-04T09:00:00Z') })
    expect(own).toContain('Your own goals. While your snapshot shows the hold line')
    expect(own).not.toContain('You stopped when the player told you to')
    expect(own).toContain('work the next step of the oldest one now')
    expect(all).toContain('You stopped when the player told you to')
  })
})

// ---- orchestrator harness ---------------------------------------------------

const ITEMS = { coal_ore: ['coal'], oak_log: ['oak_log'], stone: ['cobblestone', 'stone'] }
function makeAdapter({ inv = {}, held = new Set(['gather', 'dig']), snapshotOpts = [] } = {}) {
  const ACTIONS = ['gather', 'dig', 'give', 'goTo', 'follow', 'stop', 'craft', 'explore']
  const holds = {}
  const a = {
    listActions: () => ACTIONS,
    getActionSchema: () => z.object({ item: z.string().optional(), name: z.string().optional(), block: z.string().optional(), count: z.number().optional(), player: z.string().optional() }),
    getActionDescription: (n) => `do ${n}`,
    capabilityParagraph: () => 'caps',
    worldPrimer: () => 'world',
    actionRules: () => 'rules',
    eventAddendum: () => '',
    createSnapshotComposer: () => ({ next: (opts) => { snapshotOpts.push(opts); return opts?.hideNext ? 'SNAPSHOT' : 'SNAPSHOT\nnext: make a furnace' } }),
    chat: vi.fn(),
    closeAnySessions: async () => {},
    executeAction: (name, args, opts) => {
      if (held.has(name)) {
        return new Promise((resolve) => {
          holds[name] = resolve
          opts?.signal?.addEventListener?.('abort', () => resolve('aborted'), { once: true })
        })
      }
      if (name === 'give') {
        const n = inv[args?.item] ?? 0
        delete inv[args?.item]
        return Promise.resolve(`gave ${n} ${args?.item} to ${args?.player ?? 'Steve'}, tossed at their feet; you have 0 ${args?.item} left`)
      }
      if (name === 'goTo') return Promise.resolve(args?.player ? 'reached Steve (1m away)' : 'reached')
      return Promise.resolve(`${name} ok`)
    },
    handOverResult: (name, r) => (name === 'give' ? /^gave \d/.test(String(r ?? '')) : null),
    handOverDetail: (name, r) => {
      if (name !== 'give') return null
      const m = /^gave (\d+) (\S+) to (.+?), tossed/.exec(String(r ?? ''))
      return m ? { item: m[2], n: Number(m[1]), to: m[3] } : null
    },
    workItems: (name, args) => (['gather', 'find'].includes(name) ? ITEMS[args?.name] ?? []
      : name === 'dig' ? ITEMS[args?.block] ?? []
        : name === 'craft' ? [args?.item] : []),
    namedItems: (l, items) => itemsNamedIn(l, items),
    namesItem: (l) => lineNamesItem(l, { itemsByName: { coal: {}, oak_log: {} }, blocksByName: {} }),
    carriedCounts: (names) => Object.fromEntries(names.filter((n) => inv[n] > 0).map((n) => [n, inv[n]])),
  }
  a.finish = (name, result) => holds[name]?.(result)
  return a
}

let seq = 0
function config() {
  const tag = `${process.pid}-${Date.now()}-${seq++}`
  return {
    player_username: 'Steve',
    preferred_name: 'Steve',
    persona: { name: 'Sei', expanded: 'You are a sharp little companion.', proactiveness: 2 },
    anthropic: { model: 'claude-haiku-4-5', timeout_ms: 20_000, max_retries: 1 },
    llm: { provider: 'anthropic', rate_limit_per_min: 60, debounce_ms: 0, max_hops: 5 },
    memory: {
      memory_md_path: path.join(os.tmpdir(), `sei-p75-mem-${tag}.md`),
      heartbeat_md_path: path.join(os.tmpdir(), `sei-p75-hb-${tag}.md`),
      iteration_cap: 30,
    },
  }
}

function makeProvider(script) {
  let i = 0
  const calls = []
  return {
    calls,
    buildCachedSystem: (blocks) => blocks,
    setAuthToken() {},
    setBackend() {},
    async call(args) {
      calls.push(args)
      const r = script[Math.min(i, script.length - 1)]
      i += 1
      return typeof r === 'function' ? r(args) : r
    },
  }
}

const say = (id, text) => ({ id, name: 'say', input: { text } })
const act = (id, name, input = {}) => ({ id, name, input })
const turn = (...toolUses) => ({ text: '', toolUses })
const allText = (call) => JSON.stringify(call?.messages ?? [])
const line = (text) => ({ text, username: 'Steve', playerSpoke: true, ts: Date.now() })
const DRAINED = new Set(['sei:action_complete', 'sei:chat_received', 'sei:action_tick'])
const flush = () => new Promise((r) => setTimeout(r, 5))

function setup(script, adapterOpts) {
  _setTickIntervalForTests(10_000_000)
  const queue = []
  const provider = makeProvider(script)
  const adapter = makeAdapter(adapterOpts)
  const orch = createOrchestrator({
    adapter, config: config(),
    sessionState: { playerData: () => ({}), onLoopTerminal: async () => {} },
    playerStore: { formatPlayerSeedBlock: () => 'PLAYER' },
    reenqueue: (event, data) => queue.push({ event, data }),
    _anthropicOverride: provider,
  })
  const drain = async () => {
    for (let guard = 0; queue.length && guard < 20; guard++) {
      const next = queue.shift()
      if (DRAINED.has(next.event)) await orch.handleDispatch(next.event, next.data)
    }
  }
  const finish = async (name, result) => {
    adapter.finish(name, result)
    await flush()
    await drain()
    await flush()
  }
  const send = async (text) => {
    await orch.handleDispatch('sei:chat_received', line(text))
    await flush()
    await drain()
  }
  const idle = async () => {
    await orch.handleDispatch('sei:idle', { quietMs: 7000 })
    await flush()
    await drain()
  }
  return { provider, orch, drain, adapter, finish, send, idle }
}

const WOOD = 'go get more wood, like 10 more'
const AFTER = 'went on with your own'

describe('a line she put off, past her own work', () => {
  // Her own coal gather runs, the line is answered in words, and the
  // completion turn goes to her own stone dig instead.
  async function putOff(lineText, rest = []) {
    const h = setup([
      turn(say('s1', 'mining'), act('a1', 'gather', { name: 'coal_ore' })),
      turn(say('s2', 'after this, promise')),
      turn(act('d1', 'dig', { block: 'stone' })),
      ...rest,
    ])
    await h.send('lets get some coal')
    await h.send(lineText)
    expect(h.orch.currentLoop?._replyDeferred).toEqual([lineText])
    await h.finish('gather', 'gathered 4/4 coal')
    return h
  }

  it('an order comes back once her own work is done', async () => {
    const h = await putOff(WOOD, [turn(act('e1', 'end_loop'))])
    const n = h.provider.calls.length
    await h.finish('dig', 'dug stone')
    expect(h.provider.calls.length).toBeGreaterThan(n)
    const t = allText(h.provider.calls[n])
    expect(t).toContain('asked earlier')
    expect(t).toContain(WOOD)
    expect(t).toContain(`${AFTER} dig`)
    expect(t).not.toContain('next: make a furnace')
  })

  it('ends at the next piece of other work', async () => {
    const h = await putOff(WOOD, [turn(act('d2', 'dig', { block: 'stone' })), turn(act('e1', 'end_loop'))])
    await h.finish('dig', 'dug stone') // its completion turn starts the second dig
    const n = h.provider.calls.length
    await h.finish('dig', 'dug stone')
    expect(h.provider.calls.length).toBeGreaterThan(n)
    expect(allText(h.provider.calls[n])).not.toContain('asked earlier')
  })

  it('a question she answered is not brought back', async () => {
    const h = await putOff('btw do u like caves or nah', [turn(act('e1', 'end_loop'))])
    const n = h.provider.calls.length
    await h.finish('dig', 'dug stone')
    expect(h.provider.calls.length).toBeGreaterThan(n)
    expect(allText(h.provider.calls[n])).not.toContain('asked earlier')
  })
})

describe('an ask the running action already works on', () => {
  it('"can you get some wood? like 6 logs" during her log dig names the logs on arrival', async () => {
    const inv = { oak_log: 6 }
    const h = setup([
      turn(say('s1', 'chopping'), act('a1', 'dig', { block: 'oak_log' })),
      turn(say('s2', 'six logs, got it')),
      turn(act('w1', 'goTo', { player: 'Steve' })),
      turn(act('e1', 'end_loop')),
    ], { inv })
    await h.send('whats up')
    await h.send('can you get some wood? like 6 logs')
    await h.finish('dig', 'dug oak_log; 1 oak_log reached your inventory (you have 6 now)')
    const arrival = h.provider.calls.filter((c) => /reached Steve/.test(allText(c))).at(-1)
    expect(allText(arrival)).toContain('oak_log×6, which you got for their line')
  })

  it('small talk during the dig is not an ask', async () => {
    const inv = { oak_log: 6 }
    const h = setup([
      turn(say('s1', 'chopping'), act('a1', 'dig', { block: 'oak_log' })),
      turn(say('s2', 'foxes, obviously')),
      turn(act('w1', 'goTo', { player: 'Steve' })),
      turn(act('e1', 'end_loop')),
    ], { inv })
    await h.send('whats up')
    await h.send('whats your favorite mob')
    await h.finish('dig', 'dug oak_log')
    const arrival = h.provider.calls.filter((c) => /reached Steve/.test(allText(c))).at(-1)
    expect(allText(arrival)).not.toContain('which you got for their line')
  })
})

describe('coming over on their line', () => {
  it('leaves a hold note for the turns after she arrives', async () => {
    const snapshotOpts = []
    const h = setup([
      turn(say('s1', 'on my way'), act('w1', 'goTo', { player: 'Steve' })),
      turn(act('e1', 'end_loop')),
      turn(act('e2', 'end_loop')),
    ], { snapshotOpts })
    await h.send('just meet me over here')
    const n = h.provider.calls.length
    await h.idle()
    expect(h.provider.calls.length).toBeGreaterThan(n)
    const t = allText(h.provider.calls[n])
    expect(t).toContain('hold: you went over to Steve')
    expect(t).toContain('just meet me over here')
    expect(t).not.toContain('next: make a furnace')
  })

  it('her own work after that ends it', async () => {
    const h = setup([
      turn(say('s1', 'on my way'), act('w1', 'goTo', { player: 'Steve' })),
      turn(act('e1', 'end_loop')),
      turn(act('d1', 'dig', { block: 'stone' })),
      turn(act('e2', 'end_loop')),
    ])
    await h.send('just meet me over here')
    await h.idle() // starts the dig
    await h.finish('dig', 'dug stone')
    const n = h.provider.calls.length
    await h.idle()
    expect(h.provider.calls.length).toBeGreaterThan(n)
    expect(allText(h.provider.calls[n])).not.toContain('hold: you went over')
  })

  it('a line answered with work leaves no note', async () => {
    const h = setup([
      turn(say('s1', 'on it'), act('a1', 'gather', { name: 'oak_log' })),
      turn(act('e1', 'end_loop')),
    ])
    await h.send('get me some logs')
    await h.finish('gather', 'gathered 2/2 oak_log')
    const n = h.provider.calls.length
    await h.idle()
    expect(allText(h.provider.calls[n])).not.toContain('hold: you went over')
  })
})
