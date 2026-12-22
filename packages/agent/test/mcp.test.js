'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const { mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { BedbooMcpServer, PROTOCOL_VERSION } = require('../src/mcp')
const { AIController } = require('../src/ai')
const { TaskPlanStore } = require('../src/plan-store')

function fakeController () {
  const controller = new EventEmitter()
  controller.calls = []
  controller.events = [{ type: 'start', t: 0 }, { type: 'task-end', t: 4, ok: true }]
  controller.panelState = () => ({ self: { health: 20 }, control: { mode: 'script' } })
  controller.controlState = () => ({ mode: 'script', pollMs: 0 })
  controller.pending = null
  controller.currentTask = null
  controller.spoken = []
  controller.say = text => controller.spoken.push(text)
  controller.agent = { cancelCurrentTask: reason => { controller.calls.push({ type: 'cancel-agent-task', reason }); return true } }
  controller.panelCommand = (text, options = {}) => {
    if (/^(好|可以|yes|y|确认|ok)$/i.test(text)) throw new Error('test: confirmation came from game owner only')
    if (text.startsWith('/')) throw new Error('斜杠命令不会执行')
    if (/^(不|不要|no|n|取消|cancel)$/i.test(text) && controller.pending) {
      const { skill, args } = controller.pending.decision
      controller.pending = null
      controller.emit('confirmation-cleared', { skill, args, reason: 'cancelled' })
    }
    if (/^(不|不要|no|n|取消|cancel)$/i.test(text) && controller.pending) {
      controller.pending = null
      controller.emit('confirmation-cancelled')
    }
    controller.calls.push({ type: 'command', text })
    const previousTaskId = controller.activeMcpTaskId
    controller.activeMcpTaskId = options.taskId
    try {
      options.onStart?.()
      if (controller.commandResult?.pending && options.taskId) {
        const decision = { skill: 'fight', args: { target: 'zombie' } }
        controller.pending = { decision }
        controller.emit('confirmation-needed', decision)
      }
    } finally {
      controller.activeMcpTaskId = previousTaskId
    }
    return controller.commandResult ?? { ok: true }
  }
  controller.configure = updates => {
    if (updates.mode && !['script', 'hybrid', 'ai'].includes(updates.mode)) throw new Error('invalid mode')
    controller.calls.push({ type: 'configure', updates })
  }
  controller._enqueue = fn => {
    const run = controller.queue.then(fn, fn)
    controller.queue = run.catch(() => {})
    return run
  }
  controller.queue = Promise.resolve()
  controller.gated = false
  controller.releases = []
  controller.executeDecision = async (decision, options) => {
    controller.calls.push({ type: 'decision', decision, options })
    if (decision.skill === 'fight' && !options?.confirmed) {
      controller.pending = { decision }
      controller.emit('confirmation-needed', { skill: decision.skill, args: decision.args })
      return { pending: true }
    }
    const agentSkill = decision.skill === 'fight' ? 'combat' : decision.skill
    controller.currentTask = { name: agentSkill }
    controller.emit('event', { type: 'task-start', task: agentSkill, skill: agentSkill, args: decision.args })
    if (controller.gated) await new Promise(resolve => controller.releases.push(resolve))
    await new Promise(resolve => setImmediate(resolve))
    controller.emit('event', { type: 'task-end', task: agentSkill, ok: true })
    controller.currentTask = null
    return { ok: true }
  }
  return controller
}

function parseLines (stream) {
  return new Promise(resolve => {
    let buffer = ''
    stream.on('data', chunk => {
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop()
      if (lines.length) resolve(lines.filter(Boolean).map(line => JSON.parse(line)))
    })
  })
}

