'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { HotSkillRegistry } = require('../src/hot-skills')

const definition = {
  name: 'store_wood',
  description: '收集木头并存入指定箱子',
  parameters: {
    type: 'object',
    properties: {
      item: { type: 'string', minLength: 1, maxLength: 80 },
      count: { type: 'integer', minimum: 1, maximum: 640 },
      x: { type: 'integer', minimum: -30000000, maximum: 30000000 },
      y: { type: 'integer', minimum: -64, maximum: 320 },
      z: { type: 'integer', minimum: -30000000, maximum: 30000000 }
    },
    required: ['item', 'count', 'x', 'y', 'z'],
    additionalProperties: false
  },
  steps: [
    { skill: 'obtain', args: { item: { $param: 'item' }, count: { $param: 'count' } } },
    { skill: 'deposit', args: { items: [{ $param: 'item' }], position: { x: { $param: 'x' }, y: { $param: 'y' }, z: { $param: 'z' } } } }
  ]
}

async function createRegistry (t, builtinNames = ['obtain', 'deposit']) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bedboo-hot-skills-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const registry = new HotSkillRegistry({
    directory,
    builtinNames,
    validateBuiltin (skill, args) {
      assert.ok(builtinNames.includes(skill))
      if (skill === 'obtain') {
        assert.equal(typeof args.item, 'string')
        assert.ok(Number.isInteger(args.count) && args.count > 0 && args.count <= 640)
      }
      if (skill === 'deposit') {
        assert.ok(Array.isArray(args.items))
        for (const coordinate of Object.values(args.position)) assert.ok(Number.isInteger(coordinate))
      }
      return structuredClone(args)
    }
  })
  t.after(() => registry.close())
  return { directory, registry }
}

async function until (predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail('hot skill directory change was not observed')
}

describe('HotSkillRegistry', () => {
  it('saves and expands a validated declarative skill without restarting', async t => {
    const { registry } = await createRegistry(t)
    const saved = await registry.save(definition)
    assert.equal(saved.name, 'store_wood')
    assert.equal(saved.kind, 'declarative')
    assert.equal(registry.has('store_wood'), true)
    assert.deepEqual(registry.resolveSteps('store_wood', { item: 'oak_log', count: 16, x: 4, y: 64, z: -3 }), [
      { skill: 'obtain', args: { item: 'oak_log', count: 16 } },
      { skill: 'deposit', args: { items: ['oak_log'], position: { x: 4, y: 64, z: -3 } } }
    ])
    assert.throws(() => registry.validateArgs('store_wood', { item: 'oak_log', count: 0, x: 4, y: 64, z: -3 }), /范围内的整数/)
  })

  it('hot reloads valid edits and removes deleted skills', async t => {
    const { directory, registry } = await createRegistry(t)
    await registry.save(definition)
    const updated = { ...definition, description: '存入木头' }
    await fs.writeFile(path.join(directory, 'store_wood.json'), JSON.stringify(updated))
    const reloaded = await registry.reload()
    assert.equal(reloaded.errors.length, 0)
    assert.equal(registry.get('store_wood').description, '存入木头')
    await fs.unlink(path.join(directory, 'store_wood.json'))
    await registry.reload()
    assert.equal(registry.has('store_wood'), false)
  })

  it('keeps the last valid version after a broken edit, then removes it when its file is deleted', async t => {
    const { directory, registry } = await createRegistry(t)
    await registry.save(definition)
    await fs.writeFile(path.join(directory, 'store_wood.json'), '{invalid')
    const broken = await registry.reload()
    assert.equal(broken.errors.length, 1)
    assert.equal(registry.has('store_wood'), true)
    assert.equal(registry.get('store_wood').description, definition.description)
    await fs.unlink(path.join(directory, 'store_wood.json'))
    await registry.reload()
    assert.equal(registry.has('store_wood'), false)
  })

  it('rejects built-in names, unsafe schemas, invalid references and duplicate names', async t => {
    const { directory, registry } = await createRegistry(t)
    await assert.rejects(registry.save({ ...definition, name: 'obtain' }), /不能覆盖内置技能/)
    await assert.rejects(registry.save({ ...definition, parameters: { type: 'object', properties: {}, required: [], additionalProperties: true } }), /additionalProperties/)
    await assert.rejects(registry.save({ ...definition, steps: [{ skill: 'obtain', args: { item: { $param: 'missing' } } }] }), /未声明参数/)
    await fs.writeFile(path.join(directory, 'one.json'), JSON.stringify(definition))
    await fs.writeFile(path.join(directory, 'two.json'), JSON.stringify({ ...definition, description: '重复' }))
    const loaded = await registry.reload()
    assert.equal(loaded.skills.length, 1)
    assert.equal(loaded.errors.length, 1)
  })

  it('loads trusted local JavaScript plugins as dangerous runtime skills', async t => {
    const { directory, registry } = await createRegistry(t)
    const plugin = {
      name: 'local_helper',
      description: '本地可信插件',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      run: 'function (bot) { return { ok: Boolean(bot) } }'
    }
    await fs.writeFile(path.join(directory, 'local_helper.cjs'), `module.exports = { name: ${JSON.stringify(plugin.name)}, description: ${JSON.stringify(plugin.description)}, parameters: ${JSON.stringify(plugin.parameters)}, run: ${plugin.run} }`)
    await registry.reload()
    assert.equal(registry.get('local_helper').dangerous, true)
    assert.equal(registry.get('local_helper').run({ test: true }).ok, true)
  })

  it('hot-loads a file written while the watcher is active', async t => {
    const { directory, registry } = await createRegistry(t)
    await registry.startWatching()
    await fs.writeFile(path.join(directory, 'collect_nearby.json'), JSON.stringify({
      name: 'collect_nearby',
      description: '捡取附近掉落物',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      steps: [{ skill: 'obtain', args: { item: 'stick', count: 1 } }]
    }))
    await until(() => registry.has('collect_nearby'))
    assert.equal(registry.get('collect_nearby').kind, 'declarative')
  })
})
