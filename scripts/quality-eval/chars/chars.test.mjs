import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import {
  seeded, shuffled, temperamentOf, voiceSection, ledgerExclusions, isExcluded, shortlist, spreadPick,
  assignUsernames, fixtureFromRow, writePrivate,
} from './pick.mjs'
import { ensureBrief, BRIEF_SYSTEM, briefUserMessage } from './brief.mjs'
import { loadCharacter, callName, characterBlock, sessionCharacter, mcName } from '../lib/character.mjs'
import { lineText } from '../bench/convoRunner.mjs'
import { convoSystem } from '../bench/convoJudge.mjs'
import { judgeSystem } from '../judge.mjs'
import { parseChars, charForSlot, byCharacter, compareScorecards, computeScorecard } from '../lib/scorecard.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'qe-chars-'))
const DAY = 86400000

describe('picker', () => {
  it('seeded shuffles repeat for the same seed and differ across seeds', () => {
    const xs = Array.from({ length: 30 }, (_, i) => i)
    expect(shuffled(xs, seeded(5))).toEqual(shuffled(xs, seeded(5)))
    expect(shuffled(xs, seeded(5))).not.toEqual(shuffled(xs, seeded(6)))
    expect([...shuffled(xs, seeded(5))].sort((a, b) => a - b)).toEqual(xs)
  })

  it('reads a rough temperament from the blurb and VOICE section', () => {
    expect(temperamentOf('A sarcastic, blunt mercenary with a smug grin')).toBe('sharp')
    expect(temperamentOf('She is shy and nervous around new people')).toBe('shy')
    expect(temperamentOf('a robot')).toBe('plain')
    const card = '# CORE\nloud and hyper\n# VOICE\nspeaks in a calm, gentle way\n# EXTERNAL\nloud loud'
    expect(voiceSection(card)).toContain('calm, gentle')
    expect(temperamentOf(voiceSection(card))).toBe('calm')
  })

  it('ledger rules out tuned-on characters forever and recent uses for freshDays', () => {
    const now = Date.parse('2026-12-02T00:00:00Z')
    const lines = [
      JSON.stringify({ ts: new Date(now - 90 * DAY).toISOString(), purpose: 'tune', ids: ['t1'] }),
      JSON.stringify({ ts: new Date(now - 3 * DAY).toISOString(), purpose: 'eval', ids: ['e1'] }),
      JSON.stringify({ ts: new Date(now - 30 * DAY).toISOString(), purpose: 'compare', ids: ['old'] }),
      'not json',
    ]
    const ex = ledgerExclusions(lines, { freshDays: 14, now })
    expect([...ex].sort()).toEqual(['e1', 't1'])
  })

  it('a tune record of 8-char short ids excludes the full ids (pass77 reuse bug)', () => {
    const full = '867a47c9-cc63-4ae2-b624-9a7d08149965'
    const ex = ledgerExclusions([JSON.stringify({ ts: '2026-12-07T10:32:49Z', purpose: 'tune', ids: ['867a47c9'] })], { freshDays: -1 })
    expect(isExcluded(ex, full)).toBe(true)
    expect(isExcluded(ex, '0a42b3a5-08f3-41ad-beb0-b3f144fe733b')).toBe(false)
    expect(isExcluded(new Set(['86']), full)).toBe(false)
    const pool = [{ id: full, owner: 'o1', recent: true }, { id: 'ffff0000-1111', owner: 'o2', recent: true }]
    expect(shortlist(pool, { size: 10, seed: 1, exclude: ex }).map((r) => r.id)).toEqual(['ffff0000-1111'])
  })

  it('shortlist skips excluded ids, keeps one per owner, puts recent first', () => {
    const pool = [
      { id: 'a', owner: 'o1', recent: false }, { id: 'b', owner: 'o1', recent: true },
      { id: 'c', owner: 'o2', recent: false }, { id: 'd', owner: 'o3', recent: true },
      { id: 'e', owner: 'o4', recent: false },
    ]
    const s = shortlist(pool, { size: 10, seed: 1, exclude: new Set(['d']) })
    expect(s.map((r) => r.id)).not.toContain('d')
    expect(new Set(s.map((r) => r.owner)).size).toBe(s.length)
    expect(s[0].recent).toBe(true)
    expect(shortlist(pool, { size: 10, seed: 1 })).toEqual(shortlist(pool, { size: 10, seed: 1 }))
  })

  it('spreads picks over temperaments before repeating one', () => {
    const c = [{ id: 1, temperament: 'warm' }, { id: 2, temperament: 'warm' }, { id: 3, temperament: 'sharp' }, { id: 4, temperament: 'calm' }]
    expect(spreadPick(c, 3).map((x) => x.id)).toEqual([1, 3, 4])
    expect(spreadPick(c, 4).map((x) => x.id)).toEqual([1, 3, 4, 2])
  })

  it('gives every character a unique in-game name that is not the player', () => {
    const names = assignUsernames([{ name: 'Alex' }, { name: 'Kai' }, { name: 'Kai' }, { name: 'Zoë Star', username: null }], 'Alex')
    expect(names[0].toLowerCase()).not.toBe('alex')
    expect(names[1]).toBe('Kai')
    expect(names[2]).not.toBe('Kai')
    expect(names[3]).toBe('ZoeStar')
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(4)
  })

  it('writes fixtures in the harness shape with private modes', () => {
    const d = path.join(tmp(), 'set')
    const fx = fixtureFromRow({ id: '12345678-aaaa-bbbb-cccc-1234567890ab', name: 'Kai', kind: 'custom', persona_source: 'src', persona_expanded: '# VOICE\nx', punctuation: 'casual', description: null, language: null }, { username: 'Kai', ownerHash: 'h', temperament: 'calm' })
    expect(fx.metadata).toEqual({ punctuation: 'casual' })
    expect(fx.eval.short_id).toBe('12345678')
    const f = path.join(d, 'x.json')
    writePrivate(f, JSON.stringify(fx))
    expect(fs.statSync(d).mode & 0o777).toBe(0o700)
    expect(fs.statSync(f).mode & 0o777).toBe(0o600)
    expect(loadCharacter(f).botName).toBe('Kai')
  })
})

