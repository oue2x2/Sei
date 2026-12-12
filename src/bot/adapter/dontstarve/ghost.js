// src/bot/adapter/dontstarve/ghost.js — plain words for ghost mode (261212,
// helper 0.3.5). Shared by the snapshot and the event prompts so both say the
// same thing about what can bring her back.

const REZ_LABEL = Object.freeze({
  touchstone: 'a touch stone',
  effigy: 'your Meat Effigy',
  amulet: 'a Life Giving Amulet on the ground',
  portal: 'the portal',
})

const REVIVED_LABEL = Object.freeze({
  heart: 'a telltale heart',
  touchstone: 'a touch stone',
  effigy: 'your Meat Effigy',
  amulet: 'a Life Giving Amulet',
  watch: 'a Second Chance Watch',
  portal: 'the portal',
  other: 'something in the world',
})

/** The tools a ghost can still use (adapter executeAction refuses the rest). */
export const GHOST_ACTIONS = Object.freeze(new Set(['goTo', 'come', 'follow', 'unfollow', 'revive']))

export const GHOST_REFUSAL = 'you are a ghost: until something revives you, you can only move (goTo, come, follow, unfollow), talk, and haunt your way back (revive)'

/**
 * "a touch stone (40m away), your Meat Effigy", or '' when nothing is known.
 * @param {Array<{k: string, d?: number|null}>} rez
 */
export function rezList(rez) {
  if (!Array.isArray(rez)) return ''
  return rez
    .filter((o) => o && REZ_LABEL[o.k])
    .map((o) => `${REZ_LABEL[o.k]}${Number.isFinite(o.d) && o.k !== 'effigy' ? ` (${Math.round(o.d)}m away)` : ''}`)
    .join(', ')
}

/** Touch stones she knows but cannot use, as a clause ('' when none). */
export function rezBlocked(spent, charging) {
  const s = Number(spent) || 0
  const c = Number(charging) || 0
  const parts = []
  if (s > 0) parts.push(`${s === 1 ? 'the touch stone' : `${s} touch stones`} you already used (each works once for you)`)
  if (c > 0) parts.push(`${c === 1 ? 'a touch stone' : `${c} touch stones`} still recharging`)
  return parts.join(' and ')
}

export function revivedLabel(by) {
  return REVIVED_LABEL[by] ?? REVIVED_LABEL.other
}
