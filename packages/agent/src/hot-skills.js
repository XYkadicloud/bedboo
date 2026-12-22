'use strict'

const { EventEmitter } = require('node:events')
const fs = require('node:fs/promises')
const path = require('node:path')
const crypto = require('node:crypto')

const MAX_DEFINITIONS = 64
const MAX_FILE_BYTES = 128 * 1024
const NAME_PATTERN = /^[a-z][a-z0-9_-]{1,47}$/
const DEFINITION_KEYS = new Set(['name', 'description', 'parameters', 'steps'])
const SCHEMA_KEYS = new Set(['type', 'description', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems'])

function recordObject (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateName (value) {
  if (typeof value !== 'string' || !NAME_PATTERN.test(value) || value === '__proto__') throw new Error('技能名必须以小写字母开头，只能包含小写字母、数字、_ 或 -，长度为2到48')
  return value
}

function safeSchema (schema, depth = 0) {
  if (!recordObject(schema) || depth > 8) throw new Error('parameters 必须是深度不超过8层的 JSON Schema 对象')
  if (Object.keys(schema).some(key => !SCHEMA_KEYS.has(key))) throw new Error('技能参数 schema 含不支持的字段')
  const allowedTypes = ['object', 'string', 'integer', 'number', 'boolean', 'array']
  if (!allowedTypes.includes(schema.type)) throw new Error('技能参数 schema type 无效')
  const out = { type: schema.type }
  if (schema.description !== undefined) {
    if (typeof schema.description !== 'string' || schema.description.length > 240) throw new Error('schema description 最多240字符')
    out.description = schema.description
  }
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || schema.enum.length < 1 || schema.enum.length > 64 || schema.enum.some(item => !['string', 'number', 'boolean'].includes(typeof item))) throw new Error('schema enum 无效')
    out.enum = [...schema.enum]
  }
  if (schema.type === 'object') {
    if (!recordObject(schema.properties) || Object.keys(schema.properties).length > 64) throw new Error('object schema properties 无效')
    if (schema.additionalProperties !== false) throw new Error('object schema 必须禁止 additionalProperties')
    const properties = {}
    for (const [key, child] of Object.entries(schema.properties)) {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key)) throw new Error('技能参数名无效')
      properties[key] = safeSchema(child, depth + 1)
    }
    if (!Array.isArray(schema.required) || schema.required.some(key => typeof key !== 'string' || !Object.hasOwn(properties, key)) || new Set(schema.required).size !== schema.required.length) throw new Error('object schema required 无效')
    out.properties = properties
    out.required = [...schema.required]
    out.additionalProperties = false
  } else if (schema.type === 'array') {
    if (!Number.isInteger(schema.minItems ?? 0) || !Number.isInteger(schema.maxItems) || (schema.minItems ?? 0) < 0 || schema.maxItems < 1 || schema.maxItems > 100 || schema.minItems > schema.maxItems) throw new Error('array schema 必须指定有效的 minItems/maxItems (最多100)')
    out.minItems = schema.minItems ?? 0
    out.maxItems = schema.maxItems
    out.items = safeSchema(schema.items, depth + 1)
  } else if (schema.type === 'string') {
    if (!Number.isInteger(schema.maxLength) || schema.maxLength < 1 || schema.maxLength > 1000 || (schema.minLength !== undefined && (!Number.isInteger(schema.minLength) || schema.minLength < 0 || schema.minLength > schema.maxLength))) throw new Error('string schema 必须有 maxLength 1..1000')
    out.maxLength = schema.maxLength
    out.minLength = schema.minLength ?? 0
  } else if (['integer', 'number'].includes(schema.type)) {
    if (!Number.isFinite(schema.minimum) || !Number.isFinite(schema.maximum) || Math.abs(schema.minimum) > 1e12 || Math.abs(schema.maximum) > 1e12 || schema.minimum > schema.maximum) throw new Error('number schema 必须有有限的 minimum/maximum')
    out.minimum = schema.minimum
    out.maximum = schema.maximum
  }
  return out
}

function validateValue (schema, value, label = 'args') {
  if (schema.enum && !schema.enum.includes(value)) throw new Error(`${label} 必须是允许的选项之一`)
  if (schema.type === 'object') {
    if (!recordObject(value)) throw new Error(`${label} 必须是对象`)
    for (const key of Object.keys(value)) if (!Object.hasOwn(schema.properties, key)) throw new Error(`${label}.${key} 不允许`)
    for (const key of schema.required) if (!Object.hasOwn(value, key)) throw new Error(`${label}.${key} 必填`)
    const out = {}
    for (const [key, child] of Object.entries(schema.properties)) if (Object.hasOwn(value, key)) out[key] = validateValue(child, value[key], `${label}.${key}`)
    return out
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems) throw new Error(`${label} 数量超出允许范围`)
    return value.map((item, index) => validateValue(schema.items, item, `${label}[${index}]`))
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string' || value.length < schema.minLength || value.length > schema.maxLength || /[\0\r\n]/.test(value)) throw new Error(`${label} 字符串长度或内容无效`)
    return value
  }
  if (schema.type === 'integer') {
    if (!Number.isInteger(value) || value < schema.minimum || value > schema.maximum) throw new Error(`${label} 必须是范围内的整数`)
    return value
  }
  if (schema.type === 'number') {
    if (!Number.isFinite(value) || value < schema.minimum || value > schema.maximum) throw new Error(`${label} 必须是范围内的数字`)
    return value
  }
  if (typeof value !== 'boolean') throw new Error(`${label} 类型无效`)
  return value
}

