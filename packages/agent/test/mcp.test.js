'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const { BedbooMcpServer, PROTOCOL_VERSION } = require('../src/mcp')

function fakeController () {
  const controller = new EventEmitter()
  controller.calls = []
  controller.events = [{ type: 'start', t: 0 }, { type: 'task-end', t: 4, ok: true }]
  controller.panelState = () => ({ self: { health: 20 }, control: { mode: 'script' } })
  controller.controlState = () => ({ mode: 'script', pollMs: 0 })
  controller.pending = null
  controller.currentTask = null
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
  for (let i = 0; i < 20; i++) {
    if (predicate()) return
    await new Promise(resolve => setImmediate(resolve))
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
      'bedboo_run_skill',
      'bedboo_get_task',
      'bedboo_cancel_task',
      'bedboo_get_events',
      'bedboo_send_command',
      'bedboo_configure'
    ])
    const configTool = listed.result.tools.find(tool => tool.name === 'bedboo_configure')
    assert.equal(Object.hasOwn(configTool.inputSchema.properties, 'owner'), false)
    assert.deepEqual(configTool.inputSchema.properties.keywords.items.required, ['match', 'command'])
    const state = await call(server, 3, 'bedboo_get_state')
    assert.equal(state.result.structuredContent.self.health, 20)
    const events = await call(server, 4, 'bedboo_get_events', { limit: 1 })
    assert.equal(events.result.structuredContent.events.length, 1)
    const config = await call(server, 5, 'bedboo_configure', { mode: 'hybrid', keywords: [{ match: '跟随', command: 'follow Rin' }] })
    assert.equal(config.result.structuredContent.configured, true)
    assert.equal(controller.calls.length, 1)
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
    const server = new BedbooMcpServer(fakeController(), { token: 'test-token-123456789' })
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
  })
})
