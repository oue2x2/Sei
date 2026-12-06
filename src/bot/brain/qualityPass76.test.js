// 261206 (quality pass 76): check-in repetition.
//
// pass74b combat_night: most repetitive labels were lines she started on
// quiet ticks ("you doing okay down there?", "still here alex", "you still
// with me?", then "you doing alright in there, really?"). Idle turns had no
// record of what she had started or what the player answered. Lines said on
// a quiet turn of her own are now tagged when they are recorded, and the
// idle tick text says staying needs no line of its own.

import { describe, it, expect } from 'vitest'
import { EVENT_GUIDANCE, IDLE_TEAM_TEXT } from './promptLibrary.js'
import { isStartedTrigger } from './orchestrator.js'
import { createConvoMemory } from './convoMemory.js'

const STAY_LINE = 'Staying with them needs no line of its own, since they can see you there.'

describe('idle tick text (261206)', () => {
  const idle = (data) => EVENT_GUIDANCE['sei:idle'](data)
  it('says staying with them needs no line, right after the stay rule', () => {
    const text = idle({ quietMs: 27_000 })
    expect(text).toContain(`when it is day with no mobs near them. ${STAY_LINE} Otherwise act`)
    expect(STAY_LINE).not.toMatch(/[–—?]/)
  })
  it('solo play still costs less than the teammate sentence it drops', () => {
    const solo = idle({ quietMs: 6000, teammates: false })
    const team = idle({ quietMs: 6000, teammates: true })
    expect(team.length - solo.length).toBe(IDLE_TEAM_TEXT.length)
  })
})

describe('isStartedTrigger (261206)', () => {
  it('is true for quiet turns of her own', () => {
    for (const t of ['sei:idle', 'idle', 'sei:loop_end']) expect(isStartedTrigger(t)).toBe(true)
  })
  it('is false for anything she answers', () => {
    for (const t of ['sei:chat_received', 'sei:attacked', 'sei:owner_attacked', 'sei:action_tick', 'sei:death', undefined, null]) {
      expect(isStartedTrigger(t)).toBe(false)
    }
  })
})

describe('convoMemory pushSelf started tag (261206)', () => {
  it('records the tag only when set', () => {
    const m = createConvoMemory()
    m.recentChat.pushSelf('Sui', 'you ok?', { started: true })
    m.recentChat.pushSelf('Sui', 'yep')
    const [a, b] = m.recentChat._internal.selfLines
    expect(a.started).toBe(true)
    expect('started' in b).toBe(false)
  })
})
