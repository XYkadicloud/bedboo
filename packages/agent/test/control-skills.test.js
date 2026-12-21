'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const skills = require('../src/skills')
const follow = require('../src/skills/follow')
const deposit = require('../src/skills/deposit')
const collect = require('../src/skills/collect')
const playerCombat = require('../src/skills/player-combat')
const build = require('../src/skills/build')
const navigate = require('../src/skills/navigate')
const { setContext } = require('../src/skill')
const { runSkill } = require('../src/runner')

function fakeItem (name, count, extra = {}) {
  return { name, count, type: name, metadata: null, nbt: null, enchants: [], ...extra }
}

function mockContainer (bot, initial = []) {
  const contents = [...initial]
  const window = {
    containerItems: () => contents,
    deposit: async (type, metadata, count, nbt) => {
      let remaining = count
      for (let i = bot.inventory.items().length - 1; i >= 0 && remaining > 0; i--) {
        const item = bot.inventory.items()[i]
        if (item.type !== type || item.metadata !== metadata || item.nbt !== nbt) continue
        const moved = Math.min(item.count, remaining)
        contents.push(fakeItem(item.name, moved, { type: item.type, metadata: item.metadata, nbt: item.nbt, enchants: item.enchants }))
        item.count -= moved
        remaining -= moved
        if (item.count === 0) bot.inventory.items().splice(i, 1)
      }
    },
    close: async () => { bot.currentWindow = null }
  }
  bot.openBlock = async () => { bot.currentWindow = window; return window }
  return window
}