function call (server, id, name, args = {}) {
  return server.dispatch({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
}

async function until (predicate) {
  for (let i = 0; i < 1000; i++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  assert.fail('condition did not become true')
}

describe('MCP control bridge', () => {
  it('implements initialize, tools/list and bounded tools/call', async () => {
    const controller = fakeController()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    const initialized = await server.dispatch({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    assert.equal(initialized.result.protocolVersion, PROTOCOL_VERSION)
    assert.match(initialized.result.instructions, /不能确认/)
    const listed = await server.dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    assert.deepEqual(listed.result.tools.map(tool => tool.name), [
      'bedboo_get_state',
      'bedboo_list_skills',
      'bedboo_save_skill',
      'bedboo_reload_skills',
      'bedboo_get_memory',
      'bedboo_write_memory',
      'bedboo_get_persona',
      'bedboo_write_persona',
      'bedboo_get_inventory',
      'bedboo_get_surroundings',
      'bedboo_get_activity',
      'bedboo_run_skill',
      'bedboo_get_task',
      'bedboo_wait_task',
      'bedboo_cancel_task',
      'bedboo_connect',
      'bedboo_get_events',
      'bedboo_get_chat',
      'bedboo_wait_events',
      'bedboo_wait_chat',
      'bedboo_say',
      'bedboo_run_sequence',
      'bedboo_run_temporary',
      'bedboo_list_plans',
      'bedboo_save_plan',
      'bedboo_run_plan',
      'bedboo_delete_plan',
      'bedboo_send_command',
      'bedboo_ask_ai',
      'bedboo_configure'
    ])
    const configTool = listed.result.tools.find(tool => tool.name === 'bedboo_configure')
    assert.equal(Object.hasOwn(configTool.inputSchema.properties, 'owner'), false)
    assert.deepEqual(configTool.inputSchema.properties.keywords.items.required, ['match', 'command'])
    const state = await call(server, 3, 'bedboo_get_state')
    assert.equal(state.result.structuredContent.self.health, 20)
    const inventory = await call(server, 31, 'bedboo_get_inventory')
    assert.deepEqual(inventory.result.structuredContent.inventory, {})
    const surroundings = await call(server, 32, 'bedboo_get_surroundings')
    assert.deepEqual(surroundings.result.structuredContent.surroundings, { entities: [], blocks: [] })
    const activity = await call(server, 33, 'bedboo_get_activity', { limit: 1 })
    assert.equal(activity.result.structuredContent.events.length, 1)
    const events = await call(server, 4, 'bedboo_get_events', { limit: 1 })
    assert.equal(events.result.structuredContent.events.length, 1)
    const config = await call(server, 5, 'bedboo_configure', { mode: 'hybrid', keywords: [{ match: '跟随', command: 'follow Rin' }] })
    assert.equal(config.result.structuredContent.configured, true)
    assert.equal(controller.calls.length, 1)
    await server.close()
  })

  it('exposes memory and runs a saved hot skill through the updated MCP tool list', async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'bedboo-mcp-runtime-'))
    const bot = new EventEmitter()
    bot.username = 'Bedboo'
    bot.players = {}
    bot.entities = {}
    bot.inventory = { items: () => [], slots: [] }
    bot.entity = { position: { distanceTo: () => 0 } }
    bot.registry = { blocksByName: {}, itemsByName: {} }
    const agent = new EventEmitter()
    const ran = []
    agent.bot = bot
    agent.skills = Object.create(null)
    agent.run = async (skill, args) => {
      ran.push({ skill, args })
      return { skill, args }
    }
    const controller = new AIController(agent, {
      memoryFile: path.join(directory, 'memory.md'),
      personaFile: path.join(directory, 'persona.md'),
      skillsDirectory: path.join(directory, 'skills')
    }).start()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    await server.startHttp({ host: '127.0.0.1', port: 0 })
    const stream = await fetch(server.url, { headers: { accept: 'text/event-stream', 'x-bedboo-mcp': 'test-token-123456789' } })
    assert.equal(stream.status, 200)
    const reader = stream.body.getReader()
    await reader.read()
    t.after(async () => {
      await reader.cancel().catch(() => {})
      await server.close()
      controller.stop()
      await rm(directory, { recursive: true, force: true })
    })

    const remembered = await call(server, 71, 'bedboo_write_memory', { text: '基地箱子在 10 64 20。', mode: 'append' })
    assert.equal(remembered.result.structuredContent.bytes > 0, true)
    const memory = await call(server, 72, 'bedboo_get_memory', { query: '基地箱子' })
    assert.match(memory.result.structuredContent.text, /10 64 20/)
    const persona = await call(server, 721, 'bedboo_get_persona')
    assert.match(persona.result.structuredContent.text, /岁夏人格档案/)
    const updatedPersona = await call(server, 722, 'bedboo_write_persona', { text: '# 人格\n执行后简短汇报。', expectedRevision: persona.result.structuredContent.revision })
    assert.equal(updatedPersona.result.structuredContent.bytes > 0, true)
    assert.match((await call(server, 723, 'bedboo_get_persona')).result.structuredContent.text, /简短汇报/)

    const saved = await call(server, 73, 'bedboo_save_skill', {
      definition: {
        name: 'collect_close',
        description: '收集附近掉落物',
        parameters: {
          type: 'object',
          properties: { radius: { type: 'integer', minimum: 1, maximum: 16 } },
          required: ['radius'],
          additionalProperties: false
        },
        steps: [{ skill: 'collect', args: { radius: { $param: 'radius' } } }]
      }
    })
    assert.equal(saved.result.structuredContent.saved, true)
    const notification = await reader.read()
    assert.match(new TextDecoder().decode(notification.value), /notifications\/tools\/list_changed/)

    const tools = await server.dispatch({ jsonrpc: '2.0', id: 74, method: 'tools/list', params: {} })
    assert.ok(tools.result.tools.some(tool => tool.name === 'bedboo_skill_collect_close'))
    const started = await call(server, 75, 'bedboo_skill_collect_close', { radius: 4 })
    const taskId = started.result.structuredContent.taskId
    await until(() => server.tasks.get(taskId)?.status === 'succeeded')
    assert.deepEqual(ran, [{ skill: 'collect', args: { radius: 4 } }])

    controller.configure({ skills: ['collect'] })
    await controller.reloadRuntimeSkills()
    const disabledTools = await server.dispatch({ jsonrpc: '2.0', id: 76, method: 'tools/list', params: {} })
    assert.equal(disabledTools.result.tools.some(tool => tool.name === 'bedboo_skill_collect_close'), false)
    assert.ok(disabledTools.result.tools.find(tool => tool.name === 'bedboo_configure').inputSchema.properties.skills.items.enum.includes('collect_close'))
    const disabledCall = await call(server, 77, 'bedboo_skill_collect_close', { radius: 4 })
    assert.equal(disabledCall.result.isError, true)
    const reenabled = await call(server, 79, 'bedboo_configure', { skills: ['collect', 'collect_close'] })
    assert.equal(reenabled.result.structuredContent.configured, true)
    const enabledTools = await server.dispatch({ jsonrpc: '2.0', id: 78, method: 'tools/list', params: {} })
    assert.ok(enabledTools.result.tools.some(tool => tool.name === 'bedboo_skill_collect_close'))
  })

  it('runs sequence skills in order and stops at the first failed step', async () => {
    const controller = fakeController()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    const started = await call(server, 1, 'bedboo_run_sequence', {
      steps: [
        { skill: 'goto', args: { x: 12, y: 64, z: -2 } },
        { skill: 'collect', args: {} }
      ]
    })
    const taskId = started.result.structuredContent.taskId
    await until(() => server.tasks.get(taskId)?.status === 'succeeded')
    const decisions = controller.calls.filter(item => item.type === 'decision')
    assert.deepEqual(decisions.map(item => item.decision.skill), ['goto', 'collect'])
    assert.deepEqual(server.tasks.get(taskId).result.steps.map(step => step.index), [1, 2])

    const decisionCountBeforeFailure = controller.calls.filter(item => item.type === 'decision').length
    controller.executeDecision = async decision => {
      controller.calls.push({ type: 'decision', decision })
      if (decision.skill === 'goto') throw new Error('path blocked')
      return { ok: true }
    }
    const failed = await call(server, 2, 'bedboo_run_sequence', {
      steps: [
        { skill: 'goto', args: { x: 1, y: 64, z: 1 } },
        { skill: 'collect', args: {} }
      ]
    })
    const failedId = failed.result.structuredContent.taskId
    await until(() => server.tasks.get(failedId)?.status === 'failed')
    assert.deepEqual(controller.calls.filter(item => item.type === 'decision').slice(decisionCountBeforeFailure).map(item => item.decision.skill), ['goto'])
    await server.close()
  })

  it('validates sequence size, keeps stop last, and exposes JSON-safe progress', async () => {
    const controller = fakeController()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    const tooMany = await call(server, 1, 'bedboo_run_sequence', {
      steps: Array.from({ length: 33 }, () => ({ skill: 'collect', args: {} }))
    })
    assert.equal(tooMany.result.isError, true)
    assert.match(tooMany.result.content[0].text, /1..32|32/)

    const earlyStop = await call(server, 2, 'bedboo_run_sequence', {
      steps: [{ skill: 'stop', args: {} }, { skill: 'collect', args: {} }]
    })
    assert.equal(earlyStop.result.isError, true)
    assert.match(earlyStop.result.content[0].text, /stop.*final|最后一步/i)

    const valid = await call(server, 3, 'bedboo_run_sequence', {
      steps: [{ skill: 'collect', args: {} }, { skill: 'stop', args: {} }]
    })
    const validId = valid.result.structuredContent.taskId
    await until(() => server.tasks.get(validId)?.status === 'succeeded')
    assert.deepEqual(server.tasks.get(validId).result.steps.map(step => step.skill), ['collect', 'stop'])

    const maximum = await call(server, 4, 'bedboo_run_sequence', {
      steps: Array.from({ length: 32 }, () => ({ skill: 'collect', args: {} }))
    })
    const maximumId = maximum.result.structuredContent.taskId
    for (let attempt = 0; attempt < 200 && server.tasks.get(maximumId)?.status !== 'succeeded'; attempt++) {
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.equal(server.tasks.get(maximumId)?.status, 'succeeded')
    assert.equal(server.tasks.get(maximumId).result.steps.length, 32)

    const pending = await call(server, 5, 'bedboo_run_sequence', {
      steps: [{ skill: 'fight', args: { target: 'zombie' } }, { skill: 'collect', args: {} }]
    })
    const pendingId = pending.result.structuredContent.taskId
    await until(() => server.tasks.get(pendingId)?.status === 'pending_confirmation')
    const exposed = server.panelTasks()
    assert.doesNotThrow(() => JSON.stringify(exposed))
    assert.equal(Object.hasOwn(exposed.find(task => task.taskId === pendingId), 'stepWaiter'), false)
    await server.close()
  })

  it('prevents overlapping sequences and single skills, then cancels the active sequence', async () => {
    const controller = fakeController()
    controller.gated = true
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    const started = await call(server, 1, 'bedboo_run_sequence', { steps: [{ skill: 'collect', args: {} }] })
    const taskId = started.result.structuredContent.taskId
    await until(() => server.tasks.get(taskId)?.status === 'running')
    const overlap = await call(server, 2, 'bedboo_run_sequence', { steps: [{ skill: 'sleep', args: {} }] })
    const skill = await call(server, 3, 'bedboo_run_skill', { skill: 'sleep', args: {} })
    assert.equal(overlap.result.isError, true)
    assert.equal(skill.result.isError, true)
    assert.equal(controller.calls.filter(item => item.type === 'decision').length, 1)
    const cancelled = await call(server, 4, 'bedboo_cancel_task', { taskId })
    assert.equal(cancelled.result.structuredContent.cancelled, true)
    controller.releases.shift()()
    await until(() => server.tasks.get(taskId)?.status === 'cancelled')
    await server.close()
  })

  it('resumes a sequence after the owner confirms its dangerous step', async () => {
    const controller = fakeController()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    const started = await call(server, 1, 'bedboo_run_sequence', {
      steps: [
        { skill: 'fight', args: { target: 'zombie' } },
        { skill: 'collect', args: {} }
      ]
    })
    const taskId = started.result.structuredContent.taskId
    await until(() => server.tasks.get(taskId)?.status === 'pending_confirmation')
    assert.deepEqual(controller.calls.filter(item => item.type === 'decision').map(item => item.decision.skill), ['fight'])
    controller.pending = null
    controller.emit('confirmation-cleared', { skill: 'fight', args: { target: 'zombie' }, reason: 'accepted' })
    await controller._enqueue(() => controller.executeDecision({ action: 'skill', skill: 'fight', args: { target: 'zombie' } }, { confirmed: true, source: 'chat' }))
    await until(() => server.tasks.get(taskId)?.status === 'succeeded')
    assert.deepEqual(server.tasks.get(taskId).result.steps.map(step => step.skill), ['fight', 'collect'])
    await server.close()
  })

  it('persists, lists, runs and deletes MCP plan templates', async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'bedboo-mcp-plans-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const controller = fakeController()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789', planStore: new TaskPlanStore(path.join(directory, 'plans.json')) })
    const saved = await call(server, 1, 'bedboo_save_plan', {
      plan: { name: 'starter', description: 'Gather and move', steps: [{ skill: 'collect', args: {} }] }
    })
    assert.equal(saved.result.structuredContent.saved, true)
    assert.equal((await call(server, 2, 'bedboo_list_plans')).result.structuredContent.plans.length, 1)
    const started = await call(server, 3, 'bedboo_run_plan', { name: 'starter' })
    const taskId = started.result.structuredContent.taskId
    await until(() => server.tasks.get(taskId)?.status === 'succeeded')
    assert.equal(server.tasks.get(taskId).result.steps[0].skill, 'collect')
    const deleted = await call(server, 4, 'bedboo_delete_plan', { name: 'starter' })
    assert.equal(deleted.result.structuredContent.deleted, true)
    assert.equal((await call(server, 5, 'bedboo_list_plans')).result.structuredContent.plans.length, 0)
    await server.close()
  })

  it('runs a validated skill through the controller queue and exposes final task state', async () => {
    const controller = fakeController()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    const started = await call(server, 1, 'bedboo_run_skill', { skill: 'goto', args: { x: 12, y: 64, z: -2 } })
    const taskId = started.result.structuredContent.taskId
    assert.equal(typeof taskId, 'string')
    await until(() => server.tasks.get(taskId)?.status === 'succeeded')
    assert.deepEqual(controller.calls.find(item => item.type === 'decision').options, { source: 'mcp' })
    const task = await call(server, 2, 'bedboo_get_task', { taskId })
    assert.equal(task.result.structuredContent.status, 'succeeded')
    assert.deepEqual(task.result.structuredContent.result, { ok: true })
    await server.close()
  })

  it('waits for a task to finish and reports the current state on timeout', async () => {
    const controller = fakeController()
    controller.gated = true
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    const started = await call(server, 1, 'bedboo_run_skill', { skill: 'collect', args: {} })
    const taskId = started.result.structuredContent.taskId
    await until(() => server.tasks.get(taskId)?.status === 'running')
    const timeout = await call(server, 2, 'bedboo_wait_task', { taskId, timeoutMs: 5 })
    assert.equal(timeout.result.structuredContent.completed, false)
    assert.equal(timeout.result.structuredContent.timedOut, true)
    assert.equal(timeout.result.structuredContent.task.status, 'running')

    const waiting = call(server, 3, 'bedboo_wait_task', { taskId, timeoutMs: 1000 })
    controller.releases.shift()()
    const completed = await waiting
    assert.equal(completed.result.structuredContent.completed, true)
    assert.equal(completed.result.structuredContent.timedOut, false)
    assert.equal(completed.result.structuredContent.task.status, 'succeeded')
    await server.close()
  })

  it('waits for ordered new events using a cursor and returns empty events on timeout', async () => {
    const controller = fakeController()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    const initial = await call(server, 1, 'bedboo_wait_events', { cursor: 0, timeoutMs: 0 })
    const cursor = initial.result.structuredContent.cursor
    assert.equal(initial.result.structuredContent.events.length, 2)
    assert.ok(initial.result.structuredContent.events[0].id < initial.result.structuredContent.events[1].id)

    const waiting = call(server, 2, 'bedboo_wait_events', { afterId: cursor, timeoutMs: 1000 })
    const event = { type: 'pickup', item: 'oak_log' }
    controller.emit('event', event)
    const result = await waiting
    assert.deepEqual(result.result.structuredContent.events[0].event, event)
    assert.equal(result.result.structuredContent.events[0].id, cursor + 1)

    const timeout = await call(server, 3, 'bedboo_wait_events', { cursor: result.result.structuredContent.cursor, timeoutMs: 5 })
    assert.deepEqual(timeout.result.structuredContent.events, [])
    assert.equal(timeout.result.structuredContent.timedOut, true)
    const invalid = await call(server, 4, 'bedboo_wait_events', { afterId: 1, cursor: 1, timeoutMs: 0 })
    assert.equal(invalid.result.isError, true)
    await server.close()
  })

  it('exposes bounded game chat history and waits for messages with an independent cursor', async () => {
    const controller = fakeController()
    controller.chat = [{ who: 'Rin', text: '你好', position: 'chat', at: 1234, privateData: 'must not leak' }]
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    const initial = await call(server, 1, 'bedboo_get_chat', { limit: 10 })
    assert.deepEqual(initial.result.structuredContent.messages[0], { id: 1, who: 'Rin', text: '你好', position: 'chat', at: 1234 })
    assert.equal(initial.result.structuredContent.cursor, 1)
    assert.equal(JSON.stringify(initial.result.structuredContent).includes('must not leak'), false)

    const waiting = call(server, 2, 'bedboo_wait_chat', { afterId: 1, timeoutMs: 1000 })
    const next = { who: 'Mina', text: '请收一下掉落物', position: 'chat', at: 2345 }
    controller.emit('chat', next)
    const arrived = await waiting
    assert.deepEqual(arrived.result.structuredContent.messages, [{ id: 2, ...next }])
    assert.equal(arrived.result.structuredContent.cursor, 2)
    const empty = await call(server, 3, 'bedboo_wait_chat', { cursor: 2, timeoutMs: 5 })
    assert.deepEqual(empty.result.structuredContent.messages, [])
    assert.equal(empty.result.structuredContent.timedOut, true)
    const latest = await call(server, 4, 'bedboo_get_chat', { limit: 1 })
    assert.equal(latest.result.structuredContent.messages[0].who, 'Mina')
    assert.equal((await call(server, 5, 'bedboo_wait_chat', { cursor: 1, afterId: 1 })).result.isError, true)
    assert.equal((await call(server, 6, 'bedboo_get_chat', { limit: 101 })).result.isError, true)

    server.setEnabled(false)
    assert.equal((await call(server, 7, 'bedboo_get_chat')).result.structuredContent.messages.length, 2)
    await server.close()
  })

  it('routes natural language to the configured AI regardless of script mode', async () => {
    const controller = fakeController()
    let received
    controller.panelCommand = (text, options = {}) => {
      received = { text, forceAi: options.forceAi }
      options.onStart?.()
      return Promise.resolve({ action: 'wait' })
    }
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    const started = await call(server, 1, 'bedboo_ask_ai', { text: '帮我把脚边掉落的木头捡起来' })
    const taskId = started.result.structuredContent.taskId
    await until(() => server.tasks.get(taskId)?.status === 'succeeded')
    assert.deepEqual(received, { text: '帮我把脚边掉落的木头捡起来', forceAi: true })
    assert.equal(server.tasks.get(taskId).kind, 'ai-command')
    assert.equal((await call(server, 2, 'bedboo_ask_ai', { text: '/say no' })).result.isError, true)
    assert.equal((await call(server, 3, 'bedboo_ask_ai', { text: 'yes' })).result.isError, true)
    await server.close()
  })

  it('uses the real AI controller for natural-language chat and task requests from MCP', async () => {
    const bot = new EventEmitter()
    const spoken = []
    const ran = []
    bot.username = 'Bedboo'
    bot.chat = text => spoken.push(text)
    bot.players = {}
    bot.entities = {}
    bot.entity = { position: { x: 0, y: 64, z: 0, distanceTo: () => 0 } }
    bot.inventory = { items: () => [], slots: [] }
    bot.registry = { blocksByName: {}, itemsByName: {}, foodsByName: {} }
    const agent = new EventEmitter()
    agent.bot = bot
    agent.run = async (skill, args) => { ran.push({ skill, args }); return { skill, args } }
    agent.cancelCurrentTask = () => true
    const controller = new AIController(agent, {
      mode: 'script',
      llm: async ({ command }) => command.includes('掉落物')
        ? { action: 'skill', skill: 'collect', args: {} }
        : { action: 'chat', say: '你好，我在' }
    }).start()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    const chat = await call(server, 1, 'bedboo_ask_ai', { text: '你好呀' })
    const chatTaskId = chat.result.structuredContent.taskId
    await until(() => server.tasks.get(chatTaskId)?.status === 'succeeded')
    assert.deepEqual(spoken, ['你好，我在'])
    const task = await call(server, 2, 'bedboo_ask_ai', { text: '帮我捡附近掉落物' })
    const taskId = task.result.structuredContent.taskId
    await until(() => server.tasks.get(taskId)?.status === 'succeeded')
    assert.deepEqual(ran, [{ skill: 'collect', args: {} }])
    assert.equal(server.tasks.get(taskId).result.skill, 'collect')
    await server.close()
    controller.stop()
  })

  it('sends chat without cancelling a running skill and blocks confirmations and slash commands', async () => {
    const controller = fakeController()
    controller.gated = true
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    const running = await call(server, 1, 'bedboo_run_skill', { skill: 'collect', args: {} })
    const runningId = running.result.structuredContent.taskId
    await until(() => server.tasks.get(runningId)?.status === 'running')
    const cancelCallsBefore = controller.calls.filter(item => item.type === 'cancel-agent-task').length

    const say = await call(server, 2, 'bedboo_say', { text: '你好，岁夏' })
    const sayId = say.result.structuredContent.taskId
    assert.equal(say.result.structuredContent.status, 'succeeded')
    assert.deepEqual(controller.spoken, ['你好，岁夏'])
    assert.equal(controller.calls.filter(item => item.type === 'cancel-agent-task').length, cancelCallsBefore)
    const sayTask = await call(server, 3, 'bedboo_wait_task', { taskId: sayId, timeoutMs: 0 })
    assert.equal(sayTask.result.structuredContent.task.status, 'succeeded')

    const slash = await call(server, 4, 'bedboo_say', { text: '/op Rin' })
    const confirmation = await call(server, 5, 'bedboo_say', { text: 'yes' })
    assert.equal(slash.result.isError, true)
    assert.equal(confirmation.result.isError, true)
    assert.deepEqual(controller.spoken, ['你好，岁夏'])

    controller.releases.shift()()
    await until(() => server.tasks.get(runningId)?.status === 'succeeded')
    await server.close()
  })

  it('keeps a cancelled running task cancelled after its execution promise rejects', async () => {
    const controller = fakeController()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    let cancelRun
    controller.executeDecision = decision => {
      const agentTask = decision.skill
      controller.currentTask = { name: agentTask }
      controller.emit('event', { type: 'task-start', task: agentTask, skill: agentTask, args: decision.args })
      return new Promise((resolve, reject) => {
        cancelRun = () => {
          controller.currentTask = null
          controller.emit('event', { type: 'task-end', task: agentTask, ok: false, error: 'cancelled' })
          reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' }))
        }
      })
    }
    controller.agent.cancelCurrentTask = () => {
      if (!cancelRun) return false
      const cancel = cancelRun
      cancelRun = null
      cancel()
      return true
    }

    const started = await call(server, 1, 'bedboo_run_skill', { skill: 'collect', args: {} })
    const taskId = started.result.structuredContent.taskId
    await until(() => server.tasks.get(taskId)?.status === 'running')
    const cancelled = await call(server, 2, 'bedboo_cancel_task', { taskId })
    assert.equal(cancelled.result.structuredContent.cancelled, true)
    await until(() => server.tasks.get(taskId)?.status === 'cancelled')
    const task = await call(server, 3, 'bedboo_get_task', { taskId })
    assert.equal(task.result.structuredContent.status, 'cancelled')
    await server.close()
  })

  it('serializes skill calls and rejects a later dangerous action while confirmation is pending', async () => {
    const controller = fakeController()
    controller.gated = true
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    const first = await call(server, 1, 'bedboo_run_skill', { skill: 'goto', args: { x: 1, y: 64, z: 1 } })
    const second = await call(server, 2, 'bedboo_run_skill', { skill: 'collect', args: {} })
    const firstId = first.result.structuredContent.taskId
    const secondId = second.result.structuredContent.taskId
    await until(() => server.tasks.get(firstId)?.status === 'running')
    assert.equal(controller.calls.filter(item => item.type === 'decision').length, 1)
    controller.releases.shift()()
    await until(() => server.tasks.get(secondId)?.status === 'running')
    assert.equal(controller.calls.filter(item => item.type === 'decision').length, 2)
    controller.releases.shift()()
    await until(() => server.tasks.get(secondId)?.status === 'succeeded')
    controller.gated = false

    controller.pending = null
    const dangerous = await call(server, 3, 'bedboo_run_skill', { skill: 'fight', args: { target: 'zombie' } })
    const dangerousId = dangerous.result.structuredContent.taskId
    await until(() => server.tasks.get(dangerousId)?.status === 'pending_confirmation')
    const blocked = await call(server, 4, 'bedboo_run_skill', { skill: 'goto', args: { x: 5, y: 64, z: 5 } })
    const blockedId = blocked.result.structuredContent.taskId
    await until(() => server.tasks.get(blockedId)?.status === 'failed')
    assert.match(server.tasks.get(blockedId).error, /已有危险操作等待主人确认/)
    assert.equal(controller.calls.filter(item => item.type === 'decision').length, 3)
    await server.close()
  })

  it('rejects invalid schema, owner escalation, slash commands, and MCP confirmation', async () => {
    const controller = fakeController()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    const invalid = await call(server, 1, 'bedboo_run_skill', { skill: 'goto', args: { x: 1.5, y: 64, z: 0 } })
    assert.equal(invalid.result.isError, true)
    const badSkill = await call(server, 2, 'bedboo_run_skill', { skill: 'eval', args: {} })
    assert.equal(badSkill.result.isError, true)
    const owner = await call(server, 3, 'bedboo_configure', { owner: 'Gemini' })
    assert.equal(owner.result.isError, true)
    const admins = await call(server, 7, 'bedboo_configure', { admins: ['Rin'], confirmationMode: 'anyone' })
    assert.equal(admins.result.isError, true)
    const slash = await call(server, 4, 'bedboo_send_command', { text: '/op Rin' })
    assert.equal(slash.result.isError, true)
    const yes = await call(server, 5, 'bedboo_send_command', { text: 'yes' })
    assert.equal(yes.result.isError, true)
    assert.match(yes.result.content[0].text, /MCP 不能确认/)
    const unknown = await call(server, 6, 'bedboo_execute_shell', { command: 'whoami' })
    assert.equal(unknown.result.isError, true)
    assert.equal(controller.calls.length, 0)
    await server.close()
  })

  it('allows owner confirmation to start a pending MCP action, while MCP cancel only cancels', async () => {
    const controller = fakeController()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    const started = await call(server, 1, 'bedboo_run_skill', { skill: 'fight', args: { target: 'zombie' } })
    const taskId = started.result.structuredContent.taskId
    await until(() => server.tasks.get(taskId)?.status === 'pending_confirmation')
    const pending = await call(server, 2, 'bedboo_get_task', { taskId })
    assert.equal(pending.result.structuredContent.status, 'pending_confirmation')
    const cancelled = await call(server, 3, 'bedboo_cancel_task', { taskId })
    assert.equal(cancelled.result.structuredContent.cancelled, true)
    assert.equal(server.tasks.get(taskId).status, 'cancelled')
    assert.equal(controller.calls.some(item => item.options?.confirmed), false)
    assert.equal(controller.calls.some(item => item.type === 'command' && /^(yes|好)$/i.test(item.text)), false)
    await server.close()
  })

  it('tracks an owner-confirmed MCP action through its real task end', async () => {
    const controller = fakeController()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    const started = await call(server, 1, 'bedboo_run_skill', { skill: 'fight', args: { target: 'zombie' } })
    const taskId = started.result.structuredContent.taskId
    await until(() => server.tasks.get(taskId)?.status === 'pending_confirmation')
    const decision = server.tasks.get(taskId).confirmation
    controller.pending = null
    controller.emit('confirmation-cleared', { ...decision, reason: 'accepted' })
    const run = controller._enqueue(() => controller.executeDecision({ action: 'skill', ...decision, reason: 'owner confirmed', danger: false }, { confirmed: true, actor: 'Rin' }))
    await run
    await until(() => server.tasks.get(taskId)?.status === 'succeeded')
    assert.equal(server.tasks.get(taskId).status, 'succeeded')
    await server.close()
  })

  it('returns a command task id and supports newline-delimited stdio', async () => {
    const controller = fakeController()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    const command = await call(server, 1, 'bedboo_send_command', { text: 'follow Rin' })
    assert.equal(command.result.structuredContent.accepted, true)
    assert.equal(typeof command.result.structuredContent.taskId, 'string')
    assert.equal(controller.calls[0].text, 'follow Rin')
    await until(() => server.tasks.get(command.result.structuredContent.taskId)?.status === 'succeeded')
    const final = await call(server, 10, 'bedboo_get_task', { taskId: command.result.structuredContent.taskId })
    assert.deepEqual(final.result.structuredContent.result, { ok: true })

    const input = new PassThrough()
    const output = new PassThrough()
    const responses = parseLines(output)
    await server.startStdio({ input, output })
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }) + '\n')
    assert.deepEqual((await responses)[0].result, {})
    await server.stopStdio()
    input.destroy()
    output.destroy()
    await server.close()
  })

  it('stores controller-mode commands as serializable results', async () => {
    const controller = fakeController()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    controller.commandResult = controller
    const command = await call(server, 1, 'bedboo_send_command', { text: 'ai mode script' })
    const taskId = command.result.structuredContent.taskId
    await until(() => server.tasks.get(taskId)?.status === 'succeeded')
    const task = await call(server, 2, 'bedboo_get_task', { taskId })
    assert.equal(task.result.structuredContent.status, 'succeeded')
    assert.equal(task.result.structuredContent.result.action, 'controller_updated')
    assert.deepEqual(task.result.structuredContent.result.control, { mode: 'script', pollMs: 0 })
    await server.close()
  })

  it('tracks MCP text command failures and owner confirmation through completion', async () => {
    const controller = fakeController()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    controller.commandResult = Promise.reject(new Error('test command failed'))
    const failed = await call(server, 1, 'bedboo_send_command', { text: 'goto 1 64 1' })
    const failedId = failed.result.structuredContent.taskId
    await until(() => server.tasks.get(failedId)?.status === 'failed')
    assert.match(server.tasks.get(failedId).error, /test command failed/)

    controller.commandResult = { pending: true }
    const pending = await call(server, 2, 'bedboo_send_command', { text: 'fight zombie' })
    const pendingId = pending.result.structuredContent.taskId
    await until(() => server.tasks.get(pendingId)?.status === 'pending_confirmation')
    controller.pending = null
    controller.emit('confirmation-cleared', { skill: 'fight', args: { target: 'zombie' }, reason: 'accepted' })
    controller.emit('event', { type: 'task-start', task: 'combat-1', skill: 'combat' })
    controller.emit('event', { type: 'task-end', task: 'combat-1', ok: true })
    assert.equal(server.tasks.get(pendingId).status, 'succeeded')

    const awaitingCancel = await call(server, 3, 'bedboo_send_command', { text: 'fight zombie' })
    const awaitingCancelId = awaitingCancel.result.structuredContent.taskId
    await until(() => server.tasks.get(awaitingCancelId)?.status === 'pending_confirmation')
    const cancellation = await call(server, 4, 'bedboo_cancel_task', { taskId: awaitingCancelId })
    assert.equal(cancellation.result.structuredContent.cancelled, true)
    assert.equal(server.tasks.get(awaitingCancelId).status, 'cancelled')
    await server.close()
  })

  it('serves only authenticated loopback HTTP requests', async t => {
    const controller = fakeController()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    await server.startHttp({ host: '127.0.0.1', port: 0 })
    t.after(() => server.close())
    const request = token => fetch(server.url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} })
    })
    assert.equal((await request('wrong')).status, 401)
    const response = await request('test-token-123456789')
    assert.equal(response.status, 200)
    assert.deepEqual((await response.json()).result, {})

    controller.emit('chat', { who: 'Rin', text: '继续采集木头', position: 'chat', at: 3456 })
    const chatResponse = await fetch(server.url, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token-123456789', 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'bedboo_get_chat', arguments: { limit: 10 } } })
    })
    assert.equal(chatResponse.status, 200)
    const chat = await chatResponse.json()
    assert.deepEqual(chat.result.structuredContent.messages, [{ id: 1, who: 'Rin', text: '继续采集木头', position: 'chat', at: 3456 }])
  })

  it('supports an opt-in no-auth MCP endpoint on loopback at /mcp', async t => {
    const server = new BedbooMcpServer(fakeController(), { noAuth: true })
    await assert.rejects(server.startHttp({ host: '0.0.0.0', port: 0 }), /loopback/)
    await server.startHttp({ host: '127.0.0.1', port: 0 })
    t.after(() => server.close())
    assert.equal(new URL(server.url).pathname, '/mcp')
    const response = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} })
    })
    assert.equal(response.status, 200)
    assert.deepEqual((await response.json()).result, {})
  })
})
