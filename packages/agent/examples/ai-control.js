'use strict'

const path = require('node:path')
const { Agent, AIController, ControlPanel, createMcpServer } = require('..')
const { createEventLog } = require('../src/event-log')

async function main () {
  const host = process.env.BEDROCK_HOST
  const port = Number(process.env.BEDROCK_PORT || 19132)
  if (!host) throw new Error('请设置 BEDROCK_HOST')

  const agent = await Agent.create({
    host,
    port,
    username: process.env.BEDROCK_USERNAME || '岁夏',
    botOptions: {
      version: process.env.BEDROCK_VERSION || '1.26.70',
      auth: process.env.BEDROCK_AUTH || 'offline',
      ...(process.env.BEDROCK_TRANSPORT ? { transport: process.env.BEDROCK_TRANSPORT } : {}),
      ...(process.env.BEDROCK_TRANSPORT === 'nethernet' ? { nethernet: { signalling: process.env.BEDROCK_SIGNAL_MODE || 'http' } } : {})
    },
    safety: true,
    autoEat: true,
    recoverItems: true
  })
  const controller = new AIController(agent, {
    owner: process.env.BEDBOO_OWNER || null,
    admins: process.env.BEDBOO_ADMINS === undefined ? undefined : process.env.BEDBOO_ADMINS.split(',').map(name => name.trim()).filter(Boolean),
    confirmationMode: process.env.BEDBOO_CONFIRMATION_MODE || 'admins',
    mode: process.env.BEDBOO_AI_MODE || (process.env.BEDBOO_AI_BASE_URL && process.env.BEDBOO_AI_MODEL ? 'hybrid' : 'script'),
    players: 'off',
    pollMs: 0
  }).start()
  const eventLog = createEventLog({
    file: process.env.BEDBOO_EVENT_LOG || path.join(process.cwd(), 'logs', 'events.ndjson'),
    onError: error => process.stderr.write('事件日志写入失败：' + error.message + '\n')
  })
  controller.on('event', event => {
    eventLog.write({ loggedAt: new Date().toISOString(), source: 'agent', event }).catch(() => {})
  })
  for (const type of ['chat', 'task-report', 'decision-start', 'decision', 'decision-error', 'decision-execution-error', 'confirmation-needed', 'confirmation-cleared', 'confirmation-expired', 'mode', 'configured', 'paused', 'resumed', 'night-shelter']) {
    controller.on(type, detail => {
      eventLog.write({ loggedAt: new Date().toISOString(), source: 'controller', type, detail }).catch(() => {})
    })
  }
  const mcpStdio = process.env.BEDBOO_MCP_STDIO === '1'
  const mcpPort = Number(process.env.BEDBOO_MCP_PORT || 0)
  const mcp = createMcpServer(controller, {
    token: process.env.BEDBOO_MCP_TOKEN,
    noAuth: process.env.BEDBOO_MCP_NO_AUTH === '1',
    port: mcpPort
  })
  if (mcpStdio) await mcp.startStdio()
  else if (process.env.BEDBOO_MCP_HTTP === '1') {
    await mcp.startHttp({ host: '127.0.0.1', port: mcpPort })
  }
  let panel = null
  if (process.env.BEDBOO_PANEL_ENABLED !== '0') {
    panel = await new ControlPanel(controller, {
      host: '127.0.0.1',
      port: Number(process.env.BEDBOO_PANEL_PORT || 0)
    }).start()
  }

  const log = mcpStdio ? process.stderr : process.stdout
  const logAgentEvent = event => {
    if (['task-start', 'task-end', 'task-error', 'death', 'respawned', 'stuck', 'unstuck-done'].includes(event.type)) {
      log.write('[agent] ' + JSON.stringify(event) + '\n')
    }
  }
  agent.on('event', logAgentEvent)
  controller.on('reconnected', () => controller.agent.on('event', logAgentEvent))
  process.stderr.write('岁夏已连接' + (panel ? '，控制面板：' + panel.url : '') + (mcpStdio ? '，MCP stdio 已就绪' : '') + '\n')
  process.stderr.write('聊天命令支持 ai mode script|hybrid|ai、ai pause、ai resume、stop。\n')
  if (!process.env.BEDBOO_AI_BASE_URL || !process.env.BEDBOO_AI_MODEL) {
    log.write('尚未配置 AI 服务，脚本模式仍可直接运行。设置 BEDBOO_AI_BASE_URL、BEDBOO_AI_MODEL 和 BEDBOO_AI_API_KEY 后重启即可启用模型。\n')
  }

  if (mcp.httpServer?.listening) process.stderr.write('MCP HTTP 已启动：' + mcp.url + '\n')

  let closing = false
  const close = async () => {
    if (closing) return
    closing = true
    controller.stop()
    await mcp.close().catch(() => {})
    await panel?.close().catch(() => {})
    await agent.stop('控制脚本退出')
    await eventLog.write({ loggedAt: new Date().toISOString(), source: 'process', type: 'shutdown' }).catch(() => {})
    await eventLog.close().catch(error => process.stderr.write('事件日志关闭失败：' + error.message + '\n'))
  }
  process.once('SIGINT', () => { close().finally(() => process.exit(0)) })
  process.once('SIGTERM', () => { close().finally(() => process.exit(0)) })
  if (mcpStdio) process.stdin.once('end', () => { close().finally(() => process.exit(0)) })
  controller.on('event', event => {
    if (event.type === 'end' && !controller.reconnecting) close().finally(() => process.exit(0))
  })
}

main().catch(error => {
  process.stderr.write('启动失败：' + error.message + '\n')
  process.exitCode = 1
})
