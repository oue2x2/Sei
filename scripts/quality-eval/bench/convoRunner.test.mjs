import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { buildUnits, waitHello } from './convoRunner.mjs'
import { renderConvo } from './convoJudge.mjs'

function session(player, comp) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'qe-units-'))
  fs.writeFileSync(path.join(d, 'player.events.jsonl'), player.map((e) => JSON.stringify(e)).join('\n') + '\n')
  fs.writeFileSync(path.join(d, 'companion.events.jsonl'), comp.map((e) => JSON.stringify(e)).join('\n') + '\n')
  return d
}

describe('buildUnits', () => {
  it('scores silence only on lines that need a reply', () => {
    const d = session([
      { kind: 'session_start', t: 0 },
      { kind: 'player_say', t: 1000, unit: 'U1', needs: 'reply', text: 'how are you' },
      { kind: 'player_say', t: 10000, unit: 'U2', needs: 'none', text: 'lol ok' },
      { kind: 'player_say', t: 20000, unit: 'U3', needs: 'order', text: 'get wood' },
      { kind: 'player_say', t: 30000, unit: 'U4', needs: 'order', text: 'make a table' },
      { kind: 'player_say', t: 40000, unit: 'U5', needs: 'reply', text: 'whats up' },
      { kind: 'session_end', t: 50000 },
    ], [
      { kind: 'action_call', t: 21000, name: 'gather' },
      { kind: 'action_call', t: 21500, name: 'say' },
      { kind: 'chat_out', t: 41000, text: 'not much' },
    ])
    const u = buildUnits(d)
    expect(u.map((x) => x.id)).toEqual(['U1', 'U2', 'U3', 'U4', 'U5'])
    expect(u[0].pre).toMatchObject({ label: 'off', category: 'silence' })
    expect(u[1].pre).toMatchObject({ label: 'ok' })
    expect(u[2].pre).toBeNull() // acted silently: the judge decides
    expect(u[2].actions).toEqual(['gather'])
    expect(u[3].pre).toMatchObject({ label: 'off', category: 'ignored_player' })
    expect(u[4].pre).toBeNull()
    expect(u[4].chat).toEqual(['not much'])
    fs.rmSync(d, { recursive: true, force: true })
  })

  // 261204: her first-contact hello can reach chat just before the scripted
  // greeting U1; it answers U1, so U1 is not silence.
  it('counts a hello that crossed a greeting U1 as its reply (old sessions: window)', () => {
    const d = session([
      { kind: 'session_start', t: 15000 },
      { kind: 'player_say', t: 15000, unit: 'U1', needs: 'reply', text: 'hey rin' },
      { kind: 'player_say', t: 30000, unit: 'U2', needs: 'reply', text: 'whats up' },
      { kind: 'session_end', t: 50000 },
    ], [
      { kind: 'chat_out', t: 2000, text: 'too early' },
      { kind: 'chat_out', t: 11500, text: 'hello there' },
      { kind: 'chat_out', t: 12000, text: 'nice to meet you' },
    ])
    const u = buildUnits(d)
    expect(u[0].pre).toBeNull()
    expect(u[0].chat).toEqual(['hello there', 'nice to meet you'])
    expect(u[0].hello.map((h) => h.text)).toEqual(['hello there', 'nice to meet you'])
    expect(u[1].pre).toMatchObject({ label: 'off', category: 'silence' })
    const tl = renderConvo({ start: 15000, companion: 'Rin', playerName: 'Alex', timeline: [{ t: 15000, kind: 'player', text: 'hey rin' }] }, u)
    expect(tl.split('\n')).toEqual([
      '00:00 Rin says: hello there',
      '00:00 Rin says: nice to meet you',
      expect.stringContaining('[U1] Alex: hey rin'),
      expect.stringContaining('crossed this greeting'),
    ])
    fs.rmSync(d, { recursive: true, force: true })
  })

  it('uses the recorded hello time, and never credits a non-greeting U1', () => {
    const d = session([
      { kind: 'companion_hello', t: 19000, at: 4000 },
      { kind: 'session_start', t: 19000 },
      { kind: 'player_say', t: 19000, unit: 'U1', needs: 'reply', text: 'hey', greet: true },
      { kind: 'session_end', t: 40000 },
    ], [
      { kind: 'chat_out', t: 4000, text: 'hi!' },
      { kind: 'chat_out', t: 15000, text: 'still here' },
    ])
    expect(buildUnits(d)[0].chat).toEqual(['hi!', 'still here'])
    fs.rmSync(d, { recursive: true, force: true })
    const d2 = session([
      { kind: 'player_say', t: 10000, unit: 'U1', needs: 'reply', text: 'how are you' },
      { kind: 'session_end', t: 30000 },
    ], [{ kind: 'chat_out', t: 8000, text: 'hello' }])
    expect(buildUnits(d2)[0].pre).toMatchObject({ label: 'off', category: 'silence' })
    fs.rmSync(d2, { recursive: true, force: true })
  })
})

describe('waitHello', () => {
  it('waits for the first chat and its burst, then returns its time', async () => {
    const comp = { log: [] }
    setTimeout(() => comp.log.push({ kind: 'chat_out', t: 111, text: 'hi' }), 300)
    const t0 = Date.now()
    expect(await waitHello(comp, { timeoutMs: 3000, quietMs: 0 })).toBe(111)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250)
  })
  it('gives up after the timeout', async () => {
    expect(await waitHello({ log: [{ kind: 'llm_turn', t: 1 }] }, { timeoutMs: 400 })).toBeNull()
  })
})
