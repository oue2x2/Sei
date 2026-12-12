// scripts/mc-sweep/lib/player.mjs: a plain mineflayer client standing in for
// the human (walks, sleeps, rides, chats). Movement is either the pathfinder
// (a walk) or a console /tp (fast travel, which a real client does with a
// horse, an elytra or a pearl).

import { createRequire } from 'node:module'
import path from 'node:path'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function joinPlayer({ repo, port, username, version }) {
  const req = createRequire(path.join(repo, 'package.json'))
  const mineflayer = req('mineflayer')
  const { pathfinder, Movements, goals } = req('mineflayer-pathfinder')
  const bot = mineflayer.createBot({ host: '127.0.0.1', port, username, auth: 'offline', version: version || false, hideErrors: true })
  bot.on('error', () => {})
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`player ${username} spawn timeout`)), 60_000)
    bot.once('spawn', () => { clearTimeout(t); resolve() })
    bot.once('end', (r) => { clearTimeout(t); reject(new Error(`player ${username} ended before spawn: ${r}`)) })
  })
  bot.loadPlugin(pathfinder)
  // Auto-respawn like a human clicking "Respawn".
  bot.on('death', () => { setTimeout(() => { try { bot.respawn?.() } catch {} }, 1500) })
  const api = {
    bot,
    username,
    get pos() { return bot.entity?.position?.clone?.() ?? null },
    get dim() { return bot.game?.dimension ?? null },
    chat(text) { try { bot.chat(text) } catch {} },
    /** Walk to x,z (y optional) with the pathfinder; resolves on arrival or timeout. */
    async walkTo(x, y, z, { range = 1, timeoutMs = 30_000, sprint = true } = {}) {
      const m = new Movements(bot)
      m.allowSprinting = sprint
      m.canDig = false
      m.allow1by1towers = false
      bot.pathfinder.setMovements(m)
      const goal = y == null ? new goals.GoalNearXZ(x, z, range) : new goals.GoalNear(x, y, z, range)
      try {
        await Promise.race([bot.pathfinder.goto(goal), sleep(timeoutMs).then(() => { throw new Error('walk timeout') })])
        return true
      } catch { try { bot.pathfinder.setGoal(null) } catch {} return false }
    },
    /** Hold forward for ms (walk into a portal / off an edge). */
    async forward(ms, yaw = null) {
      if (yaw != null) await bot.look(yaw, 0, true)
      bot.setControlState('forward', true)
      await sleep(ms)
      bot.setControlState('forward', false)
    },
    async quit() { try { bot.quit() } catch {} await sleep(500) },
  }
  return api
}
