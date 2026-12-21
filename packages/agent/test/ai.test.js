'use strict'

const { describe, it } = require('node:test')
const assert = require('assert')
const { EventEmitter } = require('events')
const { validateDecision, parseModelText, AIController } = require('../src/ai')

describe('AI decision validation', () => {
  it('accepts a bounded skill decision and strips long chat text', () => {
    const decision = validateDecision({ action: 'skill', skill: 'obtain', args: { item: 'stone', count: 2 }, say: 'a'.repeat(300) })
    assert.strictEqual(decision.args.count, 2)
    assert.strictEqual(decision.say.length, 160)
  })

  it('rejects markdown, unknown skills, non integer coordinates and out of range counts', () => {
    assert.throws(() => parseModelText('```json {"action":"wait"}```'), /one JSON object/)
    assert.throws(() => validateDecision({ action: 'skill', skill: 'teleport', args: {} }), /invalid skill/)
    assert.throws(() => validateDecision({ action: 'skill', skill: 'goto', args: { x: 1, y: 2.5, z: 3 } }), /goto.y/)
    assert.throws(() => validateDecision({ action: 'skill', skill: 'mine', args: { item: 'stone', count: 641 } }), /count/)
    assert.throws(() => validateDecision({ action: 'skill', skill: 'mine', args: { all: [{ item: 'stone', count: 0 }] } }), /mine.all count/)
    assert.throws(() => validateDecision({ action: 'skill', skill: 'build', args: { blueprint: 'house5x5', origin: { x: 0.5, y: 64, z: 0 } } }), /build.origin.x/)
    assert.throws(() => validateDecision({ action: 'skill', skill: 'sleep', args: { shelter: 'yes' } }), /sleep.shelter/)
  })
})

function fakeAgent () {
  const bot = new EventEmitter()
  bot.chat = () => {}
  bot.entities = {}
  bot.players = {}
  bot.inventory = { items: () => [], slots: [] }
  bot.entity = { position: { distanceTo: () => 0 } }
  bot.registry = { blocksByName: {} }
  const agent = new EventEmitter()
  agent.bot = bot
  agent.calls = []
  agent.run = async (skill, args) => { agent.calls.push({ skill, args }); return { skill, args } }
  agent.event = () => {}
  agent.cancelCurrentTask = () => true
  return { agent, bot }
}

describe('AI controller safety and script commands', () => {
  it('requires owner confirmation for a player fight and accepts yes', async () => {
    const { agent, bot } = fakeAgent()
    bot.players.Rin = { entity: { id: 2, position: { distanceTo: () => 2 } } }
    const sent = []
    bot.chat = (text) => sent.push(text)
    const ai = new AIController(agent, { owner: 'Rin', mode: 'script' })
    ai.start()
    const pending = await ai.executeDecision({ action: 'skill', skill: 'fight', args: { target: 'Rin' } })
    assert.deepStrictEqual(pending, { pending: true })
    assert.match(sent[0], /回复“好”或“可以”/)
    bot.emit('chat', 'Rin', 'yes')
    await new Promise(resolve => setImmediate(resolve))
    await ai.queue
    assert.deepStrictEqual(agent.calls[0], { skill: 'player-combat', args: { player: 'Rin', confirmed: true } })
    ai.stop()
  })

  it('script mode maps goto to the existing navigate skill', async () => {
    const { agent, bot } = fakeAgent()
    const ai = new AIController(agent, { owner: 'Rin', mode: 'script' })
    ai.start()
    bot.emit('chat', 'Rin', 'goto 1 64 -2')
    await ai.queue
    assert.deepStrictEqual(agent.calls[0], { skill: 'navigate', args: { position: { x: 1, y: 64, z: -2 } } })
    ai.stop()
  })

  it('hybrid mode runs explicit skills and hot keyword rules without calling the model', async () => {
    const { agent, bot } = fakeAgent()
    const ai = new AIController(agent, { owner: 'Rin', mode: 'hybrid', keywords: [{ match: '跟我走', command: 'follow {player}' }] })
    ai.start()
    bot.players.Rin = { entity: { position: { distanceTo: () => 2 } } }
    bot.emit('chat', 'Rin', 'mine diamond 3')
    await ai.queue
    assert.deepStrictEqual(agent.calls[0], { skill: 'mine', args: { item: 'diamond', count: 3 } })
    bot.emit('chat', 'Rin', '跟我走')
    await ai.queue
    assert.deepStrictEqual(agent.calls[1], { skill: 'follow', args: { player: 'Rin', range: 2 } })
    ai.stop()
  })

  it('applies controller configuration atomically and rejects invalid keyword rules', () => {
    const { agent } = fakeAgent()
    const ai = new AIController(agent)
    assert.throws(() => ai.configure({ mode: 'ai', pollMs: 2, keywords: [{ match: 'x', command: '/op' }] }), /pollMs/)
    assert.equal(ai.mode, 'script')
    ai.configure({ mode: 'hybrid', pollMs: 1000, players: 'chat', keywords: [{ match: '跟着', command: 'follow {player}' }] })
    assert.equal(ai.mode, 'hybrid')
    assert.equal(ai.pollMs, 1000)
    assert.equal(ai.players, 'chat')
    assert.equal(ai.matchKeyword('请跟着我'), 'follow {player}')
  })

  it('shows food nutrition, allows natural resource gathering, and guards building blocks', () => {
    const { agent, bot } = fakeAgent()
    bot.food = 13
    bot.health = 18
    bot.inventory.items = () => [{ name: 'bread', count: 2 }]
    bot.registry.foodsByName = { bread: { foodPoints: 5, saturation: 6 } }
    bot.registry.blocksByName = { oak_log: { id: 1 }, stone: { id: 2 }, oak_planks: { id: 3 } }
    const ai = new AIController(agent, { owner: 'Rin' })
    const snapshot = ai.snapshot()
    assert.deepStrictEqual(snapshot.nutrition.foods[0], { item: 'bread', count: 2, foodPoints: 5, saturation: 6, edible: true })
    assert.equal(ai.isDangerous(validateDecision({ action: 'skill', skill: 'obtain', args: { item: 'oak_log', count: 4 } })), false)
    assert.equal(ai.isDangerous(validateDecision({ action: 'skill', skill: 'mine', args: { block: 'stone', count: 4 } })), false)
    assert.equal(ai.isDangerous(validateDecision({ action: 'skill', skill: 'obtain', args: { item: 'oak_planks', count: 4 } })), true)
    assert.equal(ai.isDangerous(validateDecision({ action: 'skill', skill: 'mine', args: { item: 'diamond', count: 4 } })), false)
  })

  it('times out a model callback that never resolves', async () => {
    const { agent } = fakeAgent()
    const ai = new AIController(agent, { llm: () => new Promise(() => {}), requestTimeoutMs: 10 })
    const started = Date.now()
    await assert.rejects(ai.askModel({ trigger: 'test', snapshot: {} }), /timed out after 10 ms/)
    assert.ok(Date.now() - started < 1000)
  })
})
