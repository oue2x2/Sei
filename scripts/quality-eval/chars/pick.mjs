#!/usr/bin/env node
// scripts/quality-eval/chars/pick.mjs: pick N random USER-MADE characters for
// a quality eval, so fixes are checked on characters they were not tuned on.
//
//   node scripts/quality-eval/chars/pick.mjs --n 3 [--seed S] [--exclude-ledger FILE]
//        [--fresh-days 14] [--any-language] [--purpose eval|compare|tune|persona]
//        [--label TEXT] [--no-ledger] [--date YYYY-MM-DD]
//
// Prints the set dir. Rows come from the cloud `characters` table, READ ONLY
// (the Supabase Management API read-only role through ~/suisei/bin/ops-alerts.py
// supa(), SELECT only; QE_OPS_ALERTS overrides the path). Never writes to the
// table.
//
// Eligible: not an official character (DEFAULT_CHARACTERS_OWNER), owner not in
// deletion_queue, moderation clean, a real card (persona_expanded with
// "# VOICE", > 400 chars) and a persona_source blurb, English unless
// --any-language (the scripted player writes English). Characters used in the
// last 30 days are preferred, one per owner, and the picks are spread over
// temperaments (a rough keyword read of the blurb and the VOICE section).
//
// Output (user content, PRIVATE, never in a repo): the set dir
// ~/suisei/eval/characters/rotating/<date>/s<seed>-n<N>/ (mode 700) with one
// fixture per character, <short_id>.json (mode 600, the shape the companion
// harness reads), and set.json. A set that already exists is reused as is, so
// both arms of a compare and a rerun play the same characters.
//
// Ledger (~/suisei/eval/characters/ledger.jsonl, mode 600): one line per pick
// or tuning record. --exclude-ledger drops every character a fix was TUNED on
// (purpose "tune", forever) and every character any run used in the last
// --fresh-days days. Record the characters a fix was tuned on with
//   node scripts/quality-eval/chars/pick.mjs --mark-tune <set dir or id,id> --label pass72
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mcName } from '../lib/character.mjs'

export const OFFICIAL_OWNER = '571634bd-0f6d-4835-bef2-06fd7f449a3d' // src/shared/defaultCharacters.ts DEFAULT_CHARACTERS_OWNER
export const EVAL_CHARS_DIR = process.env.QE_CHARS_DIR || path.join(os.homedir(), 'suisei', 'eval', 'characters')
export const ROTATING_DIR = path.join(EVAL_CHARS_DIR, 'rotating')
export const LEDGER_FILE = process.env.QE_CHAR_LEDGER || path.join(EVAL_CHARS_DIR, 'ledger.jsonl')
const OPS_ALERTS = process.env.QE_OPS_ALERTS || path.join(os.homedir(), 'suisei', 'bin', 'ops-alerts.py')
const SALT_FILE = path.join(EVAL_CHARS_DIR, '.owner-salt')

// ── pure helpers (unit tested) ──────────────────────────────────────────

