// 261204: quality pass 75b, the rework of pass 75 after its paired compare
// on held-out characters (off-rate 2% -> 13%).
//  - Counts: the running gather's line keeps what it has picked up apart from
//    what she held before it started ("five logs in, five to go" with 5 old
//    logs and 0 new). The ledger sentence that pointed her counts at the
//    inventory total is gone.
//  - A gather that brings in nothing new says so, so "finishing this coal
//    first" is not said over a stalled task.
//  - A player's greeting always owes a reply, with her own action running.
//  - A player order while her own action runs comes first.
// The came hold, the after-work note, the open ask on a running action and
// the keep-back line in give's description were dropped (see
// docs/agents/bot-llm-internals.md, pass 75b).

import os from 'node:os'
import path from 'node:path'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { z } from 'zod'
import { createOrchestrator, _setTickIntervalForTests } from './orchestrator.js'
import { createHandOverLedger } from './sessionEvents.js'
import { getInFlightLineForSnapshot, GATHER_STALL_MS } from './inflight.js'
import { ACTION_DESCRIPTIONS } from './promptLibrary.js'

afterEach(() => { vi.restoreAllMocks() })

// ---- counts -----------------------------------------------------------------

describe('a running gather keeps what it picked up apart from what she held', () => {
  const entry = (progress, startedAt = 0) => ({ name: 'gather', args: { name: 'oak_log', count: 10 }, startedAt, progress })

  it('old logs are not counted as picked up', () => {
    const line = getInFlightLineForSnapshot(entry({ total: 10, items: ['oak_log'], before: 5 }), 2000, { inventory: { oak_log: 5 } })
    expect(line).toContain('picked up 0 of the 10 oak_log asked for so far, 10 to go')
    expect(line).toContain('you hold 5 oak_log right now, 5 of them from before this gather started')
  })

  it('the split follows each new log', () => {
    const line = getInFlightLineForSnapshot(entry({ total: 10, items: ['oak_log'], before: 5 }), 2000, { inventory: { oak_log: 8 } })
    expect(line).toContain('picked up 3 of the 10 oak_log asked for so far, 7 to go')
    expect(line).toContain('you hold 8 oak_log right now, 5 of them from before this gather started')
  })

  it('a gather from an empty bag says nothing about earlier ones', () => {
    const line = getInFlightLineForSnapshot(entry({ total: 8, items: ['oak_log'], before: 0 }), 2000, { inventory: { oak_log: 3 } })
    expect(line).toMatch(/you hold 3 oak_log right now$/)
  })

  it('the hand-over ledger does not point her counts at the inventory total', () => {
    const l = createHandOverLedger()
    expect(l.describe()).not.toMatch(/count it from that inventory/)
    l.gave({ item: 'oak_log', n: 8, to: 'Steve' })
    expect(l.describe()).not.toMatch(/count it from that inventory/)
  })
})

describe('a gather that brings in nothing new says so', () => {
  const coal = () => ({ name: 'gather', args: { name: 'coal_ore', count: 8 }, startedAt: 0, progress: { total: 8, items: ['coal'], before: 0 } })

  it('after the stall window with no new coal', () => {
    const e = coal()
    expect(getInFlightLineForSnapshot(e, 10_000, { inventory: { coal: 6 } })).not.toContain('No new')
    expect(getInFlightLineForSnapshot(e, 10_000 + GATHER_STALL_MS - 1000, { inventory: { coal: 6 } })).not.toContain('No new')
    expect(getInFlightLineForSnapshot(e, 10_000 + GATHER_STALL_MS + 1000, { inventory: { coal: 6 } }))
      .toContain(`2 to go; you hold 6 coal right now. No new coal has come in for ${GATHER_STALL_MS / 1000 + 1}s`)
  })

  it('a new piece starts the count again', () => {
    const e = coal()
    getInFlightLineForSnapshot(e, 10_000, { inventory: { coal: 6 } })
    expect(getInFlightLineForSnapshot(e, 10_000 + GATHER_STALL_MS + 1000, { inventory: { coal: 7 } })).not.toContain('No new')
  })

  it('counts from the start when nothing came in at all', () => {
    expect(getInFlightLineForSnapshot(coal(), GATHER_STALL_MS + 5000, { inventory: {} }))
      .toContain(`No new coal has come in for ${GATHER_STALL_MS / 1000 + 5}s`)
  })

  it('not once the count is reached', () => {
    const e = coal()
    getInFlightLineForSnapshot(e, 1000, { inventory: { coal: 8 } })
    expect(getInFlightLineForSnapshot(e, 1000 + GATHER_STALL_MS * 2, { inventory: { coal: 8 } })).not.toContain('No new')
  })
})

