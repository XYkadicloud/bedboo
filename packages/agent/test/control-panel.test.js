'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { AIController } = require('../src/ai')
const { ControlPanel } = require('../src/control-panel')
const { createMcpServer } = require('../src/mcp')

describe('local control panel', () => {
  it('validates and proxies server connection and reconnect actions', async t => {
    const calls = []
    const controller = {
      connection: { host: 'old.example', port: 19132, version: '1.26.71.1', transport: 'nethernet', online: true, switching: false, error: null },
      panelState: () => ({ control: { connection: controller.connection } }),
      panelCommand: () => {},
      configure: () => {},
      controlState: () => ({ connection: controller.connection }),
      reconnect: async updates => {
        if (updates.host && /\s/.test(updates.host)) throw new Error('host is invalid')
        calls.push(updates)
        controller.connection = { host: updates.host ?? 'old.example', port: updates.port ?? 19132, version: updates.version ?? '1.26.71.1', transport: updates.transport ?? 'nethernet', online: true, switching: false, error: null }
        return controller.connection
      }
    }
    const panel = new ControlPanel(controller)
    await panel.start()
    t.after(() => panel.close())
    const html = await fetch(panel.url).then(response => response.text())
    const token = html.match(/data-control-token="([a-f0-9]{48})"/)[1]
    const headers = { origin: new URL(panel.url).origin, 'content-type': 'application/json', 'x-bedboo': token }
    const connect = await fetch(new URL('/connection', panel.url), { method: 'POST', headers, body: JSON.stringify({ action: 'connect', host: 'new.example', port: 19145, version: '1.26.71.1', transport: 'nethernet' }) })
    assert.equal(connect.status, 200)
    assert.equal((await connect.json()).connection.host, 'new.example')
    assert.deepEqual(calls[0], { action: 'connect', host: 'new.example', port: 19145, version: '1.26.71.1', transport: 'nethernet' })
    const reconnect = await fetch(new URL('/connection', panel.url), { method: 'POST', headers, body: JSON.stringify({ action: 'reconnect' }) })
    assert.equal(reconnect.status, 200)
    assert.deepEqual(calls[1], {})
    const invalid = await fetch(new URL('/connection', panel.url), { method: 'POST', headers, body: JSON.stringify({ action: 'connect', host: 'bad host', port: 19145, version: '1.26.71.1', transport: 'nethernet' }) })
    assert.equal(invalid.status, 400)
    assert.match((await invalid.json()).error, /host|连接操作|invalid/i)
    const extra = await fetch(new URL('/connection', panel.url), { method: 'POST', headers, body: JSON.stringify({ action: 'reconnect', host: 'unexpected.example' }) })
    assert.equal(extra.status, 400)
  })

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
      body: JSON.stringify({ mode: 'hybrid', owner: 'Rin', admins: ['Rin', 'Mina'], confirmationMode: 'anyone', keywords: [{ match: '跟我走', command: 'follow {player}' }] })
    })
    assert.equal(config.status, 200)
    assert.equal(controller.owner, 'Rin')
    assert.deepStrictEqual(controller.admins, ['Rin', 'Mina'])
    assert.equal(controller.confirmationMode, 'anyone')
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
    const runtimeDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'bedboo-panel-runtime-'))
    const aiController = new AIController(agent, {
      mode: 'script',
      memoryFile: path.join(runtimeDirectory, 'memory.md'),
      personaFile: path.join(runtimeDirectory, 'persona.md'),
      skillsDirectory: path.join(runtimeDirectory, 'skills'),
      llm: async () => ({ action: 'chat', say: 'AI 已收到' })
    })
    aiController.start()
    const aiPanel = new ControlPanel(aiController)
    await aiPanel.start()
    t.after(async () => { aiController.stop(); await aiPanel.close(); await fs.rm(runtimeDirectory, { recursive: true, force: true }) })
    const aiHtml = await fetch(aiPanel.url).then(response => response.text())
    const aiToken = aiHtml.match(/data-control-token="([a-f0-9]{48})"/)[1]
    const aiResult = await fetch(new URL('/command', aiPanel.url), {
      method: 'POST',
      headers: { origin: new URL(aiPanel.url).origin, 'content-type': 'application/json', 'x-bedboo': aiToken },
      body: JSON.stringify({ text: '你在吗？', forceAi: true })
    })
    assert.equal(aiResult.status, 200)
    await aiController.queue
    assert.equal(messages.at(-1), 'AI 已收到')
    assert.deepEqual(aiController.panelState().conversation.slice(-2).map(item => [item.who, item.text]), [['网页面板', '你在吗？'], ['Bedboo', 'AI 已收到']])

    const runtime = await fetch(new URL('/runtime', aiPanel.url)).then(response => response.json())
    assert.match(runtime.memory.text, /岁夏长期记忆/)
    assert.match(runtime.persona.text, /岁夏人格档案/)
    assert.deepEqual(runtime.skills, [])
    const memoryWrite = await fetch(new URL('/memory', aiPanel.url), {
      method: 'POST',
      headers: { origin: new URL(aiPanel.url).origin, 'content-type': 'application/json', 'x-bedboo': aiToken },
      body: JSON.stringify({ text: '木箱坐标是 12 64 8。', mode: 'append', expectedRevision: runtime.memory.revision })
    })
    assert.equal(memoryWrite.status, 200)
    const personaWrite = await fetch(new URL('/persona', aiPanel.url), {
      method: 'POST',
      headers: { origin: new URL(aiPanel.url).origin, 'content-type': 'application/json', 'x-bedboo': aiToken },
      body: JSON.stringify({ text: '# 人格\n说话简洁友好。', expectedRevision: runtime.persona.revision })
    })
    assert.equal(personaWrite.status, 200)
    assert.match((await fetch(new URL('/runtime', aiPanel.url)).then(response => response.json())).persona.text, /简洁友好/)
    const skillWrite = await fetch(new URL('/skills', aiPanel.url), {
      method: 'POST',
      headers: { origin: new URL(aiPanel.url).origin, 'content-type': 'application/json', 'x-bedboo': aiToken },
      body: JSON.stringify({
        definition: {
          name: 'collect_radius',
          description: '按半径捡取掉落物',
          parameters: { type: 'object', properties: { radius: { type: 'integer', minimum: 1, maximum: 16 } }, required: ['radius'], additionalProperties: false },
          steps: [{ skill: 'collect', args: { radius: { $param: 'radius' } } }]
        }
      })
    })
    assert.equal(skillWrite.status, 200)
    assert.equal((await fetch(new URL('/runtime', aiPanel.url)).then(response => response.json())).skills[0].name, 'collect_radius')
  })

  it('exposes ordered MCP tasks to the panel and cancels through the local token', async t => {
    const calls = []
    const controller = {
      panelState: () => ({ control: {} }),
      panelCommand: () => {},
      configure: () => {},
      mcpServer: {
        panelTasks: () => [{ taskId: 'sequence-1', kind: 'sequence', status: 'running', currentStep: { index: 2, total: 3, skill: 'mine', args: { item: 'coal' } }, stepResults: [{ index: 1, skill: 'obtain' }] }],
        _callTool: async (name, args) => {
          calls.push({ name, args })
          return { structuredContent: { taskId: args.taskId, cancelled: true, status: 'cancelled' } }
        }
      }
    }
    const panel = new ControlPanel(controller)
    await panel.start()
    t.after(() => panel.close())
    const html = await fetch(panel.url).then(response => response.text())
    const token = html.match(/data-control-token="([a-f0-9]{48})"/)[1]
    const tasks = await fetch(new URL('/tasks', panel.url)).then(response => response.json())
    assert.equal(tasks.tasks[0].currentStep.index, 2)
    const response = await fetch(new URL('/task', panel.url), {
      method: 'POST',
      headers: { origin: new URL(panel.url).origin, 'content-type': 'application/json', 'x-bedboo': token },
      body: JSON.stringify({ action: 'cancel', taskId: 'sequence-1' })
    })
    assert.equal(response.status, 200)
    assert.deepEqual(calls, [{ name: 'bedboo_cancel_task', args: { taskId: 'sequence-1' } }])
    assert.equal((await response.json()).cancelled, true)
  })
})