describe('set reuse', () => {
  it('reuses the day\'s set, but not once a member was marked as a tuning character', async () => {
    const root = tmp()
    process.env.QE_CHARS_DIR = root
    vi.resetModules()
    const m = await import('./pick.mjs')
    const dir = m.setDirFor({ date: '2026-12-02', seed: 9, n: 1, anyLanguage: false })
    m.writePrivate(path.join(dir, 'set.json'), JSON.stringify({ seed: 9, n: 1, chars: [{ short: 'aaaaaaaa', id: 'id-a', name: 'Ann' }] }))
    const ledger = path.join(root, 'ledger.jsonl')
    const s = m.pickCharacters({ n: 1, seed: 9, date: '2026-12-02', excludeLedger: ledger, ledger: true })
    expect(s.chars[0].id).toBe('id-a')
    expect(fs.readFileSync(ledger, 'utf8')).toMatch(/"reused":true/)
    m.appendLedger({ purpose: 'tune', ids: ['id-a'] }, ledger)
    // The tuned set is skipped; a reusable -r2 set beside it is taken instead
    // of querying the cloud.
    m.writePrivate(path.join(`${dir}-r2`, 'set.json'), JSON.stringify({ seed: 9, n: 1, chars: [{ short: 'bbbbbbbb', id: 'id-b', name: 'Bo' }] }))
    const s2 = m.pickCharacters({ n: 1, seed: 9, date: '2026-12-02', excludeLedger: ledger, ledger: false })
    expect(s2.chars[0].id).toBe('id-b')
    delete process.env.QE_CHARS_DIR
  })
})

describe('character + brief', () => {
  const row = { id: 'id-1', name: 'Captain Rex', username: null, persona_source: 'a grumpy pirate', persona_expanded: '# VOICE\narr, short lines', metadata: { description: 'pirate' } }

  it('names: in-game name and what the player calls them', () => {
    expect(mcName(row)).toBe('CaptainRex')
    expect(callName(row)).toBe('captain')
    expect(callName({ name: 'Sui', username: 'Sui' })).toBe('sui')
    expect(lineText('hey {name}', { callName: 'sui', botName: 'Sui' })).toBe('hey sui')
  })

  it('the brief prompt is plain and carries the card', () => {
    expect(BRIEF_SYSTEM).not.toMatch(/—/)
    expect(BRIEF_SYSTEM).toMatch(/Out of character:/)
    const m = briefUserMessage(row)
    expect(m).toContain('arr, short lines')
    expect(m).toContain('a grumpy pirate')
  })

  it('writes the brief once, caches it, and rewrites it when the card changes', async () => {
    const d = tmp()
    const f = path.join(d, 'rex.json')
    fs.writeFileSync(f, JSON.stringify(row))
    let calls = 0
    const fake = { messages: { create: async () => { calls++; return { content: [{ type: 'text', text: `Register: gruff ${calls}` }], usage: { input_tokens: 10, output_tokens: 5 } } } } }
    const a = await ensureBrief(fake, f)
    expect(a.cached).toBe(false)
    expect(fs.statSync(path.join(d, 'rex.brief.md')).mode & 0o777).toBe(0o600)
    const b = await ensureBrief(fake, f)
    expect(b.cached).toBe(true)
    expect(calls).toBe(1)
    fs.writeFileSync(f, JSON.stringify({ ...row, persona_expanded: '# VOICE\nnew card' }))
    const c = await ensureBrief(fake, f)
    expect(c.cached).toBe(false)
    expect(calls).toBe(2)
    expect(loadCharacter(f).brief).toBe('Register: gruff 2')
  })

  it('a finished session is judged against the character it played', () => {
    const d = tmp()
    const f = path.join(d, 'rex.json')
    fs.writeFileSync(f, JSON.stringify(row))
    fs.writeFileSync(path.join(d, 'rex.brief.md'), 'Register: gruff')
    const sess = path.join(d, 'sess')
    fs.mkdirSync(sess)
    fs.writeFileSync(path.join(sess, 'meta.json'), JSON.stringify({ companion: 'CaptainRex', characterFile: f }))
    const ch = sessionCharacter(sess)
    expect(ch.name).toBe('Captain Rex')
    expect(ch.brief).toBe('Register: gruff')
    const block = characterBlock(ch)
    expect(block).toContain('arr, short lines')
    expect(block).toContain('<brief>\nRegister: gruff\n</brief>')
    // The app lowercases game chat and the texting setting sets end periods:
    // the judge must not read those as the character's voice.
    expect(block).toMatch(/writes every line in lower case/)
    expect(block).toMatch(/leaves off the period/)
    expect(characterBlock({ ...ch, punctuation: 'deliberate' })).toMatch(/ends every sentence with a period/)
  })
})

