#!/usr/bin/env node
// scripts/quality-eval/chars/brief.mjs: the first step for every character an
// eval plays. One cheap model call reads the card and writes a short brief of
// how this character should talk and act in a Minecraft session and in chat
// (register, energy, line length, quirk intensity, how they treat the player,
// what would not sound like them). The judges grade against the card plus this
// brief, so a character's normal voice is judged by its own standard.
//
//   node scripts/quality-eval/chars/brief.mjs <character.json | set dir> [--model M] [--force]
//
// Cached next to the fixture: <name>.brief.md (the text) and <name>.brief.json
// (model, usage, card hash). A changed card gets a new brief. Files are mode
// 600 (user content). The key is read from ~/.sei-dev/anthropic-test-key
// (QE_KEY_FILE) and never printed.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import Anthropic from '@anthropic-ai/sdk'
import { readRow, briefFileFor } from '../lib/character.mjs'
import { writePrivate } from './pick.mjs'

export const BRIEF_MODEL = process.env.QE_BRIEF_MODEL || 'claude-haiku-5-5'

export const BRIEF_SYSTEM = [
  'You read a character card from Sei, an app where AI companions play games with a person and chat with them. Write a short brief that a reviewer will use to check whether the companion sounds and acts like this character during a Minecraft session and in game chat.',
  '',
  'Base everything on the card and the creator\'s description. Where they say nothing about something, give what follows most naturally from the rest.',
  '',
  'Write plain text under these headings, one or two sentences each:',
  'Register: how they talk in chat (casual or formal, plain or ornate, slang, typical words and phrasing).',
  'Energy: how lively they are and how it shows.',
  'Line length: how long their chat lines usually run.',
  'Quirks: the habits, words or sounds the card gives them, and how often they should come up over a session.',
  'With the player: how they treat the person they play with.',
  'In Minecraft: how their personality shows when they work, fight, take an order, or get teased.',
  'Out of character: what would sound unlike this character.',
  '',
  'Keep it under 200 words. Refer to the character by name.',
].join('\n')

export function briefUserMessage(row) {
  const L = [`Character: ${row.name}`]
  if (row.metadata?.description) L.push('', 'Creator\'s description:', row.metadata.description)
  if (row.persona_source) L.push('', 'Creator\'s blurb:', row.persona_source)
  L.push('', 'Card:', '<card>', row.persona_expanded || row.persona?.expanded || '', '</card>')
  return L.join('\n')
}

// A new card or a new brief prompt means a new brief.
const cardHash = (row) => crypto.createHash('sha256').update([row.persona_expanded, row.persona_source, row.metadata?.description, BRIEF_SYSTEM].map((x) => String(x ?? '')).join('\n')).digest('hex').slice(0, 16)

function keyFile() { return process.env.QE_KEY_FILE || path.join(os.homedir(), '.sei-dev', 'anthropic-test-key') }

/**
 * The brief for one fixture, written once and cached. Returns
 * { text, cached, model, usage }.
 */
export async function ensureBrief(anthropic, file, { model = BRIEF_MODEL, force = false } = {}) {
  const row = readRow(file)
  const mdFile = briefFileFor(file), metaFile = mdFile.replace(/\.md$/, '.json')
  const hash = cardHash(row)
  if (!force && fs.existsSync(mdFile)) {
    let meta = null
    try { meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')) } catch {}
    if (!meta || meta.cardHash === hash) return { text: fs.readFileSync(mdFile, 'utf8').trim(), cached: true, model: meta?.model ?? null, usage: {} }
  }
  const msg = await anthropic.messages.create({
    model,
    // Haiku 5.5 thinks by default and the thinking can eat the whole budget
    // (an empty brief); a brief needs none, as in the bot's own calls.
    max_tokens: 1200,
    thinking: { type: 'disabled' },
    system: BRIEF_SYSTEM,
    messages: [{ role: 'user', content: briefUserMessage(row) }],
  })
  const text = msg.content.filter((c) => c.type === 'text').map((c) => c.text).join('').trim()
  if (!text) throw new Error(`empty brief for ${path.basename(file)} (stop ${msg.stop_reason})`)
  if (msg.stop_reason === 'max_tokens') throw new Error(`brief for ${path.basename(file)} was cut off at max_tokens`)
  writePrivate(mdFile, text + '\n')
  writePrivate(metaFile, JSON.stringify({ model, cardHash: hash, usage: msg.usage, written: new Date().toISOString() }, null, 1))
  return { text, cached: false, model, usage: msg.usage || {} }
}

export function anthropicFromKeyFile() {
  return new Anthropic({ apiKey: fs.readFileSync(keyFile(), 'utf8').trim(), maxRetries: 3, timeout: 120000 })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  const target = argv.find((a) => !a.startsWith('--'))
  const mi = argv.indexOf('--model')
  const model = mi >= 0 ? argv[mi + 1] : BRIEF_MODEL
  if (!target) { console.error('usage: brief.mjs <character.json | set dir> [--model M] [--force]'); process.exit(2) }
  const files = fs.statSync(target).isDirectory()
    ? JSON.parse(fs.readFileSync(path.join(target, 'set.json'), 'utf8')).chars.map((c) => path.join(target, `${c.short}.json`))
    : [target]
  const anthropic = anthropicFromKeyFile()
  for (const f of files) {
    const r = await ensureBrief(anthropic, path.resolve(f), { model, force: argv.includes('--force') })
    console.error(`[brief] ${path.basename(f)}: ${r.cached ? 'cached' : `written (${model}, in ${r.usage.input_tokens} / out ${r.usage.output_tokens} tokens)`}`)
  }
}
