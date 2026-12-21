'use strict'

/**
 * A small Model Context Protocol (MCP) bridge for an already-created AIController.
 *
 * This intentionally exposes only the controller's bounded state, event log, and
 * controlled command/configuration entry points. It never executes a shell
 * command, reads source files, sends a slash command, or accepts an API key.
 * JSON-RPC is supported over newline-delimited stdio and a loopback HTTP POST.
 */
const http = require('node:http')
const { randomBytes } = require('node:crypto')

const PROTOCOL_VERSION = '2025-03-26'
const MAX_EVENTS = 100
const CONFIG_FIELDS = new Set(['owner', 'mode', 'pollMs', 'prefix', 'players', 'keywords', 'systemPrompt', 'skills'])

const TOOLS = Object.freeze([
  {
    name: 'bedboo_get_state',
    description: '读取岁夏机器人当前状态、背包、周围环境、任务和控制模式。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'bedboo_get_events',
    description: '读取最近的脚本和 AI 事件。结果最多返回100条。',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: MAX_EVENTS, default: 30 } },
      additionalProperties: false
    }
  },
  {
    name: 'bedboo_send_command',
    description: '通过岁夏受控命令入口发送主人指令。危险动作仍会等待主人确认。',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1, maxLength: 240 } },
      required: ['text'],
      additionalProperties: false
    }
  },
  {
    name: 'bedboo_configure',
    description: '热更新受控 AI 设置。不能修改源码、密钥、任意命令或连接。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: ['string', 'null'], maxLength: 32 },
        mode: { type: 'string', enum: ['script', 'hybrid', 'ai'] },
        pollMs: { type: 'integer', minimum: 0, maximum: 3600000 },
        prefix: { type: 'string', maxLength: 32 },
        players: { type: 'string', enum: ['off', 'chat', 'play'] },
        keywords: { type: 'array', maxItems: 32 },
        systemPrompt: { type: 'string', maxLength: 12000 },
        skills: { type: 'array', maxItems: 10, items: { type: 'string' } }
      },
      additionalProperties: false
    }
  }
])

function object (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function jsonSafe (value) {
  return JSON.stringify(value, (_, item) => {
    if (typeof item === 'bigint') return String(item)
    if (item instanceof Error) return { name: item.name, message: item.message, code: item.code }
    return item
  })
}

function result (value) {
  return { content: [{ type: 'text', text: jsonSafe(value) }], structuredContent: value }
}

function errorResult (message) {
  return { isError: true, content: [{ type: 'text', text: String(message) }] }
}

function rpcError (id, code, message, data) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } }
}