describe('judges are character-neutral', () => {
  const ch = { name: 'Captain Rex', card: '# VOICE\narr', brief: 'Register: gruff' }
  const gendered = /\b(she|her|hers|herself)\b/i

  it('convo judge names the character, carries its card and brief, no Sui wording', () => {
    const s = convoSystem(ch)
    expect(s).toContain('Captain Rex')
    expect(s).toContain('<brief>\nRegister: gruff\n</brief>')
    expect(s).not.toMatch(gendered)
    expect(s).not.toMatch(/Sui|clumsy/)
    expect(s).toMatch(/Failed actions, ignored requests and false claims still count as off/)
  })

  it('free-play judge: same, outside the hand-checked Sui examples', () => {
    const s = judgeSystem(ch)
    const head = s.slice(0, s.indexOf('Hand-checked examples'))
    expect(head).toContain('Captain Rex')
    expect(head).not.toMatch(gendered)
    expect(head).not.toMatch(/Sui|clumsy/)
    expect(s).toMatch(/they come from sessions with another companion, Sui/)
    expect(judgeSystem({ ...ch, name: 'Sui' })).not.toMatch(/another companion, Sui/)
  })
})

describe('scorecard character modes', () => {
  it('parses --chars', () => {
    expect(parseChars('fixed')).toEqual({ mode: 'fixed' })
    expect(parseChars(undefined)).toEqual({ mode: 'fixed' })
    expect(parseChars('random:4')).toEqual({ mode: 'random', n: 4 })
    expect(parseChars('random')).toEqual({ mode: 'random', n: 3 })
    expect(() => parseChars('sui')).toThrow()
  })

  it('Latin square: each character plays each script once when counts match', () => {
    const chars = ['a', 'b', 'c']
    const seen = new Set()
    for (let rep = 1; rep <= 3; rep++) for (let si = 0; si < 3; si++) seen.add(`${charForSlot(chars, rep, si)}:${si}`)
    expect(seen.size).toBe(9)
    expect(charForSlot([], 1, 0)).toBe(null)
  })

  const lab = (offs, n) => ({ labels: Array.from({ length: n }, (_, i) => ({ label: i < offs ? 'off' : 'ok', category: i < offs ? 'other' : 'none', severity: i < offs ? 1 : 0, needs: 'reply', by: 'judge' })), usage: {} })
  const rows = (ref, offsA, offsB) => [
    { suite: 'convo', refLabel: ref, id: 'w1', script: 'w', rep: 1, char: { short: 'aaa', name: 'Ann' }, labels: lab(offsA, 10) },
    { suite: 'convo', refLabel: ref, id: 'w2', script: 'w', rep: 2, char: { short: 'bbb', name: 'Bo' }, labels: lab(offsB, 10) },
  ]

  it('reports off-rates per character next to the total', () => {
    const bc = byCharacter(rows('run', 2, 5))
    expect(bc.aaa.convo).toMatchObject({ k: 2, n: 10, sessions: 1 })
    expect(bc.bbb.convo.rate).toBe(0.5)
    expect(byCharacter([{ suite: 'convo', labels: lab(1, 4) }])).toBe(null)
    const sc = computeScorecard(rows('run', 2, 5))
    expect(sc.convo.k).toBe(7)
    expect(Object.keys(sc.byChar)).toEqual(['aaa', 'bbb'])
  })

  it('compare pairs the same characters across arms', () => {
    const A = computeScorecard(rows('A', 4, 4)), B = computeScorecard(rows('B', 1, 6))
    const cmp = compareScorecards(A, B)
    expect(cmp.byChar.aaa.convo.delta).toBeCloseTo(-0.3)
    expect(cmp.byChar.bbb.convo.delta).toBeCloseTo(0.2)
  })
})
