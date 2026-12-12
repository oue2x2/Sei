// 261212 (deep sweep): doors and gates are walked through, opened on the way
// and closed behind her, without the pathfinder's own door step.
import { describe, it, expect, vi } from 'vitest'
import { Vec3 } from 'vec3'
import {
  passDoors, installDoorManners, isPassableDoor, fixDoorNodes,
  OPEN_RETRY_MS, OPEN_MAX_TRIES, DOORWAY_REST_MS, DOOR_STEP_COST,
} from './doors.js'

const blk = (name, p = {}) => ({ name, getProperties: () => p })
const IDS = { oak_door: 1, iron_door: 2, oak_fence_gate: 3, stone: 4 }
const registry = { blocksArray: Object.entries(IDS).map(([name, id]) => ({ id, name })) }

function movements(name, p) {
  return {
    openable: new Set(),
    canOpenDoors: false,
    exclusionAreasStep: [],
    getBlock: () => ({ name, type: IDS[name], position: new Vec3(5, 64, 0), getProperties: () => p, safe: false, physical: true, openable: false }),
  }
}

describe('passDoors', () => {
  it('knows which doors a hand opens', () => {
    expect(isPassableDoor('oak_door')).toBe(true)
    expect(isPassableDoor('bamboo_fence_gate')).toBe(true)
    expect(isPassableDoor('iron_door')).toBe(false)
    expect(isPassableDoor('oak_trapdoor')).toBe(false)
  })
  it("leaves the pathfinder's own door step off (it throws with a scaffold block in the bag)", () => {
    const m = passDoors({ registry }, movements('stone', {}))
    expect(m.canOpenDoors).toBe(false)
    expect(m.openable.size).toBe(0)
  })
  it('a door or gate, open or closed, is a cell to walk through', () => {
    for (const open of [true, false]) {
      const door = passDoors({ registry }, movements('oak_door', { open, half: 'lower' })).getBlock({}, 1, 0, 0)
      expect(door.safe).toBe(true)
      expect(door.physical).toBe(false)
      expect(door.openable).toBe(false)
      const gate = passDoors({ registry }, movements('oak_fence_gate', { open })).getBlock({}, 1, 0, 0)
      expect(gate.safe).toBe(true)
    }
  })
  it('only where a body passes: lower half at the feet, upper half at the head', () => {
    const upperAtHead = passDoors({ registry }, movements('oak_door', { open: false, half: 'upper' })).getBlock({}, 1, 1, 0)
    expect(upperAtHead.safe).toBe(true)
    const upperAtFeet = passDoors({ registry }, movements('oak_door', { open: false, half: 'upper' })).getBlock({}, 1, 0, 0)
    expect(upperAtFeet.safe).toBe(false)
    const lowerAsFloor = passDoors({ registry }, movements('oak_door', { open: true, half: 'lower' })).getBlock({}, 1, -1, 0)
    expect(lowerAsFloor.physical).toBe(true)
  })
  it('a shut gate at head height (gates stacked) is not a way through; an open one is', () => {
    expect(passDoors({ registry }, movements('oak_fence_gate', { open: false })).getBlock({}, 1, 1, 0).safe).toBe(false)
    expect(passDoors({ registry }, movements('oak_fence_gate', { open: true })).getBlock({}, 1, 1, 0).safe).toBe(true)
    expect(passDoors({ registry }, movements('oak_fence_gate', { open: false })).getBlock({}, 1, 0, 0).safe).toBe(true)
  })
  it('a doorway costs extra steps, once per doorway', () => {
    const m = passDoors({ registry }, movements('stone', {}))
    const step = (name, p) => m.exclusionAreasStep.reduce((n, f) => n + f({ type: IDS[name], name, getProperties: () => p }), 0)
    expect(step('oak_door', { half: 'lower' })).toBe(DOOR_STEP_COST)
    expect(step('oak_door', { half: 'upper' })).toBe(0)
    expect(step('oak_fence_gate', { open: true })).toBe(DOOR_STEP_COST)
    expect(step('stone', {})).toBe(0)
    expect(step('iron_door', { half: 'lower' })).toBe(0)
  })
  it('iron doors stay walls, and so does a door that would not open', () => {
    const iron = passDoors({ registry }, movements('iron_door', { open: true, half: 'lower' })).getBlock({}, 1, 0, 0)
    expect(iron.safe).toBe(false)
    const bot = { registry, _seiDoorsRefused: new Map([['5,64,0', Date.now() + 60_000]]) }
    const locked = passDoors(bot, movements('oak_door', { open: false, half: 'lower' })).getBlock({}, 1, 0, 0)
    expect(locked.safe).toBe(false)
    bot._seiDoorsRefused.set('5,64,0', Date.now() - 1)
    expect(passDoors(bot, movements('oak_door', { open: false, half: 'lower' })).getBlock({}, 1, 0, 0).safe).toBe(true)
  })
})

