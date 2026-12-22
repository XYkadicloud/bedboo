'use strict'

const $ = (selector, root = document) => root.querySelector(selector)
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)]
const SKILLS = ['obtain', 'mine', 'build', 'follow', 'goto', 'fight', 'collect', 'deposit', 'sleep', 'stop']
const eventNames = { start: '连接成功', 'task-start': '任务开始', mine: '挖掘方块', craft: '合成物品', smelt: '熔炼完成', place: '放置方块', pickup: '捡起物品', obtained: '获得物品', 'task-end': '任务结束', 'task-error': '任务出错', hurt: '受到伤害', death: '机器人死亡', respawned: '已重生', recover: '开始捡回物品', recovered: '物品回收结束', stuck: '检测到卡住', unstuck: '开始脱困', 'unstuck-done': '脱困结束', safety: '安全行为', log: '执行记录', kicked: '被服务器踢出', end: '连接结束', tossed: '整理背包', maintain: '补充食物', 'decision-error': 'AI 决策失败', 'confirmation-needed': '等待主人确认', configured: '控制设置已更新', paused: 'AI 已暂停', resumed: 'AI 已恢复' }
const itemNamesZh = {
  oak_log: '橡木原木', spruce_log: '云杉原木', birch_log: '白桦原木', jungle_log: '丛林原木', acacia_log: '金合欢原木', dark_oak_log: '深色橡木原木', cherry_log: '樱花原木', oak_planks: '橡木木板', cobblestone: '圆石', stone: '石头', dirt: '泥土', grass_block: '草方块', sand: '沙子', gravel: '沙砾', coal: '煤炭', raw_iron: '粗铁', iron_ingot: '铁锭', raw_gold: '粗金', gold_ingot: '金锭', diamond: '钻石', emerald: '绿宝石', redstone: '红石', lapis_lazuli: '青金石', copper_ingot: '铜锭', stick: '木棍', crafting_table: '工作台', furnace: '熔炉', chest: '箱子', barrel: '木桶', torch: '火把', bread: '面包', apple: '苹果', cooked_beef: '熟牛肉', cooked_porkchop: '熟猪排', cooked_chicken: '熟鸡肉', water_bucket: '水桶', lava_bucket: '岩浆桶', iron_pickaxe: '铁镐', diamond_pickaxe: '钻石镐', iron_sword: '铁剑', diamond_sword: '钻石剑', shield: '盾牌', bed: '床'
}
let state = null
let sending = false
let configTimer = null
let lastEventsKey = ''
let lastChatKey = ''
let inventorySnapshot = {}
let eventSnapshot = []
let taskSnapshot = []
let mcpConnectionLoaded = false
let connectionSnapshot = null
const dirty = new Set()