/** mulberry32: a small seeded generator, same seed = same picks. */
export function seeded(seed) {
  let a = (typeof seed === 'number' ? seed : hashSeed(String(seed))) >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function hashSeed(s) {
  return [...s].reduce((a, c) => (Math.imul(a, 31) + c.charCodeAt(0)) >>> 0, 7)
}

export function shuffled(xs, rand) {
  const a = [...xs]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

// A rough temperament read, only to spread the picks; the brief is what the
// judge uses. Whole words in the blurb + VOICE section, most hits wins.
export const TEMPERAMENTS = {
  energetic: ['energetic', 'hyper', 'bubbly', 'excitable', 'enthusiastic', 'loud', 'chaotic', 'playful', 'cheerful', 'upbeat', 'peppy'],
  calm: ['calm', 'gentle', 'quiet', 'serene', 'patient', 'stoic', 'laid-back', 'chill', 'mellow', 'soft-spoken', 'reserved'],
  shy: ['shy', 'timid', 'nervous', 'anxious', 'awkward', 'flustered', 'insecure', 'stutters'],
  sharp: ['sarcastic', 'snarky', 'sassy', 'witty', 'teasing', 'cocky', 'smug', 'arrogant', 'tsundere', 'grumpy', 'blunt', 'rude'],
  dark: ['cold', 'brooding', 'mysterious', 'dark', 'edgy', 'menacing', 'cynical', 'melancholy', 'gloomy'],
  warm: ['kind', 'caring', 'sweet', 'warm', 'protective', 'loving', 'nurturing', 'supportive', 'affectionate'],
  formal: ['formal', 'polite', 'proper', 'elegant', 'noble', 'refined', 'dignified', 'eloquent', 'courteous'],
}

export function temperamentOf(text) {
  const t = String(text ?? '').toLowerCase()
  let best = 'plain', bestN = 0
  for (const [tag, words] of Object.entries(TEMPERAMENTS)) {
    let n = 0
    for (const w of words) {
      const m = t.match(new RegExp(`(^|[^a-z-])${w.replace(/-/g, '\\-')}([^a-z-]|$)`, 'g'))
      if (m) n += m.length
    }
    if (n > bestN) { best = tag; bestN = n }
  }
  return best
}

/** The VOICE section of a card (where register and quirks live). */
export function voiceSection(card) {
  const m = /#\s*VOICE\b([\s\S]*?)(?=\n#\s*[A-Z]|$)/.exec(String(card ?? ''))
  return m ? m[1] : ''
}

/**
 * Ids the ledger rules out: tuned-on characters forever, any other use within
 * freshDays. Bad lines are skipped.
 */
export function ledgerExclusions(lines, { freshDays = 14, now = Date.now() } = {}) {
  const out = new Set()
  for (const ln of lines) {
    let e
    try { e = typeof ln === 'string' ? JSON.parse(ln) : ln } catch { continue }
    if (!e || !Array.isArray(e.ids)) continue
    const age = (now - Date.parse(e.ts ?? 0)) / 86400000
    if (e.purpose === 'tune' || (Number.isFinite(age) && age <= freshDays)) for (const id of e.ids) out.add(id)
  }
  return out
}

/**
 * True when `id` is in the exclusion set. --mark-tune takes the 8-char short
 * ids the reports print as well as full UUIDs, so a recorded id that is a
 * prefix of `id` (8+ chars) also counts. Before 261207 a tune record of short
 * ids never matched, and a "held-out" compare reused the tuned-on set.
 */
export function isExcluded(set, id) {
  if (!id) return false
  if (set.has(id)) return true
  for (const x of set) if (typeof x === 'string' && x.length >= 8 && id.startsWith(x)) return true
  return false
}

/**
 * Shortlist from the metadata pool: seeded shuffle, excluded ids out, one per
 * owner, "used in the last 30 days" first. Returns up to `size` rows.
 */
export function shortlist(pool, { size, seed, exclude = new Set() }) {
  const rand = seeded(seed)
  const order = shuffled(pool.filter((r) => !isExcluded(exclude, r.id)), rand)
  const recent = order.filter((r) => r.recent), rest = order.filter((r) => !r.recent)
  const seen = new Set(), out = []
  for (const r of [...recent, ...rest]) {
    if (seen.has(r.owner)) continue
    seen.add(r.owner)
    out.push(r)
    if (out.length >= size) break
  }
  return out
}

/**
 * Pick n from a shortlist (in its order) so temperaments differ: first one
 * per temperament, then fill from what is left.
 */
export function spreadPick(cands, n) {
  const used = new Set(), out = []
  for (const c of cands) { if (out.length >= n) break; if (!used.has(c.temperament)) { used.add(c.temperament); out.push(c) } }
  for (const c of cands) { if (out.length >= n) break; if (!out.includes(c)) out.push(c) }
  return out
}

/**
 * In-game names for a set: the character's own effective name, made unique
 * within the set and never the test player's name.
 */
export function assignUsernames(rows, player = process.env.QE_PLAYER || 'Alex') {
  const taken = new Set([player.toLowerCase()])
  return rows.map((r) => {
    const base = mcName({ ...r, username: r.username || null })
    let name = base, i = 2
    while (taken.has(name.toLowerCase())) name = `${base.slice(0, 14)}${i++}`
    taken.add(name.toLowerCase())
    return name
  })
}

/** The fixture the companion harness reads (same shape as sui.json). */
export function fixtureFromRow(row, { username, ownerHash, temperament }) {
  const metadata = {}
  for (const k of ['punctuation', 'description', 'language']) if (row[k] != null) metadata[k] = row[k]
  return {
    id: row.id, name: row.name, username, kind: row.kind ?? null,
    persona_source: row.persona_source, persona_expanded: row.persona_expanded, metadata,
    eval: { owner_hash: ownerHash, temperament, short_id: row.id.slice(0, 8), picked_at: new Date().toISOString() },
  }
}

// ── private files ───────────────────────────────────────────────────────

export function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
}

export function writePrivate(file, text) {
  ensurePrivateDir(path.dirname(file))
  const fd = fs.openSync(file, 'w', 0o600)
  try { fs.writeSync(fd, text) } finally { fs.closeSync(fd) }
  fs.chmodSync(file, 0o600)
}

export function appendLedger(entry, file = LEDGER_FILE) {
  ensurePrivateDir(path.dirname(file))
  const fd = fs.openSync(file, 'a', 0o600)
  try { fs.writeSync(fd, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n') } finally { fs.closeSync(fd) }
  fs.chmodSync(file, 0o600)
}

function readLedger(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) } catch { return [] }
}

function ownerHash(owner) {
  if (!fs.existsSync(SALT_FILE)) writePrivate(SALT_FILE, crypto.randomBytes(16).toString('hex'))
  const salt = fs.readFileSync(SALT_FILE, 'utf8').trim()
  return crypto.createHash('sha256').update(salt + owner).digest('hex').slice(0, 12)
}

/** A finished set: { dir, seed, n, chars: [{ short, id, name, botName, temperament, file }] }. */
export function loadSet(dir) {
  const s = JSON.parse(fs.readFileSync(path.join(dir, 'set.json'), 'utf8'))
  return { ...s, dir, chars: s.chars.map((c) => ({ ...c, file: path.join(dir, `${c.short}.json`) })) }
}

// ── cloud (read only) ───────────────────────────────────────────────────

const PY_SUPA = [
  'import importlib.util, json, sys',
  's = importlib.util.spec_from_file_location("oa", sys.argv[1])',
  'oa = importlib.util.module_from_spec(s); s.loader.exec_module(oa)',
  'print(json.dumps(oa.supa(sys.stdin.read())))',
].join('\n')

export function supaSelect(sql) {
  if (!/^\s*select\b/i.test(sql)) throw new Error('read only: SELECT statements only')
  const out = execFileSync('python3', ['-I', '-c', PY_SUPA, OPS_ALERTS], { input: sql, encoding: 'utf8', maxBuffer: 64 << 20, timeout: 120000 })
  return JSON.parse(out)
}

const uuidList = (ids) => ids.map((id) => { if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('bad id'); return `'${id}'` }).join(',')

function fetchPool({ anyLanguage }) {
  const lang = anyLanguage ? '' : (
    " and coalesce(metadata->>'language','') <> 'zh'" +
    " and length(regexp_replace(persona_source, '[^ -~[:space:]]', '', 'g')) > 0.9 * length(persona_source)" +
    " and length(regexp_replace(persona_expanded, '[^ -~[:space:]]', '', 'g')) > 0.95 * length(persona_expanded)")
  const rows = supaSelect(
    "select id::text id, owner::text owner, updated_at > now() - interval '30 days' recent " +
    'from public.characters ' +
    `where owner <> '${OFFICIAL_OWNER}' ` +
    "and coalesce(moderation_status,'clean') = 'clean' " +
    "and length(coalesce(persona_source,'')) > 20 " +
    "and length(coalesce(persona_expanded,'')) > 400 " +
    "and persona_expanded like '%# VOICE%'" + lang)
  const active = new Set(supaSelect(
    "select distinct user_id::text user_id from public.ledger_consumption where deducted_at > now() - interval '30 days'").map((r) => r.user_id))
  const gone = new Set(supaSelect('select distinct user_id::text user_id from public.deletion_queue').map((r) => r.user_id))
  return rows.filter((r) => !gone.has(r.owner)).map((r) => ({ ...r, recent: Boolean(r.recent) || active.has(r.owner) }))
}

function fetchRows(ids, fields) {
  return supaSelect(`select ${fields} from public.characters where id in (${uuidList(ids)})`)
}

// ── pick ────────────────────────────────────────────────────────────────

export function setDirFor({ date, seed, n, anyLanguage }) {
  return path.join(ROTATING_DIR, date, `s${seed}-n${n}${anyLanguage ? '-any' : ''}`)
}

/**
 * Pick (or reuse) a rotating set. Returns loadSet() of it. `ledger` false =
 * do not record the pick (dry runs, tests).
 */
export function pickCharacters({ n = 3, seed, date = new Date().toISOString().slice(0, 10), excludeLedger = null, freshDays = 14, anyLanguage = false, purpose = 'eval', label = null, ledger = true, log = () => {} } = {}) {
  if (seed == null || seed === '') seed = hashSeed(date) % 100000
  seed = Number.isFinite(Number(seed)) ? Number(seed) : hashSeed(String(seed)) % 100000
  // Reuse the day's set (both arms of a compare, reruns) unless it holds a
  // character a fix has since been tuned on; then pick a new set beside it.
  const tuned = excludeLedger ? ledgerExclusions(readLedger(excludeLedger), { freshDays: -1 }) : new Set()
  let dir
  for (let k = 1; ; k++) {
    dir = setDirFor({ date, seed, n, anyLanguage }) + (k > 1 ? `-r${k}` : '')
    if (!fs.existsSync(path.join(dir, 'set.json'))) break
    const s = loadSet(dir)
    if (s.chars.some((c) => isExcluded(tuned, c.id))) { log(`set ${dir} holds a tuned-on character, not reused`); continue }
    log(`reusing set ${dir}`)
    if (ledger) appendLedger({ purpose, label, set: dir, ids: s.chars.map((c) => c.id), reused: true })
    return s
  }
  const exclude = excludeLedger ? ledgerExclusions(readLedger(excludeLedger), { freshDays }) : new Set()
  const pool = fetchPool({ anyLanguage })
  log(`pool ${pool.length} eligible (${pool.filter((r) => r.recent).length} used in 30d), ${exclude.size} excluded by the ledger`)
  const short = shortlist(pool, { size: Math.max(8, n * 6), seed, exclude })
  if (short.length < n) throw new Error(`only ${short.length} eligible characters left after exclusions`)
  // Temperament from the blurb + VOICE section of the shortlist only.
  const snippets = new Map(fetchRows(short.map((r) => r.id),
    "id::text id, left(persona_source, 600) src, substr(persona_expanded, position('# VOICE' in persona_expanded), 900) voice").map((r) => [r.id, r]))
  const cands = short.map((r) => ({ ...r, temperament: temperamentOf(`${snippets.get(r.id)?.src ?? ''}\n${voiceSection(snippets.get(r.id)?.voice ?? '')}`) }))
  const picks = spreadPick(cands, n)
  const full = new Map(fetchRows(picks.map((p) => p.id),
    "id::text id, name, username, kind, persona_source, persona_expanded, metadata->>'punctuation' punctuation, " +
    "metadata->>'description' description, metadata->>'language' language").map((r) => [r.id, r]))
  const rows = picks.map((p) => full.get(p.id))
  const names = assignUsernames(rows)
  ensurePrivateDir(dir)
  const chars = rows.map((row, i) => {
    const fx = fixtureFromRow(row, { username: names[i], ownerHash: ownerHash(picks[i].owner), temperament: picks[i].temperament })
    writePrivate(path.join(dir, `${fx.eval.short_id}.json`), JSON.stringify(fx, null, 1))
    return { short: fx.eval.short_id, id: row.id, name: row.name, botName: names[i], temperament: picks[i].temperament }
  })
  writePrivate(path.join(dir, 'set.json'), JSON.stringify({ seed, n, date, anyLanguage, excludeLedger, freshDays, poolSize: pool.length, created: new Date().toISOString(), chars }, null, 1))
  if (ledger) appendLedger({ purpose, label, set: dir, ids: chars.map((c) => c.id) })
  log(`picked ${chars.map((c) => `${c.name} (${c.short}, ${c.temperament})`).join(', ')}`)
  return loadSet(dir)
}

// ── CLI ─────────────────────────────────────────────────────────────────

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d }
  const flag = (k) => argv.includes(`--${k}`)
  const log = (m) => console.error(`[pick] ${m}`)
  try {
    const mark = opt('mark-tune', null)
    if (mark) {
      const ids = fs.existsSync(path.join(mark, 'set.json')) ? loadSet(mark).chars.map((c) => c.id) : mark.split(',').filter(Boolean)
      appendLedger({ purpose: 'tune', label: opt('label', null), ids })
      log(`recorded ${ids.length} tuning character(s) in ${LEDGER_FILE}`)
    } else {
      const s = pickCharacters({
        n: Number(opt('n', 3)), seed: opt('seed', null), date: opt('date', undefined),
        excludeLedger: flag('exclude-ledger') ? (opt('exclude-ledger', '').startsWith('--') || !opt('exclude-ledger', '') ? LEDGER_FILE : opt('exclude-ledger')) : null,
        freshDays: Number(opt('fresh-days', 14)), anyLanguage: flag('any-language'),
        purpose: opt('purpose', 'eval'), label: opt('label', null), ledger: !flag('no-ledger'), log,
      })
      console.log(s.dir)
    }
  } catch (e) { console.error(`[pick] ${e.message}`); process.exit(1) }
}
