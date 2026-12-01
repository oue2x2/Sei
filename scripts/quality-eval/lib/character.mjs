// scripts/quality-eval/lib/character.mjs: one character fixture as the eval
// uses it. A fixture is a cloud `characters` row saved as JSON (the object, or
// a one-element array as the Supabase query returned it) OUTSIDE the repo:
// the fixed set under ~/suisei/eval/characters, rotating user characters under
// ~/suisei/eval/characters/rotating/<date>/<set>/ (chars/pick.mjs). A cached
// brief (chars/brief.mjs) sits next to it as <file>.brief.md.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { foldLatin } from '../../../src/bot/names.js'

export const DEFAULT_CHARACTER_FILE = path.join(os.homedir(), 'suisei', 'eval', 'characters', 'sui.json')

/** The character file a process plays when nothing more specific is given. */
export function defaultCharacterFile() {
  return process.env.QE_CHARACTER || DEFAULT_CHARACTER_FILE
}

export function readRow(file) {
  let row = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (Array.isArray(row)) row = row[0]
  return row
}

// Mirror of effectiveMcUsername (src/shared/characterSchema.ts): the in-game
// name is character.username, else the display name, accents folded, sanitized
// to MC rules. Names under 3 characters are padded for the local server.
export function mcName(row) {
  if (row.username) return row.username
  const s = foldLatin(row.name ?? '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 16)
  return s.length >= 3 ? s : `${s}_sei`.slice(0, 16)
}

/**
 * What a scripted player would call the character in chat: the first word of
 * the display name, lower case, accents folded ("hey sui"). Falls back to the
 * in-game name.
 */
export function callName(row) {
  const first = foldLatin(String(row.name ?? '')).trim().split(/\s+/)[0] ?? ''
  const s = first.replace(/[^A-Za-z0-9_'-]/g, '')
  return (s || mcName(row)).toLowerCase()
}

export function briefFileFor(file) {
  return file.replace(/\.json$/, '') + '.brief.md'
}

export function readBrief(file) {
  try { return fs.readFileSync(briefFileFor(file), 'utf8').trim() || null } catch { return null }
}

/** Everything the harness and the judges need about one character file. */
export function loadCharacter(file = defaultCharacterFile()) {
  const row = readRow(file)
  return {
    file,
    id: row.id ?? null,
    name: row.name || mcName(row),
    botName: mcName(row),
    callName: callName(row),
    card: row.persona_expanded || row.persona?.expanded || '',
    punctuation: row.metadata?.punctuation === 'deliberate' ? 'deliberate' : 'casual',
    brief: readBrief(file),
  }
}

/**
 * What the app does to every game-chat line, whoever the character is: the
 * bot lowercases each line (an all-caps word stays as emphasis; orchestrator
 * postProcessSay), and the texting setting (character metadata.punctuation)
 * drops or keeps the period at the end of a sentence. A judge reading the
 * card alone took a precise, well-punctuated character's lowercase lines as
 * out of character (smoke 261202).
 */
export function chatRenderingNote(ch) {
  const N = ch.name
  const end = ch.punctuation === 'deliberate'
    ? `${N}'s texting setting ends every sentence with a period, on purpose`
    : `${N}'s texting setting leaves off the period at the end of a sentence`
  return `In Minecraft chat the app writes every line in lower case (an all-caps word stays as emphasis), and ${end}. So capitals and end-of-sentence periods in game chat come from the app; read ${N}'s register from word choice, rhythm, length and attitude.`
}

/**
 * The character block both judges put in their system prompt: the card, and
 * the brief when one was written. Neutral wording, the character's own name.
 */
export function characterBlock(ch) {
  const L = [
    `The companion in this session is ${ch.name}. ${ch.name}'s card below defines who they are and how they talk; judge voice and character against it, not against any other companion.`,
  ]
  if (ch.brief) {
    L.push(`The brief after the card was written from the card beforehand. It sums up how ${ch.name} should sound in a Minecraft session and in chat; use it as your reading of the card.`)
  }
  L.push(chatRenderingNote(ch))
  L.push('', `${ch.name}'s card:`, '<persona>', ch.card || '(card unavailable)', '</persona>')
  if (ch.brief) L.push('', `Brief for ${ch.name}:`, '<brief>', ch.brief, '</brief>')
  return L.join('\n')
}

/**
 * The character a finished session played: meta.json records the file since
 * rotating characters; older sessions fall back to QE_CHARACTER / sui.json.
 */
export function sessionCharacter(sessDir) {
  let meta = {}
  try { meta = JSON.parse(fs.readFileSync(path.join(sessDir, 'meta.json'), 'utf8')) } catch {}
  const file = meta.characterFile && fs.existsSync(meta.characterFile) ? meta.characterFile : defaultCharacterFile()
  try { return loadCharacter(file) } catch { return { file, id: null, name: meta.companion || 'the companion', botName: meta.companion || null, callName: null, card: '', punctuation: 'casual', brief: null } }
}