function escapeText (value) { return String(value ?? '') }
function shortName (value) {
  const id = String(value ?? '').replace(/^(minecraft:|bedboo:)/, '')
  return itemNamesZh[id] || id.replaceAll('_', ' ') || '—'
}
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
  const oxygen = [self.oxygen, self.air, self.airSupply].find(value => Number.isFinite(Number(value)))
  const oxygenMax = [self.oxygenMax, self.airMax, self.maxAir].find(value => Number.isFinite(Number(value)) && Number(value) > 0)
  $('#oxygen').textContent = oxygen === undefined ? '未提供' : number(Number(oxygen), Number.isInteger(Number(oxygen)) ? 0 : 1)
  $('#oxygen-unit').textContent = oxygen === undefined ? '' : oxygenMax === undefined ? '原值' : `/ ${number(Number(oxygenMax))}`
  $('#oxygen-caption').textContent = oxygen === undefined ? '状态接口未提供氧气值' : oxygenMax === undefined ? '接口未提供最大值，未计算百分比' : '当前氧气余量'
  $('#oxygen-meter').style.width = oxygen === undefined || oxygenMax === undefined ? '0%' : `${Math.max(0, Math.min(100, Number(oxygen) / Number(oxygenMax) * 100))}%`
  $('#oxygen-meter').classList.toggle('low', oxygen !== undefined && oxygenMax !== undefined && Number(oxygen) / Number(oxygenMax) < 0.3)
  const armor = Array.isArray(self.armor) ? self.armor : null
  $('#armor-summary').textContent = armor === null ? '未提供装备数据' : `${armor.length} / 4 件装备`
  $('#armor-items').textContent = armor === null ? '等待装备信息' : armor.length ? armor.map(shortName).join(' · ') : '当前没有穿戴护甲'
  $('#level').textContent = Number.isFinite(Number(self.level)) ? number(self.level) : '—'
  $('#held').textContent = shortName(self.held || '空手')
  $('#held-side').textContent = shortName(self.held || '空手')
  $('#server-version').textContent = self.version || (self.connected === false ? '连接已断开' : 'BEDROCK · LOCAL')
  renderConnection(control.connection)
  renderWorldTime(data.time || {})
  const connection = control.connection || {}
  $('#connection-text').textContent = connection.switching ? '正在切换服务器' : connection.online === false ? '机器人未连接' : control.paused ? 'AI 决策已暂停' : control.busy ? '正在执行任务' : '机器人已连接'
  $('#connection-dot').classList.toggle('offline', self.connected === false || connection.online === false)
  renderMode(control)
  const task = data.task
  $('#hero-task').textContent = task ? `正在执行 · ${task.skill || task.name || '任务'}` : '待命 · 等待新指令'
  $('#task-name').textContent = task ? shortName(task.skill || task.name) : '待命中'
  $('#task-detail').textContent = task ? JSON.stringify(task.args || {}) : '暂无执行中的任务'
  const progressEvent = task?.progress && typeof task.progress === 'object' ? task.progress : null
  const progressType = progressEvent?.type || (task ? '执行中' : '')
  const progressParts = [eventNames[progressType] || progressType]
  const progressItem = progressEvent?.item || progressEvent?.block || progressEvent?.msg || progressEvent?.error
  if (progressItem) progressParts.push(String(progressItem))
  if (progressEvent?.count != null) progressParts.push(`×${progressEvent.count}`)
  if (progressEvent?.at && Number.isFinite(progressEvent.at.x) && Number.isFinite(progressEvent.at.y) && Number.isFinite(progressEvent.at.z)) {
    progressParts.push(`${progressEvent.at.x}, ${progressEvent.at.y}, ${progressEvent.at.z}`)
  }
  $('#task-live-progress').textContent = task ? progressParts.filter(Boolean).join(' · ') : '等待任务'
  renderTaskSteps(task, progressEvent)
  const numericProgress = Number(task?.progressPercent)
  const progressBar = $('#task-progress')
  progressBar.style.width = Number.isFinite(numericProgress) ? `${Math.max(0, Math.min(100, numericProgress))}%` : task ? '34%' : '0%'
  progressBar.classList.toggle('indeterminate', Boolean(task) && !Number.isFinite(numericProgress))
  $('#pending-note').textContent = control.pending ? `待确认：${control.pending.skill}${control.pending.args ? ' · ' + JSON.stringify(control.pending.args) : ''}` : '高危操作需管理员回复 yes 或面板确认'
  const pauseButton = $('#pause-button')
  const pauseIcon = document.createElement('span')
  pauseIcon.textContent = control.paused ? '▶' : 'Ⅱ'
  pauseButton.replaceChildren(pauseIcon, document.createTextNode(control.paused ? '恢复决策' : '暂停决策'))
  inventorySnapshot = data.inventory || {}
  renderInventory(inventorySnapshot, self.held)
  renderNutrition(data.nutrition || {})
  renderEnvironment(data.surroundings || {})
  renderPlayers(data.players || [], control.players || 'off')
  renderChat(data.chat || [])
  renderEvents(data.events || [])
  renderControls(control)
  renderRuntimeSkills(control.runtimeSkills || [])
}

function renderRuntimeSkills (skills) {
  const list = $('#runtime-skill-list')
  const count = $('#runtime-skill-count')
  if (!list || !count) return
  count.textContent = `${skills.length} 个`
  list.replaceChildren()
  for (const skill of skills) {
    const row = document.createElement('label')
    row.className = 'runtime-skill-row'
    const enabled = document.createElement('input')
    enabled.type = 'checkbox'
    enabled.checked = (state?.control?.skills || []).includes(skill.name)
    enabled.addEventListener('change', () => {
      const names = new Set(state?.control?.skills || [])
      if (enabled.checked) names.add(skill.name)
      else names.delete(skill.name)
      api('/config', { skills: [...names] }).then(poll).catch(error => notify(error.message, 'error'))
    })
    const text = document.createElement('span')
    text.textContent = `${skill.name} · ${skill.description} · ${skill.kind}${skill.dangerous ? ' · 需确认' : ''}`
    row.append(enabled, text)
    list.append(row)
  }
}

function taskStatusLabel (status) {
  return ({ accepted: '已接收', running: '执行中', pending_confirmation: '等待确认', cancelling: '取消中', succeeded: '已完成', failed: '失败', cancelled: '已取消' })[status] || status || '未知'
}

