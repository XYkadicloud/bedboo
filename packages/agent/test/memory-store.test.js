'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { MemoryStore } = require('../src/memory-store')

async function temporaryStore (t, options) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bedboo-memory-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  return { directory, store: new MemoryStore(path.join(directory, 'memory.md'), options) }
}

describe('MemoryStore', () => {
  it('creates a starter memory file and reads it with a stable revision', async t => {
    const { store } = await temporaryStore(t)
    assert.equal(await store.ensure(), true)
    assert.equal(await store.ensure(), false)

    const first = await store.read()
    const second = await store.read()
    assert.match(first.text, /^# .*长期记忆/)
    assert.equal(first.revision, second.revision)
    assert.equal(first.bytes, Buffer.byteLength(first.text, 'utf8'))
  })

  it('appends timestamped notes, searches matching lines and keeps bounded output', async t => {
    const { store } = await temporaryStore(t)
    await store.ensure()
    const saved = await store.append('常用箱子在坐标 12 64 -4，专门存原木。')
    assert.equal(saved.bytes > 0, true)

    const found = await store.read({ query: '原木', limit: 300 })
    assert.match(found.text, /坐标 12 64 -4/)
    assert.equal(found.matches.length, 1)
    assert.equal((await store.read({ query: '没有该内容' })).text, '')
    assert.equal((await store.read({ limit: 8 })).text.length, 8)
  })

  it('rejects stale revisions and serializes concurrent writes', async t => {
    const { store } = await temporaryStore(t)
    await store.ensure()
    const initial = await store.read()
    const results = await Promise.allSettled([
      store.append('主人指定了箱子', { expectedRevision: initial.revision }),
      store.append('过期写入', { expectedRevision: initial.revision })
    ])
    assert.equal(results.filter(item => item.status === 'fulfilled').length, 1)
    const rejected = results.find(item => item.status === 'rejected')
    assert.equal(rejected.reason.code, 'REVISION_CONFLICT')
    assert.match((await store.read()).text, /主人指定了箱子/)
    assert.doesNotMatch((await store.read()).text, /过期写入/)
  })

  it('backs up before replacing, rejects unsafe data and enforces the file size cap', async t => {
    const { directory, store } = await temporaryStore(t, { maxBytes: 1024 })
    await store.ensure()
    const initial = await store.read()
    const replaced = await store.replace('# 岁夏长期记忆\n\n只跟随岁夏。', { expectedRevision: initial.revision })
    assert.ok(replaced.backup)
    assert.equal(await fs.readFile(replaced.backup, 'utf8'), '# 岁夏长期记忆\n\n')
    await assert.rejects(store.append('包含\0空字节'), /without NUL/)
    await assert.rejects(store.append('password = "test-secret-only"'), /credential/)
    await assert.rejects(store.replace('太长'.repeat(600)), /exceeds/)
    assert.equal((await fs.readdir(directory)).some(file => file.endsWith('.tmp')), false)
  })
})
