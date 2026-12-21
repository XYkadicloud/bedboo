'use strict'

const { EventEmitter } = require('events')
const inventory = require('./inventory')
const { sleep } = require('./skill')
const NATURAL_BLOCKS = require('./data').NATURAL

let worldModule
function world () {
  if (!worldModule) worldModule = require('./world')
  return worldModule
}

const SKILLS = Object.freeze(['obtain', 'mine', 'build', 'follow', 'goto', 'fight', 'collect', 'deposit', 'sleep', 'stop'])
const ACTIONS = Object.freeze(['skill', 'chat', 'wait', 'confirm'])
const MODES = Object.freeze(['script', 'hybrid', 'ai'])
const PLAYER_MODES = Object.freeze(['off', 'chat', 'play'])
const INTERESTING = /ore$|chest|barrel|bed$|crafting_table|furnace|water|lava|ancient_debris|portal|spawner/
const ORES = new Set(['coal', 'raw_iron', 'raw_gold', 'raw_copper', 'diamond', 'emerald', 'lapis_lazuli', 'redstone', 'quartz', 'nether_gold', 'ancient_debris'])
const SYSTEM_PROMPT = [
  '你是岁夏，Minecraft 基岩版生存服务器里的机器人玩家。脚本层负责动作执行。每轮只输出一个 JSON 对象，不要 markdown。',
  '格式为 {"say":"可选短句","action":"skill|chat|wait|confirm","skill":"obtain|mine|build|follow|goto|fight|collect|deposit|sleep|stop","args":{},"reason":"一句话理由","danger":false}。',
  '参数表：obtain {item:string,count?:1..640}；mine {item?:string,block?:string,blocks?:string[],all?:[{item:string,count?:1..640}],count?:1..640,maxDistance?:1..256}；build {blueprint:"house5x5",origin?:{x:int,y:int,z:int},radius?:1..128,repairMs?:1000..600000}；follow {player:string,range?:1..8}；goto {x:int,y:-64..320,z:int,range?:0..16}；fight {target:string,count?:1..8,radius?:1..48}；collect {items?:string[],radius?:1..16}；deposit {items?:string[],position?:{x:int,y:-64..320,z:int}}，可用聊天命令 deposit at x y z [item...] 指定箱子；sleep {shelter?:boolean,timeout?:30000..900000}；stop {}。',
  '主人的新指令优先。血量低于 8 或饥饿低于 6 时优先求生。夜晚没有可用床时选择 sleep，脚本会返回基地或挖三格封顶避夜。食物按快照 nutrition 的饱食回复量选择足够填补当前缺口的最小食物；血量很低时优先高饱和度的安全食物。',
  '开别人箱子、存入贵重物品、采集非自然建筑方块、拆建筑、攻击玩家、去下界或末地、斜杠命令、建造超过64个方块都要 action=confirm 且 danger=true。原木、泥土、石头、矿石等自然资源可正常采集。攻击玩家当前不支持，应该用 action=chat 说明。',
  '不要猜测快照中没有的玩家、物品和坐标。玩家闲聊时使用 action=chat。say 用自然中文短句。失败后阅读 lastFailure 和最近事件，不要原样重试。'
].join('\n')

const PARAM_KEYS = Object.freeze({
  obtain: ['item', 'count'],
  mine: ['item', 'block', 'blocks', 'all', 'count', 'maxDistance'],
  build: ['blueprint', 'origin', 'radius', 'repairMs'],
  follow: ['player', 'range'],
  goto: ['x', 'y', 'z', 'range'],
  fight: ['target', 'count', 'radius'],
  collect: ['items', 'radius'],
  deposit: ['items', 'position'],
  sleep: ['shelter', 'timeout'],
  stop: []
})

function object (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function integer (value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max
}

function name (value, label, max = 80) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\r\n\0]/.test(value)) throw new Error(label + ' must be a non-empty string')
  return value.trim()
}

function validateNames (value, label, max = 20) {
  if (!Array.isArray(value) || value.length < 1 || value.length > max) throw new Error(label + ' must contain 1..' + max + ' names')
  return value.map((v, i) => name(v, label + '[' + i + ']', 80))
}