function renderSequenceTasks (tasks) {
  taskSnapshot = Array.isArray(tasks) ? tasks : []
  const sequenceTasks = taskSnapshot.filter(task => task?.kind === 'sequence' || task?.kind === 'plan')
  const active = [...sequenceTasks].reverse().find(task => !['succeeded', 'failed', 'cancelled'].includes(task.status)) || sequenceTasks.at(-1)
  const status = $('#sequence-status')
  const current = $('#sequence-current')
  const stepsHost = $('#sequence-steps')
  const cancel = $('#cancel-sequence')
  if (!status || !current || !stepsHost || !cancel) return
  stepsHost.replaceChildren()
  if (!active) {
    status.textContent = '暂无顺序任务'
    current.textContent = '一次提交的多条技能会在这里按顺序显示'
    cancel.disabled = true
    cancel.dataset.taskId = ''
    return
  }
  const step = active.currentStep
  const total = Number(active.args?.stepCount || active.stepResults?.length || step?.total || 0)
  const sequenceName = active.name || active.args?.name
  const prefix = sequenceName ? `计划「${sequenceName}」` : '顺序任务'
  status.textContent = `${prefix} · ${taskStatusLabel(active.status)}${total ? ` · ${total} 步` : ''}`
  current.textContent = step
    ? `第 ${step.index} / ${step.total} 步：${step.skill} · ${JSON.stringify(step.args || {})}`
    : active.error ? `失败：${active.error}` : active.status === 'succeeded' ? '全部步骤已完成' : '等待开始'
  cancel.disabled = ['succeeded', 'failed', 'cancelled'].includes(active.status)
  cancel.dataset.taskId = active.taskId || ''
  const resultByIndex = new Map((active.stepResults || []).map(item => [item.index, item]))
  const count = Math.max(total, Number(step?.total) || 0, resultByIndex.size)
  for (let index = 1; index <= count; index++) {
    const node = document.createElement('div')
    const result = resultByIndex.get(index)
    const isCurrent = Number(step?.index) === index && !['succeeded', 'failed', 'cancelled'].includes(active.status)
    node.className = `sequence-step ${result ? 'done' : isCurrent ? 'current' : ''}`
    const label = result ? '完成' : isCurrent ? '执行中' : index === 1 && active.status === 'accepted' ? '等待' : '未开始'
    node.textContent = `${index}. ${result?.skill || (isCurrent ? step.skill : '—')} · ${label}`
    if (result?.result?.error) node.title = result.result.error
    stepsHost.append(node)
  }
}

function renderConnection (connection) {
  if (!connection || typeof connection !== 'object') return
  connectionSnapshot = connection
  const host = $('#connection-host')
  const port = $('#connection-port')
  const version = $('#connection-version')
  const transport = $('#connection-transport')
  if (!dirty.has('connection-host')) host.value = connection.host ?? ''
  if (!dirty.has('connection-port')) port.value = connection.port ?? ''
  if (!dirty.has('connection-version')) version.value = connection.version ?? ''
  if (!dirty.has('connection-transport') && connection.transport) transport.value = connection.transport
  const switching = connection.switching === true
  const online = connection.online === true
  const chip = $('#connection-state-chip')
  chip.textContent = switching ? '正在切换' : online ? '已连接' : '未连接'
  chip.className = `connection-state-chip ${switching ? 'switching' : online ? 'online' : 'offline'}`
  const current = [connection.host, connection.port, connection.version, connection.transport].filter(value => value !== undefined && value !== null && value !== '').join(' · ')
  $('#connection-current').textContent = current ? `当前连接：${current}` : '当前连接：未配置'
  const feedback = $('#connection-feedback')
  if (connection.error) {
    feedback.textContent = `连接错误：${connection.error}`
    feedback.className = 'connection-feedback error'
  } else if (switching) {
    feedback.textContent = '正在等待目标服务器完成登录…'
    feedback.className = 'connection-feedback switching'
  } else {
    feedback.textContent = online ? '连接正常' : '当前处于离线状态'
    feedback.className = `connection-feedback ${online ? 'success' : ''}`
  }
  $('#connect-server').disabled = switching
  $('#reconnect-server').disabled = switching || !current
}

function validateConnectionForm () {
  const host = $('#connection-host').value.trim()
  const port = Number($('#connection-port').value)
  const version = $('#connection-version').value.trim()
  const transport = $('#connection-transport').value
  if (!host || host.length > 253 || /[\s/\\]/.test(host)) throw new Error('服务器地址不能为空，且不能包含空格或斜杠')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须是 1 到 65535 的整数')
  if (!version || version.length > 32 || /[\r\n]/.test(version)) throw new Error('Bedrock 版本不能为空或包含换行')
  if (!['raknet', 'nethernet', 'bedd'].includes(transport)) throw new Error('传输方式无效')
  return { host, port, version, transport }
}

async function changeConnection (payload, button) {
  button.disabled = true
  $('#connection-feedback').textContent = payload.action === 'reconnect' ? '正在重连当前服务器…' : '正在切换服务器…'
  $('#connection-feedback').className = 'connection-feedback switching'
  try {
    const result = await api('/connection', payload)
    for (const key of ['connection-host', 'connection-port', 'connection-version', 'connection-transport']) dirty.delete(key)
    if (result.connection) renderConnection(result.connection)
    notify(payload.action === 'reconnect' ? '重连请求已完成' : '服务器切换已完成')
    await poll()
  } catch (error) {
    $('#connection-feedback').textContent = `连接失败：${error.message}`
    $('#connection-feedback').className = 'connection-feedback error'
    notify(`服务器连接失败：${error.message}`, 'error')
  } finally { button.disabled = false }
}

function renderWorldTime (time) {
  const ticks = Number(time.timeOfDay)
  if (!Number.isFinite(ticks)) $('#game-time').textContent = '未提供'
  else {
    const clockTicks = ((ticks % 24000) + 24000) % 24000
    const minuteOfDay = Math.floor(((clockTicks + 6000) % 24000) / 1000 * 60)
    $('#game-time').textContent = `${String(Math.floor(minuteOfDay / 60)).padStart(2, '0')}:${String(minuteOfDay % 60).padStart(2, '0')}`
  }
  const raining = time.raining
  $('#weather').textContent = raining === true ? '降雨中' : raining === false ? '晴朗' : '天气未知'
  $('#weather-dot').classList.toggle('raining', raining === true)
}

