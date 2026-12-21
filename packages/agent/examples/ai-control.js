'use strict'

const { Agent, AIController, ControlPanel, createMcpServer } = require('@bedboo/agent')

async function main () {
  const host = process.env.BEDROCK_HOST
  const port = Number(process.env.BEDROCK_PORT || 19132)
  if (!host) throw new Error('请设置 BEDROCK_HOST')

  const agent = await Agent.create({
    host,
    port,
    username: process.env.BEDROCK_USERNAME || '岁夏',
    botOptions: { version: process.env.BEDROCK_VERSION || '1.26.70' },
    safety: true,
    autoEat: true,
    recoverItems: true
  })
  const controller = new AIController(agent, {
    owner: process.env.BEDBOO_OWNER || null,
    mode: 'script',
    players: 'off',
    pollMs: 0
  }).start()
  const mcpStdio = process.env.BEDBOO_MCP_STDIO === '1'
  let panel = null
  if (!mcpStdio) {
    panel = await new ControlPanel(controller, {
      host: '127.0.0.1',
      port: Number(process.env.BEDBOO_PANEL_PORT || 0)
    }).start()
  }

  const log = mcpStdio ? process.stderr : process.stdout
  agent.on('event', event => {
    if (['task-start', 'task-end', 'task-error', 'death', 'respawned', 'stuck', 'unstuck-done'].includes(event.type)) {
      log.write('[agent] ' + JSON.stringify(event) + '\n')
    }
  })
  process.stderr.write('岁夏已连接' + (panel ? '，控制面板：' + panel.url : '，MCP stdio 已就绪') + '\n')
  process.stderr.write('聊天命令支持 ai mode script|hybrid|ai、ai pause、ai resume、stop。\n')
  if (!process.env.BEDBOO_AI_BASE_URL || !process.env.BEDBOO_AI_MODEL) {
    log.write('尚未配置 AI 服务，脚本模式仍可直接运行。设置 BEDBOO_AI_BASE_URL、BEDBOO_AI_MODEL 和 BEDBOO_AI_API_KEY 后重启即可启用模型。\n')
  }

  const mcp = createMcpServer(controller, { token: process.env.BEDBOO_MCP_TOKEN })
  if (mcpStdio) await mcp.startStdio()
  else if (process.env.BEDBOO_MCP_HTTP === '1') {
    if (!process.env.BEDBOO_MCP_TOKEN || process.env.BEDBOO_MCP_TOKEN.length < 16) throw new Error('MCP HTTP 模式需要至少 16 字符的 BEDBOO_MCP_TOKEN')
    await mcp.startHttp({ host: '127.0.0.1', port: Number(process.env.BEDBOO_MCP_PORT || 0) })
    process.stderr.write('MCP HTTP 已启动：' + mcp.url + '\n')
  }

  let closing = false
  const close = async () => {
    if (closing) return
    closing = true
    controller.stop()
    await mcp.stopStdio().catch(() => {})
    await mcp.stopHttp().catch(() => {})
    await panel?.close().catch(() => {})
    await agent.stop('控制脚本退出')
  }
  process.once('SIGINT', () => { close().finally(() => process.exit(0)) })
  process.once('SIGTERM', () => { close().finally(() => process.exit(0)) })
  agent.bot.once('end', () => { close().finally(() => process.exit(0)) })
}

main().catch(error => {
  process.stderr.write('启动失败：' + error.message + '\n')
  process.exitCode = 1
})
