import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import http from 'node:http'
import { createRelay } from '../lib/relay.mjs'

const execFileAsync = promisify(execFile)
const CLI_PATH = fileURLToPath(new URL('../bin/pirten-relay.mjs', import.meta.url))

async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return server.address().port
}

async function close(server) {
  if (server.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.() })
}

async function fixture(handler, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-relay-'))
  const upstream = http.createServer(handler)
  const upstreamPort = await listen(upstream)
  const relay = createRelay({ upstreamBase: 'http://127.0.0.1:' + upstreamPort + '/v1', stateFile: join(dir, 'state.json'), port: 0, ...options })
  const address = await relay.start()
  return { dir, relay, upstream, base: 'http://127.0.0.1:' + address.port, async dispose() { await relay.close(); await close(upstream); await rm(dir, { recursive: true, force: true }) } }
}

function response(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

test('binds only loopback and serves a redacted health snapshot', async () => {
  const f = await fixture((_req, res) => response(res, 200, { ok: true }))
  try {
    assert.equal(f.relay.server.address().address, '127.0.0.1')
    const health = await fetch(f.base + '/health').then(r => r.json())
    assert.equal(health.ready, true)
    assert.equal(health.port, f.relay.status.port)
    assert.equal(JSON.stringify(health).includes('sessions.json'), false)
    assert.equal((await fetch(f.base + '/v1/other').then(r => r.status)), 404)
  } finally { await f.dispose() }
})

test('rejects browser origins, missing authorization and incomplete chained history before upstream', async () => {
  let calls = 0
  const f = await fixture((_req, res) => { calls++; response(res, 200, { ok: true }) })
  const body = JSON.stringify({ model: 'pirten/gpt-6.3-astra', input: [{ role: 'user', content: 'hi' }] })
  try {
    assert.equal((await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', origin: 'https://page.invalid' }, body })).status, 403)
    assert.equal((await fetch(f.base + '/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json', 'x-session-id': 'sid' }, body })).status, 401)
    const chain = await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', 'x-session-id': 'sid', 'content-type': 'application/json' }, body: JSON.stringify({ ...JSON.parse(body), previous_response_id: 'resp_1' }) })
    assert.equal(chain.status, 409)
    assert.match((await chain.json()).error.message, /complete input history/)
    assert.equal(calls, 0)
  } finally { await f.dispose() }
})

test('proxies streamed response, authorization and non-hop headers without inventing a session header', async () => {
  let seen
  const f = await fixture((req, res) => {
    seen = { auth: req.headers.authorization, custom: req.headers['x-org-id'], session: req.headers['x-session-id'], body: '' }
    req.setEncoding('utf8'); req.on('data', c => { seen.body += c }); req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-upstream': 'ok', connection: 'close' })
      res.write('data: {"part":1}\n\n'); res.end('data: [DONE]\n\n')
    })
  })
  try {
    const original = { model: 'gpt-6.3-astra', input: [{ role: 'user', content: 'hello' }], prompt_cache_key: 'private-session' }
    const r = await fetch(f.base + '/v1/responses?stream=true', { method: 'POST', headers: { authorization: 'Bearer secret', 'x-org-id': 'team-a', 'x-client-request-id': 'request-1', 'content-type': 'application/json' }, body: JSON.stringify(original) })
    const reply = await r.text()
    assert.equal(r.status, 200)
    assert.match(reply, /\[DONE\]/)
    assert.equal(r.headers.get('x-upstream'), 'ok')
    assert.equal(seen.auth, 'Bearer secret')
    assert.equal(seen.custom, 'team-a')
    const forwarded = JSON.parse(seen.body)
    assert.equal(seen.session, undefined)
    assert.deepEqual(forwarded, original)
  } finally { await f.dispose() }
})

