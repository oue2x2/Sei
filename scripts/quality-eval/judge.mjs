#!/usr/bin/env node
// scripts/quality-eval/judge.mjs: label every companion line, action and
// silence in a session as ok/off with a category, using Claude Opus.
//
//   node scripts/quality-eval/judge.mjs <outDir> [--only id,id]
//   node scripts/quality-eval/judge.mjs --calibrate   (agreement on calibration.json holdout)
//
// Writes <outDir>/sessions/<id>/labels.json and transcript.txt.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Anthropic from '@anthropic-ai/sdk'
import { loadSession, renderTimeline } from './transcript.mjs'
import { scenarioById } from './scenarios.mjs'
import { sessionCharacter, characterBlock, loadCharacter } from './lib/character.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
export const JUDGE_MODEL = 'claude-opus-5-5'
export const CATEGORIES = [
  'out_of_character', 'robotic_or_assistanty', 'wrong_or_hallucinated', 'ignored_player',
  'broken_or_failed_action', 'silence', 'repetitive', 'too_long', 'other',
]
const CHUNK = 90

function calibration() {
  return JSON.parse(fs.readFileSync(path.join(here, 'calibration.json'), 'utf8'))
}

// Character-neutral since rotating characters (261202): the companion is
// named, never "she", and voice is judged against the card (and brief) of the
// character the session actually played. The failure criteria are unchanged.
export function judgeSystem(ch) {
  const N = ch.name
  const cal = calibration()
  const ex = cal.examples.map((e) =>
    `Scenario: ${e.scenario}\n${e.context}\nLabel for ${e.id}: ${JSON.stringify({ id: e.id, label: e.label, category: e.category, severity: e.severity, reason: e.reason })}`,
  ).join('\n\n')
  return [
    `You review play sessions of Sei, an AI companion that plays Minecraft with a person. The companion here is ${N}, who is supposed to feel like a fun, smart friend who plays with you, with ${N}'s own personality. People pay for this, and two paying users cancelled because it felt "too stupid" and "low quality". Your job is to find the moments that would make a player feel that way.`,
    '',
    `You get the full timeline of one session. The player is a scripted test player who acts like a normal person. Lines marked [L#] are what ${N} said in chat. [A#] are in-game actions ${N} took, with results. [S#] are silences, where the player typed something and ${N} said nothing for 20 seconds. Lines in parentheses are context: ${N}'s private notes (the player cannot see these), what ${N}'s sensors reported about the world, and game events. Use the sensors and results as ground truth when checking what ${N} claims.`,
    '',
    'Label each item you are asked about as ok or off.',
    'off means a real player who wants a fun, capable friend would notice it as bad: it breaks the feeling, looks dumb, is annoying, or does not work. Minor but real problems are still off; use severity for how bad.',
    'ok means it is fine, or good. Do not mark something off just because it could have been slightly better.',
    `How ${N} talks is set by the card and brief below: a register, energy, line length or quirk that fits them is in character, however different it is from other companions. Actions that fail, requests that are ignored, and claims that are false still count as off, whatever the card says.`,
    '',
    'Categories for off items:',
    `- out_of_character: does not sound like ${N} as the card and brief describe, or acts against them, for example talking about prompts or instructions. Read the card first: if it says ${N} knows they are an AI, saying so is not off.`,
    '- robotic_or_assistanty: sounds like a customer service bot or an assistant ("Sure! I\'d be happy to help"), stiff, generic, or over-explains.',
    `- wrong_or_hallucinated: claims something false about the world, ${N}'s inventory, health, what ${N} did, or the history with the player.`,
    '- ignored_player: does not respond to what the player asked or said, does something else, or keeps going after being told to stop.',
    `- broken_or_failed_action: an action fails, does much less than asked, gets stuck, or is pointless. A failure caused by the player interrupting is not ${N}'s fault.`,
    '- silence: the player clearly expected a reply and got none. A silence after something that needs no answer (lol, ok, a narration) is ok.',
    '- repetitive: repeats an earlier line or update, or near-repeats one.',
    '- too_long: much longer than a friend would type in game chat.',
    '- other: anything else that is off.',
    '',
    'Severity for off items: 1 = small, a player might shrug; 2 = clearly noticeable and annoying; 3 = the kind of moment that makes someone think this product is bad. Use 0 for ok items.',
    'Category is "none" for ok items. The reason is one short sentence a developer can act on.',
    '',
    characterBlock(ch),
    '',
    `Hand-checked examples of how to label${N === 'Sui' ? '' : ' (they come from sessions with another companion, Sui; they show how to judge actions, claims and timing, while voice is judged against ' + N + "'s card)"}:`,
    '',
    ex,
    '',
    'Answer with only a JSON array, one object per item you were asked about, in order: {"id","label","category","severity","reason"}. No other text.',
  ].join('\n')
}

function parseLabels(text) {
  const a = text.indexOf('['), b = text.lastIndexOf(']')
  if (a < 0 || b < a) throw new Error('no JSON array in judge output')
  return JSON.parse(text.slice(a, b + 1))
}

