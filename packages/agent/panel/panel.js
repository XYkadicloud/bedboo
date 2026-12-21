'use strict'

const $ = (selector, root = document) => root.querySelector(selector)
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)]
const SKILLS = ['obtain', 'mine', 'build', 'follow', 'goto', 'fight', 'collect', 'deposit', 'sleep', 'stop']
const eventNames = { start: '连接成功', 'task-start': '任务开始', mine: '挖掘方块', craft: '合成物品', smelt: '熔炼完成', place: '放置方块', pickup: '捡起物品', obtained: '获得物品', 'task-end': '任务结束', 'task-error': '任务出错', hurt: '受到伤害', death: '机器人死亡', respawned: '已重生', recover: '开始捡回物品', recovered: '物品回收结束', stuck: '检测到卡住', unstuck: '开始脱困', 'unstuck-done': '脱困结束', safety: '安全行为', log: '执行记录', kicked: '被服务器踢出', end: '连接结束', tossed: '整理背包', maintain: '补充食物', 'decision-error': 'AI 决策失败', 'confirmation-needed': '等待主人确认', configured: '控制设置已更新', paused: 'AI 已暂停', resumed: 'AI 已恢复' }
let state = null
let sending = false
let configTimer = null
let lastEventsKey = ''
let lastChatKey = ''
const dirty = new Set()

function escapeText (value) { return String(value ?? '') }
function shortName (value) { return String(value ?? '').replace(/^(minecraft:|bedboo:)/, '').replaceAll('_', ' ') || '—' }
function clock (value) {
  const time = typeof value === 'number' ? value : Date.parse(value)
  if (!Number.isFinite(time)) return '--:--'
  return new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
}
function number (value, digits = 0) { return Number.isFinite(Number(value)) ? Number(value).toFixed(digits) : '—' }
function notify (message, kind = '') {
  const host = $('#toast-stack')
  const node = document.createElement('div')
  node.className = `toast ${kind}`
  node.textContent = message
  host.append(node)
  setTimeout(() => node.remove(), 3600)
}

async function api (path, body) {
  let options = {}
  if (body !== undefined) {
    options = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bedboo': document.documentElement.dataset.controlToken || '' },
      body: JSON.stringify(body)
    }
  }
  const response = await fetch(path, options)
  let result
  try { result = await response.json() } catch { throw new Error(`服务响应无效 (${response.status})`) }
  if (!response.ok || result?.error) throw new Error(result?.error || `请求失败 (${response.status})`)
  return result
}

function modeLabel (mode) { return ({ script: '脚本模式', hybrid: '混合模式', ai: 'AI 模式' })[mode] || '脚本模式' }
function renderMode (control = {}) {
  const mode = control.mode || 'script'
  $('#hero-mode').textContent = modeLabel(mode)
  for (const radio of $$('input[name="mode"]')) if (!dirty.has('mode')) radio.checked = radio.value === mode
  const dot = $('#connection-dot')
  dot.classList.toggle('paused', !!control.paused)
}

