'use strict'

function normalizeProtocol (protocol) {
  const value = protocol ?? 'auto'
  if (!['auto', 'chat', 'responses'].includes(value)) throw new Error('apiProtocol must be auto, chat or responses')
  return value
}

function protocolFor (baseUrl, apiProtocol) {
  const protocol = normalizeProtocol(apiProtocol)
  if (protocol !== 'auto') return protocol
  return /\/responses\/?$/i.test(baseUrl) ? 'responses' : 'chat'
}

function endpointFor (baseUrl, protocol) {
  let url
  try { url = new URL(baseUrl) } catch { throw new Error('AI baseUrl must be a valid HTTP(S) URL') }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('AI baseUrl must use HTTP or HTTPS')
  if (url.username || url.password || url.search || url.hash) throw new Error('AI baseUrl must not contain credentials, query or fragment')

  let path = url.pathname.replace(/\/+$/, '')
  const requestedPath = protocol === 'responses' ? '/responses' : '/chat/completions'
  const otherPath = protocol === 'responses' ? '/chat/completions' : '/responses'
  if (path.endsWith(requestedPath)) return url.toString().replace(/\/$/, '')
  if (path.endsWith(otherPath)) path = path.slice(0, -otherPath.length)
  url.pathname = (path || '') + requestedPath
  return url.toString()
}

function outputText (body, protocol) {
  if (typeof body?.output_text === 'string' && body.output_text.trim()) return body.output_text
  if (protocol === 'chat') {
    const content = body?.choices?.[0]?.message?.content
    if (typeof content === 'string' && content.trim()) return content
    if (Array.isArray(content)) {
      const text = content.map(part => part?.text).filter(value => typeof value === 'string').join('')
      if (text.trim()) return text
    }
    return null
  }
  const text = body?.output?.flatMap(item => item?.type === 'message' && Array.isArray(item.content)
    ? item.content.filter(part => part?.type === 'output_text' || part?.type === 'text').map(part => part.text)
    : []).filter(value => typeof value === 'string').join('')
  return text?.trim() ? text : null
}

async function requestModel ({ baseUrl, apiKey = '', model, apiProtocol = 'auto', system, user, signal }) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) throw new Error('AI baseUrl is required')
  if (typeof model !== 'string' || !model.trim()) throw new Error('AI model is required')
  if (typeof system !== 'string' || typeof user !== 'string') throw new Error('AI system and user prompts must be strings')
  if (typeof fetch !== 'function') throw new Error('当前 Node 没有 fetch')
  const protocol = protocolFor(baseUrl.trim(), apiProtocol)
  const endpoint = endpointFor(baseUrl.trim(), protocol)
  const headers = { 'content-type': 'application/json' }
  if (typeof apiKey === 'string' && apiKey) headers.authorization = 'Bearer ' + apiKey
  const body = protocol === 'responses'
    ? {
        model: model.trim(),
        instructions: system,
        input: user,
        max_output_tokens: 1600,
        text: { format: { type: 'json_object' } }
      }
    : {
        model: model.trim(),
        temperature: 0,
        max_tokens: 1600,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }]
      }
  const response = await fetch(endpoint, { method: 'POST', headers, signal, body: JSON.stringify(body) })
  if (!response.ok) throw new Error('AI HTTP ' + response.status)
  let result
  try { result = await response.json() } catch { throw new Error('AI response is not valid JSON') }
  const text = outputText(result, protocol)
  if (!text) throw new Error('AI response has no content')
  return text
}

module.exports = { requestModel, endpointFor, protocolFor, outputText }