function renderTaskSteps (task, progressEvent) {
  const host = $('#task-steps')
  if (!host) return
  host.replaceChildren()
  const steps = [
    { id: 'accepted', label: '接收' },
    { id: 'running', label: '执行' },
    { id: 'reported', label: '回报' }
  ]
  const current = task ? (progressEvent ? 1 : 0) : -1
  for (const [index, step] of steps.entries()) {
    const node = document.createElement('span')
    node.className = 'task-step'
    if (task && index < current) node.classList.add('done')
    if (task && index === current) node.classList.add('active')
    if (!task && index === steps.length - 1) node.classList.add('last')
    node.textContent = !task && index === steps.length - 1 ? '待命' : step.label
    host.append(node)
  }
}

function renderEnvironment (surroundings) {
  const host = $('#environment-list')
  const entities = Array.isArray(surroundings.entities) ? surroundings.entities : []
  const blocks = Array.isArray(surroundings.blocks) ? surroundings.blocks : []
  renderMinimap(surroundings)
  const rows = [
    ...entities.map(entity => ({ kind: 'entity', name: entity.type || entity.name || '未知实体', distance: entity.distance, position: entity.position, hostile: entity.hostile === true })),
    ...blocks.map(block => ({ kind: 'block', name: block.type || block.name || '未知方块', distance: block.distance, position: block.position, hostile: false }))
  ].sort((a, b) => Number(a.distance ?? Infinity) - Number(b.distance ?? Infinity))
  $('#environment-count').textContent = `${entities.length} 个实体 · ${blocks.length} 个方块`
  host.replaceChildren()
  if (!rows.length) {
    const empty = document.createElement('div')
    empty.className = 'empty-state'
    empty.textContent = '当前没有可显示的附近信息'
    host.append(empty)
    return
  }
  for (const item of rows) {
    const row = document.createElement('div')
    row.className = `environment-entry ${item.kind === 'entity' ? 'entity-entry' : 'block-entry'}${item.hostile ? ' hostile' : ''}`
    const icon = document.createElement('span')
    icon.className = 'environment-icon'
    icon.textContent = item.hostile ? '!' : item.kind === 'entity' ? '◉' : '▧'
    const content = document.createElement('div')
    content.className = 'environment-content'
    const title = document.createElement('b')
    title.textContent = item.name
    const meta = document.createElement('span')
    const distanceText = Number.isFinite(Number(item.distance)) ? `${number(Number(item.distance), 1)} 格` : '距离未知'
    const position = item.position
    const positionText = position && ['x', 'y', 'z'].every(key => Number.isFinite(Number(position[key]))) ? `${Math.round(position.x)}, ${Math.round(position.y)}, ${Math.round(position.z)}` : ''
    meta.textContent = [item.hostile ? '危险敌对生物' : item.kind === 'entity' ? '实体' : '方块', distanceText, positionText].filter(Boolean).join(' · ')
    content.append(title, meta)
    const distance = document.createElement('span')
    distance.className = 'environment-distance'
    distance.textContent = distanceText
    row.append(icon, content, distance)
    host.append(row)
  }
}

function renderMinimap (surroundings) {
  const canvas = $('#minimap')
  if (!canvas) return
  const context = canvas.getContext?.('2d')
  if (!context) return
  const width = canvas.width
  const height = canvas.height
  context.clearRect(0, 0, width, height)
  context.fillStyle = '#0d1512'
  context.fillRect(0, 0, width, height)
  context.strokeStyle = '#25372d'
  context.lineWidth = 1
  for (let i = 1; i < 8; i++) {
    const x = width * i / 8
    const y = height * i / 8
    context.beginPath(); context.moveTo(x, 0); context.lineTo(x, height); context.stroke()
    context.beginPath(); context.moveTo(0, y); context.lineTo(width, y); context.stroke()
  }
  context.strokeStyle = '#496c4f'
  context.beginPath(); context.moveTo(width / 2, 0); context.lineTo(width / 2, height); context.stroke()
  context.beginPath(); context.moveTo(0, height / 2); context.lineTo(width, height / 2); context.stroke()
  const center = { x: width / 2, y: height / 2 }
  const scale = Math.min(width, height) / 38
  const drawPoint = (x, y, color, label) => {
    context.fillStyle = color
    context.beginPath(); context.arc(x, y, label === '岁' ? 7 : 5, 0, Math.PI * 2); context.fill()
    context.fillStyle = '#d9e7dc'
    context.font = 'bold 12px sans-serif'
    context.textAlign = 'center'
    context.fillText(label, x, y - 10)
  }
  drawPoint(center.x, center.y, '#a9e99e', '岁')
  const entities = Array.isArray(surroundings.entities) ? surroundings.entities : []
  entities.forEach(entity => {
    const point = mapPoint(entity.position, origin, center, scale)
    if (!point) return
    drawPoint(point.x, point.y, entity.hostile ? '#e58d7c' : '#d0b375', entity.hostile ? '怪' : '生')
  })
  const blocks = Array.isArray(surroundings.blocks) ? surroundings.blocks : []
  const origin = state?.self?.position
  blocks.forEach(block => {
    const p = block.position
    if (!p || !origin) return
    const dx = Number(p.x) - Number(origin.x)
    const dz = Number(p.z) - Number(origin.z)
    if (!Number.isFinite(dx) || !Number.isFinite(dz)) return
    drawPoint(center.x + Math.max(-17, Math.min(17, dx)) * scale, center.y + Math.max(-17, Math.min(17, dz)) * scale, '#77b5d8', '方')
  })
  const players = Array.isArray(state?.players) ? state.players : []
  players.forEach(player => {
    const point = mapPoint(player.position, origin, center, scale)
    if (!point) return
    drawPoint(point.x, point.y, '#c790e8', String(player.name || '人').slice(0, 1))
  })
}

