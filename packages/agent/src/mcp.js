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
const os = require('node:os')
const path = require('node:path')
const { randomBytes, randomUUID } = require('node:crypto')
const { SKILLS, validateDecision } = require('./ai')
const { TaskPlanStore, validatePlan } = require('./plan-store')

const PROTOCOL_VERSION = '2025-03-26'
const MAX_EVENTS = 100
const MAX_CHAT = 100
const CONFIG_FIELDS = new Set(['mode', 'pollMs', 'prefix', 'players', 'keywords', 'systemPrompt', 'apiProtocol', 'skills'])
const POSITION_SCHEMA = {
  type: 'object',
  properties: {
    x: { type: 'integer', minimum: -30000000, maximum: 30000000 },
    y: { type: 'integer', minimum: -64, maximum: 320 },
    z: { type: 'integer', minimum: -30000000, maximum: 30000000 }
  },
  required: ['x', 'y', 'z'],
  additionalProperties: false
}
const ITEM_NAMES_SCHEMA = { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 80 } }
const MINE_BASE = {
  count: { type: 'integer', minimum: 1, maximum: 640 },
  maxDistance: { type: 'integer', minimum: 1, maximum: 256 }
}
const SKILL_ARGUMENT_SCHEMAS = Object.freeze({
  obtain: { type: 'object', properties: { item: { type: 'string', minLength: 1, maxLength: 80 }, count: { type: 'integer', minimum: 1, maximum: 640 } }, required: ['item'], additionalProperties: false },
  mine: {
    type: 'object',
    properties: {
      ...MINE_BASE,
      item: { type: 'string', minLength: 1, maxLength: 80 },
      block: { type: 'string', minLength: 1, maxLength: 80 },
      blocks: ITEM_NAMES_SCHEMA,
      all: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', properties: { item: { type: 'string', minLength: 1, maxLength: 80 }, count: { type: 'integer', minimum: 1, maximum: 640 } }, required: ['item'], additionalProperties: false } }
    },
    oneOf: [
      { required: ['item'] },
      { required: ['block'] },
      { required: ['blocks'] },
      { required: ['all'] }
    ],
    additionalProperties: false
  },
  build: { type: 'object', properties: { blueprint: { const: 'house5x5' }, origin: POSITION_SCHEMA, radius: { type: 'integer', minimum: 1, maximum: 128 }, repairMs: { type: 'integer', minimum: 1000, maximum: 600000 } }, required: ['blueprint'], additionalProperties: false },
  follow: { type: 'object', properties: { player: { type: 'string', minLength: 1, maxLength: 32 }, range: { type: 'integer', minimum: 1, maximum: 8 } }, required: ['player'], additionalProperties: false },
  goto: { type: 'object', properties: { x: { type: 'integer', minimum: -30000000, maximum: 30000000 }, y: { type: 'integer', minimum: -64, maximum: 320 }, z: { type: 'integer', minimum: -30000000, maximum: 30000000 }, range: { type: 'integer', minimum: 0, maximum: 16 } }, required: ['x', 'y', 'z'], additionalProperties: false },
  fight: { type: 'object', properties: { target: { type: 'string', minLength: 1, maxLength: 64 }, count: { type: 'integer', minimum: 1, maximum: 8 }, radius: { type: 'integer', minimum: 1, maximum: 48 } }, required: ['target'], additionalProperties: false },
  collect: { type: 'object', properties: { items: ITEM_NAMES_SCHEMA, radius: { type: 'integer', minimum: 1, maximum: 16 } }, additionalProperties: false },
  deposit: { type: 'object', properties: { items: ITEM_NAMES_SCHEMA, position: POSITION_SCHEMA }, additionalProperties: false },
  sleep: { type: 'object', properties: { shelter: { type: 'boolean' }, timeout: { type: 'integer', minimum: 30000, maximum: 900000 } }, additionalProperties: false },
  stop: { type: 'object', properties: {}, additionalProperties: false }
})
const SKILL_STEP_SCHEMA = {
  type: 'object',
  properties: { skill: { type: 'string', enum: [...SKILLS] }, args: { type: 'object' } },
  required: ['skill', 'args'],
  allOf: Object.entries(SKILL_ARGUMENT_SCHEMAS).map(([skill, schema]) => ({
    if: { properties: { skill: { const: skill } }, required: ['skill'] },
    then: { properties: { args: schema }, required: ['args'] }
  })),
  additionalProperties: false
}

