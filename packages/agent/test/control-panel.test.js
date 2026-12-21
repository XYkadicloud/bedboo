'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const { AIController } = require('../src/ai')
const { ControlPanel } = require('../src/control-panel')
const { createMcpServer } = require('../src/mcp')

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
    controller.testModel = async () => ({ ok: true, model: 'local-test', action: 'wait' })
    const mcp = createMcpServer(controller)
    const panel = new ControlPanel(controller)
    await panel.start()
    t.after(async () => {
      controller.stop()
      await panel.close()
      await mcp.close()
    })

    const page = await fetch(panel.url)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /data-control-token="([a-f0-9]{48})"/)
    const token = html.match(/data-control-token="([a-f0-9]{48})"/)[1]
    assert.equal((await fetch(new URL('/panel.css', panel.url))).status, 200)
    const state = await fetch(new URL('/state', panel.url)).then(response => response.json())
    assert.equal(state.control.mode, 'script')
    assert.equal(state.control.mcpEnabled, true)
    assert.equal(state.control.mcpAvailable, false)

    const testAi = await fetch(new URL('/test-ai', panel.url), {
      method: 'POST',
      headers: { origin: new URL(panel.url).origin, 'content-type': 'application/json', 'x-bedboo': token },
      body: '{}'
    })
    assert.equal(testAi.status, 200)
    assert.deepEqual(await testAi.json(), { ok: true, model: 'local-test', action: 'wait' })

    const startedMcp = await fetch(new URL('/mcp', panel.url), {
      method: 'POST',
      headers: { origin: new URL(panel.url).origin, 'content-type': 'application/json', 'x-bedboo': token },
      body: JSON.stringify({ action: 'start-http' })
    })
    const mcpDetails = await startedMcp.json()
    assert.equal(startedMcp.status, 200)
    assert.equal(mcpDetails.running, true)
    assert.equal(mcpDetails.url.startsWith('http://127.0.0.1:'), true)
    assert.equal(typeof mcpDetails.token, 'string')
    assert.equal((await fetch(new URL('/state', panel.url)).then(response => response.json())).control.mcpAvailable, true)

    const endpoint = new URL('/config', panel.url)
    const config = await fetch(endpoint, {
      method: 'POST',
      headers: { origin: new URL(panel.url).origin, 'content-type': 'application/json', 'x-bedboo': token },
      body: JSON.stringify({ mode: 'hybrid', owner: 'Rin', keywords: [{ match: '跟我走', command: 'follow {player}' }] })
    })
    assert.equal(config.status, 200)
    assert.equal(controller.owner, 'Rin')
    assert.equal(controller.mode, 'hybrid')

    const mcpDisabled = await fetch(new URL('/config', panel.url), {
      method: 'POST',
      headers: { origin: new URL(panel.url).origin, 'content-type': 'application/json', 'x-bedboo': token },
      body: JSON.stringify({ mcpEnabled: false })
    })
    assert.equal(mcpDisabled.status, 200)
    assert.equal(mcp.enabled, false)

    const mcpRequest = await fetch(mcp.url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + mcp.token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'bedboo_send_command', arguments: { text: 'follow Rin' } } })
    }).then(response => response.json())
    assert.equal(mcpRequest.result.isError, true)
    assert.match(mcpRequest.result.content[0].text, /本机面板暂停/)

    const stoppedMcp = await fetch(new URL('/mcp', panel.url), {
      method: 'POST',
      headers: { origin: new URL(panel.url).origin, 'content-type': 'application/json', 'x-bedboo': token },
      body: JSON.stringify({ action: 'stop-http' })
    })
    assert.equal(stoppedMcp.status, 200)
    assert.equal((await stoppedMcp.json()).running, false)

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