function renderState (data) {
  state = data
  const self = data.self || {}
  const control = data.control || {}
  const position = self.position
  $('#position').textContent = position ? `${number(position.x, 1)}, ${number(position.y, 1)}, ${number(position.z, 1)}` : '—, —, —'
  const dimension = String(self.dimension || 'overworld').replace(/^minecraft:/, '')
  $('#dimension').textContent = ({ overworld: '主世界', nether: '下界', the_end: '末地', end: '末地' })[dimension] || dimension
  const health = Number(self.health)
  $('#health').textContent = Number.isFinite(health) ? number(health) : '—'
  $('#health-meter').style.width = `${Number.isFinite(health) ? Math.max(0, Math.min(100, health / 20 * 100)) : 0}%`
  $('#health-meter').classList.toggle('low', Number.isFinite(health) && health < 8)
  const hunger = Number(self.hunger)
  $('#hunger').textContent = Number.isFinite(hunger) ? number(hunger) : '—'
  $('#food-meter').replaceChildren(...Array.from({ length: 10 }, (_, index) => {
    const unit = document.createElement('i')
    unit.className = Number.isFinite(hunger) && index < Math.ceil(hunger / 2) ? 'filled' : ''
    return unit
  }))
  $('#level').textContent = Number.isFinite(Number(self.level)) ? number(self.level) : '—'
  $('#held').textContent = shortName(self.held || '空手')
  $('#held-side').textContent = shortName(self.held || '空手')
  $('#server-version').textContent = self.version || (self.connected === false ? '连接已断开' : 'BEDROCK · LOCAL')
  $('#connection-text').textContent = control.paused ? 'AI 决策已暂停' : control.busy ? '正在执行任务' : '机器人已连接'
  $('#connection-dot').classList.toggle('offline', self.connected === false)
  renderMode(control)
  const task = data.task
  $('#hero-task').textContent = task ? `正在执行 · ${task.skill || task.name || '任务'}` : '待命 · 等待新指令'
  $('#task-name').textContent = task ? shortName(task.skill || task.name) : '待命中'
  $('#task-detail').textContent = task ? JSON.stringify(task.args || {}) : '暂无执行中的任务'
  const progress = Number(task?.progress)
  $('#task-progress').style.width = Number.isFinite(progress) ? `${Math.max(0, Math.min(100, progress))}%` : task ? '38%' : '0%'
  $('#pending-note').textContent = control.pending ? `待确认：${control.pending.skill}${control.pending.args ? ' · ' + JSON.stringify(control.pending.args) : ''}` : '安全操作会先等待主人确认'
  const pauseButton = $('#pause-button')
  const pauseIcon = document.createElement('span')
  pauseIcon.textContent = control.paused ? '▶' : 'Ⅱ'
  pauseButton.replaceChildren(pauseIcon, document.createTextNode(control.paused ? '恢复决策' : '暂停决策'))
  renderInventory(data.inventory || {}, self.held)
  renderNutrition(data.nutrition || {})
  renderPlayers(data.players || [], control.players || 'off')
  renderChat(data.chat || [])
  renderEvents(data.events || [])
  renderControls(control)
}

function renderInventory (inventory, held) {
  const entries = Object.entries(inventory).sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, 36)
  $('#inventory-total').textContent = `${entries.length} 种`
  const list = $('#inventory-list')
  list.replaceChildren()
  if (!entries.length) {
    const empty = document.createElement('div')
    empty.className = 'empty-state'
    empty.textContent = '背包里暂时没有物品'
    list.append(empty)
    return
  }
  for (const [name, count] of entries) {
    const row = document.createElement('div')
    row.className = 'inventory-entry'
    const icon = document.createElement('span')
    icon.className = 'item-icon'
    icon.textContent = String(name).match(/diamond|emerald/) ? '◆' : String(name).match(/iron|gold|copper/) ? '⬟' : String(name).match(/wood|log|planks/) ? '▰' : '▪'
    const title = document.createElement('span')
    title.className = 'item-name'
    title.textContent = shortName(name)
    title.title = String(name)
    const amount = document.createElement('b')
    amount.textContent = `×${count}`
    row.append(icon, title, amount)
    if (name === held) row.classList.add('equipped')
    list.append(row)
  }
}

function renderNutrition (nutrition) {
  $('#food-choice').textContent = nutrition.nextChoice ? '下次优先：' + shortName(nutrition.nextChoice) : '没有可用食物'
  const host = $('#nutrition-list')
  host.replaceChildren()
  const foods = (nutrition.foods || []).slice(0, 6)
  if (!foods.length) {
    const empty = document.createElement('span')
    empty.textContent = '背包里没有可识别的食物'
    host.append(empty)
    return
  }
  for (const food of foods) {
    const row = document.createElement('div')
    row.className = 'nutrition-row' + (food.edible ? '' : ' unsafe')
    const label = document.createElement('span')
    label.textContent = shortName(food.item) + ' ×' + food.count
    const values = document.createElement('b')
    values.textContent = (food.foodPoints ?? '—') + ' 饱食 · ' + Number(food.saturation || 0).toFixed(1) + ' 饱和'
    row.append(label, values)
    host.append(row)
  }
}

function renderPlayers (players, permission) {
  $('#player-count').textContent = String(players.length)
  $('#permission-chip').textContent = permission === 'play' ? '安全游玩' : permission === 'chat' ? '允许聊天' : '互动关闭'
  const list = $('#players-list')
  list.replaceChildren()
  const select = $('#player-select')
  const oldValue = select.value
  select.replaceChildren()
  const first = document.createElement('option')
  first.value = ''
  first.textContent = players.length ? '选择玩家' : '无人在线'
  select.append(first)
  for (const player of players) {
    const row = document.createElement('div')
    row.className = 'player-entry'
    const avatar = document.createElement('span')
    avatar.className = 'player-avatar'
    avatar.textContent = String(player.name || '?').slice(0, 1).toUpperCase()
    const name = document.createElement('b')
    name.textContent = player.name || '未知玩家'
    const distance = document.createElement('span')
    distance.textContent = Number.isFinite(Number(player.distance)) ? `${number(player.distance, 1)} 格` : '距离未知'
    row.append(avatar, name, distance)
    list.append(row)
    const option = document.createElement('option')
    option.value = player.name
    option.textContent = player.name
    select.append(option)
  }
  select.value = players.some(p => p.name === oldValue) ? oldValue : ''
  if (!players.length) {
    const empty = document.createElement('div')
    empty.className = 'empty-state'
    empty.textContent = '附近没有玩家'
    list.append(empty)
  }
}

