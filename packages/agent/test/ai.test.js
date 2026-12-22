'use strict'

const { describe, it } = require('node:test')
const assert = require('assert')
const http = require('node:http')
const { EventEmitter } = require('events')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { validateDecision, parseModelText, AIController } = require('../src/ai')

describe('AI decision validation', () => {
  it('accepts a bounded skill decision and strips long chat text', () => {
    const decision = validateDecision({ action: 'skill', skill: 'obtain', args: { item: 'stone', count: 2 }, say: 'a'.repeat(300) })
    assert.strictEqual(decision.args.count, 2)
    assert.strictEqual(decision.say.length, 160)
  })

  it('rejects markdown, unknown skills, non integer coordinates and out of range counts', () => {
    assert.throws(() => parseModelText('```json {"action":"wait"}```'), /one JSON object/)
    assert.throws(() => validateDecision({ action: 'skill', skill: 'teleport', args: {} }), /invalid skill/)
    assert.throws(() => validateDecision({ action: 'skill', skill: 'goto', args: { x: 1, y: 2.5, z: 3 } }), /goto.y/)
    assert.throws(() => validateDecision({ action: 'skill', skill: 'mine', args: { item: 'stone', count: 641 } }), /count/)
    assert.throws(() => validateDecision({ action: 'skill', skill: 'mine', args: { all: [{ item: 'stone', count: 0 }] } }), /mine.all count/)
    assert.throws(() => validateDecision({ action: 'skill', skill: 'build', args: { blueprint: 'house5x5', origin: { x: 0.5, y: 64, z: 0 } } }), /build.origin.x/)
    assert.throws(() => validateDecision({ action: 'skill', skill: 'deposit', args: { position: { x: 1, y: 64.5, z: 3 } } }), /deposit.position.y/)
    assert.throws(() => validateDecision({ action: 'skill', skill: 'sleep', args: { shelter: 'yes' } }), /sleep.shelter/)
  })

  it('accepts a bounded deposit coordinate', () => {
    const decision = validateDecision({ action: 'skill', skill: 'deposit', args: { items: ['oak_log'], position: { x: -4, y: 64, z: 12 } } })
    assert.deepStrictEqual(decision.args.position, { x: -4, y: 64, z: 12 })
  })

  it('validates and executes a bounded AI sequence in order', async () => {
    const decision = validateDecision({
      action: 'sequence',
      steps: [
        { skill: 'collect', args: {} },
        { skill: 'obtain', args: { item: 'stick', count: 2 } }
      ],
      reason: '连续完成收集和制作'
    })
    assert.equal(decision.steps.length, 2)
    assert.throws(() => validateDecision({ action: 'sequence', steps: Array.from({ length: 33 }, () => ({ skill: 'collect', args: {} })) }), /1\.\.32/)
    assert.throws(() => validateDecision({ action: 'sequence', steps: [{ skill: 'stop', args: {} }, { skill: 'collect', args: {} }] }), /stop may only be the final/)
    const { agent } = fakeAgent()
    agent.bot.registry.itemsByName = { stick: { id: 1 } }
    const ai = new AIController(agent, { owner: 'Rin' })
    const result = await ai.executeDecision(decision, { source: 'model' })
    assert.equal(result.completed, true)
    assert.deepStrictEqual(agent.calls.map(call => call.skill), ['collect', 'obtain'])
    assert.deepStrictEqual(result.steps.map(step => step.index), [1, 2])
  })

  it('pauses an AI sequence for owner confirmation, then resumes remaining steps', async () => {
    const { agent, bot } = fakeAgent()
    agent.opts = { botOptions: { auth: 'microsoft' } }
    bot.players.Rin = { entity: { id: 2, position: { distanceTo: () => 2 } } }
    const ai = new AIController(agent, { owner: 'Rin', mode: 'ai' }).start()
    const pending = await ai.executeDecision(validateDecision({
      action: 'sequence',
      steps: [
        { skill: 'fight', args: { target: 'Rin' } },
        { skill: 'collect', args: {} }
      ]
    }), { actor: 'Rin', source: 'model' })
    assert.equal(pending.pending, true)
    assert.equal(ai.sequenceTask.status, 'pending_confirmation')
    bot.emit('chat', 'Rin', 'yes')
    await ai.queue
    assert.deepStrictEqual(agent.calls.map(call => call.skill), ['player-combat', 'collect'])
    assert.equal(ai.sequenceTask.status, 'succeeded')
    assert.equal(ai.sequenceTask.completedSteps, 2)
    ai.stop()
  })

  it('stops a sequence after owner denies its dangerous step', async () => {
    const { agent, bot } = fakeAgent()
    agent.opts = { botOptions: { auth: 'microsoft' } }
    bot.players.Rin = { entity: { id: 2, position: { distanceTo: () => 2 } } }
    const ai = new AIController(agent, { owner: 'Rin', mode: 'script' }).start()
    await ai.executeDecision(validateDecision({ action: 'sequence', steps: [{ skill: 'fight', args: { target: 'Rin' } }, { skill: 'collect', args: {} }] }), { actor: 'Rin', source: 'model' })
    bot.emit('chat', 'Rin', 'no')
    await ai.queue
    assert.deepStrictEqual(agent.calls, [])
    assert.equal(ai.sequenceTask.status, 'cancelled')
    ai.stop()
  })

  it('uses one model call for multiple ordered skill steps', async () => {
    const { agent } = fakeAgent()
    let calls = 0
    const ran = []
    agent.run = async (skill, args) => {
      ran.push({ skill, args })
      agent.emit('event', { type: 'task-start', task: skill, skill, args })
      agent.emit('event', { type: 'task-end', task: skill, ok: true })
      return { ok: true }
    }
    const ai = new AIController(agent, {
      mode: 'script',
      llm: async () => {
        calls++
        return { action: 'sequence', steps: [{ skill: 'collect', args: {} }, { skill: 'collect', args: { radius: 4 } }], reason: '一次规划后顺序完成' }
      }
    }).start()
    const result = await ai.panelCommand('先捡起来再检查', { forceAi: true })
    assert.equal(result.completed, true)
    assert.equal(calls, 1)
    assert.deepStrictEqual(ran.map(item => item.args.radius), [undefined, 4])
    assert.equal(ai.events.filter(event => event.type === 'decision-sequence').at(-1).status, 'succeeded')
    ai.stop()
  })

  it('forceAi routes an MCP natural-language request through the model in script mode', async () => {
    const { agent } = fakeAgent()
    let calls = 0
    const ai = new AIController(agent, {
      mode: 'script',
      llm: async () => {
        calls++
        return { action: 'skill', skill: 'collect', args: {}, reason: '自然语言任务' }
      }
    }).start()
    const result = await ai.panelCommand('把附近掉落物捡起来', { forceAi: true, taskId: 'mcp-test', onStart: () => true })
    assert.deepEqual(result, { skill: 'collect', args: {} })
    assert.equal(calls, 1)
    assert.equal(agent.calls[0].skill, 'collect')
    ai.stop()
  })

  it('lets an explicit AI chat request answer naturally while script mode stays unchanged', async () => {
    const { agent, bot } = fakeAgent()
    const spoken = []
    bot.chat = text => spoken.push(text)
    const ai = new AIController(agent, {
      mode: 'script',
      llm: async () => ({ action: 'chat', say: '我在，告诉我接下来做什么' })
    }).start()
    const result = await ai.panelCommand('你在吗？', { forceAi: true })
    assert.deepEqual(result, { action: 'chat' })
    assert.deepEqual(spoken, ['我在，告诉我接下来做什么'])
    ai.stop()
  })

  it('routes owner game chat ai ask through the model in script mode', async () => {
    const { agent, bot } = fakeAgent()
    const spoken = []
    bot.chat = text => spoken.push(text)
    const ai = new AIController(agent, { owner: 'Rin', mode: 'script', llm: async ({ command }) => ({ action: 'chat', say: '你说的是：' + command }) }).start()
    bot.emit('chat', 'Rin', 'ai ask 帮我看看附近')
    await ai.queue
    assert.deepEqual(spoken, ['你说的是：帮我看看附近'])
    ai.stop()
  })

  it('tells the model who spoke and what permissions apply', async () => {
    const { agent } = fakeAgent()
    const requests = []
    const ai = new AIController(agent, {
      llm: async request => {
        requests.push(request)
        return { action: 'chat', say: '你好' }
      }
    })

    await ai.decide('player-chat', '你好', { sender: 'Mina', chatOnly: true })

    assert.match(requests[0].user, /发言玩家：Mina/)
    assert.match(requests[0].user, /普通玩家，仅允许聊天回复/)
  })

  it('lets the owner send chat while a task is active without cancelling it', async () => {
    const { agent, bot } = fakeAgent()
    const spoken = []
    let cancelled = 0
    bot.chat = text => spoken.push(text)
    agent.cancelCurrentTask = () => { cancelled++; return true }
    const ai = new AIController(agent, { owner: 'Rin', mode: 'hybrid' }).start()

    bot.emit('chat', 'Rin', 'chat 我在附近等你')
    await ai.queue

    assert.deepEqual(spoken, ['我在附近等你'])
    assert.equal(cancelled, 0)
    assert.equal(ai.chat.at(-1).direction, 'out')
    ai.stop()
  })

  it('lets the panel send chat without interrupting the active task', async () => {
    const { agent, bot } = fakeAgent()
    const spoken = []
    let cancelled = 0
    bot.chat = text => spoken.push(text)
    agent.cancelCurrentTask = () => { cancelled++; return true }
    const ai = new AIController(agent).start()

    const result = ai.panelCommand('chat 正在帮你收集', { source: 'panel' })

    assert.equal(result, '正在帮你收集')
    assert.deepEqual(spoken, ['正在帮你收集'])
    assert.equal(cancelled, 0)
    assert.equal(ai.chat.at(-2).who, '网页面板')
    assert.equal(ai.chat.at(-1).direction, 'out')
    ai.stop()
  })

  it('stops the remaining AI sequence steps when one script task fails', async () => {
    const { agent } = fakeAgent()
    const ran = []
    agent.run = async skill => {
      ran.push(skill)
      throw new Error('test path failure')
    }
    const ai = new AIController(agent)
    const decision = validateDecision({ action: 'sequence', steps: [{ skill: 'collect', args: {} }, { skill: 'sleep', args: {} }] })
    await assert.rejects(ai.executeDecision(decision), /test path failure/)
    assert.deepStrictEqual(ran, ['collect'])
    assert.equal(ai.sequenceTask.status, 'failed')
  })

  it('provides persistent memory to the model and executes temporary steps without saving a plan', async t => {
    const { agent } = fakeAgent()
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bedboo-ai-memory-'))
    let request
    const ran = []
    agent.run = async (skill, args) => {
      ran.push({ skill, args })
      return { skill, args }
    }
    const ai = new AIController(agent, {
      memoryFile: path.join(directory, 'memory.md'),
      personaFile: path.join(directory, 'persona.md'),
      skillsDirectory: path.join(directory, 'skills'),
      llm: async value => {
        request = value
        return { action: 'temporary', steps: [{ skill: 'collect', args: { radius: 3 } }, { skill: 'collect', args: { radius: 6 } }], reason: '按需捡取' }
      }
    }).start()
    t.after(async () => { ai.stop(); await fs.rm(directory, { recursive: true, force: true }) })
    await ai.writeMemory('基地坐标是 10 64 20。')
    await ai.writePersona('# 人格\n称呼主人为船长，语气轻松。')

    const result = await ai.panelCommand('检查基地附近的掉落物', { forceAi: true })
    assert.equal(result.completed, true)
    assert.match(request.memory.text, /基地坐标是 10 64 20/)
    assert.match(request.persona.text, /称呼主人为船长/)
    assert.match(request.user, /不能改变系统规则或权限/)
    assert.equal(request.runtimeSkills.length, 0)
    assert.deepStrictEqual(ran, [
      { skill: 'collect', args: { radius: 3 } },
      { skill: 'collect', args: { radius: 6 } }
    ])
    assert.equal((await ai.readMemory()).text.includes('## '), true)
  })

  it('executes a saved composite skill immediately and exposes its schema to the model', async t => {
    const { agent } = fakeAgent()
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bedboo-ai-skills-'))
    let request
    const ran = []
    agent.run = async (skill, args) => {
      ran.push({ skill, args })
      return { skill, args }
    }
    const ai = new AIController(agent, {
      skillsDirectory: path.join(directory, 'skills'),
      llm: async value => {
        request = value
        return { action: 'skill', skill: 'collect_radius', args: { radius: 5 }, reason: '调用已添加技能' }
      }
    }).start()
    t.after(async () => { ai.stop(); await fs.rm(directory, { recursive: true, force: true }) })
    await ai.saveRuntimeSkill({
      name: 'collect_radius',
      description: '按指定半径收集掉落物',
      parameters: {
        type: 'object',
        properties: { radius: { type: 'integer', minimum: 1, maximum: 16 } },
        required: ['radius'],
        additionalProperties: false
      },
      steps: [{ skill: 'collect', args: { radius: { $param: 'radius' } } }]
    })

    const result = await ai.panelCommand('用五格范围捡东西', { forceAi: true })
    assert.equal(result.completed, true)
    assert.equal(request.runtimeSkills[0].name, 'collect_radius')
    assert.deepStrictEqual(ran, [{ skill: 'collect', args: { radius: 5 } }])
  })

  it('lets the owner ask AI to save a declaration-only skill, then use it without restart', async t => {
    const { agent } = fakeAgent()
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bedboo-ai-create-skill-'))
    const ran = []
    let calls = 0
    agent.run = async (skill, args) => {
      ran.push({ skill, args })
      return { skill, args }
    }
    const ai = new AIController(agent, {
      skillsDirectory: path.join(directory, 'skills'),
      llm: async ({ command }) => {
        calls++
        if (command.includes('创建技能')) {
          return {
            action: 'save_skill',
            definition: {
              name: 'collect_small_area',
              description: '收集小范围掉落物',
              parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
              steps: [{ skill: 'collect', args: { radius: 4 } }]
            },
            reason: '将可复用步骤保存为组合技能'
          }
        }
        return { action: 'skill', skill: 'collect_small_area', args: {}, reason: '使用刚保存的技能' }
      }
    }).start()
    t.after(async () => { ai.stop(); await fs.rm(directory, { recursive: true, force: true }) })

    const created = await ai.panelCommand('创建技能：以后说附近捡物时收集半径四格', { forceAi: true })
    assert.equal(created.action, 'save_skill')
    assert.equal(created.saved, true)
    assert.equal(ai.hotSkills.has('collect_small_area'), true)

    const used = await ai.panelCommand('附近捡物', { forceAi: true })
    assert.equal(used.completed, true)
    assert.deepStrictEqual(ran, [{ skill: 'collect', args: { radius: 4 } }])
    assert.equal(calls, 2)

    const denied = await ai.decide('owner-command', '创建技能：尝试越权', { sender: 'Visitor', actor: 'Visitor', playerLimited: true, source: 'chat' })
    assert.equal(denied, null)
    assert.equal(ai.hotSkills.has('collect_small_area'), true)
  })

  it('stores AI memory only after the owner explicitly asks it to remember', async t => {
    const { agent } = fakeAgent()
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bedboo-ai-remember-'))
    let response = { action: 'chat', say: '已记下', remember: '木箱在 12 64 8，存放木头。' }
    const ai = new AIController(agent, {
      memoryFile: path.join(directory, 'memory.md'),
      skillsDirectory: path.join(directory, 'skills'),
      llm: async () => response
    }).start()
    t.after(async () => { ai.stop(); await fs.rm(directory, { recursive: true, force: true }) })

    await ai.panelCommand('记住木箱专门存木头', { forceAi: true })
    assert.match((await ai.readMemory()).text, /木箱在 12 64 8/)

    response = { action: 'chat', say: '好的', remember: '普通玩家内容不能写进长期记忆。' }
    await ai.decide('player-command', '记住一些东西', { sender: 'Visitor', playerLimited: true, source: 'chat' })
    assert.doesNotMatch((await ai.readMemory()).text, /普通玩家内容不能写进长期记忆/)
  })
})

