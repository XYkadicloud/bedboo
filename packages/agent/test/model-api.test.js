'use strict'

const assert = require('node:assert/strict')
const http = require('node:http')
const { describe, it } = require('node:test')
const { requestModel, endpointFor, protocolFor, outputText } = require('../src/model-api')

describe('model API adapter', () => {
  it('chooses a protocol from auto mode and normalizes full or base URLs', () => {
    assert.equal(protocolFor('https://api.example/v1', 'auto'), 'chat')
    assert.equal(protocolFor('https://api.example/v1/responses', 'auto'), 'responses')
    assert.equal(endpointFor('https://api.example/v1', 'chat'), 'https://api.example/v1/chat/completions')
    assert.equal(endpointFor('https://api.example/v1/chat/completions', 'chat'), 'https://api.example/v1/chat/completions')
    assert.equal(endpointFor('https://api.example/v1/chat/completions', 'responses'), 'https://api.example/v1/responses')
    assert.equal(endpointFor('https://api.example/v1/responses/', 'responses'), 'https://api.example/v1/responses')
    assert.throws(() => endpointFor('file:///tmp/model', 'chat'), /HTTP or HTTPS/)
  })

  it('sends a Chat Completions request and extracts its JSON decision text', async () => {
    let received
    const server = await createMockServer((request, body, response) => {
      received = { url: request.url, authorization: request.headers.authorization, body }
      response.end(JSON.stringify({ choices: [{ message: { content: '{"action":"wait"}' } }] }))
    })
    try {
      const text = await requestModel({
        baseUrl: `http://127.0.0.1:${server.address().port}/v1/`,
        apiKey: 'local-test-secret',
        model: 'test-model',
        system: 'system prompt',
        user: 'user prompt'
      })
      assert.equal(text, '{"action":"wait"}')
      assert.equal(received.url, '/v1/chat/completions')
      assert.equal(received.authorization, 'Bearer local-test-secret')
      assert.equal(received.body.model, 'test-model')
      assert.deepEqual(received.body.response_format, { type: 'json_object' })
      assert.deepEqual(received.body.messages, [
        { role: 'system', content: 'system prompt' },
        { role: 'user', content: 'user prompt' }
      ])
    } finally { await closeServer(server) }
  })

  it('sends Responses API fields and reads output_text or nested message content', async () => {
    let received
    const server = await createMockServer((request, body, response) => {
      received = { url: request.url, body }
      response.end(JSON.stringify({
        output: [{ type: 'message', content: [{ type: 'output_text', text: '{"action":"chat","say":"你好"}' }] }]
      }))
    })
    try {
      const text = await requestModel({
        baseUrl: `http://127.0.0.1:${server.address().port}/v1/responses`,
        model: 'codex-compatible-model',
        apiProtocol: 'auto',
        system: 'system prompt',
        user: 'user prompt'
      })
      assert.equal(text, '{"action":"chat","say":"你好"}')
      assert.equal(received.url, '/v1/responses')
      assert.equal(received.body.instructions, 'system prompt')
      assert.equal(received.body.input, 'user prompt')
      assert.deepEqual(received.body.text, { format: { type: 'json_object' } })
      assert.equal('messages' in received.body, false)
    } finally { await closeServer(server) }
    assert.equal(outputText({ output_text: 'direct text' }, 'responses'), 'direct text')
  })

  it('does not expose response bodies that could contain secrets in HTTP errors', async () => {
    const server = await createMockServer((request, body, response) => {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end('{"error":"secret-echo"}')
    })
    try {
      await assert.rejects(requestModel({
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        model: 'test-model',
        system: 'system',
        user: 'user'
      }), error => error.message === 'AI HTTP 401' && !error.message.includes('secret-echo'))
    } finally { await closeServer(server) }
  })
})

async function createMockServer (handler) {
  const server = http.createServer((request, response) => {
    let text = ''
    request.setEncoding('utf8')
    request.on('data', chunk => { text += chunk })
    request.on('end', () => handler(request, JSON.parse(text), response))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return server
}

function closeServer (server) {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}