function substitute (value, args) {
  if (Array.isArray(value)) return value.map(item => substitute(item, args))
  if (!recordObject(value)) return value
  if (Object.keys(value).length === 1 && typeof value.$param === 'string') {
    if (!Object.hasOwn(args, value.$param)) throw new Error(`步骤引用了不存在的参数 ${value.$param}`)
    return structuredClone(args[value.$param])
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, args)]))
}

class HotSkillRegistry extends EventEmitter {
  constructor ({ directory, validateBuiltin, builtinNames = [] } = {}) {
    super()
    if (typeof directory !== 'string' || !directory.trim()) throw new Error('hot skill directory is required')
    if (typeof validateBuiltin !== 'function') throw new Error('validateBuiltin callback is required')
    this.directory = path.resolve(directory)
    this.validateBuiltin = validateBuiltin
    this.builtinNames = new Set(builtinNames)
    this.skills = new Map()
    this.skillSources = new Map()
    this.watcher = null
    this.timer = null
    this._writeQueue = Promise.resolve()
  }

  has (name) { return this.skills.has(name) }

  get (name) { return this.skills.get(name) ?? null }

  list () {
    return [...this.skills.values()].map(({ name, description, parameters, kind, revision, dangerous }) => ({ name, description, parameters: structuredClone(parameters), kind, revision, dangerous }))
  }

  validateArgs (name, value) {
    const skill = this.skills.get(name)
    if (!skill) throw new Error('热添加技能不存在 ' + name)
    return validateValue(skill.parameters, value)
  }

  validateDefinition (definition) {
    const skill = this._normalizeDeclaration(definition)
    return {
      name: skill.name,
      description: skill.description,
      parameters: structuredClone(skill.parameters),
      steps: structuredClone(skill.steps)
    }
  }

  resolveSteps (name, args) {
    const skill = this.skills.get(name)
    if (!skill || skill.kind !== 'declarative') throw new Error('只有声明式热技能可以展开为内置步骤')
    const validated = validateValue(skill.parameters, args)
    return skill.steps.map((step, index) => {
      const resolved = { skill: step.skill, args: substitute(step.args, validated) }
      if (!this.builtinNames.has(resolved.skill)) throw new Error(`技能 ${name} 步骤 ${index + 1} 不是内置技能`)
      resolved.args = this.validateBuiltin(resolved.skill, resolved.args)
      return resolved
    })
  }

  async save (definition) {
    const skill = this._normalizeDeclaration(definition)
    return this._enqueue(async () => {
      await fs.mkdir(this.directory, { recursive: true })
      const filename = path.join(this.directory, skill.name + '.json')
      await this._backup(filename)
      await this._atomicWrite(filename, JSON.stringify({ name: skill.name, description: skill.description, parameters: skill.parameters, steps: skill.steps }, null, 2) + '\n')
      await this.reload()
      const created = this.get(skill.name)
      this.emit('changed', { action: 'saved', skill: this._public(created) })
      return this._public(created)
    })
  }

  async reload () {
    await fs.mkdir(this.directory, { recursive: true })
    const names = await fs.readdir(this.directory)
    const candidates = names.filter(file => file.endsWith('.json') || file.endsWith('.cjs')).sort().slice(0, MAX_DEFINITIONS)
    const errors = []
    const candidatePaths = new Set(candidates.map(filename => path.join(this.directory, filename)))
    for (const [name, source] of this.skillSources) {
      if (!candidatePaths.has(source)) {
        this.skillSources.delete(name)
        this.skills.delete(name)
      }
    }
    for (const filename of candidates) {
      const absolute = path.join(this.directory, filename)
      try {
        const stat = await fs.stat(absolute)
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error('文件不是普通文件或超出大小上限')
        let definition
        if (filename.endsWith('.json')) definition = JSON.parse(await fs.readFile(absolute, 'utf8'))
        else {
          delete require.cache[require.resolve(absolute)]
          definition = require(absolute)
        }
        const record = filename.endsWith('.json') ? this._normalizeDeclaration(definition) : this._normalizePlugin(definition)
        const otherSource = this.skillSources.get(record.name)
        if (otherSource && otherSource !== absolute) throw new Error(`技能名 ${record.name} 已由 ${path.basename(otherSource)} 定义`)
        for (const [oldName, source] of this.skillSources) {
          if (source === absolute && oldName !== record.name) {
            this.skillSources.delete(oldName)
            this.skills.delete(oldName)
          }
        }
        this.skills.set(record.name, { ...record, revision: crypto.createHash('sha256').update(await fs.readFile(absolute)).digest('hex') })
        this.skillSources.set(record.name, absolute)
      } catch (error) {
        errors.push({ file: filename, error: error.message })
      }
    }
    const result = { skills: this.list(), errors }
    this.emit('reloaded', result)
    return result
  }

