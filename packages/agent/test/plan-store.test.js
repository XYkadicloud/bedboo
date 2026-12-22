'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { TaskPlanStore } = require('../src/plan-store')

async function temporaryStore (t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bedboo-plan-store-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  return { directory, store: new TaskPlanStore(path.join(directory, 'plans.json')) }
}

const plan = {
  name: 'collect wood',
  description: '收集 16 个橡木原木',
  steps: [
    { skill: 'obtain', args: { item: 'oak_log', count: 16 } },
    { skill: 'deposit', args: { items: ['oak_log'], position: { x: 12, y: 64, z: -4 } } }
  ]
}

describe('TaskPlanStore', () => {
  it('lists, gets, saves and deletes persistent validated plans', async t => {
    const { store } = await temporaryStore(t)
    assert.deepEqual(await store.list(), [])
    assert.equal(await store.get('collect wood'), null)

    const saved = await store.save(plan)
    assert.deepEqual(saved, plan)
    assert.deepEqual(await store.get('collect wood'), plan)
    assert.deepEqual(await store.list(), [plan])

    const reopened = new TaskPlanStore(store.file)
    assert.deepEqual(await reopened.get('collect wood'), plan)
    assert.equal(await reopened.delete('collect wood'), true)
    assert.equal(await reopened.delete('collect wood'), false)
    assert.deepEqual(await store.list(), [])
  })

  it('replaces a plan with the same name and isolates returned objects', async t => {
    const { store } = await temporaryStore(t)
    const first = await store.save(plan)
    first.steps[0].args.count = 1
    assert.equal((await store.get('collect wood')).steps[0].args.count, 16)

    const updated = { ...plan, description: '收集 8 个橡木原木', steps: [{ skill: 'obtain', args: { item: 'oak_log', count: 8 } }] }
    await Promise.all([store.save(updated), store.save(plan)])
    assert.deepEqual(await store.list(), [plan])
  })

  it('rejects arbitrary fields, invalid skills and invalid skill arguments', async t => {
    const { store } = await temporaryStore(t)
    await assert.rejects(store.save({ ...plan, source: 'javascript' }), /unsupported field/)
    await assert.rejects(store.save({ ...plan, steps: [{ skill: 'eval', args: {} }] }), /steps\[0\].*invalid skill/)
    await assert.rejects(store.save({ ...plan, steps: [{ skill: 'goto', args: { x: 1, y: 64.5, z: 2 } }] }), /steps\[0\].*goto\.y/)
    await assert.rejects(store.save({ ...plan, steps: [{ skill: 'obtain', args: { item: 'oak_log', count: 641, code: 'x' } }] }), /steps\[0\].*not allowed/)
    await assert.rejects(store.save({ ...plan, steps: [{ skill: 'stop', args: {}, callback: 'x' }] }), /steps\[0\].*only skill and args/)
    await assert.rejects(store.save({ ...plan, steps: [{ skill: 'stop', args: {} }, plan.steps[0]] }), /stop must be the final step/)
  })

  it('requires a bounded description, name and one to 32 steps', async t => {
    const { store } = await temporaryStore(t)
    await assert.rejects(store.save({ ...plan, name: '  ' }), /plan name/)
    await assert.rejects(store.save({ ...plan, description: 'x'.repeat(501) }), /description/)
    await assert.rejects(store.save({ ...plan, steps: [] }), /1\.\.32/)
    await assert.rejects(store.save({ ...plan, steps: Array(33).fill(plan.steps[0]) }), /1\.\.32/)
  })

  it('reports malformed persisted JSON without overwriting the file', async t => {
    const { directory, store } = await temporaryStore(t)
    const invalid = '{broken'
    await fs.writeFile(store.file, invalid)
    await assert.rejects(store.list(), /contains invalid JSON/)
    await assert.rejects(store.save(plan), /contains invalid JSON/)
    assert.equal(await fs.readFile(store.file, 'utf8'), invalid)
    assert.deepEqual(await fs.readdir(directory), ['plans.json'])
  })
})