function loopbackAddress (address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function loopbackHost (host) {
  return /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(host ?? '') || /^\[::1\](?::\d{1,5})?$/.test(host ?? '')
}

class BedbooMcpServer {
  constructor (controller, { token, maxBodyBytes = 65536 } = {}) {
    if (!controller?.panelState || !controller?.panelCommand || !controller?.configure) {
      throw new Error('BedbooMcpServer needs an AIController')
    }
    this.controller = controller
    this.token = token ?? randomBytes(24).toString('hex')
    if (typeof this.token !== 'string' || this.token.length < 16 || /[\r\n]/.test(this.token)) throw new Error('MCP token must be a non-empty secret')
    this.maxBodyBytes = maxBodyBytes
    this.httpServer = null
    this.port = null
    this.host = null
  }

  async dispatch (request) {
    if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return rpcError(request?.id ?? null, -32600, 'Invalid Request')
    }
    const id = Object.hasOwn(request, 'id') ? request.id : undefined
    if (id === undefined) return null
    try {
      return { jsonrpc: '2.0', id, result: await this._method(request.method, request.params) }
    } catch (error) {
      if (error?.rpcCode) return rpcError(id, error.rpcCode, error.message)
      return rpcError(id, -32603, error?.message ?? 'Internal error')
    }
  }

  async _method (method, params = {}) {
    if (method === 'ping') return {}
    if (method === 'initialize') {
      return {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'bedboo-control', version: '0.0.0' },
        instructions: '只使用 bedboo_* 工具控制机器人。危险动作由 AIController 负责确认。'
      }
    }
    if (method === 'notifications/initialized') return {}
    if (method === 'tools/list') return { tools: TOOLS }
    if (method !== 'tools/call') {
      const error = new Error('Method not found: ' + method)
      error.rpcCode = -32601
      throw error
    }
    if (!object(params) || typeof params.name !== 'string') throw Object.assign(new Error('tools/call requires a tool name'), { rpcCode: -32602 })
    return this._callTool(params.name, params.arguments)
  }

  async _callTool (name, args = {}) {
    if (!TOOLS.some(tool => tool.name === name)) return errorResult('unknown MCP tool ' + name)
    if (!object(args)) return errorResult('tool arguments must be an object')
    if (name === 'bedboo_get_state') {
      if (Object.keys(args).length) return errorResult('bedboo_get_state takes no arguments')
      return result(this.controller.panelState())
    }
    if (name === 'bedboo_get_events') {
      if (Object.keys(args).some(key => key !== 'limit')) return errorResult('unknown bedboo_get_events argument')
      const limit = args.limit ?? 30
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EVENTS) return errorResult('limit must be an integer from 1 to 100')
      return result({ events: (this.controller.events ?? []).slice(-limit) })
    }
    if (name === 'bedboo_send_command') {
      if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 240) return errorResult('text must be 1..240 characters')
      try {
        this.controller.panelCommand(args.text)
        return result({ accepted: true, text: args.text.trim() })
      } catch (error) {
        return errorResult(error.message)
      }
    }
    const keys = Object.keys(args)
    if (keys.some(key => !CONFIG_FIELDS.has(key))) return errorResult('configuration field is not allowed')
    if (!keys.length) return errorResult('configuration requires at least one allowed field')
    try {
      this.controller.configure(args)
      return result({ configured: true, control: this.controller.controlState?.() ?? this.controller.panelState().control })
    } catch (error) {
      return errorResult(error.message)
    }
  }

  async startStdio ({ input = process.stdin, output = process.stdout } = {}) {
    if (this._stdioCleanup) return this
    let buffer = ''
    const onData = chunk => {
      buffer += chunk.toString('utf8')
      if (buffer.length > this.maxBodyBytes) {
        buffer = ''
        output.write(jsonSafe(rpcError(null, -32600, 'Request too large')) + '\n')
        return
      }
      for (;;) {
        const newline = buffer.indexOf('\n')
        if (newline < 0) break
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line) continue
        let request
        try { request = JSON.parse(line) } catch {
          output.write(jsonSafe(rpcError(null, -32700, 'Parse error')) + '\n')
          continue
        }
        this.dispatch(request).then(response => {
          if (response) output.write(jsonSafe(response) + '\n')
        }).catch(error => output.write(jsonSafe(rpcError(request?.id ?? null, -32603, error.message)) + '\n'))
      }
    }
    input.on('data', onData)
    this._stdioCleanup = () => input.off('data', onData)
    return this
  }

  async stopStdio () {
    this._stdioCleanup?.()
    this._stdioCleanup = null
  }

  async startHttp ({ host = '127.0.0.1', port = 0 } = {}) {
    if (!['127.0.0.1', '::1', 'localhost'].includes(host)) throw new Error('MCP HTTP must bind to a loopback address')
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('MCP port must be 0..65535')
    if (this.httpServer?.listening) return this
    this.host = host === 'localhost' ? '127.0.0.1' : host
    this.httpServer = http.createServer((request, response) => this._handleHttp(request, response))
    await new Promise((resolve, reject) => {
      this.httpServer.once('error', reject)
      this.httpServer.listen(port, this.host, () => {
        this.httpServer.removeListener('error', reject)
        resolve()
      })
    })
    this.port = this.httpServer.address().port
    return this
  }

  async stopHttp () {
    if (!this.httpServer?.listening) return
    const server = this.httpServer
    this.httpServer = null
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }

  get url () {
    if (!this.port) return null
    return 'http://' + (this.host?.includes(':') ? '[' + this.host + ']' : this.host) + ':' + this.port + '/'
  }

  async _handleHttp (request, response) {
    const send = (status, body) => {
      const text = Buffer.from(JSON.stringify(body))
      response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': text.length,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'
      })
      response.end(text)
    }
    if (!loopbackAddress(request.socket.remoteAddress) || !loopbackHost(request.headers.host)) return send(403, { error: '仅允许本机访问' })
    if (request.method !== 'POST' || request.url !== '/') return send(404, { error: 'MCP endpoint not found' })
    const auth = request.headers.authorization
    if (auth !== 'Bearer ' + this.token && request.headers['x-bedboo-mcp'] !== this.token) return send(401, { error: 'MCP authorization required' })
    if (!String(request.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return send(415, { error: '需要 application/json' })
    const accept = String(request.headers.accept ?? '')
    if (!accept.includes('application/json') || !accept.includes('text/event-stream')) return send(406, { error: 'MCP clients must accept application/json and text/event-stream' })
    const protocol = request.headers['mcp-protocol-version']
    if (protocol && protocol !== PROTOCOL_VERSION) return send(400, { error: 'Unsupported MCP protocol version' })
    const chunks = []
    let length = 0
    try {
      for await (const chunk of request) {
        length += chunk.length
        if (length > this.maxBodyBytes) return send(413, { error: '请求过大' })
        chunks.push(chunk)
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const output = await this.dispatch(parsed)
      if (output) return send(200, output)
      return send(202, { ok: true })
    } catch (error) {
      return send(error.rpcCode === -32700 ? 400 : 500, rpcError(null, error.rpcCode ?? -32603, error.message))
    }
  }
}

function createMcpServer (controller, options) {
  return new BedbooMcpServer(controller, options)
}

module.exports = { BedbooMcpServer, createMcpServer, PROTOCOL_VERSION, MCP_TOOLS: TOOLS }
