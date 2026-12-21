'use strict'

/** Continuously follow a named online player until the task is cancelled. */
const { defineSkill, sleep } = require('../skill')
const { SkillError, checkAbort } = require('../errors')

async function follow (bot, { player, range = 2, signal }) {
  if (typeof player !== 'string' || !player) throw new SkillError('follow needs a player name', { code: 'INVALID_ARGS' })
  if (!Number.isInteger(range) || range < 1 || range > 8) throw new SkillError('follow range must be 1..8', { code: 'INVALID_ARGS' })
  const { goals } = require('mineflayer-pathfinder')
  const target = () => bot.players?.[player]?.entity
  if (!target()?.position) throw new SkillError(`player ${player} is not online`, { code: 'NOT_FOUND' })
  const previous = bot.pathfinder.movements
  let following = null
  try {
    for (;;) {
      checkAbort(signal)
      const entity = target()
      if (!entity?.position) throw new SkillError(`player ${player} left`, { code: 'NOT_FOUND' })
      if (!following) {
        bot.pathfinder.setMovements(require('./navigate').movements(bot, { canDig: false, allow1by1towers: false, allowParkour: false }))
        bot.pathfinder.setGoal(new goals.GoalFollow(entity, range), true)
        following = entity
      } else if (entity !== following) {
        // A reconnect replaces the entity object even if the player name is unchanged.
        bot.pathfinder.setGoal(new goals.GoalFollow(entity, range), true)
        following = entity
      }
      await sleep(1000, signal)
    }
  } finally {
    try { bot.pathfinder.setGoal(null) } catch {}
    if (previous) bot.pathfinder.setMovements(previous)
  }
}

module.exports = defineSkill('follow', follow, { description: 'follow an online player until stopped' })
module.exports.follow = follow