function validateSkillArgs (skill, value) {
  if (!Object.hasOwn(PARAM_KEYS, skill)) throw new Error('unknown skill ' + skill)
  if (!object(value)) throw new Error(skill + '.args must be an object')
  const args = { ...value }
  for (const key of Object.keys(args)) if (!PARAM_KEYS[skill].includes(key)) throw new Error(skill + '.args.' + key + ' is not allowed')
  if (args.count !== undefined && !integer(args.count, 1, skill === 'fight' ? 8 : 640)) throw new Error('count is outside its allowed range')
  if (skill === 'obtain') {
    args.item = name(args.item, 'obtain.item')
  } else if (skill === 'mine') {
    const forms = ['item', 'block', 'blocks', 'all'].filter(key => args[key] !== undefined)
    if (forms.length !== 1) throw new Error('mine needs exactly one of item, block, blocks or all')
    if (args.item !== undefined) args.item = name(args.item, 'mine.item')
    if (args.block !== undefined) args.block = name(args.block, 'mine.block')
    if (args.blocks !== undefined) args.blocks = validateNames(args.blocks, 'mine.blocks')
    if (args.all !== undefined) {
      if (!Array.isArray(args.all) || args.all.length < 1 || args.all.length > 20) throw new Error('mine.all must contain 1..20 targets')
      args.all = args.all.map((target, i) => {
        if (!object(target) || Object.keys(target).some(k => !['item', 'count'].includes(k))) throw new Error('mine.all[' + i + '] is invalid')
        const out = { item: name(target.item, 'mine.all[' + i + '].item') }
        if (target.count !== undefined) {
          if (!integer(target.count, 1, 640)) throw new Error('mine.all count must be 1..640')
          out.count = target.count
        }
        return out
      })
    }
    if (args.maxDistance !== undefined && !integer(args.maxDistance, 1, 256)) throw new Error('mine.maxDistance must be 1..256')
  } else if (skill === 'build') {
    if (name(args.blueprint, 'build.blueprint', 80) !== 'house5x5') throw new Error('build.blueprint must be house5x5')
    if (args.origin !== undefined) {
      if (!object(args.origin) || Object.keys(args.origin).some(k => !['x', 'y', 'z'].includes(k))) throw new Error('build.origin must contain integer x, y and z')
      for (const key of ['x', 'y', 'z']) if (!integer(args.origin[key], key === 'y' ? -64 : -30000000, key === 'y' ? 320 : 30000000)) throw new Error('build.origin.' + key + ' is invalid')
    }
    if (args.radius !== undefined && !integer(args.radius, 1, 128)) throw new Error('build.radius must be 1..128')
    if (args.repairMs !== undefined && !integer(args.repairMs, 1000, 600000)) throw new Error('build.repairMs must be 1000..600000')
  } else if (skill === 'follow') {
    args.player = name(args.player, 'follow.player', 32)
    if (args.range !== undefined && !integer(args.range, 1, 8)) throw new Error('follow.range must be 1..8')
  } else if (skill === 'goto') {
    for (const key of ['x', 'y', 'z']) if (!integer(args[key], key === 'y' ? -64 : -30000000, key === 'y' ? 320 : 30000000)) throw new Error('goto.' + key + ' must be an integer in range')
    if (args.range !== undefined && !integer(args.range, 0, 16)) throw new Error('goto.range must be 0..16')
  } else if (skill === 'fight') {
    args.target = name(args.target, 'fight.target', 64)
    if (args.radius !== undefined && !integer(args.radius, 1, 48)) throw new Error('fight.radius must be 1..48')
  } else if (skill === 'collect' || skill === 'deposit') {
    if (args.items !== undefined) args.items = validateNames(args.items, skill + '.items')
    if (skill === 'collect' && args.radius !== undefined && !integer(args.radius, 1, 16)) throw new Error('collect.radius must be 1..16')
    if (skill === 'deposit' && args.position !== undefined) {
      if (!object(args.position) || Object.keys(args.position).some(key => !['x', 'y', 'z'].includes(key))) throw new Error('deposit.position must contain integer x, y and z')
      for (const key of ['x', 'y', 'z']) if (!integer(args.position[key], key === 'y' ? -64 : -30000000, key === 'y' ? 320 : 30000000)) throw new Error('deposit.position.' + key + ' is invalid')
    }
  } else if (skill === 'sleep') {
    if (args.shelter !== undefined && typeof args.shelter !== 'boolean') throw new Error('sleep.shelter must be boolean')
    if (args.timeout !== undefined && !integer(args.timeout, 30000, 900000)) throw new Error('sleep.timeout must be 30000..900000')
  } else if (skill === 'stop') {
    if (Object.keys(args).length) throw new Error(skill + '.args must be empty')
  }
  return args
}

function validateDecision (value) {
  if (!object(value)) throw new Error('decision must be an object')
  if (Object.keys(value).some(k => !['say', 'action', 'skill', 'args', 'reason', 'danger'].includes(k))) throw new Error('decision has an unknown field')
  if (!ACTIONS.includes(value.action)) throw new Error('invalid action ' + value.action)
  if (value.danger !== undefined && typeof value.danger !== 'boolean') throw new Error('danger must be boolean')
  const out = {
    ...(value.say === undefined ? {} : { say: name(value.say, 'say', 1000).replace(/\s+/g, ' ').slice(0, 160) }),
    action: value.action,
    ...(value.skill === undefined ? {} : { skill: value.skill }),
    args: value.args === undefined ? {} : value.args,
    reason: value.reason === undefined ? '' : String(value.reason).replace(/[\r\n]+/g, ' ').trim().slice(0, 240),
    danger: value.danger === true
  }
  if (['skill', 'confirm'].includes(out.action)) {
    if (!SKILLS.includes(out.skill)) throw new Error('invalid skill ' + out.skill)
    out.args = validateSkillArgs(out.skill, out.args)
  } else if (out.skill !== undefined || (object(out.args) && Object.keys(out.args).length)) throw new Error(out.action + ' cannot include skill arguments')
  if (out.action === 'confirm' && !out.danger) throw new Error('confirm requires danger=true')
  return out
}

function parseModelText (text) {
  if (typeof text !== 'string') throw new Error('model response is not text')
  const body = text.trim()
  if (!body.startsWith('{') || !body.endsWith('}')) throw new Error('model response must be one JSON object')
  return validateDecision(JSON.parse(body))
}

function positionOf (entity) {
  const p = entity?.position
  return p ? { x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10, z: Math.round(p.z * 10) / 10 } : null
}

function distance (a, b) {
  return a?.distanceTo ? Math.round(a.distanceTo(b) * 10) / 10 : null
}

function normalizeKeywordRules (rules) {
  if (!Array.isArray(rules) || rules.length > 32) throw new Error('keywords must contain at most 32 rules')
  return rules.map((rule, i) => {
    if (!object(rule) || Object.keys(rule).some(k => !['match', 'command'].includes(k))) throw new Error('keywords[' + i + '] is invalid')
    const match = name(rule.match, 'keywords[' + i + '].match', 100).toLocaleLowerCase()
    const command = name(rule.command, 'keywords[' + i + '].command', 160)
    if (command.startsWith('/') || /[\r\n]/.test(command)) throw new Error('keyword commands cannot be slash commands or multiline')
    return { match, command }
  })
}

