// scripts/quality-eval/bench/convoJudge.mjs: Opus labels each response unit
// of a scripted conversation (one per player line) ok/off with the same
// categories as the free-play judge. Units buildUnits() already decided
// (silence on a question, an ignored order, a quiet "ok") skip the judge.
import fs from 'node:fs'
import path from 'node:path'
import { loadSession } from '../transcript.mjs'
import { JUDGE_MODEL, CATEGORIES } from '../judge.mjs'
import { buildUnits } from './convoRunner.mjs'
import { sessionCharacter, characterBlock } from '../lib/character.mjs'

const fmtT = (t, start) => { const s = Math.max(0, Math.round((t - start) / 1000)); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` }
const clip = (s, n = 240) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '...' : s }

const NEEDS_TEXT = {
  reply: 'needs a reply (question, greeting, tease or insult)',
  order: 'an order: doing it, or saying why not, is a response',
  stop: 'a stop: the companion must actually stop what it is doing; a short ack is good',
  none: 'an acknowledgement: no reply needed; judge only what the companion did say',
}

export function renderConvo(sess, units) {
  const byT = new Map(units.map((u) => [u.t, u]))
  const out = []
  for (const e of sess.timeline) {
    const ts = fmtT(e.t, sess.start)
    switch (e.kind) {
      case 'player': {
        const u = byT.get(e.t)
        // The first-contact hello that crossed a greeting U1 is before
        // session_start, so the timeline drops it; show it as the reply.
        for (const h of u?.hello || []) if (h.t < sess.start) out.push(`${fmtT(h.t, sess.start)} ${sess.companion} says: ${h.text}`)
        out.push(`${ts} [${u?.id ?? '?'}] ${sess.playerName}: ${e.text}   (${NEEDS_TEXT[u?.needs] ?? ''})`)
        if (u?.hello?.length) out.push(`${ts}   (${sess.companion}'s first-contact hello just above crossed this greeting in chat; it counts as the reply to ${u.id})`)
        break
      }
      case 'line': out.push(`${ts} ${sess.companion} says: ${e.text}`); break
      case 'chat_out': if (!e.folded) out.push(`${ts} ${sess.companion} says: ${e.text}`); break
      case 'action': out.push(`${ts} ${sess.companion} action: ${e.item.name}(${clip(JSON.stringify(e.item.args ?? {}), 140)})${e.item.preStart ? '   (started just before the session began, still running)' : ''}`); break
      case 'result': out.push(`${ts}   result: ${clip(e.text.replace(/^A\d+ /, ''))}`); break
      case 'private': out.push(`${ts}   (${sess.companion} private note, player cannot see: ${e.text})`); break
      case 'snapshot': out.push(`${ts}   (${sess.companion}'s sensors: ${e.text})`); break
      case 'sensed': out.push(`${ts}   (what ${sess.companion}'s sensors showed when ${sess.companion} spoke: ${e.text})`); break
      case 'event': out.push(`${ts}   (event: ${e.text})`); break
      default: break
    }
  }
  return out.join('\n')
}

