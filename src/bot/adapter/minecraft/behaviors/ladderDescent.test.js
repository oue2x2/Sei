// 261212: going down a ladder, forward is let go so she slides instead of
// climbing back up.
import { describe, it, expect } from 'vitest'
import { Vec3 } from 'vec3'
import { installLadderDescent, routeGoesDownHere } from './ladderDescent.js'

function world({ pos, feet = 'ladder', moving = true }) {
  const handlers = {}
  const controls = []
  const bot = {
    entity: { position: pos },
    pathfinder: { isMoving: () => moving },
    blockAt: (p) => ({ name: p.x === 9 && p.z === 0 ? feet : 'air' }),
    setControlState: (k, v) => controls.push([k, v]),
    on: (ev, fn) => { (handlers[ev] ??= []).push(fn) },
    off: (ev, fn) => { handlers[ev] = (handlers[ev] ?? []).filter((f) => f !== fn) },
  }
  const emit = (ev, ...a) => { for (const f of [...(handlers[ev] ?? [])]) f(...a) }
  return { bot, controls, emit, handlers }
}
const DOWN = { path: [{ x: 9.5, y: 59, z: 0.5 }, { x: 9.5, y: 58, z: 0.5 }, { x: 8.5, y: 55, z: 0.5 }] }
const UP = { path: [{ x: 9.5, y: 61, z: 0.5 }, { x: 9.5, y: 62, z: 0.5 }, { x: 10.5, y: 64, z: 0.5 }] }

describe('routeGoesDownHere', () => {
  it('needs a node lower down in her own column', () => {
    expect(routeGoesDownHere(DOWN.path, new Vec3(9.49, 60.4, 0.5))).toBe(true)
    expect(routeGoesDownHere(UP.path, new Vec3(9.49, 60.4, 0.5))).toBe(false)
    expect(routeGoesDownHere(UP.path, new Vec3(9.49, 62.6, 0.5))).toBe(false) // nodes she climbed past are below her
    expect(routeGoesDownHere(DOWN.path, new Vec3(9.5, 58.3, 0.5))).toBe(false) // the last ladder node: step off
    expect(routeGoesDownHere(DOWN.path, new Vec3(7.5, 60.4, 0.5))).toBe(false)
  })
})

describe('installLadderDescent', () => {
  it('lets go of forward on the way down', () => {
    const { bot, controls, emit } = world({ pos: new Vec3(9.51, 60.4, 0.5) })
    installLadderDescent(bot)
    emit('path_update', DOWN)
    emit('physicsTick')
    expect(controls).toContainEqual(['forward', false])
  })
  it('leaves the climb up, a plain walk, and a standing bot alone', () => {
    for (const w of [
      { pos: new Vec3(9.51, 60.4, 0.5), path: UP },
      { pos: new Vec3(9.51, 60.4, 0.5), path: DOWN, feet: 'air' },
      { pos: new Vec3(9.51, 60.4, 0.5), path: DOWN, moving: false },
      { pos: new Vec3(9.95, 60.4, 0.5), path: DOWN }, // not on the ladder line yet
    ]) {
      const { bot, controls, emit } = world(w)
      installLadderDescent(bot)
      emit('path_update', w.path)
      emit('physicsTick')
      expect(controls).toEqual([])
    }
  })
  it('dispose takes the listeners off', () => {
    const { bot, handlers } = world({ pos: new Vec3(9.5, 60, 0.5) })
    installLadderDescent(bot)()
    expect(handlers.physicsTick).toEqual([])
    expect(handlers.path_update).toEqual([])
  })
})
