// 261204: quality pass 74. A heads-up / defend event about a mob that left
// (a creeper that walked off) still woke a turn after she had already told
// the player it was gone, and she said the same thing again 2s later
// (12-04 scorecard combat_night-01). The orchestrator drops a hit / defend /
// heads-up event whose mob is gone when a line of hers followed it.

import os from 'node:os'
import path from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { z } from 'zod'
import { createOrchestrator, _setTickIntervalForTests } from './orchestrator.js'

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
      return r
    },
  }
}

function makeAdapter(gone) {
  return {
    listActions: () => ['attackEntity', 'goTo'],
    getActionSchema: () => z.object({ entity: z.string().optional() }),
    getActionDescription: (n) => `do ${n}`,
    capabilityParagraph: () => 'caps',
    worldPrimer: () => 'world',
    actionRules: () => 'rules',
    eventAddendum: () => '',
    createSnapshotComposer: () => ({ next: () => 'SNAPSHOT' }),
    attackerGone: () => gone.value,
    chat: vi.fn(),
    closeAnySessions: async () => {},
    executeAction: async (name) => `${name} ok`,
  }
}

let seq = 0
const config = () => {
  const tag = `${process.pid}-${Date.now()}-${seq++}`
  return {
    player_username: 'Steve',
    preferred_name: 'Steve',
    persona: { name: 'Sei', expanded: 'You are a sharp little companion.' },
    anthropic: { model: 'claude-haiku-4-5', timeout_ms: 20_000, max_retries: 1 },
    llm: { provider: 'anthropic', rate_limit_per_min: 60, debounce_ms: 0, max_hops: 5 },
    memory: {
      memory_md_path: path.join(os.tmpdir(), `sei-p74-mem-${tag}.md`),
      heartbeat_md_path: path.join(os.tmpdir(), `sei-p74-hb-${tag}.md`),
      iteration_cap: 30,
    },
  }
}

const say = (id, text) => ({ id, name: 'say', input: { text } })
const turn = (...toolUses) => ({ text: '', toolUses })
const flush = () => new Promise((r) => setTimeout(r, 5))

function setup(goneValue) {
  _setTickIntervalForTests(10_000_000)
  const gone = { value: goneValue }
  const provider = makeProvider([turn(say('s1', 'creeper walked off, stay by me')), turn(say('s2', 'again'))])
  const orch = createOrchestrator({
    adapter: makeAdapter(gone), config: config(),
    reenqueue: () => {},
    _anthropicOverride: provider,
  })
  return { orch, provider, gone }
}

const defend = (at) => ({
  attackerKind: 'defend', attacker: { id: 40, name: 'creeper', isValid: false },
  attackerLabel: 'creeper', ownerLabel: 'Steve', _at: at,
})

describe('a hit / defend event whose mob is gone', () => {
  it('wakes no turn when she has spoken since it fired', async () => {
    const h = setup(true)
    const firedAt = Date.now() - 2000
    await h.orch.handleDispatch('sei:idle', { quietMs: 7000 })
    await flush()
    const n = h.provider.calls.length
    expect(n).toBeGreaterThan(0)
    await h.orch.handleDispatch('sei:attacked', defend(firedAt))
    await flush()
    expect(h.provider.calls.length).toBe(n)
  })

  it('still wakes a turn when she has not spoken since, or the mob is still there', async () => {
    const h = setup(true)
    await h.orch.handleDispatch('sei:idle', { quietMs: 7000 })
    await flush()
    const n = h.provider.calls.length
    // fired after her last line
    await h.orch.handleDispatch('sei:attacked', defend(Date.now() + 60_000))
    await flush()
    expect(h.provider.calls.length).toBeGreaterThan(n)

    const k = setup(false)
    await k.orch.handleDispatch('sei:idle', { quietMs: 7000 })
    await flush()
    const m = k.provider.calls.length
    await k.orch.handleDispatch('sei:attacked', defend(Date.now() - 2000))
    await flush()
    expect(k.provider.calls.length).toBeGreaterThan(m)
  })
})

// 261204 (pass 74 rework): the death turn's count of recent deaths and an
// earlier death's weapon (deathTracker) reach the turn data; they used to be
// dropped here, and she made up counts.
describe('deathEventFacts', () => {
  it('passes on the tracker death count and an earlier weapon', async () => {
    const { deathEventFacts } = await import('./index.js')
    const f = deathEventFacts({ lost: [], recentDeaths: { count: 4, minutes: 3 }, earlierWeapon: { weapon: 'stone_sword', minutesLeft: 3, pos: { x: 1, y: 2, z: 3 } } }, 'Sei was slain by Zombie')
    expect(f.recentDeaths).toEqual({ count: 4, minutes: 3 })
    expect(f.earlierWeapon.weapon).toBe('stone_sword')
    expect(f.deathText).toBe('Sei was slain by Zombie')
    expect(deathEventFacts({ lost: [] })).toEqual({ lost: [] })
  })
})