function renderChat (messages) {
  const tail = messages.slice(-12)
  const key = JSON.stringify(tail)
  if (key === lastChatKey) return
  const host = $('#chat-list')
  const atBottom = host.scrollHeight - host.scrollTop - host.clientHeight < 32
  lastChatKey = key
  host.replaceChildren()
  if (!tail.length) {
    const empty = document.createElement('div')
    empty.className = 'empty-state'
    empty.textContent = '暂无聊天记录'
    host.append(empty)
    return
  }
  for (const item of tail) {
    const row = document.createElement('div')
    row.className = 'chat-line'
    const who = document.createElement('b')
    who.textContent = item.who || '服务器'
    const content = document.createElement('span')
    content.textContent = item.text || ''
    const time = document.createElement('time')
    time.textContent = clock(item.at)
    row.append(who, content, time)
    host.append(row)
  }
  if (atBottom) host.scrollTop = host.scrollHeight
}

function renderEvents (events) {
  const recent = events.slice(-14)
  const key = JSON.stringify(recent)
  $('#event-count').textContent = `${events.length} 条`
  if (key === lastEventsKey) return
  lastEventsKey = key
  const host = $('#event-list')
  host.replaceChildren()
  if (!recent.length) {
    const empty = document.createElement('div')
    empty.className = 'empty-state'
    empty.textContent = '等待机器人事件…'
    host.append(empty)
    return
  }
  for (const event of recent.toReversed()) {
    const row = document.createElement('div')
    row.className = 'event-row'
    const icon = document.createElement('span')
    icon.className = `event-marker event-${String(event.type || 'log').replace(/[^a-z0-9-]/gi, '')}`
    icon.textContent = ({ mine: '▰', craft: '✧', hurt: '!', death: '×', 'task-error': '!', 'task-end': '✓', safety: '◈' })[event.type] || '·'
    const body = document.createElement('div')
    body.className = 'event-body'
    const title = document.createElement('b')
    title.textContent = eventNames[event.type] || String(event.type || '事件')
    const details = document.createElement('span')
    const extra = event.error || event.msg || event.block || event.item || event.skill || event.task || event.name || event.outcome
    details.textContent = extra ? escapeText(extra) : '事件已记录'
    body.append(title, details)
    const time = document.createElement('time')
    time.textContent = clock(event.t != null && state?.startedAt ? Number(state.startedAt) + Number(event.t) : event.at || Date.now())
    row.append(icon, body, time)
    host.append(row)
  }
}

function setInputValue (id, value, key) {
  if (dirty.has(key)) return
  const input = $(`#${id}`)
  if (input) input.value = value ?? ''
}
function renderControls (control) {
  setInputValue('owner-name', control.owner ?? '', 'owner')
  setInputValue('poll-ms', control.pollMs ?? 0, 'pollMs')
  setInputValue('command-prefix', control.prefix ?? '', 'prefix')
  setInputValue('base-url', control.baseUrl ?? '', 'baseUrl')
  setInputValue('model-name', control.model ?? '', 'model')
  setInputValue('player-mode', control.players ?? 'off', 'players')
  setInputValue('keyword-rules', JSON.stringify(control.keywords || [], null, 2), 'keywords')
  setInputValue('system-prompt', control.systemPrompt || '', 'systemPrompt')
  for (const checkbox of $$('[data-skill]')) if (!dirty.has('skills')) checkbox.checked = (control.skills || SKILLS).includes(checkbox.dataset.skill)
  const model = $('#model-status')
  model.replaceChildren()
  const led = document.createElement('span')
  led.className = `status-led ${control.modelReady ? 'ready' : 'not-ready'}`
  const text = document.createElement('span')
  text.textContent = control.modelReady ? `AI 已配置 · ${control.model || '模型已就绪'}` : '尚未配置 AI 接口，脚本模式可正常使用'
  model.append(led, text)
  $('#unsaved-dot').hidden = dirty.size === 0
}

