// 261212 (deep sweep): adventure mode. The server ignores a break or a place
// and sends nothing back, so mineflayer kept its own guess (the block gone)
// and dig answered "dug stone" with the stone still standing. Adventure maps
// and some servers put every player in it.

/** True when this world has her in adventure mode (no breaking or placing). */
export function adventureMode(bot) {
  return bot?.game?.gameMode === 'adventure'
}

/** @param {'break' | 'place'} verb */
export function adventureText(verb, what) {
  return `could not ${verb} ${what}: this world has you in adventure mode, which does not let you break or place blocks. Do not retry; tell the player (they can change it with /gamemode survival)`
}
