'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')

function createEventLog ({ file, maxBytes = 8 * 1024 * 1024, onError = () => {} } = {}) {
  if (typeof file !== 'string' || !file.trim()) throw new Error('event log file is required')
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024) throw new Error('maxBytes must be at least 1024')
  const filename = path.resolve(file)
  let pending = Promise.resolve()
  let failure = null
  let closed = false
  let archiveSequence = 0

  async function append (event) {
    const line = Buffer.from(JSON.stringify(event) + '\n')
    await fs.mkdir(path.dirname(filename), { recursive: true })
    let size = 0
    try { size = (await fs.stat(filename)).size } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (size > 0 && size + line.length > maxBytes) {
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
      let archive
      do {
        archive = filename + '.' + stamp + (archiveSequence++ ? '.' + archiveSequence : '')
        try { await fs.access(archive) } catch (error) { if (error.code === 'ENOENT') break; throw error }
      } while (true)
      await fs.rename(filename, archive)
    }
    await fs.appendFile(filename, line)
  }

  return {
    file: filename,
    write (event) {
      if (closed) return Promise.reject(new Error('event log is closed'))
      pending = pending.then(async () => {
        if (failure) return
        try { await append(event) } catch (error) {
          failure = error
          try { onError(error) } catch {}
        }
      })
      return pending
    },
    async close () {
      closed = true
      await pending
      if (failure) throw failure
    }
  }
}

module.exports = { createEventLog }