async function poll () {
  try {
    const data = await api('/state')
    renderState(data)
    $('#connection-dot').classList.remove('offline')
    $('#connection-text').textContent = data.control?.paused ? 'AI 决策已暂停' : '机器人已连接'
  } catch (error) {
    $('#connection-dot').classList.add('offline')
    $('#connection-text').textContent = '控制服务未连接'
    $('#hero-task').textContent = '等待服务启动'
    if (!state) notify(`无法读取机器人状态：${error.message}`, 'error')
  }
}

async function sendCommand (text) {
  if (!text.trim() || sending) return
  sending = true
  try {
    await api('/command', { text: text.trim() })
    notify('指令已发送')
    await poll()
  } catch (error) { notify(`发送失败：${error.message}`, 'error') } finally { sending = false }
}

function collectConfig () {
  const rawPoll = Number($('#poll-ms').value)
  if (!Number.isInteger(rawPoll) || rawPoll < 0 || rawPoll > 3600000 || (rawPoll > 0 && rawPoll < 1000)) throw new Error('轮询间隔须为 0 或 1000 到 3600000 毫秒')
  let keywords
  try { keywords = JSON.parse($('#keyword-rules').value || '[]') } catch { throw new Error('关键词规则必须是有效 JSON') }
  if (!Array.isArray(keywords)) throw new Error('关键词规则必须是数组')
  for (const rule of keywords) if (!rule || typeof rule.match !== 'string' || typeof rule.command !== 'string') throw new Error('每条关键词规则需要 match 和 command 字段')
  return {
    owner: $('#owner-name').value.trim(),
    mode: $('input[name="mode"]:checked')?.value || 'script',
    pollMs: rawPoll,
    prefix: $('#command-prefix').value,
    baseUrl: $('#base-url').value.trim(),
    model: $('#model-name').value.trim(),
    players: $('#player-mode').value,
    keywords,
    systemPrompt: $('#system-prompt').value,
    skills: $$('[data-skill]:checked').map(input => input.dataset.skill)
  }
}

async function saveConfig () {
  try {
    const config = collectConfig()
    const button = $('#save-config')
    button.disabled = true
    await api('/config', config)
    dirty.clear()
    notify('设置已即时应用')
    await poll()
  } catch (error) { notify(`设置未能应用：${error.message}`, 'error') } finally { $('#save-config').disabled = false }
}

function changed (key) {
  dirty.add(key)
  $('#unsaved-dot').hidden = false
  clearTimeout(configTimer)
  configTimer = setTimeout(saveConfig, key === 'keywords' || key === 'systemPrompt' ? 1400 : 350)
}

$('#command-form').addEventListener('submit', event => {
  event.preventDefault()
  const input = $('#command-input')
  const value = input.value
  input.value = ''
  sendCommand(value)
})
$$('[data-command]').forEach(button => button.addEventListener('click', () => sendCommand(button.dataset.command)))
$('#chat-form').addEventListener('submit', event => {
  event.preventDefault()
  const input = $('#chat-input')
  const value = input.value.trim()
  if (!value) return
  input.value = ''
  sendCommand(`chat ${value}`)
})
$('#refresh-button').addEventListener('click', poll)
$('#save-config').addEventListener('click', saveConfig)
$('#pause-button').addEventListener('click', () => sendCommand(state?.control?.paused ? 'ai resume' : 'ai pause'))
$('#follow-button').addEventListener('click', () => {
  const player = $('#player-select').value
  if (player) sendCommand(`follow "${player.replaceAll('"', '')}"`)
  else notify('请先选择一位玩家', 'error')
})
$('input[name="mode"]').closest('.mode-option').parentElement.addEventListener('change', event => {
  if (event.target.matches('input[name="mode"]')) { changed('mode'); clearTimeout(configTimer); configTimer = setTimeout(saveConfig, 100) }
})
for (const input of $$('[data-config]')) {
  input.addEventListener('input', () => changed(input.dataset.config))
  input.addEventListener('change', () => changed(input.dataset.config))
}
$$('[data-skill]').forEach(input => input.addEventListener('change', () => changed('skills')))
$('#poll-ms').addEventListener('blur', () => { dirty.delete('pollMs'); poll() })
window.addEventListener('focus', poll)
poll()
setInterval(poll, 1500)
