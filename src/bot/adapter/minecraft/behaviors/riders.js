// src/bot/adapter/minecraft/behaviors/riders.js
//
// 261212 (deep sweep): where a riding player is.
//
// The server stops sending a player's own position once they sit in a
// minecart, a boat or on a horse: only the vehicle moves on the wire.
// mineflayer keeps the rider's entity where they mounted, so a player who
// rode a minecart 50 blocks away was still "3 blocks away" in her snapshot
// and follow stood at the station. Every time a vehicle moves, its riders
// are moved with it here.
//
// mineflayer's own passenger list is not used: it never removes a rider on
// dismount (the packet then carries an empty list), so a parked cart would
// keep dragging the player around. The list is rebuilt from each packet.

export function installRiders(bot) {
  if (!bot || bot._seiRiders) return () => {}
  bot._seiRiders = true
  /** vehicle entity id -> rider entity ids */
  const riders = new Map()

  const onPassengers = (packet) => {
    try {
      const id = packet?.entityId
      const list = Array.isArray(packet?.passengers) ? packet.passengers.filter((p) => p !== bot.entity?.id) : []
      if (list.length) riders.set(id, list)
      else riders.delete(id)
    } catch {}
  }
  const onMoved = (vehicle) => {
    const list = vehicle && riders.get(vehicle.id)
    if (!list || !vehicle.position) return
    for (const rid of list) {
      const rider = bot.entities?.[rid]
      if (!rider?.position || rider === bot.entity) continue
      if (rider.position.x === vehicle.position.x && rider.position.y === vehicle.position.y && rider.position.z === vehicle.position.z) continue
      rider.position.set(vehicle.position.x, vehicle.position.y, vehicle.position.z)
      if (vehicle.velocity && rider.velocity?.set) rider.velocity.set(vehicle.velocity.x, vehicle.velocity.y, vehicle.velocity.z)
      try { bot.emit('entityMoved', rider) } catch {}
    }
  }
  const onGone = (entity) => { if (entity) riders.delete(entity.id) }

  bot._client?.on?.('set_passengers', onPassengers)
  bot.on('entityMoved', onMoved)
  bot.on('entityGone', onGone)
  return () => {
    try { bot._client?.off?.('set_passengers', onPassengers) } catch {}
    try { bot.off?.('entityMoved', onMoved) } catch {}
    try { bot.off?.('entityGone', onGone) } catch {}
    bot._seiRiders = false
    riders.clear()
  }
}
