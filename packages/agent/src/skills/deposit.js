'use strict'

/** Store selected items in a verified, nearby chest/barrel. */
const { defineSkill, log, progress } = require('../skill')
const { SkillError, checkAbort } = require('../errors')
const { Vec3 } = require('vec3')

const CONTAINERS = new Set(['chest', 'trapped_chest', 'barrel'])
const PRECIOUS = /^(?:diamond|diamond_block|netherite|netherite_scrap|netherite_ingot|enchanted_.*|.*_armor|.*_sword|.*_pickaxe|bow|crossbow|trident)$/
const containerLocks = new WeakMap()

function keyOf (pos) {
  return `${pos.x},${pos.y},${pos.z}`
}

function isRecordedContainer (agent, block) {
  return !!block?.position && CONTAINERS.has(block.name) && (agent?.state?.ownedContainers ?? []).some(c => c?.pos && c.name === block.name && keyOf(c.pos) === keyOf(block.position))
}

function needsConfirmation (bot, names, position) {
  if (position !== undefined) {
    const agent = require('../skill').agentOf(bot)
    if (!validPosition(position)) return false
    const block = bot.blockAt(new Vec3(position.x, position.y, position.z))
    if (block && CONTAINERS.has(block.name) && !isRecordedContainer(agent, block)) return true
  }
  if (names == null) return false
  const selected = new Set(names)
  return bot.inventory.items().some(item => {
    if (!selected.has(item.name)) return false
    return PRECIOUS.test(item.name) || item.enchants?.length > 0 || item.nbt != null
  })
}

/**
 * @param {object} bot
 * @param {{ items?: string[], position?: {x:number,y:number,z:number}, confirmed?: boolean, signal?: AbortSignal }} args
 */
async function deposit (bot, { items, position, confirmed = false, signal } = {}) {
  const agent = require('../skill').agentOf(bot)
  const names = items == null ? null : [...new Set([].concat(items))]
  if (position !== undefined && !validPosition(position)) {
    throw new SkillError('deposit position must contain integer x, y and z coordinates', { code: 'INVALID_ARGS' })
  }
  if (names && (!names.length || names.length > 20 || names.some(n => typeof n !== 'string' || !bot.registry.itemsByName[n]))) {
    throw new SkillError('deposit items must be 1..20 known item names', { code: 'INVALID_ARGS' })
  }
  if (needsConfirmation(bot, names, position) && !confirmed) throw new SkillError('depositing valuable items or using an unregistered container requires owner confirmation', { code: 'CONFIRM_REQUIRED' })
  const selected = selectItems(bot, names)
  if (!selected.length) return { deposited: {} }
  checkAbort(signal)

  let block
  if (position !== undefined) {
    block = bot.blockAt(new Vec3(position.x, position.y, position.z))
    if (!block || !CONTAINERS.has(block.name) || keyOf(block.position) !== keyOf(position)) {
      throw new SkillError('the requested position is not a loaded chest, trapped chest or barrel', { code: 'UNSAFE' })
    }
    if (!isRecordedContainer(agent, block) && !confirmed) {
      throw new SkillError('using a container not built by this Agent requires owner confirmation', { code: 'CONFIRM_REQUIRED' })
    }
  } else {
    // Build registrations are exact coordinates saved after blueprint verification. Do not infer ownership from a
    // protected volume because that volume is reserved before construction begins and can cover terrain containers.
    const recorded = [...(agent?.state?.ownedContainers ?? [])]
      .filter(c => c && CONTAINERS.has(c.name) && c.pos && validPosition(c.pos))
      .sort((a, b) => distanceSq(a.pos, bot.entity.position) - distanceSq(b.pos, bot.entity.position))
    block = recorded.map(c => bot.blockAt(new Vec3(c.pos.x, c.pos.y, c.pos.z))).find(b => isRecordedContainer(agent, b))
  }
  if (!block) throw new SkillError('no reachable Agent-built chest or barrel is loaded nearby', { code: 'NOT_FOUND' })
  const targetKey = keyOf(block.position)
  if (bot.entity?.position?.distanceTo(block.position.offset(0.5, 0.5, 0.5)) > 4) {
    const { goals } = require('mineflayer-pathfinder')
    await require('./navigate').goto(bot, new goals.GoalNear(block.position.x, block.position.y, block.position.z, 3), { signal, timeout: 60000, attempts: 2 })
    checkAbort(signal)
    block = bot.blockAt(new Vec3(block.position.x, block.position.y, block.position.z))
    const approved = isRecordedContainer(agent, block) || (position !== undefined && confirmed)
    if (!block || !CONTAINERS.has(block.name) || keyOf(block.position) !== targetKey || !approved) {
      throw new SkillError('the container changed or is no longer approved after approaching it', { code: 'UNSAFE' })
    }
  }
  const at = { x: block.position.x, y: block.position.y, z: block.position.z }

  return withContainerLock(bot, keyOf(at), async () => {
    checkAbort(signal)
    const liveBlock = bot.blockAt(new Vec3(at.x, at.y, at.z))
    if (!liveBlock || !CONTAINERS.has(liveBlock.name) || keyOf(liveBlock.position) !== keyOf(at) ||
        ((position === undefined || !confirmed) && !isRecordedContainer(agent, liveBlock))) {
      throw new SkillError('the container changed or is no longer approved before opening it', { code: 'UNSAFE' })
    }
    if (bot.entity?.position?.distanceTo(liveBlock.position.offset(0.5, 0.5, 0.5)) > 4) {
      throw new SkillError('the approved container is out of interaction range', { code: 'UNSAFE' })
    }
    const currentSelection = selectItems(bot, names)
    if (!currentSelection.length) return { deposited: {}, at }
    let window
    const deposited = {}
    try {
      window = await bot.openBlock(liveBlock)
      if (!window || typeof window.deposit !== 'function' || typeof window.containerItems !== 'function') throw new SkillError('container does not support verified deposit', { code: 'UNSUPPORTED' })
      const expected = countItems(currentSelection)
      const inventoryBefore = countItems(bot.inventory.items())
      const containerBefore = countItems(window.containerItems())
      for (const item of currentSelection) {
        checkAbort(signal)
        if (bot.currentWindow !== window) throw new SkillError('container closed during deposit', { code: 'INTERRUPTED' })
        await window.deposit(item.type, item.metadata, item.count, item.nbt)
      }
      const inventoryAfter = countItems(bot.inventory.items())
      const containerAfter = countItems(window.containerItems())
      for (const [name, count] of Object.entries(expected)) {
        const inventoryDelta = (inventoryBefore[name] ?? 0) - (inventoryAfter[name] ?? 0)
        const containerDelta = (containerAfter[name] ?? 0) - (containerBefore[name] ?? 0)
        if (inventoryDelta !== count || containerDelta !== count) {
          throw new SkillError(`deposit verification failed for ${name}: expected ${count}, inventory decreased ${inventoryDelta}, container increased ${containerDelta}`, {
            code: 'VERIFY', details: { item: name, expected: count, inventoryDelta, containerDelta, at }
          })
        }
        deposited[name] = count
        progress(bot, 'deposit', { item: name, count, at })
      }
    } finally {
      if (window && bot.currentWindow === window) await window.close().catch(() => {})
    }
    log(bot, `deposit: stored ${Object.entries(deposited).map(([n, c]) => `${c} ${n}`).join(', ')}`)
    return { deposited, at }
  })
}