test('old settings cannot change a session identifier or reset its count', async () => {
  const seen = []
  const f = await fixture((req, res) => { seen.push(req.headers['x-session-id']); response(res, 200, { ok: true }) }, { rotateEvery: 2 })
  try {
    for (let i = 0; i < 3; i++) {
      const r = await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', 'x-session-id': 'same-conversation', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', input: [] }) })
      assert.equal(r.status, 200)
    }
    assert.equal(seen.length, 3)
    assert.equal(seen[0], seen[1])
    assert.deepEqual(seen, Array(3).fill('same-conversation'))
    const raw = await readFile(f.relay.stateFile, 'utf8')
    assert.equal(raw.includes('same-conversation'), false)
    const state = JSON.parse(raw)
    assert.deepEqual(Object.keys(Object.values(state.sessions)[0]).sort(), ['count'])
    assert.equal(Object.values(state.sessions)[0].count, 3)
    assert.equal((await stat(f.relay.stateFile)).mode & 0o777, 0o600)
    assert.equal(f.relay.status.retries, 0)
  } finally { await f.dispose() }
})

test('an explicit accumulated call limit is returned without retry', async () => {
  const seen = []
  const f = await fixture((req, res) => {
    seen.push(req.headers['x-session-id'])
    if (seen.length === 1) response(res, 400, { error: { message: 'Pirten: 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）' } })
    else response(res, 200, { ok: true })
  })
  try {
    const r = await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', 'x-session-id': 'old-upstream-session', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', input: [{ role: 'user', content: 'full history' }] }) })
    assert.equal(r.status, 400)
    assert.match((await r.json()).error.message, /累计调用/)
    assert.deepEqual(seen, ['old-upstream-session'])
    assert.equal(f.relay.status.retries, 0)
  } finally { await f.dispose() }
})

test('does not retry unrelated errors, including 429', async () => {
  for (const status of [400, 403, 429]) {
    let calls = 0
    const f = await fixture((_req, res) => { calls++; response(res, status, { error: { message: 'other upstream rejection' } }) })
    try {
      const r = await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', 'x-session-id': 'sid', 'content-type': 'application/json' }, body: JSON.stringify({ input: [{ role: 'user', content: 'x' }] }) })
      assert.equal(r.status, status)
      assert.equal(calls, 1)
    } finally { await f.dispose() }
  }
})

test('corrupt persistent state fails closed without replacing the original', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-state-'))
  const stateFile = join(dir, 'state.json')
  const original = '{broken-json'
  await writeFile(stateFile, original, { mode: 0o600 })
  const upstream = http.createServer((_req, res) => response(res, 200, { ok: true }))
  const port = await listen(upstream)
  const relay = createRelay({ upstreamBase: 'http://127.0.0.1:' + port + '/v1', stateFile, port: 0 })
  try {
    await assert.rejects(relay.start(), /JSON|property|parse/i)
    assert.equal(await readFile(stateFile, 'utf8'), original)
  } finally { await relay.close(); await close(upstream); await rm(dir, { recursive: true, force: true }) }
})

test('media conversion keeps the original identifiers and reports redacted counts on a refusal', async () => {
  let convertCalls = 0
  let upstreamCalls = 0
  const seenBodies = []
  const seenSessions = []
  const mediaConverter = {
    async convertBody(body) {
      convertCalls++
      return {
        body: { ...body, input: [{ role: 'user', content: [{ type: 'input_text', text: 'cached path' }] }] },
        changed: true,
        converted: 1,
        cacheHits: 0,
        failed: 0,
        skipped: 1,
      }
    },
  }
  const f = await fixture((req, res) => {
    upstreamCalls++
    seenSessions.push(req.headers['x-session-id'])
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      seenBodies.push(JSON.parse(raw))
      if (upstreamCalls === 1) response(res, 400, { error: { message: 'Pirten: 本会话累计调用已达 100 次上限，请新开会话继续' } })
      else response(res, 200, { ok: true })
    })
  }, { mediaConverter })
  try {
    const r = await fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', prompt_cache_key: 'orig', input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }] }] }),
    })
    assert.equal(r.status, 400)
    assert.equal(convertCalls, 1)
    assert.equal(upstreamCalls, 1)
    assert.deepEqual(seenSessions, ['s1'])
    assert.equal(seenBodies[0].prompt_cache_key, 'orig')
    assert.equal(seenBodies[0].input[0].content[0].text, 'cached path')
    const health = await fetch(f.base + '/health').then(res => res.json())
    assert.equal(health.imagesConverted, 1)
    assert.equal(health.imagesSkipped, 1)
    assert.equal(JSON.stringify(health).includes('cached path'), false)
  } finally { await f.dispose() }
})

