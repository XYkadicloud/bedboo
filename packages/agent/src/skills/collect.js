'use strict'

/** Pick up nearby item drops, optionally restricted to item registry names. */
const { defineSkill, progress } = require('../skill')
const { SkillError } = require('../errors')
const inventory = require('../inventory')
const dig = require('../dig')

async function collect (bot, { items, radius = 8, timeout = 60000, signal } = {}) {
  if (!Number.isInteger(radius) || radius < 1 || radius > 16) throw new SkillError('collect radius must be 1..16', { code: 'INVALID_ARGS' })
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300000) throw new SkillError('collect timeout must be 1..300000 ms', { code: 'INVALID_ARGS' })
  let names = null
  if (items !== undefined) {
    names = [...new Set([].concat(items))]
    if (!names.length || names.length > 20 || names.some(n => typeof n !== 'string' || !bot.registry.itemsByName[n])) {
      throw new SkillError('collect items must be 1..20 known item names', { code: 'INVALID_ARGS' })
    }
  }
  const before = inventory.counts(bot)
  const found = await dig.pickupNear(bot, bot.entity.position.clone(), { radius, timeout, wait: 1000, signal, items: names ?? undefined })
  const collected = {}
  for (const [name, count] of Object.entries(inventory.counts(bot))) {
    const delta = count - (before[name] ?? 0)
    if (delta > 0) collected[name] = delta
  }
  for (const [item, count] of Object.entries(collected)) progress(bot, 'pickup', { item, count })
  if (names && !found) throw new SkillError(`none of the requested items were collected: ${names.join(', ')}`, { code: 'NOT_FOUND' })
  return { collected }
}

module.exports = defineSkill('collect', collect, {
  description: 'pick up nearby item drops, optionally by item name',
  args: { items: 'optional list of up to 20 registry item names', radius: 'integer 1..16', timeout: 'integer ms 1..300000' }
})
module.exports.collect = collect
