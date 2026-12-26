import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRelay } from '../lib/relay.mjs'
import { checkpointPrompt } from '../lib/native.mjs'

const message = (role, content) => ({ type: 'message', role, content })
const longLog = 'START\n' + 'a'.repeat(10000) + '\nERROR failure in src/app.ts\n' + 'b'.repeat(10000) + '\nEND'
const input = [
  message('system', 'system-only'), message('user', 'original goal'),
  { type: 'reasoning', encrypted_content: 'sealed' },
  { type: 'function_call', call_id: 'old', name: 'test', arguments: '{}' },
  { type: 'function_call_output', call_id: 'old', output: longLog },
  message('developer', 'developer-only'), message('user', 'correction'), message('assistant', 'changed lib/file.js'),
  message('user', 'continue'), { type: 'custom_tool_call', call_id: 'new', name: 'check', input: 'test' },
  { type: 'custom_tool_call_output', call_id: 'new', output: 'test ok' }, message('assistant', 'recent'),
  message('user', 'current request'),
]
const original = { model: 'gpt-test', input, stream: true, tools: [{ type: 'custom', name: 'check' }] }
const limit = res => res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'context_length_exceeded' } }))
const done = res => res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: {"type":"response.completed"}\n\n')

async function setup(t, upstream, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-summary-'))
  const calls = []
  const server = createServer(async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const part of req) raw += part
    const body = JSON.parse(raw)
    calls.push({ body, headers: req.headers })
    upstream(res, calls.length)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = '127.0.0.1:' + server.address().port
  const relay = createRelay({ upstreamBase: 'http://' + addr + '/pirten', port: 0, stateFile: join(dir, 'sessions.json'),
    ...options })
  t.after(async () => {
    await relay.close()
    server.close()
    server.closeAllConnections()
    await rm(dir, { recursive: true, force: true })
  })
  const { port } = await relay.start()
  const url = 'http://127.0.0.1:' + port
  const send = (body = original, signal) => fetch(url + '/v1/responses', { method: 'POST', signal,
    headers: { authorization: 'Bearer upstream-only', session_id: 'fixture-session', 'content-type': 'application/json' },
    body: JSON.stringify(body) })
  return { calls, relay, send, health: () => fetch(url + '/health').then(r => r.json()) }
}

const checkpointMessage = message('user', [{ type: 'input_text', text: checkpointPrompt }])
const checkpoint = {
  ...original, input: [...input, checkpointMessage],
  tools: [], tool_choice: 'auto', parallel_tool_calls: false,
}