describe('tool descriptions', () => {
  it('give says nothing about keeping some back', () => {
    expect(ACTION_DESCRIPTIONS.give).not.toMatch(/keep back/i)
  })
})

// ---- orchestrator harness ---------------------------------------------------

function makeAdapter({ held = new Set(['gather', 'dig']) } = {}) {
  const ACTIONS = ['gather', 'dig', 'give', 'goTo', 'follow', 'stop', 'craft']
  const holds = {}
  const a = {
    listActions: () => ACTIONS,
    getActionSchema: () => z.object({ item: z.string().optional(), name: z.string().optional(), block: z.string().optional(), count: z.number().optional(), player: z.string().optional() }),
    getActionDescription: (n) => `do ${n}`,
    capabilityParagraph: () => 'caps',
    worldPrimer: () => 'world',
    actionRules: () => 'rules',
    eventAddendum: () => '',
    createSnapshotComposer: () => ({ next: () => 'SNAPSHOT\nnext: make a furnace' }),
    chat: vi.fn(),
    closeAnySessions: async () => {},
    executeAction: vi.fn((name, args, opts) => {
      if (held.has(name)) {
        return new Promise((resolve) => {
          holds[name] = resolve
          opts?.signal?.addEventListener?.('abort', () => resolve('aborted'), { once: true })
        })
      }
      return Promise.resolve(`${name} ok`)
    }),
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
      memory_md_path: path.join(os.tmpdir(), `sei-p75b-mem-${tag}.md`),
      heartbeat_md_path: path.join(os.tmpdir(), `sei-p75b-hb-${tag}.md`),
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
const quiet = (text = 'nothing to add') => ({ text, toolUses: [act('e', 'end_loop')] })
const allText = (call) => JSON.stringify(call?.messages ?? [])
const line = (text) => ({ text, username: 'Steve', playerSpoke: true, ts: Date.now() })
const DRAINED = new Set(['sei:action_complete', 'sei:chat_received', 'sei:action_tick'])
const flush = () => new Promise((r) => setTimeout(r, 5))

function setup(script) {
  _setTickIntervalForTests(10_000_000)
  const queue = []
  const provider = makeProvider(script)
  const adapter = makeAdapter()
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
  return { provider, orch, adapter, send, idle }
}

const REPLY_OWED = 'also call say() this turn, since the player spoke to you'
const CROSSED = 'Your hello reached them just after they typed this'
const RETRY = 'Your last turn did NOT call say()'

describe('a greeting always gets a reply', () => {
  it('while her own gather runs', async () => {
    const h = setup([
      turn(act('a1', 'gather', { name: 'stone' })),
      turn(say('s1', 'hey you')),
    ])
    await h.idle()
    const n = h.provider.calls.length
    await h.send('hey')
    const t = allText(h.provider.calls[n])
    expect(t).toContain(REPLY_OWED)
    expect(t).not.toContain(CROSSED)
  })

  it('a turn that answers only in its private text is asked again', async () => {
    const h = setup([
      turn(act('a1', 'gather', { name: 'stone' })),
      { text: 'they only said hi', toolUses: [] },
      turn(say('s1', 'hey you')),
    ])
    await h.idle()
    const n = h.provider.calls.length
    await h.send('hey')
    expect(h.provider.calls.length).toBeGreaterThan(n + 1)
    expect(allText(h.provider.calls[n + 1])).toContain(RETRY)
  })

  it('after she walked over to them', async () => {
    const h = setup([
      turn(say('s1', 'on my way'), act('w1', 'goTo', { player: 'Steve' })),
      quiet(),
      turn(say('s2', 'hey')),
    ])
    await h.send('just meet me over here')
    await h.idle()
    const n = h.provider.calls.length
    await h.send('hey')
    const t = allText(h.provider.calls[n])
    expect(t).toContain('the player just spoke to you')
    expect(t).not.toContain(CROSSED)
    expect(t).not.toContain('hold: you went over')
  })
})

describe('a player order comes before her own task', () => {
  it('the turn says her action is her own and their ask comes first', async () => {
    const h = setup([
      turn(act('a1', 'gather', { name: 'stone' })),
      turn(say('s1', 'logs, on it'), act('a2', 'gather', { name: 'oak_log', count: 8 })),
    ])
    await h.idle()
    const n = h.provider.calls.length
    await h.send('get me like 8 logs')
    const t = allText(h.provider.calls[n])
    expect(t).toContain('Your current action is your own idea; the player did not ask for it. What they ask for comes first')
    const started = h.adapter.executeAction.mock.calls.map(([name, args]) => `${name}:${args?.name}`)
    expect(started).toEqual(['gather:stone', 'gather:oak_log'])
  })

})