function mapPoint (position, origin, center, scale) {
  if (!position || !origin) return null
  const dx = Number(position.x) - Number(origin.x)
  const dz = Number(position.z) - Number(origin.z)
  if (!Number.isFinite(dx) || !Number.isFinite(dz)) return null
  return {
    x: center.x + Math.max(-17, Math.min(17, dx)) * scale,
    y: center.y + Math.max(-17, Math.min(17, dz)) * scale
  }
}

function renderInventory (inventory, held) {
  const query = $('#inventory-search')?.value.trim().toLocaleLowerCase() || ''
  const sort = $('#inventory-sort')?.value || 'count-desc'
  const allEntries = Object.entries(inventory)
  const entries = allEntries.filter(([name]) => `${name} ${shortName(name)}`.toLocaleLowerCase().includes(query))
  entries.sort((a, b) => sort === 'name-asc' ? a[0].localeCompare(b[0]) : sort === 'count-asc' ? Number(a[1]) - Number(b[1]) : Number(b[1]) - Number(a[1]))
  $('#inventory-total').textContent = `${entries.length} / ${allEntries.length} 种`
  $('#inventory-limit').textContent = `当前背包共 ${allEntries.length} 种物品，数量已按物品合并`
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
    const full = document.createElement('span')
    full.className = 'item-detail'
    full.textContent = `${name} · 数量 ${count}${name === held ? ' · 主手持有' : ''}`
    full.hidden = true
    row.append(icon, title, amount, full)
    row.tabIndex = 0
    row.setAttribute('role', 'button')
    row.setAttribute('aria-expanded', 'false')
    const toggle = () => {
      full.hidden = !full.hidden
      row.classList.toggle('expanded', !full.hidden)
      row.setAttribute('aria-expanded', String(!full.hidden))
    }
    row.addEventListener('click', toggle)
    row.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle() } })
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
    row.className = `chat-line ${item.direction === 'out' ? 'chat-out' : 'chat-in'}`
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
  eventSnapshot = events.slice(-100)
  $('#event-count').textContent = `${events.length} 条`
  renderFilteredEvents()
}

function eventCategory (type) {
  if (['hurt', 'death', 'respawned', 'recover', 'recovered', 'stuck', 'unstuck', 'unstuck-done'].includes(type)) return 'danger'
  if (String(type).startsWith('task-') || ['mine', 'craft', 'smelt', 'place', 'pickup', 'obtained', 'tossed', 'maintain'].includes(type)) return 'task'
  if (['decision-error', 'task-error', 'confirmation-needed', 'kicked', 'safety'].includes(type)) return 'error'
  return 'other'
}

function renderFilteredEvents () {
  const filter = $('#event-filter')?.value || 'all'
  const query = $('#event-search')?.value.trim().toLocaleLowerCase() || ''
  const recent = eventSnapshot.filter(event => {
    const category = eventCategory(event.type)
    const matchesCategory = filter === 'all' || category === filter || (filter === 'error' && category === 'danger')
    const matchesText = !query || JSON.stringify(event).toLocaleLowerCase().includes(query)
    return matchesCategory && matchesText
  }).slice(-50).reverse()
  const key = JSON.stringify({ recent, filter, query })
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
  for (const event of recent) {
    const row = document.createElement('details')
    row.className = `event-details event-${String(event.type || 'log').replace(/[^a-z0-9-]/gi, '')}`
    const summary = document.createElement('summary')
    summary.className = 'event-row'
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
    summary.append(icon, body, time)
    const raw = document.createElement('pre')
    raw.className = 'event-json'
    raw.textContent = JSON.stringify(event, null, 2)
    row.append(summary, raw)
    host.append(row)
  }
}