function selectItems (bot, names) {
  return bot.inventory.items().filter(item => {
    if (names ? !names.includes(item.name) : PRECIOUS.test(item.name) || item.enchants?.length > 0 || item.nbt != null) return false
    return true
  })
}

async function withContainerLock (bot, key, fn) {
  let locks = containerLocks.get(bot)
  if (!locks) containerLocks.set(bot, (locks = new Map()))
  const previous = locks.get(key) ?? Promise.resolve()
  let release
  const current = new Promise(resolve => { release = resolve })
  locks.set(key, current)
  await previous.catch(() => {})
  try {
    return await fn()
  } finally {
    release()
    if (locks.get(key) === current) locks.delete(key)
  }
}

function validPosition (pos) {
  return !!pos && typeof pos === 'object' && !Array.isArray(pos) &&
    ['x', 'y', 'z'].every(k => Number.isInteger(pos[k])) &&
    pos.x >= -30000000 && pos.x <= 30000000 && pos.y >= -64 && pos.y <= 320 && pos.z >= -30000000 && pos.z <= 30000000
}

function countItems (items) {
  const counts = {}
  for (const item of items ?? []) if (item?.name && Number.isFinite(item.count)) counts[item.name] = (counts[item.name] ?? 0) + item.count
  return counts
}

function distanceSq (a, b) {
  if (!b) return Infinity
  return (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2
}

const skill = defineSkill('deposit', deposit, {
  description: 'store selected non-precious items in an Agent-built or explicitly confirmed chest, trapped chest or barrel',
  args: { items: 'optional list of up to 20 registry item names', position: 'optional exact integer x/y/z container coordinates', confirmed: 'required for valuable items or containers not built by this Agent' }
})

module.exports = Object.assign(skill, { deposit, isRecordedContainer, needsConfirmation, PRECIOUS })
