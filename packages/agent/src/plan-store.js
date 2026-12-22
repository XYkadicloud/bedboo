'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { validateDecision } = require('./ai')

const MAX_STEPS = 32
const NAME_MAX_LENGTH = 64
const DESCRIPTION_MAX_LENGTH = 500

function plainObject (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validatePlanName (value) {
  if (typeof value !== 'string') throw new Error('plan name must be text')
  const name = value.trim()
  if (!name || name.length > NAME_MAX_LENGTH || /[\r\n\0]/.test(name)) {
    throw new Error(`plan name must contain 1..${NAME_MAX_LENGTH} single-line characters`)
  }
  return name
}

function validatePlan (value) {
  if (!plainObject(value)) throw new Error('plan must be an object')
  if (Object.keys(value).some(key => !['name', 'description', 'steps'].includes(key))) {
    throw new Error('plan contains an unsupported field')
  }

  const name = validatePlanName(value.name)
  if (typeof value.description !== 'string' || value.description.length > DESCRIPTION_MAX_LENGTH || /[\0]/.test(value.description)) {
    throw new Error(`plan description must be text up to ${DESCRIPTION_MAX_LENGTH} characters`)
  }
  if (!Array.isArray(value.steps) || value.steps.length < 1 || value.steps.length > MAX_STEPS) {
    throw new Error(`plan steps must contain 1..${MAX_STEPS} steps`)
  }

  const steps = value.steps.map((step, index) => {
    if (!plainObject(step) || Object.keys(step).some(key => !['skill', 'args'].includes(key))) {
      throw new Error(`plan steps[${index}] must contain only skill and args`)
    }
    if (typeof step.skill !== 'string' || !plainObject(step.args)) {
      throw new Error(`plan steps[${index}] requires a skill name and args object`)
    }
    try {
      const decision = validateDecision({ action: 'skill', skill: step.skill, args: step.args })
      return { skill: decision.skill, args: decision.args }
    } catch (error) {
      throw new Error(`plan steps[${index}] is invalid: ${error.message}`, { cause: error })
    }
  })
  const stopAt = steps.findIndex(step => step.skill === 'stop')
  if (stopAt >= 0 && stopAt !== steps.length - 1) throw new Error('stop must be the final step in a task plan')

  return { name, description: value.description, steps }
}

class TaskPlanStore {
  constructor (file) {
    if (typeof file !== 'string' || !file.trim()) throw new Error('task plan store file path is required')
    this.file = path.resolve(file)
    this._writeQueue = Promise.resolve()
  }

  async list () {
    return (await this._read()).map(plan => structuredClone(plan))
  }

  async get (name) {
    const key = validatePlanName(name)
    const plan = (await this._read()).find(item => item.name === key)
    return plan ? structuredClone(plan) : null
  }

  async save (value) {
    const plan = validatePlan(value)
    return this._enqueueWrite(async () => {
      const plans = await this._read()
      const index = plans.findIndex(item => item.name === plan.name)
      if (index < 0) plans.push(plan)
      else plans[index] = plan
      await this._write(plans)
      return structuredClone(plan)
    })
  }

  async delete (name) {
    const key = validatePlanName(name)
    return this._enqueueWrite(async () => {
      const plans = await this._read()
      const remaining = plans.filter(item => item.name !== key)
      if (remaining.length === plans.length) return false
      await this._write(remaining)
      return true
    })
  }

  _enqueueWrite (operation) {
    const result = this._writeQueue.then(operation, operation)
    this._writeQueue = result.catch(() => {})
    return result
  }

  async _read () {
    let text
    try {
      text = await fs.readFile(this.file, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw new Error(`cannot read task plan store ${this.file}: ${error.message}`, { cause: error })
    }

    let stored
    try {
      stored = JSON.parse(text)
    } catch (error) {
      throw new Error(`task plan store ${this.file} contains invalid JSON: ${error.message}`, { cause: error })
    }
    if (!Array.isArray(stored)) throw new Error(`task plan store ${this.file} must contain a JSON array`)

    const names = new Set()
    return stored.map((value, index) => {
      let plan
      try {
        plan = validatePlan(value)
      } catch (error) {
        throw new Error(`task plan store ${this.file} entry ${index} is invalid: ${error.message}`, { cause: error })
      }
      if (names.has(plan.name)) throw new Error(`task plan store ${this.file} contains duplicate plan name '${plan.name}'`)
      names.add(plan.name)
      return plan
    })
  }

  async _write (plans) {
    const directory = path.dirname(this.file)
    const temporary = `${this.file}.${process.pid}.${randomUUID()}.tmp`
    let handle
    try {
      await fs.mkdir(directory, { recursive: true })
      handle = await fs.open(temporary, 'wx', 0o600)
      await handle.writeFile(JSON.stringify(plans, null, 2) + '\n', 'utf8')
      await handle.sync()
      await handle.close()
      handle = null
      await fs.rename(temporary, this.file)
    } catch (error) {
      await handle?.close().catch(() => {})
      await fs.unlink(temporary).catch(() => {})
      throw new Error(`cannot write task plan store ${this.file}: ${error.message}`, { cause: error })
    }
  }
}

module.exports = { TaskPlanStore, validatePlan, validatePlanName, MAX_STEPS }
