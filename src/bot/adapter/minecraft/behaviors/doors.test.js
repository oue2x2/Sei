// 261212 (deep sweep): doors and gates are walked through, and the ones a
// walk opened are closed behind her.
import { describe, it, expect, vi } from 'vitest'
import { Vec3 } from 'vec3'
import { passDoors, installDoorManners, isPassableDoor, fixDoorNodes, CLOSE_GIVE_UP_MS } from './doors.js'

const blk = (name, p = {}) => ({ name, getProperties: () => p })

function movements(block) {
  return {
    openable: new Set(),
    canOpenDoors: false,
    getBlock: () => ({ ...block, getProperties: block.getProperties, safe: false, physical: true, openable: false }),
  }
}
const bot = { registry: { blocksArray: [{ id: 1, name: 'oak_door' }, { id: 2, name: 'iron_door' }, { id: 3, name: 'oak_fence_gate' }, { id: 4, name: 'stone' }] } }

describe('passDoors', () => {
  it('knows which doors a hand opens', () => {
    expect(isPassableDoor('oak_door')).toBe(true)
    expect(isPassableDoor('bamboo_fence_gate')).toBe(true)
    expect(isPassableDoor('iron_door')).toBe(false)
    expect(isPassableDoor('oak_trapdoor')).toBe(false)
  })
  it('turns door opening on and lists wooden doors and gates, not iron', () => {
    const m = passDoors(bot, movements(blk('stone')))
    expect(m.canOpenDoors).toBe(true)
    expect([...m.openable].sort()).toEqual([1, 3])
  })
  it('an open door or gate is a cell to walk through', () => {
    for (const name of ['oak_door', 'oak_fence_gate']) {
      const b = passDoors(bot, movements(blk(name, { open: true, half: 'lower' }))).getBlock()
      expect(b.safe).toBe(true)
      expect(b.physical).toBe(false)
      expect(b.openable).toBe(false)
    }
  })
  it('a closed door is opened (lower half) with its upper half as head room', () => {
    const lower = passDoors(bot, movements(blk('oak_door', { open: false, half: 'lower' }))).getBlock()
    expect(lower.safe).toBe(false)
    expect(lower.openable).toBe(true)
    const upper = passDoors(bot, movements(blk('oak_door', { open: false, half: 'upper' }))).getBlock()
    expect(upper.safe).toBe(true)
  })
  it('iron doors and other blocks are left as they were', () => {
    const iron = passDoors(bot, movements(blk('iron_door', { open: true }))).getBlock()
    expect(iron.safe).toBe(false)
    expect(iron.physical).toBe(true)
  })
})

describe('installDoorManners', () => {
  function world() {
    const handlers = {}
    const door = { name: 'oak_door', position: new Vec3(5, 64, 0), open: false, getProperties() { return { open: this.open } } }
    const b = {
      entity: { position: new Vec3(4.5, 64, 0.5) },
      entities: {},
      pathfinder: { isMoving: () => true },
      blockAt: () => door,
      activateBlock: vi.fn(async () => { door.open = !door.open }),
      on: (ev, fn) => { handlers[ev] = fn },
      handlers,
      off: () => {},
    }
    b.entities[1] = b.entity
    const ticks = async (n) => { for (let i = 0; i < n; i++) handlers.physicsTick(); await new Promise((r) => setTimeout(r, 0)) }
    return { b, door, ticks }
  }

  it('closes a door the walk opened once she is past it', async () => {
    const { b, door, ticks } = world()
    installDoorManners(b)
    await b.activateBlock(door)
    expect(door.open).toBe(true)
    await ticks(10) // still in the doorway
    expect(door.open).toBe(true)
    b.entity.position = new Vec3(8, 64, 0.5)
    await ticks(10)
    expect(door.open).toBe(false)
  })

  it('waits while someone stands in the doorway', async () => {
    const { b, door, ticks } = world()
    installDoorManners(b)
    await b.activateBlock(door)
    b.entity.position = new Vec3(8, 64, 0.5)
    b.entities[2] = { position: new Vec3(5.5, 64, 0.5), type: 'player', username: 'Alex' }
    await ticks(10)
    expect(door.open).toBe(true)
    delete b.entities[2]
    await ticks(10)
    expect(door.open).toBe(false)
  })

  it('leaves alone a door opened while standing still (the model used it)', async () => {
    const { b, door, ticks } = world()
    b.pathfinder.isMoving = () => false
    installDoorManners(b)
    await b.activateBlock(door)
    b.entity.position = new Vec3(8, 64, 0.5)
    await ticks(10)
    expect(door.open).toBe(true)
    expect(CLOSE_GIVE_UP_MS).toBeGreaterThan(0)
  })
})

describe('fixDoorNodes', () => {
  it('puts a node the pathfinder lifted onto the door panel back in the doorway', () => {
    const b = { blockAt: (p) => (p.x === 8 && p.y === 64 && p.z === 0 ? blk('oak_door', { open: true, half: 'lower' }) : blk('stone')) }
    const path = [{ x: 7.5, y: 64, z: 0.5 }, { x: 8.55, y: 65, z: 0.3 }, { x: 9.5, y: 64, z: 0.5 }]
    fixDoorNodes(b, path)
    expect(path[1]).toEqual({ x: 8.5, y: 64, z: 0.5 })
    expect(path[0]).toEqual({ x: 7.5, y: 64, z: 0.5 })
    expect(path[2]).toEqual({ x: 9.5, y: 64, z: 0.5 })
  })
})

describe('resting in a doorway', () => {
  it('takes one more step through instead of holding the door', async () => {
    const { installDoorManners: install, DOORWAY_REST_MS } = await import('./doors.js')
    const { Vec3: V } = await import('vec3')
    const handlers = {}
    const controls = []
    const door = { name: 'oak_door', boundingBox: 'block', getProperties: () => ({ open: true, half: 'lower' }) }
    const bot = {
      entity: { position: new V(8.3, -60, 0.5), yaw: -Math.PI / 2 }, // facing +x
      entities: {},
      pathfinder: { isMoving: () => false },
      activateBlock: async () => {},
      blockAt: (p) => (p.x === 8 && p.z === 0 && p.y === -60 ? door : { name: p.y < -60 ? 'stone' : 'air', boundingBox: p.y < -60 ? 'block' : 'empty' }),
      on: (ev, fn) => { (handlers[ev] ??= []).push(fn) },
      off: (ev, fn) => { handlers[ev] = (handlers[ev] ?? []).filter((f) => f !== fn) },
      look: () => {},
      setControlState: (k, v) => controls.push([k, v]),
    }
    install(bot)
    const ticks = (n) => { for (let i = 0; i < n; i++) for (const f of [...(handlers.physicsTick ?? [])]) f() }
    ticks(5)
    expect(controls).toEqual([])
    await new Promise((r) => setTimeout(r, DOORWAY_REST_MS + 50))
    ticks(6)
    expect(controls).toContainEqual(['forward', true])
    bot.entity.position.set(9.5, -60, 0.5)
    ticks(1)
    expect(controls.at(-1)).toEqual(['forward', false])
  })
})