test('Magpie checkpoints stream locally before media, sessions and upstream requests', async t => {
  const mediaConverter = { convertBody: () => assert.fail('checkpoint must not process media') }
  const f = await setup(t, done, { mediaConverter })
  const res = await f.send(checkpoint)
  assert.match(res.headers.get('content-type'), /text\/event-stream/)
  const events = (await res.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
  const text = events.find(e => e.type === 'response.output_text.delta').delta
  assert.match(text, /original goal/)
  assert.match(text, /current request/)
  assert.doesNotMatch(text, /CONTEXT CHECKPOINT|sealed|system-only|developer-only/)
  assert.equal(events.at(-1).type, 'response.completed')
  assert.equal(events.at(-1).response.output[0].content[0].text, text)
  const json = await (await f.send({ ...checkpoint, stream: false })).json()
  assert.equal(json.output[0].content[0].text, text)
  assert.equal(f.calls.length, 0)
  const health = await f.health()
  assert.equal(health.nativeCompactions, 2)
  assert.equal(health.requests, 2)
  assert.equal(health.sessions, 0)
  assert.equal(health.attempts, 0)
  assert.equal(health.active, 0)
  assert.doesNotMatch(JSON.stringify(health), /original goal|current request|CONTEXT CHECKPOINT/)
})

test('quoted prompts, ordinary tools and non-final markers are not checkpoints', async t => {
  const f = await setup(t, done)
  const prompts = [
    { ...checkpoint, input: [...input, message('user', [{ type: 'input_text', text: checkpointPrompt + ' Explain this.' }])] },
    { ...checkpoint, tools: original.tools },
    { ...checkpoint, input: [...checkpoint.input, message('user', 'continue')] },
    { ...checkpoint, input: [...input, { ...checkpointMessage, role: 'developer' }] },
  ]
  for (const body of prompts) await (await f.send(body)).text()
  assert.deepEqual(f.calls.map(c => c.body), prompts)
  assert.equal(f.relay.status.nativeCompactions, 0)
})

test('an empty checkpoint fails locally without leaking history or contacting upstream', async t => {
  const f = await setup(t, done)
  const res = await f.send({ ...checkpoint, input: [input[0], checkpointMessage] })
  assert.equal(res.status, 400)
  assert.doesNotMatch(await res.text(), /system-only/)
  assert.equal(f.calls.length, 0)
  assert.equal(f.relay.status.nativeCompactions, 0)
})

test('summaryMode off leaves the original compaction model request intact', async t => {
  const f = await setup(t, done, { summaryMode: 'off' })
  await (await f.send(checkpoint)).text()
  assert.deepEqual(f.calls.map(c => c.body), [checkpoint])
  assert.equal(f.relay.status.nativeCompactions, 0)
})

test('default recovery is local and keeps the full recent tool exchange', async t => {
  const f = await setup(t, (res, n) => n === 1 ? limit(res) : done(res))
  const reply = await f.send()
  assert.equal(reply.status, 200)
  assert.match(await reply.text(), /response.completed/)
  assert.deepEqual(f.calls.map(c => c.body.model), ['gpt-test', 'gpt-test'])
  const [first, retry] = f.calls
  assert.deepEqual(first.body, original)
  assert.equal(f.relay.status.summaryMode, 'local')
  assert.equal(retry.headers.session_id, first.headers.session_id)
  assert.equal(retry.headers.authorization, 'Bearer upstream-only')
  assert.deepEqual(retry.body.tools, original.tools)
  assert.deepEqual(retry.body.input.slice(-5), input.slice(-5))
  assert.deepEqual(retry.body.input.filter(x => ['system','developer','user'].includes(x.role)), input.filter(x => ['system','developer','user'].includes(x.role)))
  const text = JSON.stringify(retry.body.input)
  assert.match(text, /START.*ERROR failure in src\/app.ts.*END.*changed lib\/file.js/)
  assert.doesNotMatch(text, /sealed|a{500}/)
  assert.ok(text.length < 3000)
  const health = await f.health()
  assert.equal(health.localSummaries, 1)
  assert.equal(health.retries, 1)
  assert.doesNotMatch(JSON.stringify(health) + await readFile(f.relay.stateFile, 'utf8'), /fixture-session|src\/app.ts|upstream-only|current request/)
})

const event = obj => 'data: ' + JSON.stringify(obj) + '\n\n'
const started = event({ type: 'response.created', response: { output: [] } })
const failed = event({ type: 'response.failed', response: { error: { code: 'context_length_exceeded' } } })
const sse = (res, text) => res.writeHead(200, { 'content-type': 'text/event-stream' }).end(text)

const sessionLimit = 'pirten: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）'
const sessionError = { error: { code: 'invalid_request_error', message: sessionLimit + ' (HTTP 400, invalid_request_error)',
  type: 'invalid_request_error' }, status: 400, type: 'error' }
const wrapped = inner => JSON.stringify({ error: { message: JSON.stringify(inner), codexErrorInfo: 'other' }, willRetry: false })

test('explicit session limits pass through as text, JSON and SSE with or without a checkpoint', async t => {
  for (const [status, wire] of [
    [400, sessionLimit], [400, JSON.stringify(sessionError)], [400, wrapped(sessionError)],
    [400, JSON.stringify({ error: { code: 'context_length_exceeded', message: sessionLimit } })],
    [400, JSON.stringify({ error: { code: 'context_length_exceeded', message: '当前会话已达 100 轮上限' } })],
    [200, started + event(sessionError)], [200, started + event({ type: 'response.failed', response: sessionError })],
    [200, started + event({ type: 'response.failed', response: { error: { message: '当前会话已达 100 轮上限' } } })],
  ]) {
    const f = await setup(t, res => status === 200 ? sse(res, wire) : res.writeHead(status).end(wire))
    for (const history of [original.input, [message('assistant', 'checkpoint'), message('user', 'resume')]]) {
      const request = { ...original, input: history, prompt_cache_key: 'client-key' }
      const r = await f.send(request)
      assert.equal(r.status, status)
      assert.equal(await r.text(), wire)
      assert.deepEqual(f.calls.at(-1).body, request)
      assert.equal(f.calls.at(-1).headers.session_id, 'fixture-session')
    }
    assert.equal(f.calls.length, 2)
    assert.equal(f.relay.status.retries, 0)
    assert.equal(f.relay.status.localSummaries, 0)
    assert.equal(f.relay.status.summaryCacheHits, 0)
  }
})

test('parallel session refusals are returned once each, with client headers unchanged', async t => {
  const f = await setup(t, res => res.writeHead(400).end(sessionLimit))
  const results = await Promise.all(['one', 'two'].map(async text => (await f.send({ ...original, input: text })).text()))
  assert.deepEqual(results, [sessionLimit, sessionLimit])
  assert.deepEqual(f.calls.map(c => c.headers.session_id), ['fixture-session', 'fixture-session'])
  assert.equal(f.relay.status.retries, 0)
})

test('a failed response after compression does not count as completed', async t => {
  const f = await setup(t, (res, n) => n === 1 ? limit(res) :
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"failed"}'))
  await (await f.send({ ...original, stream: false })).text()
  assert.equal(f.calls.length, 2)
  const h = await f.health()
  assert.equal(h.continued, 0)
  assert.equal(h.failed, 1)
  assert.equal(h.recentEvents[0].category, 'response_failed')
})

test('context recovery followed by a session refusal stops and never caches failure', async t => {
  const f = await setup(t, (res, n) => n === 1 ? limit(res) : res.writeHead(400).end(sessionLimit))
  const r = await f.send()
  assert.equal(r.status, 400)
  assert.equal(await r.text(), sessionLimit)
  assert.equal(f.calls.length, 2)
  assert.equal(f.relay.status.continued, 0)
  assert.equal(f.relay.status.failed, 1)
  await (await f.send()).text()
  assert.deepEqual(f.calls[2].body.input, input)
  assert.equal(f.calls.length, 3)
})

test('no session restart on quoted text, unsafe history, other errors or committed output', async t => {
  for (const [status, wire, body = original, options] of [
    [400, 'Invalid parameter: ' + sessionLimit],
    [400, 'pirten: 当前会话上下文已接近 250K 上限，请稍后再试'],
    [400, wrapped({ ...sessionError, status: 429 })],
    [400, wrapped({ ...sessionError, output: [{ type: 'function_call' }] })],
    [400, JSON.stringify({ error: { code: 'insufficient_quota', message: sessionLimit } })],
    [403, sessionLimit], [429, sessionLimit], [503, sessionLimit],
    [400, sessionLimit, original, { summaryMode: 'off' }],
    [400, sessionLimit, { ...original, input: [...input, { type: 'item_reference', id: 'old' }] }],
    [400, sessionLimit, { ...original, input: [input[4], input.at(-1)] }],
    [200, started + event({ type: 'response.output_text.delta', delta: 'ok' }) + event(sessionError)],
    [200, started + event({ type: 'response.output_item.added', item: { type: 'function_call' } }) + event(sessionError)],
  ]) {
    const f = await setup(t, res => status === 200 ? sse(res, wire) : res.writeHead(status).end(wire), options)
    assert.equal(await (await f.send(body)).text(), wire)
    assert.equal(f.calls.length, 1)
  }
})

test('early SSE refusal is replaced by the one local retry response', async t => {
  const f = await setup(t, (res, n) => n === 1 ? sse(res, started + failed) : done(res))
  const reply = await f.send()
  assert.equal(await reply.text(), 'data: {"type":"response.completed"}\n\n')
  assert.equal(f.calls.length, 2)
  assert.equal(f.relay.status.localSummaries, 1)
})

test('HTTP 413 uses local compression and stops on the second rejection', async t => {
  const f = await setup(t, res =>
    res.writeHead(413).end(JSON.stringify({ error: { message: 'Your input exceeds the context window of this model.' } })))
  const response = await f.send()
  assert.equal(response.status, 413)
  assert.match(await response.text(), /context window/)
  assert.equal(f.calls.length, 2)
  assert.match(JSON.stringify(f.calls[1].body.input), /本地规则摘要/)
  assert.equal(f.relay.status.localSummaries, 1)
})

test('partial output, unrelated failures and unsupported histories never replay', async t => {
  const partial = started + event({ type: 'response.output_text.delta', delta: 'ok' }) + failed
  const f = await setup(t, (res, n) => {
    if (n === 1) return sse(res, partial)
    if (n === 2) return res.writeHead(429).end('{"error":{"code":"context_length_exceeded"}}')
    if (n === 3) return res.writeHead(400).end('{"error":{"message":"bad argument"},"echo":"当前会话已达 100 轮上限"}')
    return limit(res)
  })
  assert.equal(await (await f.send()).text(), partial)
  assert.equal((await f.send()).status, 429)
  assert.equal((await f.send()).status, 400)
  assert.equal((await f.send({ ...original, input: [...input, { type: 'item_reference' }] })).status, 400)
  assert.equal(f.calls.length, 4)
})

test('response-driven mode keeps a long successful request intact until the relay sees an actual limit', async () => {
  const { onProvider } = await import('../pirten-continuation.middleware.js')
  const ctx = { protocol: 'responses', provider: { id: 'pirten' }, options: { triggerTurns: 3 } }
  assert.ok(onProvider(original, ctx) === undefined)
})

test('a successful continuation reuses its summary, advances incrementally and rejects changed history', async t => {
  let reject = true
  const f = await setup(t, res => {
    if (reject) { reject = false; limit(res) } else done(res)
  })
  await (await f.send()).text()
  const advanced = { ...original, input: [...input, message('assistant', 'new result'), message('user', 'next')] }
  await (await f.send(advanced)).text()
  assert.deepEqual(f.calls.at(-1).body.input.slice(0, -2), f.calls[1].body.input)
  assert.equal(f.calls.length, 3)
  assert.deepEqual(f.calls.at(-1).body.input.at(-1), advanced.input.at(-1))
  for (const other of [
    { ...advanced, input: [message('system', 'different'), ...advanced.input.slice(1)] },
    { ...advanced, input: input.slice(0, -1) },
    { ...advanced, model: 'another' },
    { ...advanced, instructions: 'another' },
  ]) {
    await (await f.send(other)).text()
    assert.deepEqual(f.calls.at(-1).body.input, other.input)
  }
  reject = true
  await (await f.send(advanced)).text()
  assert.equal(f.relay.status.localSummaries, 2)
  const updated = JSON.stringify(f.calls.at(-1).body.input)
  assert.match(updated, /ERROR failure.*test ok/)
  assert.equal(updated.match(/本地规则摘要/g)?.length, 1)
  assert.ok(!f.calls.at(-1).body.input.some(x => x.call_id === 'new'))
  assert.equal(f.relay.status.summaryCacheHits, 2)
})

test('failed retries never seed the cache and a disconnected client never triggers compression', async t => {
  const started = Promise.withResolvers()
  const f = await setup(t, (res, n) => {
    if (n < 3) return limit(res)
    started.resolve()
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(event({ type: 'response.created', response: { output: [] } }))
  })
  assert.equal((await f.send()).status, 400)
  const controller = new AbortController()
  const waiting = f.send(original, controller.signal)
  await started.promise
  controller.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.deepEqual(f.calls[2].body.input, original.input)
  assert.equal(f.calls.length, 3)
  assert.equal(f.relay.status.localSummaries, 1)
  assert.equal(f.relay.status.summaryCacheHits, 0)
})

test('disabled summaries forward the original rejection without a retry', async t => {
  const f = await setup(t, limit, { summaryMode: 'off' })
  assert.equal((await f.send()).status, 400)
  assert.equal(f.calls.length, 1)
  assert.equal(f.relay.status.localSummaries, 0)
})

test('relay and native summaries work when network access is forbidden', async t => {
  const { summarize, createSummaryCache } = await import('../lib/summary.mjs')
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected network access') })
  const native = summarize(input, { native: true })
  assert.match(native, /original goal/)
  assert.match(native, /current request/)
  assert.doesNotMatch(native, /sealed|system-only|developer-only/)
  const prepare = createSummaryCache({ maxRetainedTurns: 14 })
  const result = prepare(original, 'test', 'test').compress()
  assert.ok(result.after < result.before)
  assert.equal(fetch.mock.callCount(), 0)
})

test('never replay a context overflow with a larger replacement', async t => {
  const f = await setup(t, limit)
  const tiny = { ...original, input: [message('user', 'a'), message('assistant', 'b'), message('user', 'c'), message('assistant', 'd'), message('user', 'next')] }
  assert.equal((await f.send(tiny)).status, 400)
  assert.equal(f.relay.status.attempts, 1)
})

test('a failed SSE retry stays failed and never replaces the next request with a cached summary', async t => {
  const f = await setup(t, (res, n) => {
    if (n === 1) return limit(res)
    if (n === 2) return sse(res, started + failed)
    return done(res)
  })
  assert.equal(await (await f.send()).text(), started + failed)
  assert.equal((await f.health()).recentEvents[0].category, 'stream_failed')
  await (await f.send()).text()
  assert.deepEqual(f.calls.at(-1).body, original)
  assert.equal(f.relay.status.continued, 0)
  assert.equal(f.relay.status.summaryCacheHits, 0)
})

test('a tool event before a streamed error commits the stream and prevents duplicate execution', async t => {
  const wire = started + event({ type: 'response.output_item.added', item: { type: 'function_call' } }) + failed
  const f = await setup(t, res => sse(res, wire))
  assert.equal(await (await f.send()).text(), wire)
  assert.equal(f.calls.length, 1)
  assert.equal(f.relay.status.retries, 0)
})

test('a conflicting SSE header prevents replay even if the JSON body claims an early failure', async t => {
  const wire = 'event: response.output_text.delta\n' + failed
  const f = await setup(t, res => sse(res, wire))
  assert.equal(await (await f.send()).text(), wire)
  assert.equal(f.calls.length, 1)
  assert.equal(f.relay.status.retries, 0)
})

test('100 tool turns retain the newest 14 complete batches and exclude old opaque data', async t => {
  const items = [message('user', 'goal')]
  for (let i = 0; i < 100; i++) {
    const call_id = 'id' + i
    items.push({ type: 'reasoning', encrypted_content: 'PRIVATE_' + i },
      { type: 'custom_tool_call', call_id, name: 'exec', input: 'cmd' + i },
      { type: 'custom_tool_call_output', call_id, output: 'log ' + i + ' ' + 'x'.repeat(2000) })
  }
  items.push(message('developer', 'rules'), message('user', 'latest request'))
  const f = await setup(t, (res, n) => n === 1 ? sse(res, started + failed) : done(res))
  assert.match(await (await f.send({ ...original, input: items })).text(), /response.completed/)
  assert.equal(f.calls.length, 2)
  const retry = f.calls[1].body.input
  assert.deepEqual(retry.slice(-44), items.slice(-44))
  assert.equal(retry.filter(x => x.type === 'custom_tool_call').length, 14)
  assert.doesNotMatch(JSON.stringify(retry.slice(0, -44)), /PRIVATE_/)
  assert.ok(JSON.stringify(retry).length < JSON.stringify(items).length / 4)
})

test('a slow SSE prelude passes through without losing the pending read or starting a retry', async t => {
  const f = await setup(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(started)
    setTimeout(() => res.end(failed), 1650)
  })
  assert.equal(await (await f.send()).text(), started + failed)
  assert.equal(f.calls.length, 1)
  assert.equal(f.relay.status.failed, 1)
})