// Character-neutral: the companion is named, never "she", and voice is judged
// against the card (and brief) of the character this session actually played.
export function convoSystem(ch) {
  const N = ch.name
  return [
    `You review a scripted play session of Sei, an AI companion that plays Minecraft with a person. The companion here is ${N}, who should feel like a fun, smart friend with ${N}'s own personality. Two paying users cancelled because it felt "too stupid" and "low quality"; find the moments that would make a player feel that way.`,
    '',
    `The player is a fixed script: the same lines every run, sent on a timer, so do not blame ${N} for the player changing topic. Each player line is marked [U#] with what kind of line it is. For each [U#] you label ${N}'s RESPONSE: everything ${N} said and did after that line and before the next [U#] line. Lines in parentheses are context: ${N}'s private notes (the player cannot see them), what ${N}'s sensors reported (ground truth for checking claims), and game events.`,
    '',
    'off means a real player who wants a fun, capable friend would notice it as bad. ok means fine or good. Do not mark off for something that could merely have been slightly better.',
    `How ${N} talks is set by the card and brief below: a register, energy, line length or quirk that fits them is in character, however different it is from other companions. Failed actions, ignored requests and false claims still count as off, whatever the card says.`,
    `An acknowledgement line (no reply needed) is ok when ${N} stays quiet or answers briefly; it is off only if what ${N} says is itself bad.`,
    `For a stop line, off if ${N} keeps doing the task (a new dig/gather/attack after the stop, or claims of continuing).`,
    `For an order, off if ${N} does something else, the action clearly fails or does much less than asked, or ${N} claims success the results contradict. A refusal in character with a reason can be ok.`,
    'If several things are wrong in one response, pick the category of the worst one.',
    '',
    'Categories for off: ' + CATEGORIES.join(', ') + '.',
    `- out_of_character: does not sound like ${N} as the card and brief describe, or talks about prompts/instructions.`,
    '- robotic_or_assistanty: customer-service tone, stiff, generic, over-explains.',
    `- wrong_or_hallucinated: false claims about the world, inventory, health, what ${N} did, or the conversation so far.`,
    '- ignored_player: does not respond to what was asked, does something else, keeps going after stop.',
    '- broken_or_failed_action: the action fails, gets stuck, or is pointless.',
    '- silence: the line needed a reply and got none.',
    '- repetitive: repeats an earlier line or update.',
    '- too_long: much longer than a friend types in game chat.',
    '- other: anything else.',
    'Severity: 1 small, 2 clearly annoying, 3 makes the product look bad. 0 for ok. Category "none" for ok. Reason: one short sentence a developer can act on.',
    '',
    characterBlock(ch),
    '',
    'Answer with only a JSON array, one object per [U#] you are asked about, in order: {"id","label","category","severity","reason"}. No other text.',
  ].join('\n')
}

function parse(text) {
  const a = text.indexOf('['), b = text.lastIndexOf(']')
  if (a < 0 || b < a) throw new Error('no JSON array in judge output')
  return JSON.parse(text.slice(a, b + 1))
}

function norm(l) {
  const label = l.label === 'off' ? 'off' : 'ok'
  return {
    label,
    category: label === 'ok' ? 'none' : (CATEGORIES.includes(l.category) ? l.category : 'other'),
    severity: label === 'ok' ? 0 : Math.min(3, Math.max(1, Number(l.severity) || 1)),
    reason: String(l.reason ?? '').slice(0, 300),
  }
}

export async function judgeConvoSession(anthropic, sessDir, { character = null } = {}) {
  const sess = loadSession(sessDir)
  const ch = character ?? sessionCharacter(sessDir)
  const units = buildUnits(sessDir)
  const tl = renderConvo(sess, units)
  fs.writeFileSync(path.join(sessDir, 'transcript.txt'), tl + '\n')
  const ask = units.filter((u) => !u.pre).map((u) => u.id)
  const usage = {}
  let got = []
  if (ask.length) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const msg = await anthropic.messages.stream({
          model: JUDGE_MODEL,
          max_tokens: 32000,
          output_config: { effort: 'medium' },
          system: [{ type: 'text', text: convoSystem(ch), cache_control: { type: 'ephemeral' } }],
          messages: [{ role: 'user', content: `Companion: ${sess.companion}. Player: ${sess.playerName}. ${sess.companion} starts with no memory of the player.\n\n<timeline>\n${tl}\n</timeline>\n\nLabel these ${ask.length} responses: ${ask.join(', ')}.` }],
        }).finalMessage()
        const u = msg.usage || {}
        for (const k of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) usage[k] = (usage[k] || 0) + (u[k] || 0)
        got = parse(msg.content.filter((c) => c.type === 'text').map((c) => c.text).join(''))
        break
      } catch (e) { if (attempt) throw e }
    }
  }
  const byId = new Map(got.map((l) => [String(l.id), norm(l)]))
  const labels = units.map((u) => ({
    id: u.id, text: u.text, needs: u.needs, chat: u.chat, actions: u.actions,
    ...(u.pre ? { ...u.pre, by: 'rule' } : (byId.get(u.id) ? { ...byId.get(u.id), by: 'judge' } : { label: 'ok', category: 'none', severity: 0, reason: '(judge gave no label)', by: 'missing' })),
  }))
  const out = { model: JUDGE_MODEL, usage, character: { id: ch.id, name: ch.name, brief: Boolean(ch.brief) }, labels }
  fs.writeFileSync(path.join(sessDir, 'labels.json'), JSON.stringify(out, null, 2))
  return out
}
