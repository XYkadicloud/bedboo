'use strict'

const { describe, it } = require('node:test')
const assert = require('assert')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')
const { Agent, safeNudge } = require('../src/runner')

function fakeBot () {
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0, 64, 0), yaw: 0 }
  bot.health = 20
  bot.isAlive = true
  bot.game = { dimension: 'overworld' }
  bot.inventory = { items: () => [], slots: [] }
  bot.clearControlStates = () => {}
  return bot
}

describe('Agent retry and cancellation controls', () => {
  it('stop removes every listener registered by start and is idempotent', async () => {
    const bot = fakeBot()
    bot._client = new EventEmitter()
    bot.pathfinder = { setMovements () {}, setGoal () {} }
    const agent = new Agent({ bot, safety: false, autoEat: false, keepFed: false })
    agent.started = true
    agent._listen(bot, 'health', () => {})
    agent._listen(bot, 'death', () => {})
    agent._listen(bot, 'diggingAborted', () => {})
    agent._listen(bot, 'blockUpdate', () => {}, { prepend: true })
    agent._listen(bot, 'kicked', () => {})
    agent._listen(bot, 'end', () => {})
    agent._listen(bot._client, 'death_info', () => {})
    const listenerCount = bot.listenerCount('health') + bot.listenerCount('death') + bot.listenerCount('diggingAborted') + bot.listenerCount('blockUpdate') + bot.listenerCount('kicked') + bot.listenerCount('end') + bot._client.listenerCount('death_info')
    assert.ok(listenerCount > 0)
    await Promise.all([agent.stop(), agent.stop()])
    assert.strictEqual(bot.listenerCount('health'), 0)
    assert.strictEqual(bot.listenerCount('death'), 0)
    assert.strictEqual(bot.listenerCount('diggingAborted'), 0)
    assert.strictEqual(bot.listenerCount('blockUpdate'), 0)
    assert.strictEqual(bot.listenerCount('kicked'), 0)
    assert.strictEqual(bot.listenerCount('end'), 0)
    assert.strictEqual(bot._client.listenerCount('death_info'), 0)
  })

  it('start failure removes spawn wait listeners and closes the bot', async () => {
    const bot = fakeBot()
    bot._client = new EventEmitter()
    bot.quit = reason => { bot.emit('end', reason) }
    const agent = new Agent({ bot, safety: false, autoEat: false })
    agent._start = async () => {
      agent._listen(bot, 'health', () => {})
      throw new Error('plugin setup failed')
    }
    await assert.rejects(agent.start(), /plugin setup failed/)
    assert.strictEqual(bot.listenerCount('health'), 0)
    assert.strictEqual(agent.started, false)
  })

  it('retries transient errors at most maxRetries times', async () => {
    let attempts = 0
    const agent = new Agent({
      bot: fakeBot(),
      skills: {
        task: async () => {
          attempts++
          if (attempts < 3) throw Object.assign(new Error('no route yet'), { code: 'NO_PATH' })
          return { ok: true }
        }
      }
    })
    agent.startedAt = Date.now()
    assert.deepStrictEqual(await agent.run('task', {}, { maxRetries: 2 }), { ok: true })
    assert.strictEqual(attempts, 3)
    assert.strictEqual(agent.tasks[0].attempts, 3)
    assert.strictEqual(agent.events.filter(e => e.type === 'task-retry').length, 2)
  })

  it('does not retry non-transient errors when maxRetries is enabled', async () => {
    let attempts = 0
    const agent = new Agent({
      bot: fakeBot(),
      skills: {
        task: async () => {
          attempts++
          throw Object.assign(new Error('bad arguments'), { code: 'FAILED' })
        }
      }
    })
    agent.startedAt = Date.now()
    await assert.rejects(agent.run('task', {}, { maxRetries: 2 }), /bad arguments/)
    assert.strictEqual(attempts, 1)
  })

  it('adds a death cause only from the Bedrock death_info packet', () => {
    const agent = new Agent({ bot: fakeBot(), skills: {} })
    agent.startedAt = Date.now()
    const events = []
    agent.on('event', event => events.push(event))
    agent.onDeath()
    assert.strictEqual(agent.state.lastDeath.cause, undefined)
    assert.strictEqual(agent.onDeathInfo({ cause: 'death.attack.lava', messages: ['burned'] }), true)
    assert.strictEqual(agent.state.lastDeath.cause, 'death.attack.lava')
    assert.deepStrictEqual(events.at(-1).messages, ['burned'])
    agent._lastDeathAt -= 11000
    assert.strictEqual(agent.onDeathInfo({ cause: 'late packet' }), false)
  })

  it('cancels an escape phase and prevents the old task from retrying', async () => {
    const agent = new Agent({ bot: fakeBot(), skills: { task: async () => new Promise(() => {}) } })
    agent.startedAt = Date.now()
    agent.watchdog = (controller) => {
      controller.abort(Object.assign(new Error('stuck'), { code: 'STUCK' }))
      return setTimeout(() => {}, 60000)
    }
    agent.unstuck = ({ signal }) => new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason)
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    const running = agent.run('task', {}, { maxRetries: 2, stuckMs: 30000 })
    await new Promise(resolve => setImmediate(resolve))
    assert.strictEqual(agent.cancelCurrentTask('owner cancelled'), true)
    await assert.rejects(running, err => err.code === 'CANCELLED')
    assert.strictEqual(agent.tasks[0].attempts, 1)
    assert.strictEqual(agent.events.filter(e => e.type === 'task-retry').length, 0)
    assert.strictEqual(agent.cancelCurrentTask(), false)
  })

  it('does not jump backward unless a safe landing cell is loaded', async () => {
    const bot = fakeBot()
    const controls = []
    bot.setControlState = (name, value) => controls.push([name, value])
    bot.blockAt = () => ({ name: 'air', boundingBox: 'empty' })
    assert.strictEqual(await safeNudge(bot), false)
    assert.deepStrictEqual(controls, [])
  })

  it('jumps backward when the destination has a solid floor and clear headroom', async () => {
    const bot = fakeBot()
    const controls = []
    bot.setControlState = (name, value) => controls.push([name, value])
    bot.waitForTicks = async () => { bot.entity.position.z += 0.4 }
    bot.blockAt = position => {
      if (position.x === 0 && position.y === 63 && position.z === 1) return { name: 'stone', boundingBox: 'block' }
      return { name: 'air', boundingBox: 'empty' }
    }
    assert.strictEqual(await safeNudge(bot), true)
    assert.deepStrictEqual(controls, [['back', true], ['jump', true], ['back', false], ['jump', false]])
  })
})