function world({ opens = true } = {}) {
  const handlers = {}
  const door = { name: 'oak_door', boundingBox: 'block', position: new Vec3(5, 64, 0), open: false, getProperties() { return { open: this.open, half: 'lower' } } }
  const air = (p) => ({ name: p.y < 64 ? 'stone' : 'air', boundingBox: p.y < 64 ? 'block' : 'empty', position: p, getProperties: () => ({}) })
  const controls = []
  const b = {
    registry,
    entity: { position: new Vec3(3.5, 64, 0.5), yaw: -Math.PI / 2 }, // facing +x
    entities: {},
    moving: true,
    pathfinder: { isMoving: () => b.moving, goal: { x: 9, y: 64, z: 0, rangeSq: 1 }, setGoal: vi.fn() },
    blockAt: (p) => (p.x === 5 && p.y === 64 && p.z === 0 ? door : air(p)),
    activateBlock: vi.fn(async () => { if (opens) door.open = !door.open }),
    on: (ev, fn) => { (handlers[ev] ??= []).push(fn) },
    emit: (ev, ...args) => { for (const f of [...(handlers[ev] ?? [])]) f(...args) },
    off: (ev, fn) => { handlers[ev] = (handlers[ev] ?? []).filter((f) => f !== fn) },
    look: () => {},
    setControlState: (k, v) => controls.push([k, v]),
  }
  b.entities[1] = b.entity
  const ticks = async (n) => {
    for (let i = 0; i < n; i++) for (const f of [...(handlers.physicsTick ?? [])]) f()
    await new Promise((r) => setTimeout(r, 0))
  }
  const plan = () => { for (const f of handlers.path_update ?? []) f({ path: [{ x: 4.5, y: 64, z: 0.5 }, { x: 5.5, y: 64, z: 0.5 }, { x: 6.5, y: 64, z: 0.5 }] }) }
  return { b, door, ticks, plan, controls }
}

