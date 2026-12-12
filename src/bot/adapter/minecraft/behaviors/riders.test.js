// 261212 (deep sweep): a riding player moves with their vehicle.
import { describe, it, expect } from 'vitest'
import { EventEmitter } from 'node:events'
import { Vec3 } from 'vec3'
import { installRiders } from './riders.js'

function makeBot() {
  const bot = new EventEmitter()
  bot._client = new EventEmitter()
  bot.entity = { id: 1, position: new Vec3(0, 64, 0) }
  bot.entities = {
    1: bot.entity,
    2: { id: 2, username: 'Alex', position: new Vec3(-25, 64, -9), velocity: new Vec3(0, 0, 0) },
    3: { id: 3, name: 'minecart', position: new Vec3(-26, 64, -10), velocity: new Vec3(8, 0, 0) },
  }
  return bot
}

describe('installRiders', () => {
  it('moves the rider with the cart and tells listeners', () => {
    const bot = makeBot()
    installRiders(bot)
    const moved = []
    bot.on('entityMoved', (e) => moved.push(e.id))
    bot._client.emit('set_passengers', { entityId: 3, passengers: [2] })
    bot.entities[3].position.set(26, 64, -10)
    bot.emit('entityMoved', bot.entities[3])
    expect(bot.entities[2].position).toEqual(new Vec3(26, 64, -10))
    expect(moved.sort()).toEqual([2, 3])
  })
  it('lets go on dismount (an empty passenger list)', () => {
    const bot = makeBot()
    installRiders(bot)
    bot._client.emit('set_passengers', { entityId: 3, passengers: [2] })
    bot._client.emit('set_passengers', { entityId: 3, passengers: [] })
    bot.entities[2].position.set(5, 64, 5)
    bot.entities[3].position.set(40, 64, -10)
    bot.emit('entityMoved', bot.entities[3])
    expect(bot.entities[2].position).toEqual(new Vec3(5, 64, 5))
  })
  it('never moves her own body (the server does that)', () => {
    const bot = makeBot()
    installRiders(bot)
    bot._client.emit('set_passengers', { entityId: 3, passengers: [1] })
    bot.entities[3].position.set(40, 64, -10)
    bot.emit('entityMoved', bot.entities[3])
    expect(bot.entity.position).toEqual(new Vec3(0, 64, 0))
  })
})