test('does not overwrite null or empty prompt_cache_key and rejects 409 before mediaConverter', async () => {
  let convertCalls = 0
  const seen = []
  const mediaConverter = {
    async convertBody(body) {
      convertCalls++
      return { body, changed: false, converted: 0, cacheHits: 0, failed: 0, skipped: 0 }
    },
  }
  const f = await fixture((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => { seen.push(JSON.parse(raw)); response(res, 200, { ok: true }) })
  }, { mediaConverter })
  try {
    const chain = await fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', previous_response_id: 'prev', input: [] }),
    })
    assert.equal(chain.status, 409)
    assert.equal(convertCalls, 0)

    for (const val of [null, '']) {
      const r = await fetch(f.base + '/v1/responses', {
        method: 'POST',
        headers: { authorization: 'Bearer test', 'x-session-id': 's1', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm', prompt_cache_key: val, input: [] }),
      })
      assert.equal(r.status, 200)
    }
    assert.equal(seen[0].prompt_cache_key, null)
    assert.equal(seen[1].prompt_cache_key, '')
  } finally { await f.dispose() }
})

test('CLI supports --help and rejects unknown flags', async () => {
  const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, '--help'])
  assert.match(stdout, /pirten-relay start/)
  assert.match(stdout, /--vision/)
  assert.match(stdout, /--pirten-2-upstream/)
  await assert.rejects(execFileAsync(process.execPath, [CLI_PATH, 'start', '--bogus']), /unknown argument/)
})

test('standalone CLI routes pirten-2 only to its explicit base URL', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-cli-'))
  const vendor = http.createServer((req, res) => response(res, 200, { status: 'completed', path: req.url }))
  const base = 'http://127.0.0.1:' + await listen(vendor)
  const reserve = http.createServer()
  const port = await listen(reserve)
  await close(reserve)
  const child = spawn(process.execPath, [CLI_PATH, 'start', '--port', String(port), '--state', join(dir, 'state.json'),
    '--upstream', base + '/first', '--pirten-2-upstream', base + '/second', '--vision', 'off'],
    { env: { HOME: dir, PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      const stopped = once(child, 'exit')
      child.kill()
      await stopped
    }
    await close(vendor)
    await rm(dir, { recursive: true, force: true })
  })
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) })
  const r = await fetch('http://127.0.0.1:' + port + '/pirten-2/v1/responses', {
    method: 'POST', headers: { authorization: 'Bearer test' }, body: JSON.stringify({ input: 'sample' }),
  })
  assert.equal((await r.json()).path, '/second/responses')
})

test('does not retry non-limit 400 echoing the limit string and preserves x-client-request-id when x-session-id is set', async () => {
  let calls = 0
  let seenClientReqId
  const f = await fixture((req, res) => {
    calls++
    seenClientReqId = req.headers['x-client-request-id']
    response(res, 400, { error: { message: 'invalid field' }, echoed_prompt: '本会话累计调用已达 100 次上限' })
  })
  try {
    const r = await fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: {
        authorization: 'Bearer test',
        'x-session-id': 'real-session',
        'x-client-request-id': 'req-unique-1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'm', input: [{ role: 'user', content: '本会话累计调用已达 100 次上限' }] }),
    })
    assert.equal(r.status, 400)
    assert.equal(calls, 1)
    assert.equal(seenClientReqId, 'req-unique-1')
  } finally { await f.dispose() }
})

