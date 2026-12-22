'use strict'

const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { randomBytes } = require('node:crypto')

const PANEL_ROOT = path.join(__dirname, '..', 'panel')
const CONTENT_TYPES = Object.freeze({
  '/': 'text/html; charset=utf-8',
  '/index.html': 'text/html; charset=utf-8',
  '/panel.js': 'text/javascript; charset=utf-8',
  '/panel.css': 'text/css; charset=utf-8'
})

function json (response, status, value) {
  const body = Buffer.from(JSON.stringify(value))
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'"
  })
  response.end(body)
}

function loopbackHostHeader (host) {
  return /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(host ?? '') || /^\[::1\](?::\d{1,5})?$/.test(host ?? '')
}

function loopbackRemoteAddress (address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

class ControlPanel {
  constructor (controller, { host = '127.0.0.1', port = 0, maxBodyBytes = 65536 } = {}) {
    if (!controller?.panelState || !controller?.panelCommand || !controller?.configure) throw new Error('ControlPanel needs an AIController')
    if (!['127.0.0.1', '::1', 'localhost'].includes(host)) throw new Error('control panel must bind to a loopback address')
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('panel port must be 0..65535')
    this.controller = controller
    this.host = host === 'localhost' ? '127.0.0.1' : host
    this.port = port
    this.maxBodyBytes = maxBodyBytes
    this.csrf = randomBytes(24).toString('hex')
    this.server = null
  }

  async start () {
    if (this.server?.listening) return this
    this.server = http.createServer((request, response) => {
      this._handle(request, response).catch(error => {
        if (!response.headersSent) json(response, error.statusCode ?? 500, { error: error.message ?? '本机控制服务处理失败' })
        else response.destroy(error)
      })
    })
    await new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.port, this.host, () => {
        this.server.removeListener('error', reject)
        resolve()
      })
    })
    this.port = this.server.address().port
    return this
  }

  async close () {
    if (!this.server?.listening) return
    const server = this.server
    this.server = null
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }

  get url () {
    const host = this.host.includes(':') ? '[' + this.host + ']' : this.host
    return 'http://' + host + ':' + this.port + '/'
  }

  async _handle (request, response) {
    if (!loopbackRemoteAddress(request.socket.remoteAddress) || !loopbackHostHeader(request.headers.host)) {
      return json(response, 403, { error: '仅允许本机访问' })
    }
    const origin = request.headers.origin
    if (origin) {
      let parsed
      try { parsed = new URL(origin) } catch { return json(response, 403, { error: '来源不允许' }) }
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) return json(response, 403, { error: '来源不允许' })
      const expected = 'http://' + request.headers.host
      if (origin !== expected) return json(response, 403, { error: '来源不匹配' })
    }
    const pathname = new URL(request.url, 'http://' + request.headers.host).pathname
    if (request.method === 'GET' && CONTENT_TYPES[pathname]) return this._static(pathname, response)
    if (request.method === 'GET' && pathname === '/state') return json(response, 200, this.controller.panelState())
    if (request.method === 'GET' && pathname === '/tasks') {
      const tasks = typeof this.controller.mcpServer?.panelTasks === 'function' ? this.controller.mcpServer.panelTasks(50) : []
      return json(response, 200, { tasks })
    }
    if (request.method === 'GET' && pathname === '/runtime') {
      await this.controller._hotSkillsReady
      const memory = await this.controller.readMemory({ limit: 65536 })
      const persona = await this.controller.readPersona({ limit: 16384 })
      return json(response, 200, { memory, persona, skills: this.controller.listRuntimeSkills() })
    }
    if (request.method !== 'POST' || !['/command', '/config', '/test-ai', '/mcp', '/connection', '/task', '/memory', '/persona', '/skills'].includes(pathname)) return json(response, 404, { error: '地址不存在' })
    if (request.headers['x-bedboo'] !== this.csrf) return json(response, 403, { error: '本机请求校验失败，请刷新页面' })
    if (!String(request.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return json(response, 415, { error: '需要 application/json' })
    const body = await this._readJson(request)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json(response, 400, { error: '请求内容必须是 JSON 对象' })
    if (pathname === '/memory') {
      if (Object.keys(body).some(key => !['text', 'mode', 'expectedRevision'].includes(key)) || typeof body.text !== 'string' || !['append', 'replace'].includes(body.mode) || (body.expectedRevision !== undefined && (typeof body.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(body.expectedRevision)))) return json(response, 400, { error: '记忆写入参数无效' })
      try { return json(response, 200, await this.controller.writeMemory(body.text, { mode: body.mode, expectedRevision: body.expectedRevision })) } catch (error) { return json(response, error.code === 'REVISION_CONFLICT' ? 409 : 400, { error: error.message }) }
    }
    if (pathname === '/persona') {
      if (Object.keys(body).some(key => !['text', 'expectedRevision'].includes(key)) || typeof body.text !== 'string' || (body.expectedRevision !== undefined && (typeof body.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(body.expectedRevision)))) return json(response, 400, { error: '人格文件写入参数无效' })
      try { return json(response, 200, await this.controller.writePersona(body.text, { mode: 'replace', expectedRevision: body.expectedRevision })) } catch (error) { return json(response, error.code === 'REVISION_CONFLICT' ? 409 : 400, { error: error.message }) }
    }
    if (pathname === '/skills') {
      if (Object.keys(body).some(key => key !== 'definition') || !body.definition || typeof body.definition !== 'object' || Array.isArray(body.definition)) return json(response, 400, { error: '技能 definition 必须是 JSON 对象' })
      try { return json(response, 200, { skill: await this.controller.saveRuntimeSkill(body.definition) }) } catch (error) { return json(response, 400, { error: error.message }) }
    }
    if (pathname === '/test-ai') {
      if (Object.keys(body).length) return json(response, 400, { error: '连接测试不接收参数' })
      if (typeof this.controller.testModel !== 'function') return json(response, 503, { error: 'AIController 未提供连接测试' })
      try { return json(response, 200, await this.controller.testModel()) } catch (error) { return json(response, 502, { error: error.message }) }
    }
    if (pathname === '/mcp') {
      if (Object.keys(body).some(key => key !== 'action') || !['status', 'start-http', 'stop-http'].includes(body.action)) return json(response, 400, { error: 'MCP 操作无效' })
      const mcp = this.controller.mcpServer
      if (!mcp) return json(response, 503, { error: 'MCP 服务器对象不可用' })
      try {
        if (body.action === 'status') {
          return json(response, 200, {
            running: Boolean(mcp.httpServer?.listening),
            url: mcp.httpServer?.listening ? mcp.url : null,
            noAuth: mcp.noAuth,
            token: mcp.httpServer?.listening && !mcp.noAuth ? mcp.token : null,
            enabled: mcp.enabled
          })
        }
        if (body.action === 'start-http') {
          this.controller.configure({ mcpEnabled: true })
          await mcp.startHttp({ host: '127.0.0.1', port: mcp.defaultPort })
          return json(response, 200, {
            running: true,
            url: mcp.url,
            noAuth: mcp.noAuth,
            token: mcp.noAuth ? null : mcp.token,
            enabled: mcp.enabled
          })
        }
        await mcp.stopHttp()
        return json(response, 200, { running: false, enabled: mcp.enabled, transport: mcp.transport })
      } catch (error) { return json(response, 400, { error: error.message }) }
    }
    if (pathname === '/connection') {
      if (typeof body.action !== 'string' || !['connect', 'reconnect'].includes(body.action)) return json(response, 400, { error: '连接操作无效' })
      if (body.action === 'reconnect' && Object.keys(body).some(key => key !== 'action')) return json(response, 400, { error: '重连操作不接收连接参数' })
      if (body.action === 'connect' && Object.keys(body).some(key => !['action', 'host', 'port', 'version', 'transport'].includes(key))) return json(response, 400, { error: '连接参数无效' })
      if (typeof this.controller.reconnect !== 'function') return json(response, 503, { error: '当前控制器不支持服务器重连' })
      try {
        const connection = await this.controller.reconnect(body.action === 'reconnect' ? {} : body)
        return json(response, 200, { ok: true, connection })
      } catch (error) {
        return json(response, 400, { error: error.message, connection: this.controller.controlState?.().connection ?? null })
      }
    }
    if (pathname === '/task') {
      if (Object.keys(body).some(key => !['action', 'taskId'].includes(key)) || body.action !== 'cancel' || typeof body.taskId !== 'string' || !body.taskId) return json(response, 400, { error: '任务取消参数无效' })
      const mcp = this.controller.mcpServer
      if (!mcp || typeof mcp._callTool !== 'function') return json(response, 503, { error: 'MCP 任务服务不可用' })
      const outcome = await mcp._callTool('bedboo_cancel_task', { taskId: body.taskId })
      if (outcome?.isError) return json(response, 400, { error: outcome.content?.[0]?.text || '任务取消失败' })
      return json(response, 200, outcome?.structuredContent ?? { ok: true })
    }
    if (pathname === '/command') {
      if (Object.keys(body).some(key => !['text', 'forceAi'].includes(key)) || typeof body.text !== 'string' || body.text.trim().length < 1 || body.text.length > 240 || (body.forceAi !== undefined && typeof body.forceAi !== 'boolean')) return json(response, 400, { error: '指令参数无效，文本长度必须在 1 到 240 字符之间' })
      try {
        const result = this.controller.panelCommand(body.text, { forceAi: body.forceAi === true, source: 'panel' })
        return json(response, 200, { ok: true, accepted: true, ...(result && typeof result.then !== 'function' ? { result } : {}) })
      } catch (error) {
        return json(response, 400, { error: error.message })
      }
    }
    try {
      this.controller.configure(body)
    } catch (error) {
      return json(response, 400, { error: error.message })
    }
    return json(response, 200, { ok: true })
  }

  _static (pathname, response) {
    const file = pathname === '/' ? '/index.html' : pathname
    const filename = path.join(PANEL_ROOT, path.basename(file))
    let body
    try { body = fs.readFileSync(filename) } catch { return json(response, 404, { error: '控制面板文件不可用' }) }
    if (pathname === '/' || pathname === '/index.html') body = Buffer.from(body.toString('utf8').replace('__BEDBOO_CONTROL_TOKEN__', this.csrf))
    response.writeHead(200, {
      'content-type': CONTENT_TYPES[pathname],
      'content-length': body.length,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"
    })
    response.end(body)
  }

  async _readJson (request) {
    const chunks = []
    let length = 0
    for await (const chunk of request) {
      length += chunk.length
      if (length > this.maxBodyBytes) throw Object.assign(new Error('请求内容过大'), { statusCode: 413 })
      chunks.push(chunk)
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
      throw Object.assign(new Error('JSON 格式无效'), { statusCode: 400 })
    }
  }
}

module.exports = { ControlPanel, createControlPanel: (controller, options) => new ControlPanel(controller, options) }
