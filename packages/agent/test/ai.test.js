'use strict'

const { describe, it } = require('node:test')
const assert = require('assert')
const http = require('node:http')
const { EventEmitter } = require('events')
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
    assert.match(sent[0], /回复“好”或“可以”/)
    bot.emit('chat', 'Rin', 'yes')
    await new Promise(resolve => setImmediate(resolve))
    await ai.queue
    assert.deepStrictEqual(agent.calls[0], { skill: 'player-combat', args: { player: 'Rin', confirmed: true } })
    ai.stop()
  })

  it('does not accept chat owner confirmation on offline servers', async () => {
    const { agent, bot } = fakeAgent()
    const messages = []
    agent.opts = { botOptions: { auth: 'offline' } }
    bot.chat = message => messages.push(message)
    bot.players.Rin = { entity: { id: 2, position: { distanceTo: () => 2 } } }
    const ai = new AIController(agent, { owner: 'Rin', mode: 'script' }).start()
    await ai.executeDecision({ action: 'skill', skill: 'fight', args: { target: 'Rin' } }, { source: 'mcp' })
    bot.emit('chat', 'Rin', 'yes')
    await ai.queue
    assert.equal(agent.calls.length, 0)
    assert.ok(ai.pending)
    assert.match(messages[0], /无法验证聊天身份/)
    await ai.panelCommand('yes')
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
    assert.match(messages[0], /本机控制面板确认/)
    await assert.rejects(ai.executeDecision(decision, { confirmed: true, source: 'mcp' }), /MCP cannot confirm/)

    bot.emit('chat', 'Rin', 'yes')
    await ai.queue
    assert.equal(agent.calls.length, 0, 'without a configured owner, game chat cannot confirm')
    assert.ok(ai.pending)

    await ai.panelCommand('yes')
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
