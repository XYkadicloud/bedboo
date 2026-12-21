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
    if (request.method !== 'POST' || !['/command', '/config', '/test-ai', '/mcp'].includes(pathname)) return json(response, 404, { error: '地址不存在' })
    if (request.headers['x-bedboo'] !== this.csrf) return json(response, 403, { error: '本机请求校验失败，请刷新页面' })
    if (!String(request.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return json(response, 415, { error: '需要 application/json' })
    const body = await this._readJson(request)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json(response, 400, { error: '请求内容必须是 JSON 对象' })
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
        if (body.action === 'status') return json(response, 200, { running: Boolean(mcp.httpServer?.listening), url: mcp.httpServer?.listening ? mcp.url : null, token: mcp.httpServer?.listening ? mcp.token : null, enabled: mcp.enabled })
        if (body.action === 'start-http') {
          this.controller.configure({ mcpEnabled: true })
          await mcp.startHttp({ host: '127.0.0.1', port: 0 })
          return json(response, 200, { running: true, url: mcp.url, token: mcp.token, enabled: mcp.enabled })
        }
        await mcp.stopHttp()
        return json(response, 200, { running: false, enabled: mcp.enabled, transport: mcp.transport })
      } catch (error) { return json(response, 400, { error: error.message }) }
    }
    if (pathname === '/command') {
      if (typeof body.text !== 'string' || body.text.length > 240) return json(response, 400, { error: '指令长度必须在 1 到 240 字符之间' })
      try {
        this.controller.panelCommand(body.text)
      } catch (error) {
        return json(response, 400, { error: error.message })
      }
      return json(response, 200, { ok: true })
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