describe('live control skills', () => {
  it('auto-registers follow, collect and deposit with the agent skill runner', () => {
    for (const name of ['follow', 'collect', 'deposit']) assert.equal(typeof skills[name], 'function', name)
    assert.equal(skills.follow, follow)
    assert.equal(skills.collect, collect)
    assert.equal(skills.deposit, deposit)
  })

  it('follows continuously, updates only when a player entity is replaced, and restores pathfinder state on cancellation', async () => {
    const bot = new EventEmitter()
    const player = { position: new Vec3(6, 0, 0) }
    const initialMovements = { old: true }
    const movement = { safe: true }
    const goals = []
    const movementChanges = []
    bot.players = { owner: { entity: player } }
    bot.pathfinder = {
      movements: initialMovements,
      setMovements (value) { this.movements = value; movementChanges.push(value) },
      setGoal (goal, dynamic) { goals.push({ goal, dynamic }) }
    }
    const navMovements = navigate.movements
    navigate.movements = () => movement
    const controller = new AbortController()
    try {
      const running = runSkill(bot, 'follow', { player: 'owner', range: 3 }, { skills: { follow }, signal: controller.signal })
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.equal(goals.length, 1, 'goal stays active between updates')
      assert.equal(goals[0].dynamic, true)
      assert.equal(goals[0].goal.entity, player)
      assert.equal(movementChanges.length, 1)
      const replacement = { position: new Vec3(9, 0, 0) }
      bot.players.owner.entity = replacement
      await new Promise(resolve => setTimeout(resolve, 1050))
      assert.equal(goals.length, 2)
      assert.equal(goals[1].goal.entity, replacement)
      controller.abort(new Error('owner changed task'))
      await assert.rejects(running, /owner changed task/)
      assert.equal(goals.at(-1).goal, null)
      assert.equal(bot.pathfinder.movements, initialMovements)
    } finally {
      navigate.movements = navMovements
    }
  })

  it('ends follow when the named player leaves', async () => {
    const bot = new EventEmitter()
    const controller = new AbortController()
    bot.players = { owner: { entity: { position: new Vec3(2, 0, 0) } } }
    bot.pathfinder = { movements: {}, setMovements () {}, setGoal () {} }
    const navMovements = navigate.movements
    navigate.movements = () => ({})
    const running = follow.follow(bot, { player: 'owner', signal: controller.signal })
    bot.players.owner.entity = null
    try {
      await assert.rejects(running, err => err.code === 'NOT_FOUND')
    } finally {
      controller.abort()
      navigate.movements = navMovements
    }
  })

  it('requires an exact verified build record before opening a container and skips valuables by default', async () => {
    const bot = new EventEmitter()
    const box = { name: 'chest', position: new Vec3(3, 64, 2) }
    const items = [fakeItem('cobblestone', 32), fakeItem('diamond', 2), fakeItem('iron_ingot', 9)]
    const registry = { itemsByName: Object.fromEntries(['cobblestone', 'diamond', 'iron_ingot'].map(name => [name, { id: name }])) }
    const agent = { state: { protectedZones: [{ min: new Vec3(0, 60, 0), max: new Vec3(6, 70, 6) }], ownedContainers: [] } }
    bot.registry = registry
    bot.entity = { position: new Vec3(1, 64, 1) }
    bot.inventory = { items: () => items }
    bot.blockAt = () => box
    let opened = 0
    bot.openBlock = async () => { opened++; throw new Error('must never open an unrecorded container') }
    setContext(bot, { agent, log () {}, progress () {} })
    await assert.rejects(deposit.deposit(bot), err => err.code === 'NOT_FOUND')
    assert.equal(opened, 0, 'protected build zones alone do not establish ownership')

    agent.state.ownedContainers.push({ name: 'chest', pos: { x: 3, y: 64, z: 2 } })
    const window = mockContainer(bot)
    const transferred = []
    const transfer = window.deposit
    window.deposit = async (...args) => { transferred.push(args); return transfer(...args) }
    bot.openBlock = async () => { bot.currentWindow = window; opened++; return window }
    const result = await deposit.deposit(bot)
    assert.deepEqual(result.deposited, { cobblestone: 32, iron_ingot: 9 })
    assert.deepEqual(transferred.map(x => x[0]), ['cobblestone', 'iron_ingot'])
    assert.equal(opened, 1)
  })

  it('stores into an explicitly selected container after confirmation and rejects non-containers', async () => {
    const bot = new EventEmitter()
    const position = { x: 3, y: 64, z: 2 }
    const box = { name: 'barrel', position: new Vec3(position.x, position.y, position.z) }
    const items = [fakeItem('oak_log', 12)]
    bot.registry = { itemsByName: { oak_log: { id: 'oak_log' } } }
    bot.entity = { position: new Vec3(1, 64, 1) }
    bot.inventory = { items: () => items }
    bot.blockAt = () => box
    let opened = 0
    const agent = { state: { ownedContainers: [] } }
    setContext(bot, { agent, log () {}, progress () {} })
    const window = mockContainer(bot)
    const openBlock = bot.openBlock
    bot.openBlock = async (...args) => { opened++; return openBlock(...args) }
    assert.equal(deposit.needsConfirmation(bot, ['oak_log'], position), true)
    await assert.rejects(deposit.deposit(bot, { items: ['oak_log'], position }), err => err.code === 'CONFIRM_REQUIRED')
    assert.equal(opened, 0)
    const result = await deposit.deposit(bot, { items: ['oak_log'], position, confirmed: true })
    assert.deepEqual(result, { deposited: { oak_log: 12 }, at: position })
    assert.equal(window.containerItems()[0].count, 12)
    assert.equal(items.length, 0)

    items.push(fakeItem('oak_log', 1))
    bot.blockAt = () => ({ name: 'stone', position: box.position })
    await assert.rejects(deposit.deposit(bot, { items: ['oak_log'], position, confirmed: true }), err => err.code === 'UNSAFE')
    assert.equal(opened, 1, 'the non-container target is rejected before opening a window')
  })

  it('reports verification failure when the server leaves the selected stack in the inventory', async () => {
    const bot = new EventEmitter()
    const position = { x: 0, y: 64, z: 0 }
    const box = { name: 'chest', position: new Vec3(0, 64, 0) }
    bot.registry = { itemsByName: { dirt: { id: 'dirt' } } }
    bot.entity = { position: new Vec3(0, 64, 1) }
    bot.inventory = { items: () => [fakeItem('dirt', 4)] }
    bot.blockAt = () => box
    const agent = { state: { ownedContainers: [{ name: 'chest', pos: position }] } }
    setContext(bot, { agent, log () {}, progress () {} })
    const window = { containerItems: () => [], deposit: async () => {}, close: async () => { bot.currentWindow = null } }
    bot.openBlock = async () => { bot.currentWindow = window; return window }
    await assert.rejects(deposit.deposit(bot, { position }), err => err.code === 'VERIFY' && err.details?.inventoryDelta === 0)
  })

  it('records a container only after the Agent blueprint passes block verification', async () => {
    const bot = new EventEmitter()
    const blocks = new Map([['0,-1,0', 'stone']])
    const items = [fakeItem('chest', 1)]
    const agent = { state: { protectedZones: [], ownedContainers: [] } }
    bot.entity = { position: new Vec3(0.5, 0, 0.5), eyeHeight: 1.62, width: 0.6, height: 1.8 }
    bot.entities = { 0: bot.entity }
    bot.registry = { itemsByName: { chest: { id: 'chest' } } }
    bot.inventory = { slots: new Array(46).fill(null), items: () => items }
    bot.blockAt = position => {
      const p = position.floored()
      const name = blocks.get(`${p.x},${p.y},${p.z}`) ?? 'air'
      return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block', shapes: [], diggable: true }
    }
    bot.equip = async item => { bot.heldItem = item }
    bot.lookAt = async () => {}
    bot.waitForTicks = async () => {}
    bot.placeBlock = async (reference, face) => {
      const p = reference.position.plus(face)
      blocks.set(`${p.x},${p.y},${p.z}`, bot.heldItem.name)
    }
    setContext(bot, { agent, log () {}, progress () {} })
    const goto = navigate.goto
    const movements = navigate.movements
    navigate.goto = async () => {
      bot.entity.position = new Vec3(1.5, 0, 0.5)
      return { reached: true }
    }
    navigate.movements = () => ({})
    try {
      const result = await build.build(bot, {
        blueprint: { name: 'container-test', palette: { C: 'chest' }, layers: [['C']] },
        origin: { x: 0, y: 0, z: 0 },
        obtain: false
      })
      assert.equal(result.verified, true)
      assert.deepEqual(agent.state.ownedContainers, [{ name: 'chest', pos: { x: 0, y: 0, z: 0 } }])
    } finally {
      navigate.goto = goto
      navigate.movements = movements
    }
  })

  it('guards named valuable and NBT/enchanted stacks until confirmed', async () => {
    const bot = new EventEmitter()
    const diamond = fakeItem('diamond', 1)
    const enchanted = fakeItem('iron_pickaxe', 1, { enchants: [{ name: 'efficiency', lvl: 3 }] })
    const custom = fakeItem('iron_ingot', 1, { nbt: { value: { display: 'custom' } } })
    bot.registry = { itemsByName: Object.fromEntries(['diamond', 'iron_pickaxe', 'iron_ingot'].map(name => [name, { id: name }])) }
    bot.inventory = { items: () => [diamond, enchanted, custom] }
    assert.equal(deposit.needsConfirmation(bot, ['diamond']), true)
    assert.equal(deposit.needsConfirmation(bot, ['iron_pickaxe']), true)
    assert.equal(deposit.needsConfirmation(bot, ['iron_ingot']), true)
    assert.equal(deposit.needsConfirmation(bot, ['stone']), false)
    assert.deepEqual(deposit.PRECIOUS.test('netherite_ingot'), true)
  })

  it('requires explicit confirmation before calling the player-combat action', async () => {
    const bot = new EventEmitter()
    bot.username = 'Bedboo'
    const target = { id: 42, name: 'Rin', position: new Vec3(3, 64, 3) }
    bot.players = { Rin: { entity: target } }
    const combat = require('../src/skills/combat')
    const original = combat.fight
    let attacked = null
    combat.fight = async (source, entity, options) => {
      attacked = { source, entity, options }
      return { outcome: 'gone', attacks: 0, ms: 5 }
    }
    try {
      await assert.rejects(playerCombat.playerCombat(bot, { player: 'Rin' }), err => err.code === 'CONFIRM_REQUIRED')
      const result = await playerCombat.playerCombat(bot, { player: 'Rin', confirmed: true })
      assert.deepEqual(result, { player: 'Rin', outcome: 'gone', attacks: 0, ms: 5 })
      assert.equal(attacked.source, bot)
      assert.equal(attacked.entity, target)
      assert.equal(attacked.options.safe, true)
    } finally {
      combat.fight = original
    }
  })

  it('filters dropped entities by the requested item list and observes aborts', async () => {
    const bot = new EventEmitter()
    bot.entity = { position: new Vec3(0, 0, 0) }
    bot.entities = {}
    const inventoryItems = []
    bot.registry = { itemsByName: { apple: { id: 'apple' }, rotten_flesh: { id: 'rotten_flesh' } } }
    bot.inventory = { slots: new Array(46).fill(null), items: () => inventoryItems }
    let nextId = 1
    const addDrop = (name, position) => {
      const entity = { id: nextId++, name: 'item', position: new Vec3(...position), getDroppedItem: () => ({ name }) }
      bot.entities[entity.id] = entity
      return entity
    }
    const ignored = addDrop('rotten_flesh', [1, 0, 0])
    const wanted = addDrop('apple', [2, 0, 0])
    const waitForTicks = bot.waitForTicks
    bot.waitForTicks = async () => {
      if (bot.entity.position.distanceTo(wanted.position) < 0.9) {
        inventoryItems.push(fakeItem('apple', 1))
        delete bot.entities[wanted.id]
      }
    }
    const goto = navigate.goto
    navigate.goto = async () => { bot.entity.position = wanted.position.clone() }
    try {
      assert.deepEqual(await collect.collect(bot, { items: ['apple'], radius: 4, timeout: 1000 }), { collected: { apple: 1 } })
      assert.ok(bot.entities[ignored.id], 'unrequested drop remains untouched')
      const controller = new AbortController()
      controller.abort()
      await assert.rejects(collect.collect(bot, { items: ['apple'], signal: controller.signal }), err => err.code === 'ABORTED')
    } finally {
      navigate.goto = goto
      bot.waitForTicks = waitForTicks
    }
  })
})
