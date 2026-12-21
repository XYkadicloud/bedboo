'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { PassThrough } = require('node:stream')
const { BedbooMcpServer, PROTOCOL_VERSION } = require('../src/mcp')

function fakeController () {
  const calls = []
  const controller = {
    calls,
    events: [{ type: 'start', t: 0 }, { type: 'task-end', t: 4, ok: true }],
    panelState: () => ({ self: { health: 20 }, control: { mode: 'script' } }),
    controlState: () => ({ mode: 'script', pollMs: 0 }),
    panelCommand: text => {
      if (text.startsWith('/')) throw new Error('斜杠命令不会执行')
      calls.push({ type: 'command', text })
    },
    configure: updates => {
      if (updates.mode && !['script', 'hybrid', 'ai'].includes(updates.mode)) throw new Error('invalid mode')
      calls.push({ type: 'configure', updates })
    }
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

describe('MCP control bridge', () => {
  it('implements initialize, tools/list and bounded tools/call', async () => {
    const controller = fakeController()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    const initialized = await server.dispatch({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { } })
    assert.equal(initialized.result.protocolVersion, PROTOCOL_VERSION)
    const listed = await server.dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    assert.deepEqual(listed.result.tools.map(tool => tool.name), [
      'bedboo_get_state',
      'bedboo_get_events',
      'bedboo_send_command',
      'bedboo_configure'
    ])
    const state = await server.dispatch({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'bedboo_get_state', arguments: {} } })
    assert.equal(state.result.structuredContent.self.health, 20)
    const events = await server.dispatch({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'bedboo_get_events', arguments: { limit: 1 } } })
    assert.equal(events.result.structuredContent.events.length, 1)
    const command = await server.dispatch({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'bedboo_send_command', arguments: { text: 'follow Rin' } } })
    assert.equal(command.result.structuredContent.accepted, true)
    const config = await server.dispatch({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'bedboo_configure', arguments: { mode: 'hybrid' } } })
    assert.equal(config.result.structuredContent.configured, true)
    assert.equal(controller.calls.length, 2)
  })

  it('rejects slash commands and unapproved configuration fields', async () => {
    const server = new BedbooMcpServer(fakeController(), { token: 'test-token-123456789' })
    const slash = await server.dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bedboo_send_command', arguments: { text: '/op Rin' } } })
    assert.equal(slash.result.isError, true)
    const config = await server.dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'bedboo_configure', arguments: { baseUrl: 'http://evil', apiKey: 'secret' } } })
    assert.equal(config.result.isError, true)
    const unknown = await server.dispatch({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'bedboo_execute_shell', arguments: { command: 'whoami' } } })
    assert.equal(unknown.result.isError, true)
  })

  it('supports newline-delimited stdio JSON-RPC and omits notification responses', async () => {
    const server = new BedbooMcpServer(fakeController(), { token: 'test-token-123456789' })
    const input = new PassThrough()
    const output = new PassThrough()
    const responses = parseLines(output)
    await server.startStdio({ input, output })
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }) + '\n')
    const first = (await responses)[0]
    assert.deepEqual(first.result, {})
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n')
    await new Promise(resolve => setImmediate(resolve))
    await server.stopStdio()
    input.destroy()
    output.destroy()
  })

  it('serves only authenticated loopback HTTP requests', async t => {
    const controller = fakeController()
    const server = new BedbooMcpServer(controller, { token: 'test-token-123456789' })
    await server.startHttp({ host: '127.0.0.1', port: 0 })
    t.after(() => server.stopHttp())
    const request = (token) => fetch(server.url, {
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