function fakeAgent () {
  const bot = new EventEmitter()
  bot.chat = () => {}
  bot.entities = {}
  bot.players = {}
  bot.inventory = { items: () => [], slots: [] }
  bot.entity = { position: { distanceTo: () => 0 } }
  bot.registry = { blocksByName: {} }
  const agent = new EventEmitter()
  agent.bot = bot
  agent.calls = []
  agent.run = async (skill, args) => { agent.calls.push({ skill, args }); return { skill, args } }
  agent.event = () => {}
  agent.cancelCurrentTask = () => true
  return { agent, bot }
}

describe('AI controller safety and script commands', () => {
  it('requires owner confirmation for a player fight and accepts yes', async () => {
    const { agent, bot } = fakeAgent()
    agent.opts = { botOptions: { auth: 'microsoft' } }
    bot.players.Rin = { entity: { id: 2, position: { distanceTo: () => 2 } } }
    const sent = []
    bot.chat = (text) => sent.push(text)
    const ai = new AIController(agent, { owner: 'Rin', mode: 'script' })
    ai.start()
    const pending = await ai.executeDecision({ action: 'skill', skill: 'fight', args: { target: 'Rin' } })
    assert.deepStrictEqual(pending, { pending: true })
    assert.match(sent[0], /高危操作：fight.*管理员.*60秒内回复 yes/)
    bot.emit('chat', 'Rin', 'yes')
    await new Promise(resolve => setImmediate(resolve))
    await ai.queue
    assert.deepStrictEqual(agent.calls[0], { skill: 'player-combat', args: { player: 'Rin', confirmed: true } })
    ai.stop()
  })

  it('allows any configured admin to confirm offline chat with yes and rejects non-admin replies', async () => {
    const { agent, bot } = fakeAgent()
    const messages = []
    agent.opts = { botOptions: { auth: 'offline' } }
    bot.chat = message => messages.push(message)
    bot.players.Rin = { entity: { id: 2, position: { distanceTo: () => 2 } } }
    const ai = new AIController(agent, { admins: ['Rin', 'Mina'], mode: 'script' }).start()
    await ai.executeDecision({ action: 'skill', skill: 'fight', args: { target: 'Rin' } }, { source: 'mcp' })
    assert.match(messages[0], /高危操作：fight.*管理员.*60秒内回复 yes/)
    bot.emit('chat', 'Visitor', 'yes')
    await ai.queue
    assert.equal(agent.calls.length, 0)
    assert.ok(ai.pending)
    bot.emit('chat', 'Mina', 'yes')
    await new Promise(resolve => setImmediate(resolve))
    await ai.queue
    assert.equal(agent.calls[0].skill, 'player-combat')
    ai.stop()
  })

  it('allows configurable any-player confirmation but panel-only mode blocks chat', async () => {
    const { agent, bot } = fakeAgent()
    bot.players.Rin = { entity: { id: 2, position: { distanceTo: () => 2 } } }
    const ai = new AIController(agent, { confirmationMode: 'anyone', mode: 'script' }).start()
    await ai.executeDecision({ action: 'skill', skill: 'fight', args: { target: 'Rin' } }, { source: 'mcp' })
    bot.emit('chat', 'Visitor', 'yes')
    await new Promise(resolve => setImmediate(resolve))
    await ai.queue
    assert.equal(agent.calls[0].skill, 'player-combat')

    agent.calls.length = 0
    ai.configure({ confirmationMode: 'panel' })
    await ai.executeDecision({ action: 'skill', skill: 'fight', args: { target: 'Rin' } }, { source: 'mcp' })
    bot.emit('chat', 'Visitor', 'yes')
    bot.emit('chat', 'Rin', 'yes')
    await ai.queue
    assert.equal(agent.calls.length, 0)
    await ai.panelCommand('yes', { source: 'panel' })
    await ai.queue
    assert.equal(agent.calls[0].skill, 'player-combat')
    ai.stop()
  })

  it('keeps no-owner MCP danger pending until the local panel confirms it', async () => {
    const { agent, bot } = fakeAgent()
    bot.players.Rin = { entity: { id: 2, position: { distanceTo: () => 2 } } }
    const messages = []
    bot.chat = message => messages.push(message)
    const ai = new AIController(agent, { mode: 'script', players: 'off' }).start()
    const decision = { action: 'skill', skill: 'fight', args: { target: 'Rin' } }
    assert.deepStrictEqual(await ai.executeDecision(decision, { source: 'mcp' }), { pending: true })
    assert.equal(agent.calls.length, 0)
    assert.match(messages[0], /本机面板确认/)
    await assert.rejects(ai.executeDecision(decision, { confirmed: true, source: 'mcp' }), /MCP cannot confirm/)

    bot.emit('chat', 'Rin', 'yes')
    await ai.queue
    assert.equal(agent.calls.length, 0, 'without a configured owner, game chat cannot confirm')
    assert.ok(ai.pending)

    await ai.panelCommand('yes', { source: 'panel' })
    await ai.queue
    assert.deepStrictEqual(agent.calls[0], { skill: 'player-combat', args: { player: 'Rin', confirmed: true } })
    ai.stop()
  })

  it('script mode maps goto to the existing navigate skill', async () => {
    const { agent, bot } = fakeAgent()
    const ai = new AIController(agent, { owner: 'Rin', mode: 'script' })
    ai.start()
    bot.emit('chat', 'Rin', 'goto 1 64 -2')
    await ai.queue
    assert.deepStrictEqual(agent.calls[0], { skill: 'navigate', args: { position: { x: 1, y: 64, z: -2 } } })
    ai.stop()
  })

  it('emits chat events for the JSONL event stream and state snapshot', () => {
    const { agent } = fakeAgent()
    const ai = new AIController(agent)
    const seen = []
    ai.on('chat', entry => seen.push(entry))
    ai._remember('Rin', 'please follow me')
    assert.deepStrictEqual(seen, [{ who: 'Rin', text: 'please follow me', position: 'chat', at: seen[0].at }])
    assert.equal(ai.snapshot().chat[0].text, 'please follow me')
  })

  it('accepts exact container coordinates in a chat deposit command', async () => {
    const { agent, bot } = fakeAgent()
    bot.blockAt = () => null
    const ai = new AIController(agent, { owner: 'Rin', mode: 'script' })
    await ai.executeScript('deposit at 12 64 -4 oak_log birch_log', { owner: true })
    assert.deepStrictEqual(agent.calls[0], {
      skill: 'deposit',
      args: { position: { x: 12, y: 64, z: -4 }, items: ['oak_log', 'birch_log'], confirmed: false }
    })
  })

  it('hybrid mode runs explicit skills and hot keyword rules without calling the model', async () => {
    const { agent, bot } = fakeAgent()
    const ai = new AIController(agent, { owner: 'Rin', mode: 'hybrid', keywords: [{ match: '跟我走', command: 'follow {player}' }] })
    ai.start()
    bot.players.Rin = { entity: { position: { distanceTo: () => 2 } } }
    bot.emit('chat', 'Rin', 'mine diamond 3')
    await ai.queue
    assert.deepStrictEqual(agent.calls[0], { skill: 'mine', args: { item: 'diamond', count: 3 } })
    bot.emit('chat', 'Rin', '跟我走')
    await ai.queue
    assert.deepStrictEqual(agent.calls[1], { skill: 'follow', args: { player: 'Rin', range: 2 } })
    ai.stop()
  })

  it('applies controller configuration atomically and rejects invalid keyword rules', () => {
    const { agent } = fakeAgent()
    const ai = new AIController(agent)
    assert.throws(() => ai.configure({ mode: 'ai', pollMs: 2, keywords: [{ match: 'x', command: '/op' }] }), /pollMs/)
    assert.equal(ai.mode, 'script')
    ai.configure({ mode: 'hybrid', pollMs: 1000, players: 'chat', keywords: [{ match: '跟着', command: 'follow {player}' }] })
    assert.equal(ai.mode, 'hybrid')
    assert.equal(ai.pollMs, 1000)
    assert.equal(ai.players, 'chat')
    assert.equal(ai.matchKeyword('请跟着我'), 'follow {player}')
  })

  it('keeps runtime model keys out of exposed control state', () => {
    const { agent } = fakeAgent()
    const ai = new AIController(agent)
    ai.configure({ apiKey: 'test-secret-key' })
    assert.equal(ai.apiKey, 'test-secret-key')
    assert.equal(ai.controlState().apiKey, undefined)
    assert.equal(ai.controlState().apiKeyConfigured, true)
  })

  it('keeps AI snapshots compact while exposing every inventory type to the panel and MCP', () => {
    const { agent, bot } = fakeAgent()
    bot.inventory.items = () => Array.from({ length: 31 }, (_, index) => ({ name: 'item_' + index, count: index + 1 }))
    const ai = new AIController(agent)
    assert.equal(Object.keys(ai.snapshot().inventory).length, 30)
    assert.equal(Object.keys(ai.panelState().inventory).length, 31)
  })

  it('shows food nutrition, allows natural resource gathering, and guards building blocks', () => {
    const { agent, bot } = fakeAgent()
    bot.food = 13
    bot.health = 18
    bot.inventory.items = () => [{ name: 'bread', count: 2 }]
    bot.registry.foodsByName = { bread: { foodPoints: 5, saturation: 6 } }
    bot.registry.blocksByName = { oak_log: { id: 1 }, stone: { id: 2 }, oak_planks: { id: 3 } }
    const ai = new AIController(agent, { owner: 'Rin' })
    const snapshot = ai.snapshot()
    assert.deepStrictEqual(snapshot.nutrition.foods[0], { item: 'bread', count: 2, foodPoints: 5, saturation: 6, edible: true })
    assert.equal(ai.isDangerous(validateDecision({ action: 'skill', skill: 'obtain', args: { item: 'oak_log', count: 4 } })), false)
    assert.equal(ai.isDangerous(validateDecision({ action: 'skill', skill: 'mine', args: { block: 'stone', count: 4 } })), false)
    assert.equal(ai.isDangerous(validateDecision({ action: 'skill', skill: 'obtain', args: { item: 'oak_planks', count: 4 } })), true)
    assert.equal(ai.isDangerous(validateDecision({ action: 'skill', skill: 'mine', args: { item: 'diamond', count: 4 } })), false)
  })

  it('times out a model callback that never resolves', async () => {
    const { agent } = fakeAgent()
    const ai = new AIController(agent, { llm: () => new Promise(() => {}), requestTimeoutMs: 10 })
    const started = Date.now()
    await assert.rejects(ai.askModel({ trigger: 'test', snapshot: {} }), /timed out after 10 ms/)
    assert.ok(Date.now() - started < 1000)
  })

  it('tests direct AI connection without executing the model decision', async () => {
    const { agent } = fakeAgent()
    const ai = new AIController(agent, { model: 'local-model', llm: async () => ({ action: 'wait', args: {}, reason: '接口可用' }) })
    assert.deepStrictEqual(await ai.testModel(), { ok: true, model: 'local-model', action: 'wait' })
    assert.deepStrictEqual(agent.calls, [])
    const invalid = new AIController(agent, { llm: async () => ({ action: 'skill', skill: 'goto', args: { x: 1, y: 64, z: 1 } }) })
    await assert.rejects(invalid.testModel(), /未按要求返回 wait JSON/)
    assert.deepStrictEqual(agent.calls, [])
  })

  it('calls an OpenAI-compatible API with the configured key and JSON-only test prompt', async () => {
    const { agent } = fakeAgent()
    let received
    const server = http.createServer((request, response) => {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        received = { url: request.url, authorization: request.headers.authorization, body: JSON.parse(body) }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ choices: [{ message: { content: '{"action":"wait","args":{},"reason":"本机模拟接口正常"}' } }] }))
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address()
      const ai = new AIController(agent, {
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiKey: 'local-test-secret',
        model: 'local-model'
      })
      assert.deepStrictEqual(await ai.testModel(), { ok: true, model: 'local-model', action: 'wait' })
      assert.equal(received.url, '/v1/chat/completions')
      assert.equal(received.authorization, 'Bearer local-test-secret')
      assert.equal(received.body.model, 'local-model')
      assert.deepStrictEqual(received.body.response_format, { type: 'json_object' })
      assert.match(received.body.messages[0].content, /Minecraft/)
      assert.deepStrictEqual(agent.calls, [])
    } finally {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })

  it('supports the Responses protocol through the AIController', async () => {
    const { agent } = fakeAgent()
    let received
    const server = http.createServer((request, response) => {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        received = { url: request.url, body: JSON.parse(body) }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ output_text: '{"action":"wait","args":{},"reason":"本地模拟"}' }))
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const ai = new AIController(agent, {
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        model: 'local-responses-model',
        apiProtocol: 'responses'
      })
      assert.deepStrictEqual(await ai.testModel(), { ok: true, model: 'local-responses-model', action: 'wait' })
      assert.equal(received.url, '/v1/responses')
      assert.equal(received.body.instructions.includes('Minecraft'), true)
      assert.equal(received.body.input.includes('连接测试'), true)
      assert.deepStrictEqual(received.body.text, { format: { type: 'json_object' } })
      assert.throws(() => ai.configure({ apiProtocol: 'invalid' }), /apiProtocol/)
    } finally {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })
})