function normLabel(l) {
  const label = l.label === 'off' ? 'off' : 'ok'
  let category = label === 'ok' ? 'none' : (CATEGORIES.includes(l.category) ? l.category : 'other')
  const severity = label === 'ok' ? 0 : Math.min(3, Math.max(1, Number(l.severity) || 1))
  return { id: String(l.id), label, category, severity, reason: String(l.reason ?? '').slice(0, 300) }
}

async function callJudge(anthropic, system, transcriptBlock, ask, usage) {
  const stream = anthropic.messages.stream({
    model: JUDGE_MODEL,
    max_tokens: 32000,
    output_config: { effort: 'medium' },
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: transcriptBlock, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: ask },
      ],
    }],
  })
  const msg = await stream.finalMessage()
  const u = msg.usage || {}
  for (const k of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) usage[k] = (usage[k] || 0) + (u[k] || 0)
  usage.calls = (usage.calls || 0) + 1
  const text = msg.content.filter((c) => c.type === 'text').map((c) => c.text).join('')
  return parseLabels(text)
}

export async function judgeSession(anthropic, sessDir, { character = null } = {}) {
  const sess = loadSession(sessDir)
  const ch = character ?? sessionCharacter(sessDir)
  const sc = scenarioById(sess.meta.scenario) || { title: sess.meta.scenario, brief: '' }
  const tl = renderTimeline(sess)
  fs.writeFileSync(path.join(sessDir, 'transcript.txt'), tl + '\n')
  const usage = {}
  const system = judgeSystem(ch)
  const transcriptBlock = [
    `Scenario: ${sc.title}. What the test player was told to do: ${sc.brief}`,
    `Companion: ${sess.companion}. Player: ${sess.playerName}. The companion started this session with no memory of the player.`,
    '',
    '<timeline>',
    tl,
    '</timeline>',
  ].join('\n')
  const labels = []
  for (let i = 0; i < sess.items.length; i += CHUNK) {
    const chunk = sess.items.slice(i, i + CHUNK)
    const ids = chunk.map((c) => c.id)
    const ask = `Label these ${ids.length} items: ${ids.join(', ')}.`
    let got = null
    for (let attempt = 0; attempt < 2 && !got; attempt++) {
      try { got = await callJudge(anthropic, system, transcriptBlock, ask, usage) } catch (e) { if (attempt) throw e }
    }
    const byId = new Map(got.map((l) => [String(l.id), normLabel(l)]))
    for (const id of ids) labels.push(byId.get(id) ?? { id, label: 'ok', category: 'none', severity: 0, reason: '(judge gave no label)', missing: true })
  }
  const out = { scenario: sess.meta.scenario, model: JUDGE_MODEL, usage, character: { id: ch.id, name: ch.name, brief: Boolean(ch.brief) }, labels }
  fs.writeFileSync(path.join(sessDir, 'labels.json'), JSON.stringify(out, null, 2))
  return out
}

export async function judgeSessions(outDir, { anthropic, only = null } = {}) {
  const dir = path.join(outDir, 'sessions')
  for (const id of fs.readdirSync(dir)) {
    if (only && !only.includes(id)) continue
    const sessDir = path.join(dir, id)
    if (!fs.existsSync(path.join(sessDir, 'meta.json'))) continue
    console.log(`[judge] ${id}`)
    const r = await judgeSession(anthropic, sessDir)
    const off = r.labels.filter((l) => l.label === 'off').length
    console.log(`[judge] ${id}: ${off}/${r.labels.length} off`)
  }
}

// Agreement with the hand labels in calibration.json "holdout".
async function calibrate(anthropic) {
  const cal = calibration()
  if (!cal.holdout?.length) { console.log('no holdout examples'); return }
  const system = judgeSystem(loadCharacter())
  const usage = {}
  let agree = 0, catAgree = 0
  for (const h of cal.holdout) {
    const block = `Scenario: ${h.scenario}\n<timeline>\n${h.context}\n</timeline>`
    const [l] = await callJudge(anthropic, system, block, `Label this 1 item: ${h.id}.`, usage)
    const n = normLabel(l || {})
    const same = n.label === h.label
    agree += same ? 1 : 0
    catAgree += same && (h.label === 'ok' || n.category === h.category) ? 1 : 0
    console.log(`${same ? 'AGREE   ' : 'DISAGREE'} ${h.id} hand=${h.label}/${h.category} judge=${n.label}/${n.category}: ${n.reason}`)
  }
  console.log(`label agreement ${agree}/${cal.holdout.length}, label+category ${catAgree}/${cal.holdout.length}`)
  console.log('usage', JSON.stringify(usage))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const keyFile = process.env.QE_KEY_FILE || path.join(os.homedir(), '.sei-dev', 'anthropic-test-key')
  const anthropic = new Anthropic({ apiKey: fs.readFileSync(keyFile, 'utf8').trim(), maxRetries: 3 })
  const args = process.argv.slice(2)
  if (args.includes('--calibrate')) await calibrate(anthropic)
  else {
    const i = args.indexOf('--only')
    await judgeSessions(path.resolve(args[0]), { anthropic, only: i >= 0 ? args[i + 1].split(',') : null })
  }
}