const TOOLS = Object.freeze([
  {
    name: 'bedboo_get_state',
    description: '读取岁夏机器人当前状态、背包、周围环境、任务和控制模式。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'bedboo_get_inventory',
    description: '只读取完整背包、手持物品、护甲和食物营养数据，适合背包页面或持续决策使用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'bedboo_get_surroundings',
    description: '读取机器人附近的玩家、实体和兴趣方块，用于地图显示和环境判断。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'bedboo_get_activity',
    description: '读取当前任务、最近失败、聊天和事件摘要。完整事件可用 bedboo_get_events 分页读取。',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: MAX_EVENTS, default: 30 } }, additionalProperties: false }
  },
  {
    name: 'bedboo_run_skill',
    description: '按技能白名单和参数 schema 直接启动一项机器人技能。长任务异步执行，使用 bedboo_get_task 查询。危险动作会等待游戏内主人或本机面板确认，MCP 调用本身不能确认。',
    inputSchema: {
      type: 'object',
      properties: {
        skill: { type: 'string', enum: [...SKILLS] },
        args: { type: 'object' }
      },
      required: ['skill', 'args'],
      allOf: Object.entries(SKILL_ARGUMENT_SCHEMAS).map(([skill, schema]) => ({
        if: { properties: { skill: { const: skill } }, required: ['skill'] },
        then: { properties: { args: schema }, required: ['args'] }
      })),
      additionalProperties: false
    }
  },
  {
    name: 'bedboo_get_task',
    description: '按 taskId 查看最近 MCP 文字命令或结构化技能的执行状态、结果和错误。',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string', minLength: 1, maxLength: 64 } }, required: ['taskId'], additionalProperties: false }
  },
  {
    name: 'bedboo_wait_task',
    description: '等待 taskId 对应任务结束，或等待时间到达后返回当前状态。timeoutMs 为 0 时立即返回。',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string', minLength: 1, maxLength: 64 }, timeoutMs: { type: 'integer', minimum: 0, maximum: 30000, default: 30000 } }, required: ['taskId'], additionalProperties: false }
  },
  {
    name: 'bedboo_cancel_task',
    description: '取消该 MCP taskId 对应的当前运行技能，或撤销该任务提出的待确认危险动作。',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string', minLength: 1, maxLength: 64 } }, required: ['taskId'], additionalProperties: false }
  },
  {
    name: 'bedboo_connect',
    description: '断开当前服务器并连接指定的基岩版服务器。此操作会停止当前技能，连接期间机器人短暂离线。',
    inputSchema: {
      type: 'object',
      properties: {
        host: { type: 'string', minLength: 1, maxLength: 255 },
        port: { type: 'integer', minimum: 1, maximum: 65535 },
        version: { type: 'string', minLength: 1, maxLength: 32 },
        transport: { type: 'string', enum: ['raknet', 'nethernet', 'bedd'] }
      },
      additionalProperties: false
    }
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
    name: 'bedboo_get_chat',
    description: '读取最近的游戏聊天消息。结果包含发言者、原文、位置和时间，不会执行聊天内容。',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: MAX_CHAT, default: 30 } },
      additionalProperties: false
    }
  },
  {
    name: 'bedboo_wait_events',
    description: '从 afterId/cursor 之后等待新事件，按 id 递增返回。timeoutMs 为 0 时立即读取，超时返回空 events。',
    inputSchema: { type: 'object', properties: { afterId: { type: 'integer', minimum: 0 }, cursor: { type: 'integer', minimum: 0 }, timeoutMs: { type: 'integer', minimum: 0, maximum: 30000, default: 30000 }, limit: { type: 'integer', minimum: 1, maximum: MAX_EVENTS, default: 30 } }, additionalProperties: false }
  },
  {
    name: 'bedboo_wait_chat',
    description: '从 afterId/cursor 之后等待新的游戏聊天消息。timeoutMs 为 0 时立即读取，超时返回空 messages。',
    inputSchema: { type: 'object', properties: { afterId: { type: 'integer', minimum: 0 }, cursor: { type: 'integer', minimum: 0 }, timeoutMs: { type: 'integer', minimum: 0, maximum: 30000, default: 30000 }, limit: { type: 'integer', minimum: 1, maximum: MAX_CHAT, default: 30 } }, additionalProperties: false }
  },
  {
    name: 'bedboo_say',
    description: '只让机器人在游戏聊天中发送一条普通消息。不会停止或替换当前技能，不能发送斜杠命令或确认危险操作。返回 taskId，可用 bedboo_wait_task 查询。',
    inputSchema: { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 160 } }, required: ['text'], additionalProperties: false }
  },
  {
    name: 'bedboo_run_sequence',
    description: '一次提交1到32步白名单技能，按顺序执行。每步完成后才会开始下一步，失败或等待主人确认时暂停序列。',
    inputSchema: { type: 'object', properties: { steps: { type: 'array', minItems: 1, maxItems: 32, items: SKILL_STEP_SCHEMA } }, required: ['steps'], additionalProperties: false }
  },
  {
    name: 'bedboo_list_plans',
    description: '列出本机已保存的受限任务模板。模板只组合服务端白名单技能。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'bedboo_save_plan',
    description: '保存或更新由1到32步白名单技能组成的任务模板。每步服务端重新校验。',
    inputSchema: {
      type: 'object',
      properties: {
        plan: {
          type: 'object',
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 64 },
            description: { type: 'string', maxLength: 500 },
            steps: { type: 'array', minItems: 1, maxItems: 32, items: SKILL_STEP_SCHEMA }
          },
          required: ['name', 'description', 'steps'],
          additionalProperties: false
        }
      },
      required: ['plan'],
      additionalProperties: false
    }
  },
  {
    name: 'bedboo_run_plan',
    description: '启动一个已保存的受限任务模板。顺序执行并逐步验证结果，长任务返回taskId。',
    inputSchema: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 64 } }, required: ['name'], additionalProperties: false }
  },
  {
    name: 'bedboo_delete_plan',
    description: '删除本机已保存的任务模板，不会影响已经完成的任务记录。',
    inputSchema: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 64 } }, required: ['name'], additionalProperties: false }
  },
  {
    name: 'bedboo_send_command',
    description: '通过岁夏受控命令入口发送主人指令，遵守当前脚本/混合/AI模式。危险动作仍会等待主人确认。',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1, maxLength: 240 } },
      required: ['text'],
      additionalProperties: false
    }
  },
  {
    name: 'bedboo_ask_ai',
    description: '把自然语言任务直接交给已配置的内置 AI 模型理解并执行，不受当前脚本模式限制。只返回任务状态，不会让 MCP 自动确认危险动作。',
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
        mode: { type: 'string', enum: ['script', 'hybrid', 'ai'] },
        pollMs: { oneOf: [{ const: 0 }, { type: 'integer', minimum: 1000, maximum: 3600000 }] },
        prefix: { type: 'string', maxLength: 32 },
        players: { type: 'string', enum: ['off', 'chat', 'play'] },
        keywords: {
          type: 'array',
          maxItems: 32,
          items: {
            type: 'object',
            properties: {
              match: { type: 'string', minLength: 1, maxLength: 100 },
              command: { type: 'string', minLength: 1, maxLength: 160 }
            },
            required: ['match', 'command'],
            additionalProperties: false
          }
        },
        systemPrompt: { type: 'string', maxLength: 12000 },
        apiProtocol: { type: 'string', enum: ['auto', 'chat', 'responses'] },
        skills: { type: 'array', maxItems: 10, items: { type: 'string', enum: [...SKILLS] } }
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
  constructor (controller, { token, maxBodyBytes = 65536, noAuth = false, port = 0, planStore, planFile } = {}) {
    if (!controller?.panelState || !controller?.panelCommand || !controller?.configure) {
      throw new Error('BedbooMcpServer needs an AIController')
    }
    this.controller = controller
    this.token = token ?? randomBytes(24).toString('hex')
    if (typeof this.token !== 'string' || this.token.length < 16 || /[\r\n]/.test(this.token)) throw new Error('MCP token must be a non-empty secret')
    if (typeof noAuth !== 'boolean') throw new Error('MCP noAuth must be boolean')
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('MCP port must be 0..65535')
    this.noAuth = noAuth
    this.defaultPort = port
    this.maxBodyBytes = maxBodyBytes
    this.httpServer = null
    this.port = null
    this.host = null
    this.tasks = new Map()
    this.taskWaiters = new Map()
    this.eventRecords = []
    this.eventSequence = 0
    this.eventWaiters = new Set()
    this.chatRecords = []
    this.chatSequence = 0
    this.chatWaiters = new Set()
    this.planStepWaiters = new Map()
    this.activePlanTaskId = null
    this.planStore = planStore ?? new TaskPlanStore(planFile ?? process.env.BEDBOO_MCP_PLAN_FILE ?? path.join(os.homedir(), '.bedboo', 'plans.json'))
    this.enabled = controller.mcpEnabled !== false
    controller.mcpServer = this
    this._onControllerEvent = event => {
      this._observeEvent(event)
      this._appendEvent(event)
    }
    for (const event of controller.events ?? []) this._appendEvent(event)
    controller.on?.('event', this._onControllerEvent)
    this._onControllerChat = entry => this._appendChat(entry)
    for (const entry of controller.chat ?? []) this._appendChat(entry)
    controller.on?.('chat', this._onControllerChat)
    this._onConfirmationNeeded = detail => this._markPending(detail)
    controller.on?.('confirmation-needed', this._onConfirmationNeeded)
    this._onConfirmationCleared = detail => this._markConfirmationCleared(detail)
    controller.on?.('confirmation-cleared', this._onConfirmationCleared)
    this._onConfirmationCancelled = () => this._cancelPendingTasks()
    this._onConfirmationExpired = () => this._cancelPendingTasks()
    controller.on?.('confirmation-cancelled', this._onConfirmationCancelled)
    controller.on?.('confirmation-expired', this._onConfirmationExpired)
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
        instructions: '使用 bedboo_* 工具读取状态、启动白名单技能和调整运行规则。任务通过 taskId 查询。危险动作只能由游戏内主人或本机控制面板确认，MCP 工具不能确认。'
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
    if (!this.enabled && !['bedboo_get_state', 'bedboo_get_inventory', 'bedboo_get_surroundings', 'bedboo_get_activity', 'bedboo_get_events', 'bedboo_get_chat', 'bedboo_wait_task', 'bedboo_wait_events', 'bedboo_wait_chat', 'bedboo_list_plans', 'bedboo_cancel_task'].includes(name)) return errorResult('MCP 控制已由本机面板暂停')
    if (name === 'bedboo_get_state') {
      if (Object.keys(args).length) return errorResult('bedboo_get_state takes no arguments')
      return result(this.controller.panelState())
    }
    if (name === 'bedboo_get_inventory') {
      if (Object.keys(args).length) return errorResult('bedboo_get_inventory takes no arguments')
      const state = this.controller.panelState()
      return result({ inventory: state.inventory ?? {}, held: state.self?.held ?? null, armor: state.self?.armor ?? [], nutrition: state.nutrition ?? null })
    }
    if (name === 'bedboo_get_surroundings') {
      if (Object.keys(args).length) return errorResult('bedboo_get_surroundings takes no arguments')
      const state = this.controller.panelState()
      return result({ position: state.self?.position ?? null, dimension: state.self?.dimension ?? null, surroundings: state.surroundings ?? { entities: [], blocks: [] }, players: state.players ?? [] })
    }
    if (name === 'bedboo_get_activity') {
      if (Object.keys(args).some(key => key !== 'limit')) return errorResult('unknown bedboo_get_activity argument')
      const limit = args.limit ?? 30
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EVENTS) return errorResult('limit must be an integer from 1 to 100')
      const state = this.controller.panelState()
      return result({ task: state.task ?? null, lastFailure: state.lastFailure ?? null, chat: state.chat ?? [], events: (this.controller.events ?? []).slice(-limit) })
    }
    if (name === 'bedboo_get_events') {
      if (Object.keys(args).some(key => key !== 'limit')) return errorResult('unknown bedboo_get_events argument')
      const limit = args.limit ?? 30
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EVENTS) return errorResult('limit must be an integer from 1 to 100')
      return result({ events: (this.controller.events ?? []).slice(-limit) })
    }
    if (name === 'bedboo_get_chat') {
      if (Object.keys(args).some(key => key !== 'limit')) return errorResult('unknown bedboo_get_chat argument')
      const limit = args.limit ?? 30
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CHAT) return errorResult('limit must be an integer from 1 to 100')
      const messages = this.chatRecords.slice(-limit)
      return result({ messages, cursor: messages.at(-1)?.id ?? this.chatSequence })
    }
    if (name === 'bedboo_wait_chat') {
      if (Object.keys(args).some(key => !['afterId', 'cursor', 'timeoutMs', 'limit'].includes(key))) return errorResult('unknown bedboo_wait_chat argument')
      if (args.afterId !== undefined && args.cursor !== undefined) return errorResult('provide afterId or cursor, not both')
      const afterId = args.afterId ?? args.cursor ?? 0
      const timeoutMs = args.timeoutMs ?? 30000
      const limit = args.limit ?? 30
      if (!Number.isSafeInteger(afterId) || afterId < 0) return errorResult('cursor must be a non-negative safe integer')
      if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 30000) return errorResult('timeoutMs must be an integer from 0 to 30000')
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CHAT) return errorResult('limit must be an integer from 1 to 100')
      return result(await this._waitChat(afterId, timeoutMs, limit))
    }
    if (name === 'bedboo_wait_events') {
      if (Object.keys(args).some(key => !['afterId', 'cursor', 'timeoutMs', 'limit'].includes(key))) return errorResult('unknown bedboo_wait_events argument')
      if (args.afterId !== undefined && args.cursor !== undefined) return errorResult('provide afterId or cursor, not both')
      const afterId = args.afterId ?? args.cursor ?? 0
      const timeoutMs = args.timeoutMs ?? 30000
      const limit = args.limit ?? 30
      if (!Number.isSafeInteger(afterId) || afterId < 0) return errorResult('cursor must be a non-negative safe integer')
      if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 30000) return errorResult('timeoutMs must be an integer from 0 to 30000')
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EVENTS) return errorResult('limit must be an integer from 1 to 100')
      return result(await this._waitEvents(afterId, timeoutMs, limit))
    }
    if (name === 'bedboo_connect') {
      if (Object.keys(args).some(key => !['host', 'port', 'version', 'transport'].includes(key))) return errorResult('连接参数无效')
      if (this._activeSequence()) return errorResult('有序任务正在运行，请先等待或取消任务后再切换服务器')
      if (typeof this.controller.reconnect !== 'function') return errorResult('当前控制器不支持服务器切换')
      try {
        const connection = await this.controller.reconnect(args)
        return result({ connected: true, connection })
      } catch (error) {
        return errorResult(error.message)
      }
    }
    if (name === 'bedboo_run_skill') {
      if (this._activeSequence()) return errorResult('有序任务正在运行，请等待它完成或取消后再启动单项技能')
      if (Object.keys(args).some(key => !['skill', 'args'].includes(key)) || typeof args.skill !== 'string' || !object(args.args)) return errorResult('skill and args object are required')
      if (!SKILLS.includes(args.skill)) return errorResult('skill is not in the allowed list')
      try {
        const decision = validateDecision({ action: 'skill', skill: args.skill, args: args.args, reason: 'MCP structured skill request', danger: false })
        const task = this._createTask('skill', args.skill, decision.args)
        const run = this.controller._enqueue(() => {
          if (task.cancelRequested) return { cancelled: true }
          if (this.controller.pending) throw new Error('已有危险操作等待主人确认，请先确认或取消')
          this._updateTask(task.taskId, { status: 'running' })
          this._launchingTaskId = task.taskId
          try { return this.controller.executeDecision(decision, { source: 'mcp' }) } finally { this._launchingTaskId = null }
        })
        Promise.resolve(run)
          .then(value => {
            const current = this.tasks.get(task.taskId)
            if (!current || ['cancelled', 'failed'].includes(current.status)) return
            if (task.cancelRequested && value?.cancelled) this._updateTask(task.taskId, { status: 'cancelled' })
            else if (value?.pending) this._updateTask(task.taskId, { status: 'pending_confirmation', result: value })
            else this._updateTask(task.taskId, { status: 'succeeded', result: value })
          })
          .catch(error => this._finishFailedTask(task.taskId, error))
        return result({ taskId: task.taskId, status: task.status })
      } catch (error) {
        return errorResult(error.message)
      }
    }
    if (name === 'bedboo_get_task') {
      if (Object.keys(args).some(key => key !== 'taskId') || typeof args.taskId !== 'string') return errorResult('taskId is required')
      const task = this.tasks.get(args.taskId)
      return task ? result(task) : errorResult('taskId not found')
    }
    if (name === 'bedboo_wait_task') {
      if (Object.keys(args).some(key => !['taskId', 'timeoutMs'].includes(key)) || typeof args.taskId !== 'string') return errorResult('taskId is required')
      const timeoutMs = args.timeoutMs ?? 30000
      if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 30000) return errorResult('timeoutMs must be an integer from 0 to 30000')
      const waited = await this._waitTask(args.taskId, timeoutMs)
      return waited ? result(waited) : errorResult('taskId not found')
    }
    if (name === 'bedboo_cancel_task') {
      if (Object.keys(args).some(key => key !== 'taskId') || typeof args.taskId !== 'string') return errorResult('taskId is required')
      const task = this.tasks.get(args.taskId)
      if (!task) return errorResult('taskId not found')
      if (task.status === 'pending_confirmation' && this.controller.pending && this.controller.pending.decision?.skill === task.confirmation?.skill && JSON.stringify(this.controller.pending.decision?.args) === JSON.stringify(task.confirmation?.args)) {
        this.controller.panelCommand('cancel')
        task.stepWaiter?.({ cancelled: true })
        this._updateTask(task.taskId, { status: 'cancelled' })
        return result({ taskId: task.taskId, cancelled: true })
      }
      if (task.status === 'running' && ['plan', 'sequence'].includes(task.kind)) {
        const cancelled = this._cancelActiveSequence('MCP sequence cancelled')
        return result({ taskId: task.taskId, cancelled, status: task.status })
      }
      if (task.status === 'running' && task.agentTask && this.controller.currentTask?.name === task.agentTask) {
        this._updateTask(task.taskId, { status: 'cancelling' })
        let cancelled = false
        try { cancelled = this.controller.agent.cancelCurrentTask?.('MCP task cancelled') ?? false } catch (error) {
          this._updateTask(task.taskId, { status: 'running', cancelError: error.message })
          return errorResult(error.message)
        }
        if (!cancelled && this.tasks.get(task.taskId)?.status === 'cancelling') this._updateTask(task.taskId, { status: 'running' })
        return result({ taskId: task.taskId, cancelled: Boolean(cancelled), status: cancelled ? 'cancelling' : task.status })
      }
      if (task.status === 'running' && task.kind === 'command' && !task.agentTask) {
        if (Number.isInteger(this.controller.decisionSequence)) this.controller.decisionSequence++
        this.controller.agent.cancelCurrentTask?.('MCP command cancelled')
        this._updateTask(task.taskId, { status: 'cancelled', finishedAt: Date.now() })
        return result({ taskId: task.taskId, cancelled: true, status: 'cancelled' })
      }
      if (task.status === 'accepted') {
        task.cancelRequested = true
        this._updateTask(task.taskId, { status: 'cancelled', finishedAt: Date.now() })
        return result({ taskId: task.taskId, cancelled: true, status: task.status })
      }
      return result({ taskId: task.taskId, cancelled: false, status: task.status })
    }
    if (name === 'bedboo_send_command') {
      if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 240) return errorResult('text must be 1..240 characters')
      if (/^(好|可以|yes|y|确认|ok)$/i.test(args.text.trim())) return errorResult('MCP 不能确认危险操作，请由主人在游戏聊天或本机面板确认')
      if (this._activeSequence() && !this._cancelActiveSequence('MCP received a new owner command')) return errorResult('有序任务仍在运行，无法取消，因此新指令未执行')
      try {
        const task = this._createTask('command', 'command', { text: args.text.trim() })
        const run = this.controller.panelCommand(args.text, {
          taskId: task.taskId,
          onStart: () => {
            if (task.cancelRequested) return false
            this._updateTask(task.taskId, { status: 'running', startedAt: Date.now() })
            return true
          }
        })
        Promise.resolve(run)
          .then(value => {
            const current = this.tasks.get(task.taskId)
            if (!current || ['succeeded', 'failed', 'cancelled'].includes(current.status)) return
            if (value?.cancelled) this._updateTask(task.taskId, { status: 'cancelled', result: value, finishedAt: Date.now() })
            else if (value?.pending) this._updateTask(task.taskId, { status: 'pending_confirmation', result: value })
            else if (value === null) this._updateTask(task.taskId, { status: 'failed', error: '指令没有产生可执行结果，请检查 AI 配置或指令', finishedAt: Date.now() })
            else this._updateTask(task.taskId, { status: 'succeeded', result: this._normalizeCommandResult(value), finishedAt: Date.now() })
          })
          .catch(error => this._finishFailedTask(task.taskId, error))
        return result({ accepted: true, taskId: task.taskId, status: task.status, text: args.text.trim() })
      } catch (error) {
        return errorResult(error.message)
      }
    }
    if (name === 'bedboo_ask_ai') {
      if (Object.keys(args).some(key => key !== 'text') || typeof args.text !== 'string' || !args.text.trim() || args.text.length > 240) return errorResult('text must be 1..240 characters')
      if (args.text.trim().startsWith('/')) return errorResult('斜杠命令不会执行')
      if (/^(好|可以|yes|y|确认|ok)$/i.test(args.text.trim())) return errorResult('MCP 不能确认危险操作，请由主人在游戏聊天或本机面板确认')
      if (typeof this.controller.panelCommand !== 'function') return errorResult('当前控制器不支持 AI 自然语言任务')
      if (this._activeSequence()) return errorResult('有序任务正在运行，请等待它完成或取消后再提交新指令')
      try {
        const task = this._createTask('ai-command', 'ai', { text: args.text.trim() })
        const run = this.controller.panelCommand(args.text.trim(), {
          taskId: task.taskId,
          forceAi: true,
          onStart: () => {
            if (task.cancelRequested) return false
            this._updateTask(task.taskId, { status: 'running', startedAt: Date.now() })
            return true
          }
        })
        Promise.resolve(run)
          .then(value => {
            const current = this.tasks.get(task.taskId)
            if (!current || ['succeeded', 'failed', 'cancelled'].includes(current.status)) return
            if (value?.cancelled) this._updateTask(task.taskId, { status: 'cancelled', result: value, finishedAt: Date.now() })
            else if (value?.pending) this._updateTask(task.taskId, { status: 'pending_confirmation', result: value })
            else if (value === null) this._updateTask(task.taskId, { status: 'failed', error: 'AI 未返回可执行决策，请检查模型配置或任务描述', finishedAt: Date.now() })
            else this._updateTask(task.taskId, { status: 'succeeded', result: this._normalizeCommandResult(value), finishedAt: Date.now() })
          })
          .catch(error => this._finishFailedTask(task.taskId, error))
        return result({ accepted: true, taskId: task.taskId, status: task.status, text: args.text.trim() })
      } catch (error) {
        return errorResult(error.message)
      }
    }
    if (name === 'bedboo_say') {
      if (Object.keys(args).some(key => key !== 'text') || typeof args.text !== 'string' || !args.text.trim() || args.text.length > 160) return errorResult('text must be 1..160 characters')
      const text = args.text.replace(/\s+/g, ' ').trim()
      if (text.startsWith('/')) return errorResult('斜杠命令不会执行')
      if (/^(好|可以|yes|y|确认|ok)$/i.test(text)) return errorResult('MCP 不能确认危险操作，请由主人在游戏聊天或本机面板确认')
      if (typeof this.controller.say !== 'function') return errorResult('当前控制器不能发送聊天')
      const task = this._createTask('say', 'say', { text })
      try {
        this._updateTask(task.taskId, { status: 'running', startedAt: Date.now() })
        this.controller.say(text)
        this._updateTask(task.taskId, { status: 'succeeded', result: { sent: true, text }, finishedAt: Date.now() })
        return result({ taskId: task.taskId, status: task.status })
      } catch (error) {
        this._finishFailedTask(task.taskId, error)
        return errorResult(error.message)
      }
    }
    if (name === 'bedboo_list_plans') {
      if (Object.keys(args).length) return errorResult('bedboo_list_plans takes no arguments')
      try { return result({ plans: await this.planStore.list() }) } catch (error) { return errorResult(error.message) }
    }
    if (name === 'bedboo_save_plan') {
      if (Object.keys(args).some(key => key !== 'plan') || !object(args.plan)) return errorResult('plan object is required')
      try { return result({ saved: true, plan: await this.planStore.save(args.plan) }) } catch (error) { return errorResult(error.message) }
    }
    if (name === 'bedboo_delete_plan') {
      if (Object.keys(args).some(key => key !== 'name') || typeof args.name !== 'string') return errorResult('plan name is required')
      try { return result({ name: args.name, deleted: await this.planStore.delete(args.name) }) } catch (error) { return errorResult(error.message) }
    }
    if (name === 'bedboo_run_sequence') {
      if (Object.keys(args).some(key => key !== 'steps') || !Array.isArray(args.steps)) return errorResult('steps array is required')
      try {
        const steps = validatePlan({ name: 'MCP sequence', description: 'Ordered MCP skill sequence', steps: args.steps }).steps
        return result(this._startSequence(steps, { kind: 'sequence' }))
      } catch (error) { return errorResult(error.message) }
    }
    if (name === 'bedboo_run_plan') {
      if (Object.keys(args).some(key => key !== 'name') || typeof args.name !== 'string') return errorResult('plan name is required')
      try {
        const plan = await this.planStore.get(args.name)
        if (!plan) return errorResult('plan not found')
        return result(this._startSequence(plan.steps, { kind: 'plan', name: plan.name }))
      } catch (error) { return errorResult(error.message) }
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

  _createTask (kind, skill, args) {
    const task = { taskId: randomUUID(), kind, skill, args: structuredClone(args), status: 'accepted', createdAt: Date.now(), updatedAt: Date.now() }
    this.tasks.set(task.taskId, task)
    while (this.tasks.size > MAX_EVENTS) this.tasks.delete(this.tasks.keys().next().value)
    return task
  }

  /**
   * Return a bounded, JSON-safe task history for the local control panel.
   * Task records never contain model credentials. Keeping this method on the
   * MCP server avoids exposing its internal Map through the HTTP panel.
   */
  panelTasks (limit = 50) {
    const count = Number.isInteger(limit) ? Math.max(1, Math.min(MAX_EVENTS, limit)) : 50
    return [...this.tasks.values()].slice(-count).map(task => {
      // A pending sequence keeps a resolver function on stepWaiter. Never
      // expose that callback or let it make the panel endpoint fail cloning.
      const safe = { ...task }
      delete safe.stepWaiter
      return structuredClone(safe)
    })
  }

  _activeSequence () {
    const task = this.tasks.get(this.activePlanTaskId)
    return task && !['succeeded', 'failed', 'cancelled'].includes(task.status) ? task : null
  }

  _cancelActiveSequence (reason) {
    const task = this._activeSequence()
    if (!task) return false
    task.cancelRequested = true
    if (task.activeAgentTask && this.controller.currentTask?.name === task.activeAgentTask) {
      this._updateTask(task.taskId, { status: 'cancelling' })
      let cancelled = false
      try { cancelled = this.controller.agent.cancelCurrentTask?.(reason) ?? false } catch (error) {
        this._updateTask(task.taskId, { status: 'running', cancelError: error.message })
        task.cancelRequested = false
        return false
      }
      if (!cancelled) {
        task.cancelRequested = false
        if (task.status === 'cancelling') this._updateTask(task.taskId, { status: 'running' })
        return false
      }
    } else {
      task.stepWaiter?.({ cancelled: true })
      this._updateTask(task.taskId, { status: 'cancelled', finishedAt: Date.now() })
    }
    return true
  }

  _startSequence (steps, { kind, name } = {}) {
    const active = this.tasks.get(this.activePlanTaskId)
    if (active && !['succeeded', 'failed', 'cancelled'].includes(active.status)) throw new Error('已有有序任务正在运行，请等待结束或取消它')
    this.activePlanTaskId = null
    const task = this._createTask(kind ?? 'sequence', kind ?? 'sequence', { name, stepCount: steps.length })
    this.activePlanTaskId = task.taskId
    task.stepResults = []
    Promise.resolve()
      .then(() => this._runSequence(task, steps))
      .then(outcome => {
        const current = this.tasks.get(task.taskId)
        if (!current || ['cancelled', 'failed'].includes(current.status)) return
        if (outcome?.cancelled || current.cancelRequested) {
          this._updateTask(task.taskId, { status: 'cancelled', finishedAt: Date.now() })
          return
        }
        this._updateTask(task.taskId, {
          status: 'succeeded',
          result: { completed: true, stepCount: steps.length, steps: structuredClone(task.stepResults) },
          finishedAt: Date.now()
        })
      })
      .catch(error => this._finishFailedTask(task.taskId, error))
      .finally(() => {
        if (this.activePlanTaskId === task.taskId) this.activePlanTaskId = null
      })
    return { taskId: task.taskId, status: task.status, stepCount: steps.length, ...(name ? { name } : {}) }
  }

  async _runSequence (task, steps) {
    for (let index = 0; index < steps.length; index++) {
      if (task.cancelRequested || task.status === 'cancelled') return { cancelled: true }
      const step = steps[index]
      const decision = validateDecision({ action: 'skill', skill: step.skill, args: step.args, reason: 'MCP ordered skill sequence', danger: false })
      task.lastStepOutcome = null
      this._updateTask(task.taskId, { status: 'running', currentStep: { index: index + 1, total: steps.length, skill: decision.skill, args: decision.args } })
      const run = this.controller._enqueue(() => {
        if (task.cancelRequested) return { cancelled: true }
        if (this.controller.pending) throw new Error('已有危险操作等待主人确认，请先确认或取消')
        this._launchingTaskId = task.taskId
        try { return this.controller.executeDecision(decision, { source: 'mcp' }) } finally { this._launchingTaskId = null }
      })
      const value = await run
      if (task.cancelRequested || value?.cancelled) return { cancelled: true }
      if (value?.pending) {
        if (task.status === 'cancelled') return { cancelled: true }
        const confirmationWait = task.lastStepOutcome
          ? Promise.resolve(task.lastStepOutcome)
          : new Promise(resolve => { task.stepWaiter = resolve })
        if (task.status !== 'pending_confirmation') {
          this._updateTask(task.taskId, { status: 'pending_confirmation', confirmation: { skill: decision.skill, args: decision.args } })
        }
        const outcome = await confirmationWait
        task.stepWaiter = null
        if (task.cancelRequested || outcome?.cancelled) return { cancelled: true }
        if (!outcome?.ok) throw new Error(`step ${index + 1} (${decision.skill}) failed after confirmation: ${outcome?.error ?? 'unknown error'}`)
        task.stepResults.push({ index: index + 1, skill: decision.skill, args: decision.args, result: outcome.result ?? { ok: true, confirmed: true } })
        continue
      }
      const outcome = task.lastStepOutcome
      if (outcome && !outcome.ok) throw new Error(`step ${index + 1} (${decision.skill}) failed: ${outcome.error ?? 'skill failed'}`)
      if (value?.ok === false) throw new Error(`step ${index + 1} (${decision.skill}) failed`)
      task.stepResults.push({ index: index + 1, skill: decision.skill, args: decision.args, result: value })
    }
    return { completed: true }
  }

  _updateTask (taskId, patch) {
    const task = this.tasks.get(taskId)
    if (!task) return
    Object.assign(task, patch, { updatedAt: Date.now() })
    if (['succeeded', 'failed', 'cancelled'].includes(task.status)) this._notifyTaskWaiters(taskId)
  }

  _notifyTaskWaiters (taskId) {
    const waiters = this.taskWaiters.get(taskId)
    if (!waiters?.size) return
    const task = this.tasks.get(taskId)
    if (!task || !['succeeded', 'failed', 'cancelled'].includes(task.status)) return
    for (const resolve of [...waiters]) resolve()
  }

  async _waitTask (taskId, timeoutMs) {
    const task = this.tasks.get(taskId)
    if (!task) return null
    const completed = ['succeeded', 'failed', 'cancelled'].includes(task.status)
    if (completed || timeoutMs === 0) return { task, completed, timedOut: !completed }
    await new Promise(resolve => {
      let waiters = this.taskWaiters.get(taskId)
      if (!waiters) {
        waiters = new Set()
        this.taskWaiters.set(taskId, waiters)
      }
      const finish = () => {
        clearTimeout(timer)
        waiters.delete(finish)
        if (!waiters.size) this.taskWaiters.delete(taskId)
        resolve()
      }
      waiters.add(finish)
      const timer = setTimeout(finish, timeoutMs)
    })
    const latest = this.tasks.get(taskId)
    if (!latest) return null
    const isComplete = ['succeeded', 'failed', 'cancelled'].includes(latest.status)
    return { task: latest, completed: isComplete, timedOut: !isComplete }
  }

  _appendEvent (event) {
    const record = { id: ++this.eventSequence, event }
    this.eventRecords.push(record)
    if (this.eventRecords.length > MAX_EVENTS) this.eventRecords.splice(0, this.eventRecords.length - MAX_EVENTS)
    for (const resolve of [...this.eventWaiters]) resolve()
  }

  _eventsAfter (afterId, limit) {
    return this.eventRecords.filter(record => record.id > afterId).slice(0, limit)
  }

  _appendChat (entry) {
    if (!object(entry)) return
    const record = {
      id: ++this.chatSequence,
      who: String(entry.who ?? '').slice(0, 64),
      text: String(entry.text ?? '').slice(0, 240),
      position: String(entry.position ?? 'chat').slice(0, 32),
      ...(entry.direction === 'out' ? { direction: 'out' } : {}),
      at: Number.isFinite(Number(entry.at)) ? Number(entry.at) : Date.now()
    }
    this.chatRecords.push(record)
    if (this.chatRecords.length > MAX_CHAT) this.chatRecords.splice(0, this.chatRecords.length - MAX_CHAT)
    for (const resolve of [...this.chatWaiters]) resolve()
  }

  _chatAfter (afterId, limit) {
    return this.chatRecords.filter(record => record.id > afterId).slice(0, limit)
  }

  async _waitChat (afterId, timeoutMs, limit) {
    let messages = this._chatAfter(afterId, limit)
    if (!messages.length && timeoutMs > 0) {
      await new Promise(resolve => {
        const finish = () => {
          clearTimeout(timer)
          this.chatWaiters.delete(finish)
          resolve()
        }
        this.chatWaiters.add(finish)
        const timer = setTimeout(finish, timeoutMs)
      })
      messages = this._chatAfter(afterId, limit)
    }
    return { messages, cursor: messages.at(-1)?.id ?? afterId, timedOut: messages.length === 0 && timeoutMs > 0 }
  }

  async _waitEvents (afterId, timeoutMs, limit) {
    let events = this._eventsAfter(afterId, limit)
    if (!events.length && timeoutMs > 0) {
      await new Promise(resolve => {
        const finish = () => {
          clearTimeout(timer)
          this.eventWaiters.delete(finish)
          resolve()
        }
        this.eventWaiters.add(finish)
        const timer = setTimeout(finish, timeoutMs)
      })
      events = this._eventsAfter(afterId, limit)
    }
    return { events, cursor: events.at(-1)?.id ?? afterId, timedOut: events.length === 0 && timeoutMs > 0 }
  }

  _finishFailedTask (taskId, error) {
    const task = this.tasks.get(taskId)
    if (!task || task.status === 'cancelled' || task.status === 'failed' || task.status === 'succeeded') return
    if (task.status === 'cancelling') {
      this._updateTask(taskId, { status: 'cancelled', cancelError: error?.message ?? String(error), finishedAt: Date.now() })
      return
    }
    this._updateTask(taskId, { status: 'failed', error: error?.message ?? String(error), finishedAt: Date.now() })
    task.stepWaiter?.({ ok: false, error: error?.message ?? String(error) })
  }

  _normalizeCommandResult (value) {
    if (value !== this.controller) return value
    return {
      action: 'controller_updated',
      control: this.controller.controlState?.() ?? null
    }
  }

  _observeEvent (event) {
    if (event?.type === 'decision-sequence') {
      const task = this.tasks.get(this.controller.activeMcpTaskId)
      if (task?.kind === 'ai-command') {
        const sequence = this.controller.sequenceTask
        this._updateTask(task.taskId, {
          kind: 'sequence',
          skill: 'sequence',
          name: 'AI 顺序任务',
          args: { text: task.args?.text, stepCount: event.totalSteps },
          currentStep: event.currentStep ?? null,
          stepResults: structuredClone(sequence?.stepResults ?? []),
          ...(event.error ? { error: event.error } : {})
        })
      }
      return
    }
    if (event?.type === 'task-start') {
      const expectedAgentSkills = {
        goto: ['navigate'],
        sleep: ['rest'],
        fight: ['combat', 'player-combat']
      }
      const launched = this.tasks.get(this._launchingTaskId ?? this.controller.activeMcpTaskId)
      const task = launched?.status === 'running'
        ? launched
        : [...this.tasks.values()].find(item => ['pending_confirmation', 'confirming'].includes(item.status) && (expectedAgentSkills[item.confirmation?.skill] ?? [item.confirmation?.skill]).includes(event.skill) && !item.agentTask)
      if (task && ['plan', 'sequence'].includes(task.kind)) {
        task.activeAgentTask = event.task
        this._updateTask(task.taskId, { status: 'running', startedAt: Date.now() })
      } else if (task) this._updateTask(task.taskId, { status: 'running', agentTask: event.task, startedAt: Date.now() })
      return
    }
    if (event?.type === 'task-end') {
      const sequence = [...this.tasks.values()].find(item => ['plan', 'sequence'].includes(item.kind) && item.activeAgentTask === event.task && ['running', 'cancelling'].includes(item.status))
      if (sequence) {
        sequence.activeAgentTask = null
        sequence.lastStepOutcome = { ok: Boolean(event.ok), error: event.ok ? undefined : event.error ?? 'task failed' }
        if (sequence.stepWaiter) sequence.stepWaiter({ ok: Boolean(event.ok), error: event.ok ? undefined : event.error ?? 'task failed' })
        return
      }
      const task = [...this.tasks.values()].find(item => ['running', 'cancelling'].includes(item.status) && item.agentTask === event.task)
      if (task && task.kind === 'sequence') {
        task.activeAgentTask = null
        task.agentTask = null
        return
      }
      if (task) this._updateTask(task.taskId, { status: task.status === 'cancelling' ? 'cancelled' : event.ok ? 'succeeded' : 'failed', ...(event.ok ? {} : { error: event.error ?? 'task failed' }), finishedAt: Date.now() })
    }
  }

  _markPending (detail) {
    const focused = this.tasks.get(this._launchingTaskId ?? this.controller.activeMcpTaskId)
    const task = focused && ['accepted', 'running'].includes(focused.status)
      ? focused
      : null
    if (task) this._updateTask(task.taskId, { status: 'pending_confirmation', confirmation: { skill: detail.skill, args: detail.args } })
  }

  _cancelPendingTasks () {
    for (const task of this.tasks.values()) {
      if (task.status === 'pending_confirmation') {
        task.stepWaiter?.({ cancelled: true })
        this._updateTask(task.taskId, { status: 'cancelled', finishedAt: Date.now() })
      }
    }
  }

  _markConfirmationCleared ({ skill, args, reason } = {}) {
    for (const task of this.tasks.values()) {
      if (task.status !== 'pending_confirmation' || task.confirmation?.skill !== skill || JSON.stringify(task.confirmation?.args) !== JSON.stringify(args)) continue
      if (reason !== 'accepted') {
        task.stepWaiter?.({ cancelled: true })
        this._updateTask(task.taskId, { status: 'cancelled', finishedAt: Date.now() })
        continue
      }
      this._updateTask(task.taskId, { status: 'confirming' })
      setImmediate(() => {
        const current = this.tasks.get(task.taskId)
        if (current?.status === 'confirming') this._updateTask(task.taskId, { status: 'failed', error: '主人已确认，但技能未能启动', finishedAt: Date.now() })
      })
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

  async startHttp ({ host = '127.0.0.1', port = this.defaultPort } = {}) {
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

  async close () {
    await this.stopStdio()
    await this.stopHttp()
    this.controller.off?.('event', this._onControllerEvent)
    this.controller.off?.('chat', this._onControllerChat)
    this.controller.off?.('confirmation-needed', this._onConfirmationNeeded)
    this.controller.off?.('confirmation-cleared', this._onConfirmationCleared)
    this.controller.off?.('confirmation-cancelled', this._onConfirmationCancelled)
    this.controller.off?.('confirmation-expired', this._onConfirmationExpired)
    if (this.controller.mcpServer === this) this.controller.mcpServer = null
  }

  setEnabled (enabled) {
    if (typeof enabled !== 'boolean') throw new Error('MCP enabled must be boolean')
    this.enabled = enabled
    return this
  }

  get active () {
    return Boolean(this._stdioCleanup || this.httpServer?.listening)
  }

  get transport () {
    if (this._stdioCleanup && this.httpServer?.listening) return 'stdio+http'
    if (this._stdioCleanup) return 'stdio'
    if (this.httpServer?.listening) return 'http'
    return null
  }

  get url () {
    if (!this.port) return null
    return 'http://' + (this.host?.includes(':') ? '[' + this.host + ']' : this.host) + ':' + this.port + '/mcp'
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
    if (request.method !== 'POST' || !['/', '/mcp'].includes(request.url)) return send(404, { error: 'MCP endpoint not found' })
    const auth = request.headers.authorization
    if (!this.noAuth && auth !== 'Bearer ' + this.token && request.headers['x-bedboo-mcp'] !== this.token) return send(401, { error: 'MCP authorization required' })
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