class AIController extends EventEmitter {
  constructor (agent, options = {}) {
    super()
    if (!agent?.bot) throw new Error('AIController needs a started Agent')
    this.agent = agent
    this.bot = agent.bot
    this.owner = options.owner ?? options.username ?? null
    this.mode = options.mode ?? 'script'
    this.mcpEnabled = options.mcpEnabled !== false
    this.players = options.players ?? 'off'
    this.pollMs = options.pollMs == null ? 0 : Number(options.pollMs)
    this.paused = false
    this.prefix = options.prefix ?? ''
    this.keywords = normalizeKeywordRules(options.keywords ?? [])
    this.maxChat = options.maxChat ?? 10
    this.chat = []
    this.queue = Promise.resolve()
    this.started = false
    this.pending = null
    this.lastCommand = ''
    this.lastFailure = null
    this.currentTask = null
    this.llm = options.llm ?? null
    this.baseUrl = options.baseUrl ?? process.env.BEDBOO_AI_BASE_URL ?? ''
    this.apiKey = options.apiKey ?? process.env.BEDBOO_AI_API_KEY ?? ''
    this.model = options.model ?? process.env.BEDBOO_AI_MODEL ?? ''
    this.requestTimeoutMs = options.requestTimeoutMs ?? 20000
    this.systemPrompt = options.systemPrompt ?? SYSTEM_PROMPT
    this.skillPolicy = new Set(options.skills ?? SKILLS)
    this.events = []
    this.maxEvents = options.maxEvents ?? 100
    this.consecutiveFailures = 0
    this.playerLastCall = new Map()
    this.maxConsecutiveFailures = options.maxConsecutiveFailures ?? 3
    this.decisionSequence = 0
    this._pollTimer = null
    this._listeners = []
    this._onEvent = (event) => {
      this.events.push(event)
      if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents)
      this.emit('event', event)
      if (event.type === 'task-start') this.currentTask = { skill: event.skill, args: event.args, name: event.task, startedAt: Date.now(), progress: null }
      else if (this.currentTask) this.currentTask.progress = { type: event.type, at: Date.now(), ...event }
      if (event.type === 'task-error') this.lastFailure = { skill: this.currentTask?.skill, error: event.error, code: event.code }
      if (event.type === 'task-end') {
        const start = this.events.findLast(e => e.type === 'task-start')
        this.currentTask = null
        const wasAttacked = this.attackedPending
        this.attackedPending = false
        if (event.ok) {
          this.consecutiveFailures = 0
          this.emit('task-report', { ok: true, task: event.task, skill: start?.skill, ms: event.ms })
          if (this.mode === 'ai' && !this.nightShelterPending) this.enqueueTrigger(wasAttacked ? 'attacked' : 'task-end', '')
        } else {
          this.lastFailure = { skill: start?.skill, error: event.error ?? '任务失败' }
          this.consecutiveFailures++
          this.emit('task-report', { ok: false, task: event.task, skill: start?.skill, error: this.lastFailure.error })
          if (this.mode === 'ai' && !this.nightShelterPending && this.consecutiveFailures < this.maxConsecutiveFailures) this.enqueueTrigger(wasAttacked ? 'attacked' : 'task-failure', '')
          else if (this.consecutiveFailures >= this.maxConsecutiveFailures) this.say('连续失败几次了，我先暂停，等你给新指令')
        }
        if (this.nightShelterPending) this._maybeNightShelter()
      }
      if (event.type === 'hurt' && this.mode === 'ai') {
        this.attackedPending = true
        if (!this.currentTask && Date.now() - (this.lastAttackedTriggerAt ?? 0) > 15000) {
          this.lastAttackedTriggerAt = Date.now()
          this.attackedPending = false
          this.enqueueTrigger('attacked', '')
        }
      }
      if (event.type === 'death') {
        setTimeout(() => {
          if (this.mode === 'ai' && !this.paused) this.enqueueTrigger('death', '')
        }, 300)
      }
    }
    this._attachAgentEvents()
  }

  _attachAgentEvents () {
    this.agent.off('event', this._onEvent)
    this.agent.on('event', this._onEvent)
  }

  start () {
    if (this.started) return this
    this.started = true
    this.paused = false
    this._attachAgentEvents()
    const onChat = (username, message) => this._chat(username, message)
    const onMessagestr = (message, position, json, sender) => {
      if (sender && typeof sender === 'string') this._remember(sender, message, position)
    }
    this.bot.on?.('chat', onChat)
    this.bot.on?.('messagestr', onMessagestr)
    this._listeners.push(['chat', onChat], ['messagestr', onMessagestr])
    this._nightTimer = setInterval(() => this._maybeNightShelter(), 5000)
    this._nightTimer.unref?.()
    this._restartPolling()
    return this
  }

  stop () {
    for (const [event, fn] of this._listeners) this.bot.off?.(event, fn)
    this._listeners = []
    this.started = false
    this._stopPolling()
    if (this._nightTimer) clearInterval(this._nightTimer)
    this._nightTimer = null
    this.paused = true
    this._clearPending('stopped')
    this.agent.off('event', this._onEvent)
  }

  setMode (mode) {
    if (!MODES.includes(mode)) throw new Error('mode must be one of ' + MODES.join(', '))
    this.decisionSequence++
    this.mode = mode
    this.paused = false
    this._restartPolling()
    this.emit('mode', { mode })
    return this
  }

  configure (updates = {}) {
    if (!object(updates)) throw new Error('AI controller updates must be an object')
    const allowed = ['mode', 'owner', 'players', 'prefix', 'keywords', 'pollMs', 'systemPrompt', 'baseUrl', 'apiKey', 'model', 'skills', 'mcpEnabled']
    for (const key of Object.keys(updates)) if (!allowed.includes(key)) throw new Error('configuration field ' + key + ' is not allowed')
    if (updates.mode !== undefined && !MODES.includes(updates.mode)) throw new Error('mode must be one of ' + MODES.join(', '))
    if (updates.players !== undefined && !PLAYER_MODES.includes(updates.players)) throw new Error('players must be one of ' + PLAYER_MODES.join(', '))
    if (updates.pollMs !== undefined && (!Number.isInteger(Number(updates.pollMs)) || Number(updates.pollMs) < 0 || Number(updates.pollMs) > 3600000 || (Number(updates.pollMs) > 0 && Number(updates.pollMs) < 1000))) throw new Error('pollMs must be 0 or 1000..3600000')
    if (updates.skills !== undefined && (!Array.isArray(updates.skills) || updates.skills.some(s => !SKILLS.includes(s)))) throw new Error('skills must be a list from the AI whitelist')
    if (updates.mcpEnabled !== undefined && typeof updates.mcpEnabled !== 'boolean') throw new Error('mcpEnabled must be boolean')
    if (updates.systemPrompt !== undefined && (typeof updates.systemPrompt !== 'string' || updates.systemPrompt.length > 12000)) throw new Error('systemPrompt must be text up to 12000 characters')
    if (updates.prefix !== undefined && (typeof updates.prefix !== 'string' || updates.prefix.length > 32 || /[\r\n]/.test(updates.prefix))) throw new Error('prefix must be a short single-line string')
    const nextKeywords = updates.keywords === undefined ? this.keywords : normalizeKeywordRules(updates.keywords)
    if (updates.owner !== undefined && updates.owner !== null && (typeof updates.owner !== 'string' || updates.owner.length > 32)) throw new Error('owner must be a player name or null')
    if (updates.baseUrl !== undefined && typeof updates.baseUrl !== 'string') throw new Error('baseUrl must be text')
    if (updates.apiKey !== undefined && typeof updates.apiKey !== 'string') throw new Error('apiKey must be text')
    if (updates.model !== undefined && typeof updates.model !== 'string') throw new Error('model must be text')
    if (updates.mode !== undefined) this.mode = updates.mode
    if (updates.owner !== undefined) this.owner = updates.owner || null
    if (updates.players !== undefined) this.players = updates.players
    if (updates.prefix !== undefined) this.prefix = updates.prefix
    if (updates.keywords !== undefined) this.keywords = nextKeywords
    if (updates.pollMs !== undefined) this.pollMs = Math.floor(Number(updates.pollMs))
    if (updates.systemPrompt !== undefined) this.systemPrompt = updates.systemPrompt
    if (updates.baseUrl !== undefined) this.baseUrl = updates.baseUrl
    if (updates.apiKey !== undefined) this.apiKey = updates.apiKey
    if (updates.model !== undefined) this.model = updates.model
    if (updates.skills !== undefined) this.skillPolicy = new Set(updates.skills)
    if (updates.mcpEnabled !== undefined) {
      this.mcpEnabled = updates.mcpEnabled
      this.mcpServer?.setEnabled?.(updates.mcpEnabled)
    }
    if (updates.mode !== undefined) this.paused = false
    this.decisionSequence++
    this._restartPolling()
    this.emit('configured', this.controlState())
    return this
  }

  pause () {
    this.decisionSequence++
    this.paused = true
    this._stopPolling()
    this.emit('paused')
    return this
  }

  resume () {
    this.paused = false
    this.consecutiveFailures = 0
    this._restartPolling()
    this.emit('resumed')
    return this
  }

  _stopPolling () {
    if (this._pollTimer) clearInterval(this._pollTimer)
    this._pollTimer = null
  }

  _restartPolling () {
    this._stopPolling()
    if (!this.started || this.paused || this.mode !== 'ai' || this.pollMs <= 0) return
    this._pollTimer = setInterval(() => {
      if (this.currentTask || this.pending || this.paused || this.pollBusy) return
      this.pollBusy = true
      this.enqueueTrigger('poll', '').finally(() => { this.pollBusy = false })
    }, this.pollMs)
    this._pollTimer.unref?.()
  }

  _maybeNightShelter () {
    const rest = require('./skills/rest')
    if (this.bot.game?.dimension !== 'overworld' || !rest.isNight(this.bot)) {
      this.nightShelterPending = false
      this.nightShelterHandled = false
      return
    }
    if (this.nightShelterHandled || this.bot.health <= 0) return
    if (!rest.restMode(this.bot, { shelter: true })) return
    if (this.currentTask) {
      if (this.currentTask.skill !== 'rest') {
        this.nightShelterPending = true
        this.agent.cancelCurrentTask?.('夜间返回安全处')
      }
      return
    }
    this.nightShelterHandled = true
    this.nightShelterPending = false
    this._clearPending('superseded')
    this._enqueue(async () => {
      try {
        this.say(rest.bedItem(this.bot) || rest.bedNear(this.bot, 12) ? '天黑了，我先找床休息一下' : '天黑了，我先回基地或挖个小掩体')
        const result = await this.agent.run('rest', { shelter: true, timeout: 600000 }, { name: 'night shelter', timeout: 615000, maxRetries: 0, stuckMs: 0 })
        this.emit('night-shelter', { ok: true, result })
        this.say(result?.rested === 'slept' ? '天亮了，我把床收好继续待命' : '我在安全处等到天亮了')
      } catch (error) {
        this.emit('night-shelter', { ok: false, error: error.message })
        this.say('夜间找安全处失败了：' + error.message)
      }
    }).catch(err => this._reportExecutionError(err))
  }

  _remember (sender, message, position = 'chat') {
    const entry = { who: String(sender ?? ''), text: String(message ?? '').slice(0, 240), position, at: Date.now() }
    this.chat.push(entry)
    if (this.chat.length > this.maxChat) this.chat.splice(0, this.chat.length - this.maxChat)
    this.emit('chat', entry)
  }

  _isOwner (username) {
    return Boolean(this.owner && username === this.owner)
  }

  _stripAddress (text) {
    const command = text.trim()
    if (this.prefix && command.startsWith(this.prefix)) return command.slice(this.prefix.length).trim()
    const botName = this.bot.username
    if (!botName) return null
    const escaped = botName.replace(/[.*+?^\u007b\u007d()|[\]\\]/g, '\\$&')
    const pattern = new RegExp('^' + escaped + '[,，:： ]+', 'i')
    return pattern.test(command) ? command.replace(pattern, '').trim() : null
  }

  _chat (username, message) {
    this._remember(username, message)
    const text = String(message ?? '').trim()
    if (!text) return
    const owner = this._isOwner(username)
    const command = owner ? (this.prefix && text.startsWith(this.prefix) ? text.slice(this.prefix.length).trim() : text) : this._stripAddress(text)
    if (!owner) {
      if (this.players === 'off' || command === null || command === '') return
      if (this.players === 'chat') {
        const now = Date.now()
        if (now - (this.playerLastCall.get(username) ?? 0) >= 10000 && (this.mode === 'ai' || this.mode === 'hybrid')) {
          this.playerLastCall.set(username, now)
          this._enqueue(() => this.decide('player-chat', command, { sender: username, chatOnly: true }))
        }
        return
      }
    }
    if (owner && this.pending && /^(好|可以|yes|y|确认|ok)$/i.test(command)) {
      const pending = this.pending.decision
      this._clearPending('accepted')
      const sequence = ++this.decisionSequence
      this._enqueue(() => sequence === this.decisionSequence ? this.executeDecision(pending, { confirmed: true, actor: username }) : null).catch(err => this._reportExecutionError(err))
      return
    }
    if (owner && this.pending && /^(不|不要|no|n|取消|cancel)$/i.test(command)) {
      this._clearPending('cancelled')
      this.say('已取消危险操作')
      this.emit('confirmation-cancelled')
      return
    }
    const controllerCommand = /^(?:ai\s+|stop$|cancel$)/i.test(command)
    if (owner) {
      this.lastCommand = command
      this.consecutiveFailures = 0
      if (controllerCommand) {
        if (/^(stop|cancel)$/i.test(command)) {
          this.decisionSequence++
          this._clearPending('superseded')
          this.agent.cancelCurrentTask?.('主人要求停止')
          this.say('已停止当前任务')
          return
        }
        this.executeScript(command, { owner: true }).catch(err => this._reportExecutionError(err))
        return
      }
      if (command.startsWith('/')) {
        this.say('斜杠命令不会执行，请使用支持的技能或面板设置')
        return
      }
      this._clearPending('superseded')
      this.agent.cancelCurrentTask?.('主人发来新指令')
      this.decisionSequence++
      const rule = this.mode !== 'ai' ? this.matchKeyword(command) : null
      const explicit = /^(obtain|mine|build|goto|follow|fight|collect|deposit|sleep|stop|cancel|chat|say)\b/i.test(command)
      if (this.mode === 'script' || (this.mode === 'hybrid' && (rule || explicit))) {
        this._enqueue(() => this.executeScript(rule ? rule.replace(/\{player\}/g, username) : command, { owner: true })).catch(err => this._reportExecutionError(err))
      } else this.enqueueTrigger('owner-command', command, { actor: username }).catch(err => this._reportExecutionError(err))
      return
    }
    if (this.players === 'play') {
      const rule = this.matchKeyword(command)
      if (rule) {
        this.executeScript(rule.replace(/\{player\}/g, username), { owner: false, player: username }).catch(err => this._reportExecutionError(err))
        return
      }
      if (this.mode === 'ai') this._enqueue(() => this.decide('player-command', command, { sender: username, playerLimited: true })).catch(err => this._reportExecutionError(err))
      else if (this.mode === 'hybrid') this._enqueue(() => this.decide('player-command', command, { sender: username, playerLimited: true })).catch(err => this._reportExecutionError(err))
    }
  }

  matchKeyword (text) {
    const lower = text.toLocaleLowerCase()
    return this.keywords.find(rule => lower.includes(rule.match))?.command ?? null
  }

  _clearPending (reason = 'cleared') {
    if (!this.pending) return
    const { skill, args } = this.pending.decision
    clearTimeout(this.pending.timer)
    this.pending = null
    this.emit('confirmation-cleared', { skill, args, reason })
  }

  say (message) {
    if (!message || typeof this.bot.chat !== 'function') return
    const text = String(message).replace(/\s+/g, ' ').trim().slice(0, 160)
    if (text && !text.startsWith('/')) this.bot.chat(text)
  }

  _enqueue (fn) {
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => {})
    return run
  }

  _reportExecutionError (err) {
    this.lastFailure = { error: err?.message ?? String(err), code: err?.code }
    this.say('操作未完成：' + this.lastFailure.error)
    this.emit('execution-error', this.lastFailure)
  }

  enqueueTrigger (trigger, command = '', context = {}) {
    return this._enqueue(() => this.decide(trigger, command, context))
  }

  panelCommand (value, { taskId, onStart } = {}) {
    if (typeof value !== 'string' || !value.trim() || value.length > 240) throw new Error('panel command must be 1..240 characters')
    const command = value.trim()
    const enqueueCommand = operation => {
      const run = this._enqueue(async () => {
        const previousTaskId = this.activeMcpTaskId
        if (taskId) this.activeMcpTaskId = taskId
        try {
          if (onStart?.() === false) return { cancelled: true }
          return await operation()
        } finally {
          this.activeMcpTaskId = previousTaskId
        }
      })
      run.catch(err => this._reportExecutionError(err))
      return run
    }
    if (this.pending && /^(好|可以|yes|y|确认|ok)$/i.test(command)) {
      const pending = this.pending.decision
      this._clearPending('accepted')
      const sequence = ++this.decisionSequence
      return enqueueCommand(() => sequence === this.decisionSequence ? this.executeDecision(pending, { confirmed: true, actor: this.owner, source: 'panel' }) : null)
    }
    if (this.pending && /^(不|不要|no|n|取消|cancel)$/i.test(command)) {
      this._clearPending('cancelled')
      this.say('已取消危险操作')
      return { cancelled: true }
    }
    if (/^(stop|cancel)$/i.test(command)) {
      this.decisionSequence++
      this._clearPending('superseded')
      this.agent.cancelCurrentTask?.('面板要求停止')
      this.say('已停止当前任务')
      return { stopped: true }
    }
    if (command.startsWith('/')) throw new Error('斜杠命令不会执行')
    this.lastCommand = command
    this.consecutiveFailures = 0
    if (/^ai\s+/i.test(command)) {
      return enqueueCommand(() => this.executeScript(command, { owner: true }))
    }
    this._clearPending('superseded')
    this.agent.cancelCurrentTask?.('面板发来新指令')
    this.decisionSequence++
    const rule = this.mode !== 'ai' ? this.matchKeyword(command) : null
    const explicit = /^(obtain|mine|build|goto|follow|fight|collect|deposit|sleep|chat|say)\b/i.test(command)
    if (this.mode === 'script' || (this.mode === 'hybrid' && (rule || explicit))) {
      return enqueueCommand(() => this.executeScript(rule ? rule.replace(/\{player\}/g, this.owner ?? '') : command, { owner: true, source: 'panel' }))
    } else {
      return enqueueCommand(() => this.decide('owner-command', command, { actor: this.owner, source: 'panel' }))
    }
  }

  async executeScript (command, { owner = false, player, source } = {}) {
    const parts = command.match(/(?:[^\s"]+|"[^"]*")+/g)?.map(p => p.replace(/^"|"$/g, '')) ?? []
    if (!parts.length) return null
    const verb = parts.shift().toLowerCase()
    if (verb === 'chat' || verb === 'say') return this.say(parts.join(' '))
    if (verb === 'ai') {
      if (!owner) return
      const sub = parts.shift()?.toLowerCase()
      if (sub === 'mode' && MODES.includes(parts[0])) return this.setMode(parts[0])
      if (sub === 'poll') return this.configure({ pollMs: Number(parts[0]) })
      if (sub === 'pause') return this.pause()
      if (sub === 'resume') return this.resume()
      if (sub === 'skills') return this.configure({ skills: parts })
      if (sub === 'players' && PLAYER_MODES.includes(parts[0])) return this.configure({ players: parts[0] })
      return this.say('可用控制：ai mode script|hybrid|ai、ai poll 0|1000-3600000、ai players off|chat|play、ai pause、ai resume、ai skills 技能列表')
    }
    let decision
    if (verb === 'stop' || verb === 'cancel') decision = { action: 'skill', skill: 'stop', args: {}, reason: '停止当前任务' }
    else if (verb === 'obtain' || verb === 'mine') decision = { action: 'skill', skill: verb, args: { item: parts[0], ...(parts[1] ? { count: Number(parts[1]) } : {}) }, reason: '聊天指令' }
    else if (verb === 'build') decision = { action: 'skill', skill: 'build', args: { blueprint: parts[0] }, reason: '聊天指令' }
    else if (verb === 'goto') decision = { action: 'skill', skill: 'goto', args: { x: Number(parts[0]), y: Number(parts[1]), z: Number(parts[2]) }, reason: '聊天指令' }
    else if (verb === 'follow') decision = { action: 'skill', skill: 'follow', args: { player: parts[0] ?? player }, reason: '聊天指令' }
    else if (verb === 'fight') decision = { action: 'skill', skill: 'fight', args: { target: parts.join(' ') }, reason: '聊天指令' }
    else if (verb === 'collect') decision = { action: 'skill', skill: 'collect', args: {}, reason: '聊天指令' }
    else if (verb === 'deposit') {
      if (parts[0]?.toLowerCase() === 'at') {
        decision = { action: 'skill', skill: 'deposit', args: { position: { x: Number(parts[1]), y: Number(parts[2]), z: Number(parts[3]) }, ...(parts.length > 4 ? { items: parts.slice(4) } : {}) }, reason: '指定箱子坐标' }
      } else {
        decision = { action: 'skill', skill: 'deposit', args: parts.length ? { items: parts } : {}, reason: '聊天指令' }
      }
    } else if (verb === 'sleep') decision = { action: 'skill', skill: 'sleep', args: {}, reason: '聊天指令' }
    else {
      if (owner && this.mode === 'hybrid') return this.enqueueTrigger('owner-chat', command, { actor: this.owner })
      return this.say('可用指令：obtain、mine、build、goto、follow、fight、collect、deposit、sleep、stop、chat')
    }
    if (!owner && !['follow', 'collect', 'sleep'].includes(decision.skill)) return this.say('这个操作需要主人授权')
    return this.executeDecision(validateDecision(decision), { actor: owner ? this.owner : player, source })
  }

  async decide (trigger, command = '', context = {}) {
    if (this.paused) return null
    const seq = this.decisionSequence
    if (!this.llm && (!this.baseUrl || !this.model)) {
      if (['owner-command', 'owner-chat', 'player-command'].includes(trigger)) this.say('AI 接口未配置，主人可在控制面板填写接口')
      return null
    }
    const snapshot = this.snapshot()
    this.emit('decision-start', { trigger, command, snapshot })
    let error = null
    let decision
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const raw = await this.askModel({ trigger, command, snapshot, error, context })
        decision = typeof raw === 'string' ? parseModelText(raw) : validateDecision(raw)
        if (context.chatOnly && ['skill', 'confirm'].includes(decision.action)) throw new Error('普通玩家聊天权限只允许聊天')
        if (context.playerLimited && decision.action === 'skill' && !['follow', 'collect', 'sleep'].includes(decision.skill)) throw new Error('普通玩家权限只允许 follow、collect、sleep')
        if (context.playerLimited && decision.skill === 'follow' && decision.args.player !== context.sender) throw new Error('普通玩家只能让机器人跟随自己')
        if (decision.skill === 'obtain' && !this.bot.registry?.itemsByName?.[decision.args.item]) throw new Error('物品 ' + decision.args.item + ' 不在当前服务器物品表中')
        if (decision.skill === 'mine') {
          const targets = decision.args.all?.map(target => target.item) ?? decision.args.blocks ?? [decision.args.item ?? decision.args.block]
          for (const target of targets) if (!this.bot.registry?.itemsByName?.[target] && !this.bot.registry?.blocksByName?.[target]) throw new Error('目标 ' + target + ' 不在当前服务器数据表中')
        }
        if (decision.skill === 'follow' && !this.bot.players?.[decision.args.player]) throw new Error('玩家 ' + decision.args.player + ' 当前不在线')
        break
      } catch (err) {
        error = err
        decision = null
      }
    }
    if (!decision) {
      this.lastFailure = { error: error?.message ?? 'invalid model response' }
      this.say(context.chatOnly ? '抱歉，我没听懂这句话' : '这轮决策解析失败，我先待命')
      this.emit('decision-error', this.lastFailure)
      return null
    }
    if (seq !== this.decisionSequence) return null
    if (context.chatOnly && decision.action !== 'chat' && decision.action !== 'wait') throw new Error('玩家聊天仅可触发 chat 或 wait')
    try {
      const result = await this.executeDecision(decision, { actor: context.sender ?? this.owner, playerLimited: context.playerLimited, source: context.source })
      this.emit('decision', { trigger, command, decision, result })
      if (seq !== this.decisionSequence && result?.pending) this._clearPending('superseded')
      return result
    } catch (err) {
      if (err?.code === 'CANCELLED' || err?.code === 'ABORTED') return null
      const state = this.snapshot()
      this.lastFailure = {
        skill: decision.skill,
        args: decision.args,
        error: err.message,
        code: err.code,
        state: { self: state.self, inventory: state.inventory, task: state.task }
      }
      this.emit('decision-execution-error', this.lastFailure)
      this.say('这次没做成：' + err.message)
      return null
    }
  }

  async askModel ({ trigger, command, snapshot, error, context = {} }) {
    const user = '触发事件：' + trigger + '\n发言玩家：' + (context.sender ?? '无') + '\n主人最新指令：' + (command || '无') + '\n最近校验错误：' + (error || '无') + '\n当前状态：' + JSON.stringify(snapshot)
    const signal = AbortSignal.timeout(this.requestTimeoutMs)
    if (this.llm) {
      const timeout = new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('AI request timed out after ' + this.requestTimeoutMs + ' ms')), { once: true }))
      return Promise.race([this.llm({ system: this.systemPrompt, user, snapshot, trigger, command, error, context, signal }), timeout])
    }
    if (typeof fetch !== 'function') throw new Error('当前 Node 没有 fetch')
    if (!this.baseUrl || !this.model) throw new Error('AI 需要 BEDBOO_AI_BASE_URL 和 BEDBOO_AI_MODEL')
    const endpoint = /\/chat\/completions$/.test(this.baseUrl) ? this.baseUrl : this.baseUrl.replace(/\/$/, '') + '/chat/completions'
    const headers = { 'content-type': 'application/json' }
    if (this.apiKey) headers.authorization = 'Bearer ' + this.apiKey
    const response = await fetch(endpoint, { method: 'POST', headers, signal, body: JSON.stringify({ model: this.model, temperature: 0, max_tokens: 400, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: this.systemPrompt }, { role: 'user', content: user }] }) })
    if (!response.ok) throw new Error('AI HTTP ' + response.status)
    const body = await response.json()
    const content = body?.choices?.[0]?.message?.content ?? body?.output_text
    if (!content) throw new Error('AI response has no content')
    return content
  }

  async testModel () {
    const snapshot = this.snapshot()
    const raw = await this.askModel({
      trigger: 'connection-test',
      command: '这是一次连接测试。请只返回 action 为 wait 的合法 JSON 决策，不要执行任何游戏动作。',
      snapshot
    })
    const decision = typeof raw === 'string' ? parseModelText(raw) : validateDecision(raw)
    if (decision.action !== 'wait') throw new Error('模型连接成功，但测试回答未按要求返回 wait JSON')
    const result = { ok: true, model: this.model || 'custom callback', action: decision.action }
    this.emit('model-test', result)
    return result
  }

  isDangerous (decision) {
    const { skill, args } = decision
    if (decision.danger || decision.action === 'confirm') return true
    if (skill === 'fight') {
      const entity = this._knownMob(args.target)
      return !entity || !require('./skills/combat').isHostile(entity)
    }
    if (skill === 'build') {
      try {
        const { BLUEPRINTS, compile } = require('./blueprint')
        return compile(BLUEPRINTS[args.blueprint], args.origin).placements.length > 64
      } catch { return true }
    }
    if (skill === 'deposit') return require('./skills/deposit').needsConfirmation(this.bot, args.items, args.position)
    if (skill === 'obtain') return this._isNonNaturalBlock(args.item)
    if (skill === 'mine') {
      const targets = args.all?.map(t => t.item) ?? args.blocks ?? [args.item ?? args.block]
      return targets.some(target => this._isNonNaturalBlock(target))
    }
    return false
  }

  _isNonNaturalBlock (target) {
    if (!target || ORES.has(target) || /_ore$/.test(target) || NATURAL_BLOCKS[target]) return false
    return Boolean(this.bot.registry?.blocksByName?.[target])
  }

  _knownMob (entityName) {
    return Object.values(this.bot.entities ?? {}).find(entity => entity.name === entityName)
  }

  async executeDecision (value, { confirmed = false, actor, playerLimited = false, source } = {}) {
    const decision = validateDecision(value)
    if (['skill', 'confirm'].includes(decision.action) && !this.skillPolicy.has(decision.skill)) throw new Error('skill ' + decision.skill + ' is disabled by the current control policy')
    if (decision.say) this.say(decision.say)
    if (decision.action === 'chat') return { action: 'chat' }
    if (decision.action === 'wait') {
      await sleep(1000, undefined)
      return { action: 'wait' }
    }
    if (playerLimited && !['follow', 'collect', 'sleep'].includes(decision.skill)) throw new Error('普通玩家权限不允许此技能')
    if (this.isDangerous(decision)) {
      if ((!this.owner || (actor && actor !== this.owner)) && source !== 'panel') throw new Error('该操作需要主人确认，但尚未设置主人')
      if (!confirmed) {
        this._clearPending('superseded')
        this.pending = { decision, timer: setTimeout(() => { this.pending = null; this.say('确认超时，危险操作已取消'); this.emit('confirmation-expired') }, 60000) }
        this.say('要执行 ' + decision.skill + '，请回复“好”或“可以”确认')
        this.emit('confirmation-needed', { skill: decision.skill, args: decision.args, reason: decision.reason })
        return { pending: true }
      }
    } else if (decision.action === 'confirm' && !confirmed) throw new Error('危险操作需要主人确认')
    if (decision.skill === 'stop') {
      this.agent.cancelCurrentTask?.('主人要求停止')
      this.agent.event?.('stop', { by: actor ?? 'AI' })
      return { stopped: true }
    }
    const args = { ...decision.args }
    if (decision.skill === 'goto') {
      args.position = { x: args.x, y: args.y, z: args.z }
      delete args.x; delete args.y; delete args.z
      return this.agent.run('navigate', args, { maxRetries: 2 })
    }
    if (decision.skill === 'sleep') {
      args.shelter = args.shelter ?? true
      args.timeout = args.timeout ?? 600000
      return this.agent.run('rest', args, { timeout: args.timeout + 15000, maxRetries: 1, stuckMs: 0 })
    }
    if (decision.skill === 'follow') return this.agent.run('follow', { player: args.player, range: args.range ?? 2 }, { timeout: 12 * 60 * 60 * 1000, maxRetries: 0, stuckMs: 0 })
    if (decision.skill === 'collect') return this.agent.run('collect', args, { maxRetries: 2 })
    if (decision.skill === 'deposit') return this.agent.run('deposit', { ...args, confirmed }, { maxRetries: 0 })
    if (decision.skill === 'fight') {
      if (this.bot.players?.[args.target]) return this.agent.run('player-combat', { player: args.target, confirmed }, { timeout: 60000, maxRetries: 0, stuckMs: 0 })
      const mob = this._knownMob(args.target)
      if (!mob || !require('./skills/combat').isHostile(mob)) throw new Error('当前未发现可安全攻击的敌对生物 ' + args.target)
      return this.agent.run('combat', { mode: 'hunt', mob: args.target, count: args.count ?? 1, radius: args.radius ?? 24 }, { maxRetries: 1 })
    }
    return this.agent.run(decision.skill, args, { maxRetries: 2 })
  }

  controlState () {
    return {
      owner: this.owner,
      mode: this.mode,
      paused: this.paused,
      pollMs: this.pollMs,
      skills: [...this.skillPolicy],
      prefix: this.prefix,
      players: this.players,
      keywords: this.keywords.map(rule => ({ ...rule })),
      systemPrompt: this.systemPrompt,
      model: this.model,
      baseUrl: this.baseUrl,
      apiKeyConfigured: Boolean(this.apiKey),
      modelReady: Boolean(this.llm || (this.baseUrl && this.model)),
      mcpEnabled: this.mcpServer?.enabled ?? this.mcpEnabled,
      mcpAvailable: Boolean(this.mcpServer?.active),
      mcpTransport: this.mcpServer?.transport ?? null,
      pending: this.pending ? { skill: this.pending.decision.skill, args: this.pending.decision.args } : null,
      busy: Boolean(this.currentTask)
    }
  }

  snapshot () {
    const bot = this.bot
    const p = bot.entity?.position
    const inv = inventory.counts(bot)
    const inventoryTop = Object.fromEntries(Object.entries(inv).sort((a, b) => b[1] - a[1]).slice(0, 30))
    const entities = Object.values(bot.entities ?? {}).filter(e => e !== bot.entity && e.position && p && e.position.distanceTo(p) <= 16).map(e => ({ type: e.name, distance: distance(e.position, p), hostile: this._isHostile(e) })).sort((a, b) => a.distance - b.distance).slice(0, 20)
    const blocks = []
    try {
      const names = Object.keys(bot.registry?.blocksByName ?? {}).filter(n => INTERESTING.test(n))
      for (const pos of world().findBlocks(bot, names, { maxDistance: 8, count: 20 })) {
        const block = bot.blockAt(pos)
        if (block) blocks.push({ type: block.name, distance: distance(pos, p), position: { x: pos.x, y: pos.y, z: pos.z } })
      }
    } catch {}
    const players = Object.entries(bot.players ?? {}).map(([player, data]) => ({ name: player, distance: data.entity?.position && p ? distance(data.entity.position, p) : null })).slice(0, 20)
    const foodData = bot.registry?.foodsByName ?? {}
    const nutrition = Object.entries(inv)
      .filter(([item, count]) => count > 0 && foodData[item])
      .map(([item, count]) => ({
        item,
        count,
        foodPoints: foodData[item].foodPoints ?? null,
        saturation: foodData[item].saturation ?? null,
        edible: !['chicken', 'rotten_flesh', 'pufferfish', 'poisonous_potato', 'spider_eye', 'golden_apple', 'enchanted_golden_apple', 'chorus_fruit', 'suspicious_stew'].includes(item)
      }))
      .sort((a, b) => Number(b.foodPoints) - Number(a.foodPoints))
      .slice(0, 12)
    const bestFood = require('./food').chooseFood(bot)
    const timeOfDay = bot.time?.timeOfDay ?? null
    return {
      self: { position: positionOf(bot.entity), dimension: bot.game?.dimension ?? null, health: bot.health ?? null, hunger: bot.food ?? null, level: bot.experience?.level ?? bot.level ?? null, held: bot.heldItem?.name ?? null, armor: [5, 6, 7, 8].map(i => bot.inventory?.slots?.[i]?.name).filter(Boolean) },
      inventory: inventoryTop,
      nutrition: { hunger: bot.food ?? null, safeFoodCount: nutrition.filter(item => item.edible).reduce((sum, item) => sum + item.count, 0), foods: nutrition, nextChoice: bestFood?.name ?? null },
      surroundings: { entities, blocks },
      players,
      chat: this.chat.slice(-10),
      task: this.currentTask,
      time: { timeOfDay, phase: typeof timeOfDay === 'number' ? (timeOfDay >= 12600 && timeOfDay <= 23300 ? 'night' : 'day') : null, raining: !!bot.isRaining },
      lastFailure: this.lastFailure,
      events: this.events.slice(-20),
      control: { mode: this.mode, paused: this.paused, pollMs: this.pollMs, skills: [...this.skillPolicy], players: this.players }
    }
  }

  panelState () {
    return { ...this.snapshot(), inventory: inventory.counts(this.bot), control: this.controlState() }
  }

  _isHostile (entity) {
    try { return require('./skills/combat').isHostile(entity) } catch { return false }
  }
}

function createAIController (agent, options) {
  return new AIController(agent, options)
}

module.exports = { AIController, createAIController, SKILLS, ACTIONS, MODES, PLAYER_MODES, SYSTEM_PROMPT, validateDecision, validateSkillArgs, parseModelText, normalizeKeywordRules }