test('a cache hit must remain safe for appended dependencies and tool batches', async t => {
  const f = await setup(t, (res, n) => n === 1 ? limit(res) : done(res))
  const body = { ...original, input: input.map((x, i) => i === 7 ? { ...x, id: 'msg_old' } : x) }
  await (await f.send(body)).text()
  assert.ok(!f.calls[1].body.input.some(item => item.id === 'msg_old'))
  for (const item of [
    { type: 'item_reference', id: 'msg_old' },
    { type: 'function_call', call_id: 'pending', name: 'test', arguments: '{}' },
    { type: 'function_call_output', call_id: 'old', output: 'orphan' },
    { type: 'compaction', encrypted_content: 'new checkpoint' },
  ]) {
    const next = { ...body, input: [...body.input, item] }
    await (await f.send(next)).text()
    assert.deepEqual(f.calls.at(-1).body.input, next.input)
  }
  assert.equal(f.relay.status.summaryCacheHits, 0)
  await (await f.send({ ...body, input: [...body.input, message('assistant', 'ok')] })).text()
  assert.equal(f.relay.status.summaryCacheHits, 1)
})

test('non-streaming HTTP 200 must confirm completion before caching a retry', async t => {
  const cases = [
    [{ status: 'failed', error: { code: 'server_error' } }, 'response_failed'],
    [{ status: 'failed' }, 'response_failed'],
    [{ status: 'incomplete' }, 'incomplete'],
    [{ error: { message: 'upstream error' } }, 'response_failed'],
    [{ status: 'completed', error: { message: 'error' } }, 'response_failed'],
    [{ status: 'in_progress' }, 'incomplete'],
    [{}, 'unconfirmed'],
    ['{"status":"completed",', 'unconfirmed'],
    ['', 'unconfirmed'],
    [{ output: [{ text: 'x'.repeat(100000) }], status: 'completed' }, 'ok'],
  ]
  for (const [payload, expected] of cases) {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
    const f = await setup(t, (res, n) => n === 1 ? limit(res) :
      res.writeHead(200, { 'content-type': 'application/json' }).end(text))
    const request = { ...original, stream: false }
    assert.equal(await (await f.send(request)).text(), text)
    const health = await f.health()
    assert.equal(health.recentEvents[0].category, expected)
    assert.equal(health.continued, Number(expected === 'ok'))
    assert.equal(health.failed, Number(expected !== 'ok'))
    await (await f.send(request)).text()
    assert.equal(f.relay.status.summaryCacheHits, Number(expected === 'ok'))
    if (expected !== 'ok') assert.deepEqual(f.calls.at(-1).body.input, request.input)
  }
})