function setInputValue (id, value, key) {
  if (dirty.has(key)) return
  const input = $(`#${id}`)
  if (input) input.value = value ?? ''
}
function renderControls (control) {
  if (!dirty.has('admins')) $('#admins-list').value = (control.admins || (control.owner ? [control.owner] : [])).join(', ')
  if (!dirty.has('confirmationMode')) $('#confirmation-mode').value = control.confirmationMode || 'admins'
  setInputValue('poll-ms', control.pollMs ?? 0, 'pollMs')
  setInputValue('command-prefix', control.prefix ?? '', 'prefix')
  setInputValue('base-url', control.baseUrl ?? '', 'baseUrl')
  setInputValue('model-name', control.model ?? '', 'model')
  setInputValue('api-protocol', control.apiProtocol ?? 'auto', 'apiProtocol')
  setInputValue('player-mode', control.players ?? 'off', 'players')
  setInputValue('keyword-rules', JSON.stringify(control.keywords || [], null, 2), 'keywords')
  setInputValue('system-prompt', control.systemPrompt || '', 'systemPrompt')
  for (const checkbox of $$('[data-skill]')) if (!dirty.has('skills')) checkbox.checked = (control.skills || SKILLS).includes(checkbox.dataset.skill)
  const mcp = $('#mcp-enabled')
  if (mcp) {
    if (!dirty.has('mcpEnabled')) mcp.checked = control.mcpEnabled === true
    mcp.disabled = false
    $('#mcp-status').textContent = control.mcpAvailable ? `已启动 · ${control.mcpTransport || 'MCP'}` : '传输关闭'
    mcp.closest('.mcp-toggle')?.classList.remove('unavailable')
    const transport = $('#mcp-transport')
    if (transport) {
      transport.disabled = control.mcpTransport === 'stdio'
      transport.textContent = control.mcpTransport === 'stdio' ? 'MCP stdio 已启动' : control.mcpAvailable ? '停止 MCP HTTP' : '启动 MCP HTTP'
    }
    if (!mcpConnectionLoaded) refreshMcpConnection().catch(() => {})
  }
  const model = $('#model-status')
  model.replaceChildren()
  const led = document.createElement('span')
  led.className = `status-led ${control.modelReady ? 'ready' : 'not-ready'}`
  const text = document.createElement('span')
  text.textContent = control.modelReady
    ? `AI 已配置 · ${control.model || '模型已就绪'}${control.apiKeyConfigured ? ' · 密钥已设置' : ' · 未设置密钥'}`
    : '尚未配置 AI 接口，脚本模式可正常使用'
  model.append(led, text)
  $('#unsaved-dot').hidden = dirty.size === 0
}

async function poll () {
  try {
    const data = await api('/state')
    renderState(data)
    await pollTasks()
    $('#connection-dot').classList.remove('offline')
    $('#connection-text').textContent = data.control?.paused ? 'AI 决策已暂停' : '机器人已连接'
  } catch (error) {
    $('#connection-dot').classList.add('offline')
    $('#connection-text').textContent = '控制服务未连接'
    $('#hero-task').textContent = '等待服务启动'
    if (!state) notify(`无法读取机器人状态：${error.message}`, 'error')
  }
}

async function pollTasks () {
  try {
    const data = await api('/tasks')
    renderSequenceTasks(data.tasks)
  } catch {
    renderSequenceTasks([])
  }
}

async function loadRuntimeEditor () {
  try {
    const data = await api('/runtime')
    $('#memory-text').value = data.memory.text || ''
    $('#memory-revision').value = data.memory.revision
    $('#memory-status').textContent = data.memory.truncated ? '内容较长，只显示末尾部分' : `已读取 · ${data.memory.bytes} 字节`
    $('#persona-text').value = data.persona.text || ''
    $('#persona-revision').value = data.persona.revision
    $('#persona-status').textContent = data.persona.truncated ? '内容较长，只显示末尾部分' : `已读取 · ${data.persona.bytes} 字节`
    renderRuntimeSkills(data.skills || [])
  } catch (error) {
    $('#memory-status').textContent = `读取失败 · ${error.message}`
    $('#persona-status').textContent = `读取失败 · ${error.message}`
    notify('读取人格、记忆或技能失败：' + error.message, 'error')
  }
}

$('#memory-load').addEventListener('click', loadRuntimeEditor)
$('#memory-save').addEventListener('click', async () => {
  const status = $('#memory-status')
  try {
    const result = await api('/memory', { mode: 'replace', text: $('#memory-text').value, expectedRevision: $('#memory-revision').value })
    $('#memory-revision').value = result.revision
    status.textContent = `已保存 · ${result.bytes} 字节${result.backup ? ' · 已创建备份' : ''}`
    notify('AI 长期记忆已保存')
  } catch (error) {
    status.textContent = error.message
    notify('保存记忆失败：' + error.message, 'error')
  }
})
$('#persona-load').addEventListener('click', loadRuntimeEditor)
$('#persona-save').addEventListener('click', async () => {
  const status = $('#persona-status')
  try {
    const result = await api('/persona', { text: $('#persona-text').value, expectedRevision: $('#persona-revision').value })
    $('#persona-revision').value = result.revision
    status.textContent = `已保存 · ${result.bytes} 字节${result.backup ? ' · 已创建备份' : ''}`
    notify('AI 人格文件已保存')
  } catch (error) {
    status.textContent = error.message
    notify('保存人格失败：' + error.message, 'error')
  }
})
$('#runtime-skill-save').addEventListener('click', async () => {
  const status = $('#runtime-skill-status')
  try {
    const definition = JSON.parse($('#runtime-skill-json').value)
    const result = await api('/skills', { definition })
    status.textContent = `已热加载 · ${result.skill.name} · ${result.skill.kind}`
    notify('技能已保存并热加载')
    await poll()
  } catch (error) {
    status.textContent = error.message
    notify('技能保存失败：' + error.message, 'error')
  }
})