test('client abort increments cancelled (499) without counting as failed', async () => {
  let upstreamStarted
  const startedPromise = new Promise(resolve => { upstreamStarted = resolve })
  const f = await fixture((_req, res) => {
    upstreamStarted()
    const timer = setTimeout(() => response(res, 200, { ok: true }), 5000)
    res.on('close', () => clearTimeout(timer))
  })
  try {
    const controller = new AbortController()
    const reqPromise = fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 'cancel-sid', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input: [] }),
      signal: controller.signal,
    }).catch(() => null)
    await startedPromise
    controller.abort()
    await reqPromise
    await new Promise(resolve => setTimeout(resolve, 60))
    const health = await fetch(f.base + '/health').then(r => r.json())
    assert.equal(health.cancelled, 1)
    assert.equal(health.failed, 0)
    assert.equal(health.recentEvents[0].status, 499)
    assert.equal(health.recentEvents[0].category, 'cancelled')
  } finally { await f.dispose() }
})

test('SSE terminal state drives monitoring even after partial text or a fragmented frame', async () => {
  const frames = [
    ['response.failed', 'stream_failed'], ['response.incomplete', 'incomplete'], ['error', 'stream_failed'],
    ['', 'interrupted'], ['response.completed', 'ok'],
  ]
  let wire
  const f = await fixture((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(wire.subarray(0, 52))
    setTimeout(() => res.end(wire.subarray(52)), 5)
  })
  try {
    for (const [type, expected] of frames) {
      wire = Buffer.from('data: {"type":"response.output_text.delta","delta":"中文"}\r\n\r\n' +
        (type ? 'data: ' + JSON.stringify({ type }) + '\n\ndata: [DONE]\n\n' : ''))
      const r = await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', session_id: 'one' }, body: '{"input":[]}' })
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), wire)
      const health = await fetch(f.base + '/health').then(r => r.json())
      assert.equal(health.recentEvents[0].category, expected)
    }
    assert.equal(f.relay.status.failed, 4)
    assert.equal(f.relay.status.retries, 0)
  } finally { await f.dispose() }
})

test('relay timeout is a failure distinct from client cancellation', async () => {
  const f = await fixture(() => {}, { timeoutMs: 120 })
  try {
    const r = await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', session_id: 'one' }, body: '{"input":[]}' })
    assert.equal(r.status, 504)
    const health = await fetch(f.base + '/health').then(r => r.json())
    assert.equal(health.recentEvents[0].category, 'timeout')
    assert.equal(health.timeouts, 1)
    assert.equal(health.cancelled, 0)
    assert.equal(health.failed, 1)
  } finally { await f.dispose() }
})

test('large data-only SSE frames preserve bytes and read terminal metadata in any order', async () => {
  const noisy = '中文\n"\\{}[] response.failed '.repeat(4000)
  let wire
  const f = await fixture((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (let i = 0; i < wire.length; i += 4093) res.write(wire.subarray(i, i + 4093))
    res.end()
  })
  try {
    for (const [type, expected] of [
      ['response.completed', 'ok'], ['response.failed', 'stream_failed'],
      ['response.incomplete', 'incomplete'], ['response.output_text.delta', 'interrupted'],
    ]) {
      const event = { response: { output: [{ type: 'response.completed', text: noisy }] }, type }
      wire = Buffer.from('data: ' + JSON.stringify(event) + '\r\n\r\ndata: [DONE]\n\n')
      const r = await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', session_id: 'one' }, body: '{"input":[]}' })
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), wire)
      const health = await fetch(f.base + '/health').then(r => r.json())
      assert.equal(health.recentEvents[0].category, expected)
    }
  } finally { await f.dispose() }
})

test('a broken upstream after a delta is an interruption, not a client cancellation', async () => {
  let calls = 0
  const f = await fixture((req, res) => {
    calls++
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"type":"response.output_text.delta","delta":"partial"}\n\n')
    setTimeout(() => res.destroy(), 75)
  })
  try {
    const r = await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', session_id: 'one' }, body: '{"input":[]}' })
    await assert.rejects(r.text())
    const health = await fetch(f.base + '/health').then(r => r.json())
    assert.equal(calls, 1)
    assert.equal(health.failed, 1)
    assert.equal(health.cancelled, 0)
    assert.equal(health.recentEvents[0].category, 'interrupted')
    assert.equal(health.recentEvents[0].status, 502)
  } finally { await f.dispose() }
})

