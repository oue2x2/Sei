// 261130 (T595): rejoins within one play session.
//
// Each connection gets a fresh brain (the minecraft and stardew runtimes call
// createBrain again after a kick with the world still open), and a world that
// closed mid-session comes back as a new bot process once it reopens (main's
// world wait, summon trigger 'world_closed'). Both used to run the cold FIRST
// CONTACT greeting as if the player had just arrived ("you're back" after a
// 5 s keepAlive kick where the player never left).
//
// The bot config object outlives the brains of one process, so it carries
// the two facts the brain needs:
//   config._seiRejoin = 'world_reopened'  set from main's init on a rejoin
//                                         after the world closed and reopened
//   config._seiSpawnedOnce = true         set on this process's first spawn;
//                                         any later spawn is a connection-drop
//                                         rejoin

/**
 * What kind of join this is: null for the session's first join,
 * 'connection_drop' when this process already spawned once (kick or drop with
 * the world still open), 'world_reopened' when main restarted the bot after
 * the world closed and opened again.
 * @param {object | null | undefined} config
 * @returns {'connection_drop' | 'world_reopened' | null}
 */
export function rejoinKind(config) {
  if (config?._seiSpawnedOnce === true) return 'connection_drop'
  if (config?._seiRejoin === 'world_reopened') return 'world_reopened'
  return null
}

/** Record that this process's bot reached the world once. */
export function markSpawned(config) {
  try { if (config) config._seiSpawnedOnce = true } catch { /* frozen config in a test */ }
}
