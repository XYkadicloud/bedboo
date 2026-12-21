'use strict'

/** PvP is available only to a caller that has already obtained explicit owner confirmation. */
const { defineSkill, log } = require('../skill')
const { SkillError } = require('../errors')

async function playerCombat (bot, { player, confirmed = false, signal } = {}) {
  if (confirmed !== true) throw new SkillError('attacking a player requires explicit owner confirmation', { code: 'CONFIRM_REQUIRED' })
  if (typeof player !== 'string' || !player.trim()) throw new SkillError('player-combat needs a player name', { code: 'INVALID_ARGS' })
  if (player === bot.username) throw new SkillError('cannot attack the bot itself', { code: 'INVALID_ARGS' })
  const target = bot.players?.[player]?.entity
  if (!target?.position || !Number.isInteger(target.id)) throw new SkillError('player ' + player + ' is not online', { code: 'NOT_FOUND' })
  const combat = require('./combat')
  const result = await combat.fight(bot, target, {
    safe: true,
    bow: 'auto',
    eat: true,
    maxChase: 32,
    giveUpMs: 12000,
    timeout: 60000,
    signal,
    log: message => log(bot, 'player combat: ' + message)
  })
  if (result.outcome === 'died') throw new SkillError('the bot died during player combat', { code: 'DIED' })
  return { player, outcome: result.outcome, attacks: result.attacks, ms: result.ms }
}

module.exports = defineSkill('player-combat', playerCombat, {
  description: 'attack one online player, only with explicit owner confirmation',
  args: { player: 'online username', confirmed: true }
})
module.exports.playerCombat = playerCombat