describe('installDoorManners', () => {
  it('opens a closed door on her route as she reaches it, once', async () => {
    const { b, door, ticks, plan } = world()
    installDoorManners(b)
    plan()
    await ticks(6) // 2 blocks away: not yet
    expect(door.open).toBe(true) // 3.5 -> door centre 5.5 is 2.0, inside OPEN_DIST
    await ticks(12) // a re-plan or more ticks never use it again (that would shut it)
    plan()
    await ticks(12)
    expect(b.activateBlock).toHaveBeenCalledTimes(1)
    expect(door.open).toBe(true)
  })

  it('leaves a door that is not on the route, and any door while standing still', async () => {
    const { b, door, ticks, plan } = world()
    installDoorManners(b)
    await ticks(9)
    expect(door.open).toBe(false)
    b.moving = false
    plan()
    await ticks(9)
    expect(door.open).toBe(false)
  })

  it('closes the door she opened once she is past it and nobody is coming through', async () => {
    const { b, door, ticks, plan } = world()
    installDoorManners(b)
    plan()
    await ticks(6)
    expect(door.open).toBe(true)
    b.entity.position = new Vec3(5.5, 64, 0.5) // in the doorway
    await ticks(3)
    b.entity.position = new Vec3(8, 64, 0.5)
    b.entities[2] = { position: new Vec3(3.8, 64, 0.5), type: 'player', username: 'Alex' } // walking in behind her
    await ticks(12)
    expect(door.open).toBe(true)
    b.entities[2].position = new Vec3(8.5, 64, 1.5) // inside now
    b.entity.position = new Vec3(7.2, 64, 0.5) // still walking, still near it
    await ticks(12)
    expect(door.open).toBe(false)
    await new Promise((r) => setTimeout(r, OPEN_RETRY_MS + 50))
    await ticks(12) // and she does not open it again behind her
    expect(door.open).toBe(false)
    expect(b.activateBlock).toHaveBeenCalledTimes(2)
  })

  it('a door she opened on an earlier walk is shut behind her on the next, and stays shut', async () => {
    const { b, door, ticks, plan } = world()
    installDoorManners(b)
    plan()
    await ticks(6)
    b.entity.position = new Vec3(5.5, 64, 0.5)
    await ticks(3)
    b.entity.position = new Vec3(6.5, 64, 0.5) // rests just inside: too near to close
    b.moving = false
    await ticks(6)
    expect(door.open).toBe(true)
    b.moving = true // a new walk, back out through the same door
    plan()
    b.entity.position = new Vec3(5.5, 64, 0.5)
    await ticks(3)
    b.entity.position = new Vec3(3.6, 64, 0.5)
    await ticks(6)
    expect(door.open).toBe(false)
    await new Promise((r) => setTimeout(r, OPEN_RETRY_MS + 50))
    await ticks(12)
    expect(door.open).toBe(false)
    expect(b.activateBlock).toHaveBeenCalledTimes(2)
  })

  it('does not shut a door the player opened again after someone closed it', async () => {
    const { b, door, ticks, plan } = world()
    installDoorManners(b)
    plan()
    await ticks(6)
    await new Promise((r) => setTimeout(r, OPEN_RETRY_MS + 50))
    door.open = false // someone shut it
    b.moving = false
    b.entity.position = new Vec3(8, 64, 0.5)
    await ticks(6)
    door.open = true // and the player opened it again
    await ticks(12)
    expect(door.open).toBe(true)
    expect(b.activateBlock).toHaveBeenCalledTimes(1)
  })

  it('a door that will not open is tried a few times, then treated as a wall', async () => {
    const { b, door, ticks, plan } = world({ opens: false })
    installDoorManners(b)
    b.emit('goal_updated', b.pathfinder.goal, true)
    plan()
    for (let i = 0; i < OPEN_MAX_TRIES + 2; i++) {
      await ticks(6)
      await new Promise((r) => setTimeout(r, OPEN_RETRY_MS + 30))
    }
    await ticks(6)
    expect(b.activateBlock).toHaveBeenCalledTimes(OPEN_MAX_TRIES)
    expect(door.open).toBe(false)
    expect(b._seiDoorsRefused.get('5,64,0')).toBeGreaterThan(Date.now())
    // Planned again with the same goal, still a moving (follow) goal.
    expect(b.pathfinder.setGoal).toHaveBeenCalledWith(b.pathfinder.goal, true)
  }, 15_000)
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
  it('and one lifted onto a shut gate (a block and a half up)', () => {
    const b = { blockAt: (p) => (p.x === 8 && p.y === 64 && p.z === 0 ? blk('oak_fence_gate', { open: false }) : blk('air')) }
    const path = [{ x: 7.5, y: 64, z: 0.5 }, { x: 8.5, y: 65.5, z: 0.5 }, { x: 9.5, y: 64, z: 0.5 }]
    fixDoorNodes(b, path)
    expect(path[1]).toEqual({ x: 8.5, y: 64, z: 0.5 })
    expect(path[0]).toEqual({ x: 7.5, y: 64, z: 0.5 })
  })
})

describe('resting in a doorway', () => {
  const rest = async (goal) => {
    const { b, door, ticks, controls, plan } = world()
    door.open = true
    b.moving = false
    b.pathfinder.goal = goal
    b.entity.position = new Vec3(5.3, 64, 0.5)
    installDoorManners(b)
    return { b, ticks, controls, plan }
  }
  it('takes one more step through instead of holding the door', async () => {
    const { b, ticks, controls } = await rest({ x: 9, y: 64, z: 0, rangeSq: 9 })
    await ticks(6)
    expect(controls).toEqual([])
    await new Promise((r) => setTimeout(r, DOORWAY_REST_MS + 50))
    await ticks(6)
    expect(controls).toContainEqual(['forward', true])
    b.entity.position.set(6.5, 64, 0.5)
    await ticks(1)
    expect(controls.at(-1)).toEqual(['forward', false])
  })
  it('stays when the doorway itself is where she was sent', async () => {
    const { ticks, controls, plan } = await rest({ x: 5, y: 64, z: 0, rangeSq: 0 })
    plan()
    await ticks(6)
    await new Promise((r) => setTimeout(r, DOORWAY_REST_MS + 50))
    await ticks(6)
    expect(controls).toEqual([])
  })
})