async function refreshMcpConnection () {
  const details = $('#mcp-connection')
  if (!details) return
  const status = await api('/mcp', { action: 'status' })
  mcpConnectionLoaded = true
  const visible = status.running && typeof status.url === 'string'
  details.hidden = !visible
  $('#mcp-url').textContent = visible ? status.url : ''
  const noAuth = status.noAuth === true
  $('#mcp-auth-label').textContent = noAuth ? '认证' : 'Bearer token'
  $('#mcp-token').textContent = visible ? noAuth ? '免密（仅本机）' : status.token : ''
}

$('#mcp-transport').addEventListener('click', async () => {
  const button = $('#mcp-transport')
  button.disabled = true
  try {
    const started = !String(state?.control?.mcpTransport || '').split('+').includes('http')
    await api('/mcp', { action: started ? 'start-http' : 'stop-http' })
    mcpConnectionLoaded = false
    await poll()
    await refreshMcpConnection()
    notify(started ? 'MCP HTTP 已启动，仅监听本机' : 'MCP HTTP 已停止')
  } catch (error) { notify(`MCP 设置失败：${error.message}`, 'error') } finally { button.disabled = false }
})
$('#mcp-copy').addEventListener('click', async () => {
  const authLabel = $('#mcp-auth-label').textContent
  const auth = authLabel === 'Bearer token' ? `\nBearer ${$('#mcp-token').textContent}` : `\n${$('#mcp-token').textContent}`
  const text = `${$('#mcp-url').textContent}${auth}`
  try {
    await navigator.clipboard.writeText(text)
    notify('MCP 地址和令牌已复制')
  } catch { notify('无法访问剪贴板，请手动复制', 'error') }
})

async function sendCommand (text, { forceAi = false } = {}) {
  if (!text.trim() || sending) return
  sending = true
  try {
    await api('/command', { text: text.trim(), ...(forceAi ? { forceAi: true } : {}) })
    notify(forceAi ? '已交给 AI 处理' : '指令已发送')
    await poll()
  } catch (error) { notify(`发送失败：${error.message}`, 'error') } finally { sending = false }
}

function collectConfig ({ includeApiKey = false } = {}) {
  const rawPoll = Number($('#poll-ms').value)
  if (!Number.isInteger(rawPoll) || rawPoll < 0 || rawPoll > 3600000 || (rawPoll > 0 && rawPoll < 1000)) throw new Error('轮询间隔须为 0 或 1000 到 3600000 毫秒')
  let keywords
  try { keywords = JSON.parse($('#keyword-rules').value || '[]') } catch { throw new Error('关键词规则必须是有效 JSON') }
  if (!Array.isArray(keywords)) throw new Error('关键词规则必须是数组')
  for (const rule of keywords) if (!rule || typeof rule.match !== 'string' || typeof rule.command !== 'string') throw new Error('每条关键词规则需要 match 和 command 字段')
  const config = {
    admins: $('#admins-list').value.split(',').map(name => name.trim()).filter(Boolean),
    confirmationMode: $('#confirmation-mode').value,
    mode: $('input[name="mode"]:checked')?.value || 'script',
    pollMs: rawPoll,
    prefix: $('#command-prefix').value,
    baseUrl: $('#base-url').value.trim(),
    model: $('#model-name').value.trim(),
    apiProtocol: $('#api-protocol').value,
    players: $('#player-mode').value,
    keywords,
    systemPrompt: $('#system-prompt').value,
    skills: $$('[data-skill]:checked').map(input => input.dataset.skill),
    mcpEnabled: $('#mcp-enabled')?.checked === true
  }
  const apiKey = $('#api-key').value
  if (includeApiKey && apiKey) config.apiKey = apiKey
  return config
}