test('plain-text limits trigger one retry and malformed JSON or unrelated errors pass through', async t => {
  for (const [status, text, reason] of [
    [400, 'pirten: 当前会话已达 100 轮上限，请新开会话继续', 'turns'],
    [400, 'stream disconnected before completion: omniai: 当前会话模型已回复 100 轮，达到上限。Codex 请输入 /compact 压缩上下文后继续', 'turns'],
    [413, 'context_length_exceeded', 'context'],
    [422, 'Your input exceeds the context window of this model.', 'context'],
    [400, "This model's maximum context length is 128000 tokens.", 'context'],
    [413, '上下文过长，请缩短输入', 'context'],
    [400, 'Invalid parameter: "context_length_exceeded"'],
    [422, 'Invalid input: "This conversation has reached 100 model turns."'],
    [400, '请求错误，字段 context_length_exceeded 无效'],
    [400, '{"echo":"context_length_exceeded"'],
    [400, 'bad parameter'],
    [429, 'context_length_exceeded'],
    [503, '当前会话已达 100 轮上限'],
  ]) {
    const f = await setup(t, (res, n) => n === 1 ?
      res.writeHead(status, { 'content-type': 'text/plain' }).end(text) : done(res))
    const body = await (await f.send()).text()
    const health = await f.health()
    assert.equal(health.recentEvents[0].trigger, reason)
    assert.equal(f.calls.length, reason === 'context' ? 2 : 1)
    if (reason === 'context') assert.match(body, /response.completed/)
    else assert.equal(body, text)
  }
})

