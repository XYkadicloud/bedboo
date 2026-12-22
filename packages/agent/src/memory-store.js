'use strict'

const fs = require('node:fs/promises')
const { constants: fsConstants } = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const MAX_BYTES = 64 * 1024
const DEFAULT_READ_LIMIT = 8000
const MAX_READ_LIMIT = MAX_BYTES
const SECRET_PATTERNS = [
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|authorization)\s*[:=]\s*["']?[^\s"'`]{8,}/i,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/i,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b/
]

function revisionOf (text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

function memorySearchTerms (query) {
  const normalized = query.toLocaleLowerCase().normalize('NFKC')
  const terms = new Set(normalized.match(/[\p{L}\p{N}_-]{2,}/gu) ?? [])
  for (const run of normalized.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    for (let index = 0; index < run.length - 1; index++) terms.add(run.slice(index, index + 2))
  }
  return [...terms]
}

class MemoryStore {
  constructor (file, { maxBytes = MAX_BYTES, initialText = '# 岁夏长期记忆\n\n', sectionTitle = '记忆更新' } = {}) {
    if (typeof file !== 'string' || !file.trim()) throw new Error('memory file path is required')
    if (!Number.isInteger(maxBytes) || maxBytes < 1024 || maxBytes > MAX_BYTES) throw new Error('memory maxBytes must be 1024..65536')
    this.file = path.resolve(file)
    this.maxBytes = maxBytes
    this.initialText = this._validateText(initialText, { allowEmpty: true })
    if (typeof sectionTitle !== 'string' || !sectionTitle.trim() || sectionTitle.length > 80) throw new Error('sectionTitle must be non-empty text up to 80 characters')
    this.sectionTitle = sectionTitle.trim()
    this._writeQueue = Promise.resolve()
  }

  async read ({ query, limit = DEFAULT_READ_LIMIT } = {}) {
    if (query !== undefined && (typeof query !== 'string' || query.length > 500)) throw new Error('memory query must be text up to 500 characters')
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_READ_LIMIT) throw new Error(`memory read limit must be 1..${MAX_READ_LIMIT} characters`)
    const fullText = await this._readText()
    const revision = revisionOf(fullText)
    let text = fullText
    let matches = null
    if (query?.trim()) {
      const needle = query.trim().toLocaleLowerCase()
      const lines = fullText.split(/\r?\n/)
      matches = []
      const terms = memorySearchTerms(query)
      const exact = []
      const scored = []
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index].toLocaleLowerCase()
        if (line.includes(needle)) exact.push({ index, score: terms.length + 1 })
        else {
          const score = terms.reduce((total, term) => total + Number(line.includes(term)), 0)
          if (score > 0) scored.push({ index, score })
        }
      }
      const selected = exact.length ? exact : scored.sort((a, b) => b.score - a.score || a.index - b.index).slice(0, 40)
      selected.sort((a, b) => a.index - b.index)
      const seen = new Set()
      for (const item of selected) {
        const from = Math.max(0, item.index - 1)
        const to = Math.min(lines.length, item.index + 2)
        const key = `${from}:${to}`
        if (seen.has(key)) continue
        seen.add(key)
        matches.push({ line: item.index + 1, text: lines.slice(from, to).join('\n'), score: item.score })
      }
      if (matches.length) text = matches.map(item => `第 ${item.line} 行\n${item.text}`).join('\n---\n')
      else text = ''
    }
    const truncated = text.length > limit
    if (truncated) text = text.slice(-limit)
    return { text, revision, bytes: Buffer.byteLength(fullText, 'utf8'), truncated, ...(matches ? { matches: matches.map(item => ({ ...item })) } : {}) }
  }

  async ensure () {
    await fs.mkdir(path.dirname(this.file), { recursive: true })
    try {
      await fs.writeFile(this.file, this.initialText, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      return true
    } catch (error) {
      if (error.code === 'EEXIST') return false
      throw new Error(`cannot initialize memory file ${this.file}: ${error.message}`, { cause: error })
    }
  }

  async append (text, { expectedRevision } = {}) {
    const addition = this._validateText(text)
    return this._enqueueWrite(async () => {
      const current = await this._readText()
      const currentRevision = revisionOf(current)
      this._checkRevision(expectedRevision, currentRevision)
      const section = `${current && !current.endsWith('\n') ? '\n' : ''}\n## ${this.sectionTitle} · ${new Date().toISOString()}\n\n${addition}\n`
      return this._commit(current + section)
    })
  }

  async replace (text, { expectedRevision } = {}) {
    const replacement = this._validateText(text, { allowEmpty: true })
    return this._enqueueWrite(async () => {
      const current = await this._readText()
      const currentRevision = revisionOf(current)
      this._checkRevision(expectedRevision, currentRevision)
      return this._commit(replacement)
    })
  }

  _validateText (text, { allowEmpty = false } = {}) {
    if (typeof text !== 'string' || (!allowEmpty && !text.trim()) || text.includes('\0')) throw new Error('memory text must be non-empty plain text without NUL bytes')
    if (SECRET_PATTERNS.some(pattern => pattern.test(text))) throw new Error('memory text appears to contain a credential; secrets must not be stored in memory.md')
    if (Buffer.byteLength(text, 'utf8') > this.maxBytes) throw new Error(`memory text exceeds ${this.maxBytes} bytes`)
    return text.replace(/\r\n/g, '\n')
  }

  _checkRevision (expectedRevision, actualRevision) {
    if (expectedRevision !== undefined && expectedRevision !== actualRevision) {
      const error = new Error('memory changed since it was read; reload before saving')
      error.code = 'REVISION_CONFLICT'
      throw error
    }
  }

  _enqueueWrite (operation) {
    const result = this._writeQueue.then(operation, operation)
    this._writeQueue = result.catch(() => {})
    return result
  }

  async _readText () {
    try {
      const text = await fs.readFile(this.file, 'utf8')
      if (Buffer.byteLength(text, 'utf8') > this.maxBytes) throw new Error(`memory file exceeds ${this.maxBytes} bytes`)
      return text
    } catch (error) {
      if (error.code === 'ENOENT') return ''
      throw new Error(`cannot read memory file ${this.file}: ${error.message}`, { cause: error })
    }
  }

  async _commit (text) {
    if (Buffer.byteLength(text, 'utf8') > this.maxBytes) throw new Error(`memory file would exceed ${this.maxBytes} bytes`)
    const directory = path.dirname(this.file)
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
    const backup = `${this.file}.${stamp}.${process.pid}.${crypto.randomUUID()}.bak`
    const temporary = `${this.file}.${process.pid}.${crypto.randomUUID()}.tmp`
    let handle
    let backupPath = null
    try {
      await fs.mkdir(directory, { recursive: true })
      try {
        await fs.copyFile(this.file, backup, fsConstants.COPYFILE_EXCL)
        backupPath = backup
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      handle = await fs.open(temporary, 'wx', 0o600)
      await handle.writeFile(text, 'utf8')
      await handle.sync()
      await handle.close()
      handle = null
      await fs.rename(temporary, this.file)
      return { text, revision: revisionOf(text), bytes: Buffer.byteLength(text, 'utf8'), backup: backupPath }
    } catch (error) {
      await handle?.close().catch(() => {})
      await fs.unlink(temporary).catch(() => {})
      throw new Error(`cannot write memory file ${this.file}: ${error.message}`, { cause: error })
    }
  }
}

module.exports = { MemoryStore, revisionOf, MAX_BYTES, DEFAULT_READ_LIMIT, MAX_READ_LIMIT }
