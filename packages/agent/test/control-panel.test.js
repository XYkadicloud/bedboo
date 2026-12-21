'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const { AIController } = require('../src/ai')
const { ControlPanel } = require('../src/control-panel')

describe('local control panel', () => {
  it('serves the panel and state, hot-applies config, accepts commands, and checks local request tokens', async t => {
    const bot = new EventEmitter()
    const messages = []
    bot.username = 'Bedboo'
    bot.chat = message => messages.push(message)
    bot.players = {}
    bot.entities = {}
    bot.inventory = { items: () => [], slots: [] }
    bot.entity = { position: { distanceTo: () => 0 } }
    bot.registry = { blocksByName: {} }
    const agent = new EventEmitter()
    agent.bot = bot
    agent.run = async () => ({ ok: true })
    agent.cancelCurrentTask = () => false
    agent.event = () => {}
    const controller = new AIController(agent)
    controller.start()
    const panel = new ControlPanel(controller)
    await panel.start()
    t.after(async () => {
      controller.stop()
      await panel.close()
    })

    const page = await fetch(panel.url)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /data-control-token="([a-f0-9]{48})"/)
    const token = html.match(/data-control-token="([a-f0-9]{48})"/)[1]
    assert.equal((await fetch(new URL('/panel.css', panel.url))).status, 200)
    const state = await fetch(new URL('/state', panel.url)).then(response => response.json())
    assert.equal(state.control.mode, 'script')

    const endpoint = new URL('/config', panel.url)
    const config = await fetch(endpoint, {
      method: 'POST',
      headers: { origin: new URL(panel.url).origin, 'content-type': 'application/json', 'x-bedboo': token },
      body: JSON.stringify({ mode: 'hybrid', owner: 'Rin', keywords: [{ match: '跟我走', command: 'follow {player}' }] })
    })
    assert.equal(config.status, 200)
    assert.equal(controller.owner, 'Rin')
    assert.equal(controller.mode, 'hybrid')

    const denied = await fetch(new URL('/config', panel.url), {
      method: 'POST',
      headers: { origin: new URL(panel.url).origin, 'content-type': 'application/json', 'x-bedboo': 'bad' },
      body: JSON.stringify({ mode: 'ai' })
    })
    assert.equal(denied.status, 403)

    const sent = await fetch(new URL('/command', panel.url), {
      method: 'POST',
      headers: { origin: new URL(panel.url).origin, 'content-type': 'application/json', 'x-bedboo': token },
      body: JSON.stringify({ text: 'chat 面板联通' })
    })
    assert.equal(sent.status, 200)
    assert.deepEqual(messages, ['面板联通'])
  })
})