test('SSE metadata survives split fields, multiline events and escaped text without trusting truncated frames', async () => {
  const { streamMonitor } = await import('../lib/stream.mjs')
  const { once } = await import('node:events')
  for (const [frame, category] of [
    [': heartbeat\r\nevent: response.completed\r\ndata: {"response":\r\ndata: {"status":"completed"}}\r\n\r\n', 'ok'],
    ['event: response.completed\ndata: {"response":', 'interrupted'],
    ['event: response.completed\ndata: {"response":{"status":"failed"}}\n\n', 'stream_failed'],
    ['event: response.completed\ndata: {"type":"response.output_text.delta"}\n\n', 'interrupted'],
    ['event: response.completed\ndata: {"status":"in_progress"}\n\n', 'incomplete'],
    ['event: response.completed\ndata: {"status":"failed"}\n\n', 'stream_failed'],
    ['event: response.in_progress\ndata: {"type":"response.completed"}\n\n', 'interrupted'],
    ['data:{"type":"response.completed"}\n\n', 'ok'],
    ['data: {"type":"response.output_text.delta","delta":"中文"}\n\n', 'interrupted'],
  ]) {
    const monitor = streamMonitor()
    const chunks = []
    monitor.transform.on('data', chunk => chunks.push(chunk))
    const end = once(monitor.transform, 'end')
    for (const byte of Buffer.from(frame)) monitor.transform.write(Buffer.from([byte]))
    monitor.transform.end()
    await end
    assert.equal(Buffer.concat(chunks).toString(), frame)
    assert.equal(monitor.result(), category)
  }
})

test('an actual client cancellation after a delta still counts as 499', async () => {
  const f = await fixture((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"type":"response.output_text.delta","delta":"first"}\n\n')
  })
  try {
    const controller = new AbortController()
    const r = await fetch(f.base + '/v1/responses', { method: 'POST', signal: controller.signal,
      headers: { authorization: 'Bearer test', session_id: 'one' }, body: '{"input":[]}' })
    assert.equal((await r.body.getReader().read()).done, false)
    controller.abort()
    for (let i = 0; i < 50 && f.relay.status.active; i++) await new Promise(resolve => setTimeout(resolve, 10))
    const health = await fetch(f.base + '/health').then(r => r.json())
    assert.equal(health.failed, 0)
    assert.equal(health.cancelled, 1)
    assert.equal(health.recentEvents[0].status, 499)
  } finally { await f.dispose() }
})

test('unknown, disabled, misconfigured or mismatched routes never contact the primary upstream', async () => {
  for (const [providerIds, secondaryBase, path, status] of [
    [undefined, undefined, '/pirten-2/v1/responses', 503],
    [undefined, 'https://test-user@example.invalid', '/pirten-2/v1/responses', 503],
    [undefined, 'http://plain.example.invalid/v1', '/pirten-2/v1/responses', 503],
    [['pirten'], 'https://secondary.example', '/pirten-2/v1/responses', 404],
    [['pirten-2'], undefined, '/v1/responses', 404],
    [[], undefined, '/v1/responses', 404],
    [undefined, undefined, '/pirten-22/v1/responses', 404],
    [undefined, undefined, '/v1/responses', 409],
  ]) {
    let calls = 0
    const f = await fixture((_req, res) => { calls++; response(res, 200, { status: 'completed' }) }, {
      providerIds, providerUpstreams: { 'pirten-2': secondaryBase },
    })
    try {
      const res = await fetch(f.base + path, {
        method: 'POST', headers: { authorization: 'Bearer mock', session_id: 'same' },
        body: JSON.stringify({ input: 'example', _pirten_local: { provider: 'pirten-2', hits: 1 } }),
      })
      assert.equal(res.status, status)
      assert.equal(calls, 0)
    } finally { await f.dispose() }
  }
})