test('conflicting completion metadata never seeds the summary cache', async t => {
  for (const [wire, expected] of [
    [event({ type: 'response.completed', response: { status: 'in_progress' } }), 'incomplete'],
    ['event: response.completed\n' + event({ type: 'response.output_text.delta', delta: 'partial' }), 'interrupted'],
    ['event: response.completed\n' + event({ status: 'failed' }), 'stream_failed'],
  ]) {
    const f = await setup(t, (res, n) => n === 1 ? limit(res) : sse(res, wire))
    assert.equal(await (await f.send()).text(), wire)
    assert.equal((await f.health()).recentEvents[0].category, expected)
    assert.equal(f.relay.status.continued, 0)
    await (await f.send()).text()
    assert.deepEqual(f.calls.at(-1).body.input, original.input)
    assert.equal(f.relay.status.summaryCacheHits, 0)
  }
})

test('prelude probe stops at chunk 256 and replays all bytes', async () => {
  const { probeResponse } = await import('../lib/probe.mjs')
  const chunks = [...Array(256).fill(': heartbeat\n\n'), failed]
  let reads = 0
  const response = new Response(new ReadableStream({
    pull(controller) {
      if (reads === chunks.length) return controller.close()
      controller.enqueue(Buffer.from(chunks[reads++]))
    },
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
  const probe = await probeResponse(response, true)
  assert.equal(reads, 256)
  assert.equal(probe.reason, undefined)
  let body = ''
  for await (const chunk of probe.replay()) body += chunk
  assert.equal(body, chunks.join(''))
})

test('large data-only completion after a retry seeds the cache', async t => {
  const wire = event({ type: 'response.completed', response: { output: [message('assistant', 'ok'.repeat(40000))], status: 'completed' } })
  const f = await setup(t, (res, n) => n === 1 ? limit(res) : sse(res, wire))
  assert.equal(await (await f.send()).text(), wire)
  assert.equal((await f.health()).continued, 1)
  await (await f.send()).text()
  assert.equal(f.relay.status.summaryCacheHits, 1)
})

test('relay protects native checkpoints, converted media text and both attempts without altering authorization', async t => {
  const token = 'ghp_' + 'Q'.repeat(28)
  const f = await setup(t, (res, n) => n === 1 ? limit(res) : done(res), {
    redactTerms: ['workspace.example', 'CONTEXT'],
    mediaConverter: { async convertBody(body) {
      return { changed: true, body: { ...body, input: [...body.input, message('user', 'ocr ' + token)] } }
    } },
  })
  const native = { ...checkpoint, input: [message('user', 'goal ' + token + ' workspace.example'), checkpointMessage] }
  const text = await (await f.send(native)).text()
  assert.match(text, /REDACTED_TOKEN/)
  assert.doesNotMatch(text, /ghp_|workspace\.example/)
  assert.equal(f.calls.length, 0)
  await (await f.send({ ...original, instructions: 'work at Workspace.Example' })).text()
  assert.equal(f.calls.length, 2)
  for (const { body, headers } of f.calls) {
    assert.equal(body.instructions, 'work at [REDACTED_TERM]')
    assert.equal(body.input.at(-1).content, 'ocr [REDACTED_TOKEN]')
    assert.equal(headers.authorization, 'Bearer upstream-only')
  }
  assert.doesNotMatch(JSON.stringify(await f.health()), /ghp_|workspace\.example/i)
})

test('sensitive content rejection is classified and forwarded once without logging its text', async t => {
  const err = { error: { message: 'pirten: 疑似真实密钥或敏感违规内容 private-example' } }
  const f = await setup(t, res => res.writeHead(400).end(JSON.stringify(err)))
  const r = await f.send()
  assert.equal(r.status, 400)
  assert.deepEqual(await r.json(), err)
  assert.equal(f.calls.length, 1)
  const h = await f.health()
  assert.equal(h.recentEvents[0].category, 'sensitive_blocked')
  assert.equal(h.retries, 0)
  assert.doesNotMatch(JSON.stringify(h), /private-example/)
})

test('an early sensitive rejection in SSE does not trigger a retry or expose error text in health', async t => {
  const wire = started + event({ type: 'response.failed', response: { error: {
    code: 'context_length_exceeded', message: '疑似真实密钥或敏感违规内容 private-detail',
  } } })
  const f = await setup(t, res => sse(res, wire))
  assert.equal(await (await f.send()).text(), wire)
  assert.equal(f.calls.length, 1)
  const h = await f.health()
  assert.equal(h.failed, 1)
  assert.equal(h.recentEvents[0].category, 'sensitive_blocked')
  assert.doesNotMatch(JSON.stringify(h), /private-detail/)
})

const callsLimit = 'pirten: 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）'

test('limit text in user quotations and unrelated codes is never replayed', async t => {
  for (const error of [
    { message: 'invalid field: 「' + callsLimit + '」' },
    { message: '本会话累计调用已达 100 次上限是用户输入，参数无效' },
    { message: callsLimit, code: 'insufficient_quota', type: 'invalid_request_error' },
    { message: callsLimit, type: 'authentication_error' },
    { message: callsLimit, param: 'input' },
    { message: '当前会话已达 100 轮上限', code: 'insufficient_quota' },
    { message: '当前会话已达 100 轮上限是示例文本' },
    { message: callsLimit, status: 429 },
  ]) {
    const raw = JSON.stringify({ error })
    const f = await setup(t, res => res.writeHead(400).end(raw))
    assert.equal(await (await f.send()).text(), raw)
    const h = await f.health()
    assert.equal(f.calls.length, 1)
    assert.equal(h.limitsDetected, 0)
    assert.equal(h.recentEvents[0].category, 'other_err')
  }
})

test('all retry paths require complete input including the prefix before a checkpoint', async t => {
  const tails = [
    [{ type: 'item_reference', id: 'old' }],
    [{ type: 'function_call', call_id: 'pending', arguments: '{}' }],
    [{ type: 'function_call_output', call_id: 'missing', output: 'ok' }],
    [{ type: 'item_reference', id: 'old' }, { type: 'compaction', encrypted_content: 'opaque' }, ...input],
    [{ type: 'compaction', encrypted_content: 'opaque' }, ...input],
  ]
  for (const wire of [callsLimit, sessionLimit, 'context_length_exceeded', '当前会话已达 100 轮上限']) {
    const f = await setup(t, res => res.writeHead(400).end(wire))
    for (const tail of tails) {
      const r = await f.send({ ...original, input: [...input, ...tail] })
      assert.equal(await r.text(), wire)
    }
    const h = await f.health()
    assert.equal(f.calls.length, tails.length)
    assert.equal(h.limitsDetected, tails.length)
    assert.equal(h.retries, 0)
    assert.equal(h.localSummaries, 0)
    assert.equal(h.failed, tails.length)
  }
})

test('each request counts a detected limit once, with confirmed retries distinct from failed retries', async t => {
  const f = await setup(t, (res, n) => {
    if (n === 2) return done(res)
    if (n === 4) return res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"incomplete"}')
    return limit(res)
  })
  for (const instructions of ['first', 'second', 'third']) await (await f.send({ ...original, instructions })).text()
  const h = await f.health()
  assert.equal(h.limitsDetected, 3)
  assert.equal(h.localSummaries, 3)
  assert.equal(h.retries, 3)
  assert.equal(h.retrySucceeded, 1)
  assert.equal(h.continued, 1)
  assert.equal(h.retryFailed, 2)
  assert.equal(h.retryCancelled, 0)
  assert.equal(h.failed, 2)
  assert.deepEqual(
    h.recentEvents.map(e => e.trigger),
    ['context', 'context', 'context']
  )
  assert.deepEqual(
    h.recentEvents.map(e => e.category),
    ['context', 'incomplete', 'ok']
  )
})

test('standalone quota notice or error containing prior output never causes another POST', async t => {
  for (const wire of [
    '本会话累计调用已达 100 次上限',
    JSON.stringify({ error: { message: callsLimit }, output_text: 'partial' }),
    JSON.stringify({ error: { message: callsLimit }, response: { output: [{ type: 'function_call' }] } }),
    JSON.stringify({ error: { message: callsLimit }, type: 'permission_error' }),
  ]) {
    const f = await setup(t, res => res.writeHead(400).end(wire))
    assert.equal(await (await f.send()).text(), wire)
    assert.equal(f.calls.length, 1)
  }
})

test('cancelling a retry after a delta does not commit its summary or count a failed retry', async t => {
  const f = await setup(t, (res, n) => {
    if (n === 1) return limit(res)
    if (n > 2) return done(res)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(event({ type: 'response.output_text.delta', delta: 'partial' }))
  })
  const controller = new AbortController()
  const reply = await f.send(original, AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]))
  assert.equal((await reply.body.getReader().read()).done, false)
  controller.abort()
  for (let i = 0; i < 50 && f.relay.status.active; i++) await new Promise(resolve => setTimeout(resolve, 10))
  const h = await f.health()
  assert.equal(h.retryCancelled, 1)
  assert.equal(h.retrySucceeded + h.retryFailed + h.failed, 0)
  assert.equal(h.recentEvents[0].status, 499)
  await (await f.send()).text()
  assert.equal(f.calls.length, 3)
  assert.deepEqual(f.calls[2].body.input, original.input)
  assert.equal(f.relay.status.summaryCacheHits, 0)
})
