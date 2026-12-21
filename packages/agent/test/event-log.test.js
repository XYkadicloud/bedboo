'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createEventLog } = require('../src/event-log')

describe('JSONL event log', () => {
  it('creates parent directories and appends parseable events in order', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bedboo-event-log-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const file = path.join(root, 'nested', 'events.ndjson')
    const log = createEventLog({ file })
    await Promise.all([
      log.write({ type: 'task-start', task: 1 }),
      log.write({ type: 'task-end', task: 1, ok: true })
    ])
    await log.close()
    const events = (await fs.readFile(file, 'utf8')).trim().split('\n').map(JSON.parse)
    assert.deepEqual(events, [{ type: 'task-start', task: 1 }, { type: 'task-end', task: 1, ok: true }])
  })

  it('rotates an existing log before the next entry exceeds the size bound', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bedboo-event-log-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const file = path.join(root, 'events.ndjson')
    const log = createEventLog({ file, maxBytes: 1024 })
    await log.write({ content: 'a'.repeat(700) })
    await log.write({ content: 'b'.repeat(700) })
    await log.close()
    const files = await fs.readdir(root)
    const archive = files.find(name => name.startsWith('events.ndjson.'))
    assert.ok(archive)
    assert.match(await fs.readFile(path.join(root, archive), 'utf8'), /"content":"a+/)
    assert.match(await fs.readFile(file, 'utf8'), /"content":"b+/)
  })
})