async function saveConfig ({ includeApiKey = false } = {}) {
  try {
    const config = collectConfig({ includeApiKey })
    const button = $('#save-config')
    button.disabled = true
    await api('/config', config)
    if (includeApiKey) $('#api-key').value = ''
    dirty.delete('mode')
    dirty.delete('admins')
    dirty.delete('confirmationMode')
    dirty.delete('pollMs')
    dirty.delete('prefix')
    dirty.delete('baseUrl')
    dirty.delete('model')
    dirty.delete('players')
    dirty.delete('keywords')
    dirty.delete('systemPrompt')
    dirty.delete('skills')
    dirty.delete('mcpEnabled')
    if (includeApiKey) dirty.delete('apiKey')
    $('#unsaved-dot').hidden = dirty.size === 0
    notify('设置已即时应用')
    await poll()
    return true
  } catch (error) {
    notify(`设置未能应用：${error.message}`, 'error')
    return false
  } finally { $('#save-config').disabled = false }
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
$('#chat-ai-button').addEventListener('click', () => {
  const input = $('#chat-input')
  const value = input.value.trim()
  if (!value) return notify('请先写下要问 AI 的内容', 'error')
  input.value = ''
  sendCommand(value, { forceAi: true })
})
$('#refresh-button').addEventListener('click', poll)
$('#save-config').addEventListener('click', () => saveConfig({ includeApiKey: true }))
$('#connect-server').addEventListener('click', () => {
  try {
    const connection = validateConnectionForm()
    if (!window.confirm('切换服务器会断开当前连接并取消正在执行的任务。确定继续吗？')) return
    changeConnection({ action: 'connect', ...connection }, $('#connect-server'))
  } catch (error) { notify(error.message, 'error') }
})
$('#reconnect-server').addEventListener('click', () => {
  if (!window.confirm('将重连当前服务器，当前任务可能会中断。确定继续吗？')) return
  changeConnection({ action: 'reconnect' }, $('#reconnect-server'))
})
$('#test-ai').addEventListener('click', async () => {
  const button = $('#test-ai')
  const result = $('#test-ai-result')
  button.disabled = true
  result.textContent = '正在发送一次 AI 测试请求…这可能产生一次模型 API 用量。'
  result.classList.remove('error', 'success')
  try {
    if (!await saveConfig({ includeApiKey: true })) throw new Error('设置未能应用，测试请求没有发送')
    const data = await api('/test-ai', {})
    result.textContent = `测试通过 · ${data.model || '模型'} · 返回 action=${data.action || '未知'}`
    result.classList.add('success')
  } catch (error) {
    result.textContent = `测试失败 · ${error.message}`
    result.classList.add('error')
  } finally { button.disabled = false }
})
$('#pause-button').addEventListener('click', () => sendCommand(state?.control?.paused ? 'ai resume' : 'ai pause'))
$('#follow-button').addEventListener('click', () => {
  const player = $('#player-select').value
  if (player) sendCommand(`follow "${player.replaceAll('"', '')}"`)
  else notify('请先选择一位玩家', 'error')
})
$('#cancel-sequence').addEventListener('click', async () => {
  const button = $('#cancel-sequence')
  const taskId = button.dataset.taskId
  if (!taskId || button.disabled) return
  if (!window.confirm('确定取消当前顺序任务吗？已完成的步骤不会回滚。')) return
  button.disabled = true
  try {
    await api('/task', { action: 'cancel', taskId })
    notify('顺序任务已请求取消')
    await pollTasks()
  } catch (error) {
    notify(`取消失败：${error.message}`, 'error')
  } finally {
    await pollTasks()
  }
})
$('input[name="mode"]').closest('.mode-option').parentElement.addEventListener('change', event => {
  if (event.target.matches('input[name="mode"]')) { changed('mode'); clearTimeout(configTimer); configTimer = setTimeout(saveConfig, 100) }
})
for (const input of $$('[data-config]')) {
  input.addEventListener('input', () => changed(input.dataset.config))
  input.addEventListener('change', () => changed(input.dataset.config))
}
$('#admins-list').addEventListener('input', () => changed('admins'))
$('#confirmation-mode').addEventListener('change', () => changed('confirmationMode'))
$$('[data-skill]').forEach(input => input.addEventListener('change', () => changed('skills')))
$('#inventory-search').addEventListener('input', () => renderInventory(inventorySnapshot, state?.self?.held))
$('#inventory-sort').addEventListener('change', () => renderInventory(inventorySnapshot, state?.self?.held))
$('#event-search').addEventListener('input', renderFilteredEvents)
$('#event-filter').addEventListener('change', renderFilteredEvents)
$('#api-key').addEventListener('input', () => {
  dirty.add('apiKey')
  $('#unsaved-dot').hidden = false
})
for (const input of [$('#connection-host'), $('#connection-port'), $('#connection-version'), $('#connection-transport')]) {
  input.addEventListener('input', () => { dirty.add(input.id); renderConnection(connectionSnapshot || {}) })
  input.addEventListener('change', () => { dirty.add(input.id); renderConnection(connectionSnapshot || {}) })
}
$('#poll-ms').addEventListener('blur', () => { dirty.delete('pollMs'); poll() })
function setActiveTab (tab) {
  const allowed = ['overview', 'inventory', 'nearby', 'events', 'settings', 'memory']
  const active = allowed.includes(tab) ? tab : 'overview'
  document.body.dataset.activeTab = active
  for (const button of $$('.tab-button')) {
    const selected = button.dataset.tab === active
    button.classList.toggle('active', selected)
    button.setAttribute('aria-selected', String(selected))
  }
  try { window.localStorage.setItem('bedboo-panel-tab', active) } catch {}
  if (active === 'memory') loadRuntimeEditor()
}
for (const button of $$('.tab-button')) button.addEventListener('click', () => setActiveTab(button.dataset.tab))
setActiveTab((() => { try { return window.localStorage.getItem('bedboo-panel-tab') } catch { return 'overview' } })())
window.addEventListener('focus', poll)
poll()
setInterval(poll, 1500)
