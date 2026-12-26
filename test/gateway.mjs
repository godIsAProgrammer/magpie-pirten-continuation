// Real Magpie + Bun, isolated HOME and loopback-only synthetic vendors.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const home = realpathSync(mkdtempSync(join(tmpdir(), 'pirten-test-')))
const root = join(home, 'magpie-pirten-continuation')
cpSync(fileURLToPath(new URL('..', import.meta.url)), root, {
  recursive: true, filter: name => !/\/(?:\.git|node_modules|data\.js)$/.test(name),
})
async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}
const reserve = createServer()
const addr = '127.0.0.1:' + await listen(reserve)
const relayReserve = createServer()
const port = await listen(relayReserve)
const env = {
  HOME: home, PATH: process.env.PATH, XDG_CONFIG_HOME: join(home, '.config'),
  XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local/share'),
  MAGPIE_ADDR: addr, MAGPIE_PLUGIN_MARKET: 'off',
  MAGPIE_BUN: process.env.MAGPIE_BUN || execFileSync('which', ['bun'], { encoding: 'utf8' }).trim(),
}
const run = (...args) => execFileSync('magpie', args, {
  env, encoding: 'utf8', timeout: 20000, stdio: ['pipe', 'pipe', 'pipe'], input: 'local\n',
})
const calls = []
const otherCalls = []
const restoredSessions = []
const upstream = createServer(async (req, res) => {
  let raw = ''
  req.setEncoding('utf8')
  for await (const part of req) raw += part
  const body = JSON.parse(raw || '{}')
  if (!body.input) return res.writeHead(404).end()
  if (req.url === '/other/v1/responses') otherCalls.push(body)
  else calls.push(body)
  const reply = { object: 'response', id: 'resp_test', model: body.model, status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
    usage: { input_tokens: 10, output_tokens: 1 } }
  if (body.instructions === 'limited' && body.input.filter(x => x.role === 'assistant').length >= 100) {
    return res.writeHead(400).end(JSON.stringify({ error: { message: '当前会话已达 100 轮上限' } }))
  }
  if (body.instructions === 'restored-limit') {
    restoredSessions.push(req.headers.session_id)
    if (req.headers.session_id === restoredSessions[0]) {
      return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({
        error: { code: 'invalid_request_error', message: 'pirten: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）' },
      }))
    }
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const emit = event => res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  emit({ type: 'response.created', response: { ...reply, output: [], status: 'in_progress' } })
  if (body.instructions === 'cancel') {
    emit({ type: 'response.output_text.delta', delta: 'waiting' })
    return
  }
  if (body.instructions === 'disconnect' && calls.filter(c => c.instructions === 'disconnect').length === 1) {
    emit({ type: 'response.output_text.delta', delta: 'partial' })
    await delay(150)
    res.destroy()
    return
  }
  if (body.instructions === 'incomplete') {
    emit({ type: 'response.incomplete', response: { ...reply, output: [], status: 'incomplete' } })
  } else {
    emit({ type: 'response.output_text.delta', delta: 'ok' })
    emit({ type: 'response.completed', response: reply })
  }
  res.end()
})
const headers = { authorization: 'Bearer magpie', 'content-type': 'application/json', session_id: '01a20000-0000-7000-8000-000000000004' }
async function send(input, instructions, provider = 'pirten') {
  const res = await fetch('http://' + addr + '/backend-api/codex/responses', {
    method: 'POST', headers, signal: AbortSignal.timeout(12000),
    body: JSON.stringify({ model: provider + '/gpt-test', prompt_cache_key: headers.session_id, input, instructions, stream: true }),
  })
  const text = await res.text()
  assert.equal(res.status, 200, text.slice(0, 500))
  return text
}
function compactionItem(text) {
  const event = text.split('\n').filter(x => x.startsWith('data: {')).map(x => JSON.parse(x.slice(6)))
    .find(x => x.type === 'response.output_item.done' && x.item.type === 'compaction')
  assert.ok(event, text.slice(0, 200))
  return event.item
}
const health = () => fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(1000) }).then(r => r.json())
const message = (role, text) => ({ type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] })
const history = Array.from({ length: 100 }, (_, i) => [message('user', 'goal ' + i), message('assistant', 'progress ' + i)]).flat()
const latest = message('user', 'latest request')
let gateway, log = ''
try {
  assert.ok(run('data').includes(join(home, '.config/magpie')))
  const upstreamBase = 'http://127.0.0.1:' + await listen(upstream) + '/v1'
  const base = 'http://127.0.0.1:' + port + '/v1'
  // Guard against any host starting the service before loading plugin options.
  const service = join(root, 'service.mjs')
  writeFileSync(service, readFileSync(service, 'utf8').replace('https://free.pirten.com/v1', 'http://127.0.0.1:1/v1').replace('DEFAULT_PORT = 18886', 'DEFAULT_PORT = ' + port))
  const manifest = join(root, 'package.json')
  const pkg = JSON.parse(readFileSync(manifest))
  Object.assign(pkg.magpie.options, { port, upstreamBase, redactTerms: ['private.example', 'CONTEXT'] })
  writeFileSync(manifest, JSON.stringify(pkg))
  run('provider', 'add', 'pirten', 'url=' + base, 'responses=' + base, 'key=test', 'models=gpt-test', 'list=off', 'patience=off')
  run('model', 'api', 'pirten/gpt-test', 'responses')
  run('provider', 'retries', 'pirten', 'count=0')
  // Identical model names, different providers. Only Pirten uses the relay.
  const direct = upstreamBase.replace('/v1', '/other/v1')
  run('provider', 'add', 'other', 'url=' + direct, 'responses=' + direct, 'key=test', 'models=gpt-test', 'list=off', 'patience=off')
  run('model', 'api', 'other/gpt-test', 'responses')
  run('provider', 'add', 'pirten-2', 'url=' + direct, 'responses=' + direct, 'key=test-other', 'models=gpt-test', 'list=off', 'patience=off')
  run('model', 'api', 'pirten-2/gpt-test', 'responses')
  await new Promise(resolve => relayReserve.close(resolve))
  run('plugin', 'add', root)
  run('plugin', 'options', pkg.name, JSON.stringify(pkg.magpie.options))
  assert.match(run('codex', 'compact_model'), /model default$/m)
  await new Promise(resolve => reserve.close(resolve))
  gateway = spawn('magpie', ['serve'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const pipe of [gateway.stdout, gateway.stderr]) pipe.on('data', chunk => { log += chunk })
  for (let i = 0; i < 100; i++) {
    const ready = await fetch('http://' + addr + '/v1/models', { headers, signal: AbortSignal.timeout(1000) }).catch(() => null)
    if (ready?.ok && (await health().catch(() => null))?.ready) break
    if (i === 99) assert.fail('gateway or relay unavailable')
    await delay(100)
  }
  assert.match(await send([...history, latest], 'normal'), /response.completed/)
  assert.equal(calls[0].input.filter(x => x.role === 'assistant').length, 100)
  assert.equal(calls[0].input.at(-1).content[0].text, 'latest request')
  assert.match(await send([latest], 'incomplete'), /response.incomplete/)
  const status = await health()
  assert.equal(status.recentEvents[0].category, 'incomplete')
  assert.equal(status.failed, 1)
  console.log('Normal history unchanged and SSE incomplete verified')
  const first = calls.length
  const resumed = await send([...history, latest], 'limited')
  assert.match(resumed, /response.completed/)
  assert.doesNotMatch(resumed, /100 轮|本地规则摘要/)
  assert.deepEqual(calls.slice(first).map(c => c.model), ['gpt-test', 'gpt-test'])
  const retry = calls.at(-1).input
  assert.match(JSON.stringify(retry), /本地规则摘要/)
  assert.deepEqual(retry.slice(-29), calls[first].input.slice(-29))
  assert.equal(retry.filter(x => x.role === 'user').length, 101)
  assert.match(await send([...history, latest, message('assistant', 'ok'), message('user', 'go on')], 'limited'), /response.completed/)
  assert.equal(calls.length, first + 3)
  const summaryStats = await health()
  assert.equal(summaryStats.summaryMode, 'local')
  assert.equal(summaryStats.localSummaries, 1)
  assert.equal(summaryStats.summaryCacheHits, 1)
  assert.equal(summaryStats.continued, 1)
  const bytes = x => Buffer.byteLength(JSON.stringify(x))
  console.log('One request, 400 → local → completed, cache hit. Input bytes', bytes(calls[first].input), '→', bytes(retry))
  const other = [message('user', 'another task'), ...history.slice(1), latest]
  assert.match(await send(other, 'limited'), /response.completed/)
  assert.deepEqual(calls.at(-2).input[0].content[0].text, 'another task')
  assert.equal(calls.at(-2).input.filter(x => x.role === 'assistant').length, 100)
  assert.match(JSON.stringify(calls.at(-1).input), /本地规则摘要/)
  assert.equal((await health()).localSummaries, 2)
  console.log('Forked history compressed locally with one retry')
  {
    const before = calls.length
    const checkpoint = [...history.slice(0, 6), latest, { type: 'compaction_trigger' }]
    const stats = await health()
    const item = compactionItem(await send(checkpoint, 'native'))
    assert.equal(calls.length, before, 'native compaction must not contact the upstream')
    const after = await health()
    assert.equal(after.nativeCompactions, 1)
    assert.equal(after.attempts, stats.attempts)
    assert.equal(after.recentEvents[0].summarySource, 'native')
    assert.equal(otherCalls.length, 0)
    assert.match(await send([item, message('user', 'resume')], 'native'), /response.completed/)
    const restored = JSON.stringify(calls.at(-1).input)
    assert.match(restored, /本地规则摘要/)
    assert.match(restored, /latest request/)
    assert.equal(restored.split('本地规则摘要').length, 2)
    assert.equal(calls.length, before + 1)
    console.log('Pirten checkpoint stayed local and context was restored')
    const relayBeforeOther = await health()
    const otherItem = compactionItem(await send(checkpoint, 'native', 'other'))
    assert.equal(otherCalls.length, 1)
    assert.match(otherCalls[0].input.at(-1).content[0].text, /^You are performing a CONTEXT CHECKPOINT COMPACTION/)
    assert.match(await send([otherItem, message('user', 'resume')], 'normal', 'other'), /response.completed/)
    assert.equal(otherCalls.length, 2)
    assert.doesNotMatch(JSON.stringify(otherCalls), /本地规则摘要/)
    assert.equal(calls.length, before + 1)
    assert.equal((await health()).requests, relayBeforeOther.requests)
    assert.doesNotMatch(run('plugin', 'list'), /pirten-compact /)
    console.log('Other provider used its own compaction and chat without contacting the Pirten relay')

    const refused = await health()
    const resumed = await send([item, message('user', 'resume')], 'restored-limit')
    assert.match(resumed, /response.completed/)
    assert.doesNotMatch(resumed, /250K/)
    assert.equal(restoredSessions.length, 2)
    assert.ok(restoredSessions[0] && restoredSessions[1])
    assert.notEqual(restoredSessions[0], restoredSessions[1])
    assert.deepEqual(calls.at(-1).input, calls.at(-2).input)
    assert.match(JSON.stringify(calls.at(-1).input), /本地规则摘要/)
    const recovered = await health()
    assert.equal(recovered.requests, refused.requests + 1)
    assert.equal(recovered.attempts, refused.attempts + 2)
    assert.equal(recovered.sessionContextRetries, refused.sessionContextRetries + 1)
    assert.equal(recovered.continued, refused.continued + 1)
    assert.equal(recovered.localSummaries, refused.localSummaries)
    assert.equal(recovered.recentEvents[0].trigger, 'session_context')
    console.log('Restored checkpoint → 250K → new session → completed in one client request')
  }
  {
    const marker = 'private.example ' + 'ghp_' + 'Q'.repeat(28)
    const testInput = [message('user', marker)]
    const stats = await health()
    assert.equal(stats.version, pkg.version)
    assert.match(await send(testInput, 'redaction'), /response.completed/)
    assert.equal(calls.at(-1).input[0].content[0].text, '[REDACTED_TERM] [REDACTED_TOKEN]')
    for (const provider of ['pirten-2', 'other']) {
      assert.match(await send(testInput, 'redaction', provider), /response.completed/)
      assert.equal(otherCalls.at(-1).input[0].content[0].text, marker)
    }
    const checked = await health()
    assert.equal(checked.requests, stats.requests + 1)
    assert.equal(checked.attempts, stats.attempts + 1)
    assert.doesNotMatch(JSON.stringify(checked), /private\.example|ghp_/)
    console.log('Pirten redaction verified, pirten-2 and other received unchanged text')
  }
  // A warm Bun connection used to resend a POST internally after partial output.
  // Count actual vendor calls, since the relay cannot see a transport-level replay.
  await send([latest], 'warmup')
  const warm = await health()
  await send([latest], 'disconnect').catch(() => {})
  for (let i = 0; i < 50 && (await health()).active; i++) await delay(20)
  const afterBreak = await health()
  assert.equal(calls.filter(c => c.instructions === 'disconnect').length, 1)
  assert.equal(afterBreak.attempts, warm.attempts + 1)
  assert.equal(afterBreak.retries, warm.retries)
  assert.equal(afterBreak.cancelled, warm.cancelled)
  assert.equal(afterBreak.failed, warm.failed + 1)
  assert.equal(afterBreak.recentEvents[0].category, 'interrupted')
  console.log('A dropped stream after output produced one upstream POST and no replay')

  // Cancel at the relay boundary so Magpie client retry settings cannot mask it.
  const cancel = new AbortController()
  const waiting = await fetch(base + '/responses', {
    method: 'POST', headers, signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(5000)]),
    body: JSON.stringify({ model: 'gpt-test', input: [latest], instructions: 'cancel', stream: true }),
  })
  assert.equal(waiting.status, 200)
  assert.equal((await waiting.body.getReader().read()).done, false)
  cancel.abort()
  for (let i = 0; i < 50 && (await health()).active; i++) await delay(20)
  const cancelled = await health()
  assert.equal(cancelled.active, 0)
  assert.equal(cancelled.cancelled, afterBreak.cancelled + 1)
  assert.equal(cancelled.failed, afterBreak.failed)
  assert.equal(cancelled.recentEvents[0].status, 499)
  console.log('Client cancellation after partial output released the request and counted as 499')
} catch (err) {
  console.error(log.split('\n').filter(l => !l.includes('HTTPS_PROXY')).slice(-12).join('\n'))
  throw err
} finally {
  if (gateway && gateway.exitCode === null && !gateway.signalCode) {
    const stopped = once(gateway, 'exit')
    gateway.kill('SIGTERM')
    await stopped
  }
  if (reserve.listening) reserve.close()
  if (relayReserve.listening) relayReserve.close()
  upstream.close()
  upstream.closeAllConnections()
  rmSync(home, { recursive: true, force: true })
}
