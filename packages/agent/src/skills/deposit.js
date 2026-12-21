'use strict'

/** Store selected items in a chest/barrel recorded from an Agent-built blueprint. */
const { defineSkill, log, progress } = require('../skill')
const { SkillError, checkAbort } = require('../errors')

const CONTAINERS = new Set(['chest', 'trapped_chest', 'barrel'])
const PRECIOUS = /^(?:diamond|diamond_block|netherite|netherite_scrap|netherite_ingot|enchanted_.*|.*_armor|.*_sword|.*_pickaxe|bow|crossbow|trident)$/

function keyOf (pos) {
  return `${pos.x},${pos.y},${pos.z}`
}

function isRecordedContainer (agent, block) {
  return !!block && CONTAINERS.has(block.name) && (agent?.state?.ownedContainers ?? []).some(c => c?.pos && c.name === block.name && keyOf(c.pos) === keyOf(block.position))
}

function needsConfirmation (bot, names) {
  if (names == null) return false
  const selected = new Set(names)
  return bot.inventory.items().some(item => {
    if (!selected.has(item.name)) return false
    return PRECIOUS.test(item.name) || item.enchants?.length > 0 || item.nbt != null
  })
}

/**
 * @param {object} bot
 * @param {{ items?: string[], confirmed?: boolean, signal?: AbortSignal }} args
 */
async function deposit (bot, { items, confirmed = false, signal } = {}) {
  const agent = require('../skill').agentOf(bot)
  const names = items == null ? null : [...new Set([].concat(items))]
  if (names && (!names.length || names.length > 20 || names.some(n => typeof n !== 'string' || !bot.registry.itemsByName[n]))) {
    throw new SkillError('deposit items must be 1..20 known item names', { code: 'INVALID_ARGS' })
  }
  if (needsConfirmation(bot, names) && !confirmed) {
    throw new SkillError('depositing valuable or enchanted items requires owner confirmation', { code: 'CONFIRM_REQUIRED' })
  }
  const selected = bot.inventory.items().filter(item => {
    if (names ? !names.includes(item.name) : PRECIOUS.test(item.name) || item.enchants?.length > 0 || item.nbt != null) return false
    return true
  })
  if (!selected.length) return { deposited: {} }
  checkAbort(signal)

  // Build registrations are exact coordinates saved after blueprint verification. Do not infer ownership from a
  // protected volume because that volume is reserved before construction begins and can cover terrain containers.
  const recorded = [...(agent?.state?.ownedContainers ?? [])]
    .filter(c => c && CONTAINERS.has(c.name) && c.pos && ['x', 'y', 'z'].every(k => Number.isInteger(c.pos[k])))
    .sort((a, b) => distanceSq(a.pos, bot.entity.position) - distanceSq(b.pos, bot.entity.position))
  let block = recorded.map(c => bot.blockAt(c.pos)).find(b => isRecordedContainer(agent, b))
  if (!block) throw new SkillError('no reachable Agent-built chest or barrel is loaded nearby', { code: 'NOT_FOUND' })
  if (bot.entity?.position?.distanceTo(block.position.offset(0.5, 0.5, 0.5)) > 4) {
    const { goals } = require('mineflayer-pathfinder')
    await require('./navigate').goto(bot, new goals.GoalNear(block.position.x, block.position.y, block.position.z, 3), { signal, timeout: 60000, attempts: 2 })
    checkAbort(signal)
    block = bot.blockAt(block.position)
    if (!isRecordedContainer(agent, block)) throw new SkillError('the Agent-built container changed while approaching it', { code: 'UNSAFE' })
  }

  let window
  const deposited = {}
  try {
    checkAbort(signal)
    window = await bot.openBlock(block)
    if (!window || typeof window.deposit !== 'function') throw new SkillError('container does not support deposit', { code: 'UNSUPPORTED' })
    for (const item of selected) {
      checkAbort(signal)
      if (bot.currentWindow !== window) throw new SkillError('container closed during deposit', { code: 'INTERRUPTED' })
      await window.deposit(item.type, item.metadata, item.count, item.nbt)
      deposited[item.name] = (deposited[item.name] ?? 0) + item.count
      progress(bot, 'deposit', { item: item.name, count: item.count, at: { x: block.position.x, y: block.position.y, z: block.position.z } })
    }
  } finally {
    if (window && bot.currentWindow === window) await window.close().catch(() => {})
  }
  log(bot, `deposit: stored ${Object.entries(deposited).map(([n, c]) => `${c} ${n}`).join(', ')}`)
  return { deposited, at: { x: block.position.x, y: block.position.y, z: block.position.z } }
}

function distanceSq (a, b) {
  if (!b) return Infinity
  return (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2
}

const skill = defineSkill('deposit', deposit, {
  description: 'store non-precious items in an Agent-built chest or barrel',
  args: { items: 'optional list of up to 20 registry item names' }
})

module.exports = Object.assign(skill, { deposit, isRecordedContainer, needsConfirmation, PRECIOUS })