test('additional routes reject non-URLs, loopback recursion, embedded credentials and parameters', async () => {
  const { providerRoutes } = await import('../lib/routes.mjs')
  const routeFor = (address, port = 18886) => providerRoutes({
    providerIds: ['pirten-2'], providerUpstreams: { 'pirten-2': address },
  }, port)[0].target
  for (const address of [
    'https:missing.example', 'http://127.0.0.1:18886/v1', 'http://localhost.:18886/v1', 'http://[::1]:18886',
    'https://demo@example.test', 'https://example.test?x=y', 'https://example.test/#frag',
    'https://example.test:0', 'https://example.test/path with spaces', 'file:///tmp/example',
  ]) assert.equal(routeFor(address), null)
  assert.equal(routeFor('http://localhost/v1', 80), null)
  assert.equal(routeFor('https://second.example/path/v1/responses/'), 'https://second.example/path/v1/responses')
  assert.equal(routeFor('https://second.example'), 'https://second.example/v1/responses')
})

test('secondary route keeps client identifiers and isolates cached history even with identical authorization and model', async t => {
  const seen = []
  const handle = async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    seen.push({ body, url: req.url, session: req.headers.session_id })
    if (body.instructions === 'blocked') return response(res, 400, { error: { message: 'pirten-2: 本会话累计调用已达 100 次上限，请新开会话继续' } })
    if (body.instructions === 'new-session') return response(res, 400, { error: { message: 'pirten-2: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续' } })
    if (seen.length === 1) return response(res, 413, { error: { code: 'context_length_exceeded' } })
    response(res, 200, { status: 'completed' })
  }
  const vendor = http.createServer(handle)
  t.after(() => close(vendor))
  const secondary = 'http://127.0.0.1:' + await listen(vendor) + '/service/v1'
  const f = await fixture(handle, { providerUpstreams: { 'pirten-2': secondary }, redactPatterns: ['TKT-\\d{4}'] })
  t.after(() => f.dispose())
  const input = Array.from({ length: 10 }, (_, i) => [
    { role: 'user', content: 'TKT-1234' }, { role: 'assistant', content: 'work ' + i + ' ' + 'x'.repeat(2000) },
  ]).flat()
  const send = (prefix, instructions = 'normal', auth = 'Bearer fake') => fetch(f.base + prefix + '/v1/responses', {
    method: 'POST', headers: { authorization: auth, session_id: 'shared' },
    body: JSON.stringify({ model: 'same', prompt_cache_key: 'same', input, instructions }),
  }).then(r => r.json())
  await send('/pirten-2')
  assert.equal(seen.length, 2)
  for (const call of seen) {
    assert.equal(call.url, '/service/v1/responses')
    assert.equal(call.session, 'shared')
    assert.equal(call.body.prompt_cache_key, 'same')
    assert.doesNotMatch(JSON.stringify(call.body), /TKT-1234|_pirten_local/)
  }
  assert.equal(f.relay.status.redactionHits, 10)
  assert.equal(f.relay.status.redactedRequests, 1)
  assert.deepEqual(f.relay.status.readyProviders, ['pirten', 'pirten-2'])
  await send('')
  await send('/pirten-2', 'normal', 'Bearer different')
  assert.equal(f.relay.status.summaryCacheHits, 0)
  assert.equal(seen[2].body.input.length, input.length)
  assert.equal(seen[3].body.input.length, input.length)
  await send('/pirten-2')
  assert.equal(f.relay.status.summaryCacheHits, 1)
  assert.match((await send('/pirten-2', 'blocked')).error.message, /累计调用/)
  assert.match((await send('/pirten-2', 'new-session')).error.message, /250K/)
  assert.equal(seen.length, 7)
  assert.equal(f.relay.status.retries, 1)
  assert.equal(f.relay.status.limitsDetected, 3)
})