  async startWatching () {
    if (this.watcher) return this
    await fs.mkdir(this.directory, { recursive: true })
    this.watcher = require('node:fs').watch(this.directory, { persistent: false }, () => {
      clearTimeout(this.timer)
      this.timer = setTimeout(() => {
        this.reload().catch(error => this.emit('reload-error', { error: error.message }))
      }, 300)
      this.timer.unref?.()
    })
    this.watcher.on('error', error => this.emit('reload-error', { error: error.message }))
    return this
  }

  close () {
    clearTimeout(this.timer)
    this.timer = null
    this.watcher?.close()
    this.watcher = null
  }

  _normalizeDeclaration (value) {
    if (!recordObject(value) || Object.keys(value).some(key => !DEFINITION_KEYS.has(key))) throw new Error('声明式技能只允许 name、description、parameters、steps')
    const name = validateName(value.name)
    if (this.builtinNames.has(name)) throw new Error('不能覆盖内置技能')
    if (typeof value.description !== 'string' || !value.description.trim() || value.description.length > 500) throw new Error('技能 description 必须为1到500字符')
    const parameters = safeSchema(value.parameters)
    if (parameters.type !== 'object') throw new Error('技能 parameters 根节点必须是 object')
    if (!Array.isArray(value.steps) || value.steps.length < 1 || value.steps.length > 32) throw new Error('技能 steps 必须包含1到32个步骤')
    const steps = value.steps.map((step, index) => {
      if (!recordObject(step) || Object.keys(step).some(key => !['skill', 'args'].includes(key)) || typeof step.skill !== 'string' || !this.builtinNames.has(step.skill) || !recordObject(step.args)) throw new Error(`技能步骤 ${index + 1} 无效`)
      const checkReferences = value => {
        if (Array.isArray(value)) return value.forEach(checkReferences)
        if (!recordObject(value)) return
        if (Object.keys(value).length === 1 && typeof value.$param === 'string') {
          if (!Object.hasOwn(parameters.properties, value.$param)) throw new Error(`技能步骤引用了未声明参数 ${value.$param}`)
          return
        }
        for (const child of Object.values(value)) checkReferences(child)
      }
      checkReferences(step.args)
      return { skill: step.skill, args: structuredClone(step.args) }
    })
    return { name, description: value.description.trim(), parameters, steps, kind: 'declarative', dangerous: false }
  }

  _normalizePlugin (value) {
    if (!recordObject(value) || Object.keys(value).some(key => !new Set([...DEFINITION_KEYS, 'run', 'dangerous']).has(key))) throw new Error('本地插件字段无效')
    const name = validateName(value.name)
    if (this.builtinNames.has(name)) throw new Error('不能覆盖内置技能')
    if (typeof value.run !== 'function') throw new Error('本地插件必须导出 run(bot, args) 函数')
    if (typeof value.description !== 'string' || !value.description.trim() || value.description.length > 500) throw new Error('技能 description 必须为1到500字符')
    const parameters = safeSchema(value.parameters)
    if (parameters.type !== 'object') throw new Error('技能 parameters 根节点必须是 object')
    return { name, description: value.description.trim(), parameters, kind: 'javascript', dangerous: true, run: value.run }
  }

  _public (value) {
    return { name: value.name, description: value.description, parameters: structuredClone(value.parameters), kind: value.kind, revision: value.revision, dangerous: value.dangerous }
  }

  async _backup (filename) {
    try {
      await fs.access(filename)
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
      await fs.copyFile(filename, `${filename}.${stamp}.${process.pid}.bak`, require('node:fs').constants.COPYFILE_EXCL)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  async _atomicWrite (filename, contents) {
    const temporary = `${filename}.${process.pid}.${crypto.randomUUID()}.tmp`
    let handle
    try {
      handle = await fs.open(temporary, 'wx', 0o600)
      await handle.writeFile(contents, 'utf8')
      await handle.sync()
      await handle.close()
      handle = null
      await fs.rename(temporary, filename)
    } catch (error) {
      await handle?.close().catch(() => {})
      await fs.unlink(temporary).catch(() => {})
      throw error
    }
  }

  _enqueue (operation) {
    const result = this._writeQueue.then(operation, operation)
    this._writeQueue = result.catch(() => {})
    return result
  }
}

module.exports = { HotSkillRegistry, safeSchema, validateValue, substitute, NAME_PATTERN }
