import assert from 'node:assert/strict'
import test from 'node:test'
import { onProvider, summaryCut, hasCompleteHistory, countModelTurns } from '../pirten-continuation.middleware.js'

const DEFAULT_OPTIONS = { enabled: true, summaryMode: 'off', triggerTurns: 90, maxRetainedTurns: 14 }

function message(role, text, extra = {}) {
  return { type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }], ...extra }
}

function marker(role, turn) {
  return role.toUpperCase() + '_' + turn + '_START exact ' + role + ' text ' + turn + ' ' + role.toUpperCase() + '_' + turn + '_END'
}

function history(turns, offset = 0) {
  const result = []
  for (let turn = offset; turn < turns + offset; turn += 1) {
    result.push(message('user', marker('user', turn)), message('assistant', marker('assistant', turn)))
  }
  return result
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

function run(body, { provider = 'pirten', protocol = 'responses', options = {} } = {}) {
  const before = structuredClone(body)
  deepFreeze(body)
  const result = onProvider(body, { provider: { id: provider }, protocol, options: { ...DEFAULT_OPTIONS, ...options } })
  assert.ok(!(result instanceof Promise), 'onProvider must return synchronously')
  assert.deepEqual(body, before, 'the original request must remain unchanged')
  if (result !== undefined) assert.notEqual(result, body, 'a folded request must be a new body')
  return result
}

for (const turns of [1, 89, 90, 100, 101, 200, 1000]) {
  test('history is unchanged before a response at ' + turns + ' turns', () => {
    const body = { input: history(turns), model: 'fixture-model', prompt_cache_key: 'stable-key' }
    for (const provider of ['pirten', 'pirten-2']) {
      for (const summaryMode of ['off', 'local']) {
        assert.equal(run(body, { provider, options: { summaryMode, triggerTurns: 2, rotatePromptCacheKey: true } }), undefined)
      }
    }
  })
}

test('redaction leaves all session and continuation fields in place, even with old options', () => {
  const body = {
    input: history(100), instructions: 'private', previous_response_id: 'resp_old', conversation: { id: 'conv_old' },
    prompt_cache_key: 'client-key', session_id: 'session', metadata: { session: 'fixed' },
  }
  const options = { stripContinuationFields: true, rotatePromptCacheKey: true, redactTerms: ['private'] }
  for (const provider of ['pirten', 'pirten-2']) {
    assert.deepEqual(run(body, { provider, options }), { ...body, instructions: '[REDACTED_TERM]' })
  }
})

for (const route of [
  { provider: 'unrelated', protocol: 'responses' },
  { provider: 'pirten', protocol: 'chat-completions' },
  { provider: 'pirten', protocol: 'anthropic' },
  { provider: 'pirten', protocol: 'responses', options: { enabled: false } },
]) {
  test('unmatched or disabled middleware returns undefined: ' + JSON.stringify(route), () => {
    assert.equal(run({ input: history(100), previous_response_id: 'keep-prior', conversation: 'keep-conversation', prompt_cache_key: 'keep-key' }, route), undefined)
  })
}

test('contiguous reasoning and assistant fragments count as one output segment', () => {
  const input = history(89).flatMap(item => item.role === 'assistant'
    ? [{ type: 'reasoning', encrypted_content: 'opaque' }, item, message('assistant', 'fragment')] : [item])
  assert.equal(countModelTurns(input), 89)
  assert.equal(run({ input }), undefined)
})

test('a late instruction does not get absorbed into the summary', async () => {
  const { createSummaryCache } = await import('../lib/summary.mjs')
  const tail = [message('developer', 'new restriction'), message('user', 'resume')]
  const input = [...history(100), ...tail]
  const result = createSummaryCache({ maxRetainedTurns: 14 })({ input }, 'test', 'test').compress()
  assert.deepEqual(result.input.slice(-2), tail)
  assert.equal(result.input.filter(i => JSON.stringify(i).includes('new restriction')).length, 1)
})

test('references, compactions and unfinished tools are not self-contained', () => {
  for (const item of [
    { type: 'compaction', encrypted_content: 'opaque' }, { type: 'item_reference', id: 'old' },
    { type: 'vendor_private_state', id: 'unknown' }, { type: 'function_call', call_id: 'pending' },
    { type: 'function_call_output', call_id: 'missing', output: 'unpaired' },
  ]) assert.equal(hasCompleteHistory([...history(12), item]), false)
})

function toolChain(cycles) {
  const result = []
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    result.push(
      message('user', 'chain-user-' + cycle),
      { type: 'reasoning', id: 'reason-' + cycle, encrypted_content: 'opaque-' + cycle },
      { type: 'function_call', call_id: 'a-' + cycle, name: 'parallel_a', arguments: 'ARGS-A-' + cycle },
      { type: 'function_call', call_id: 'b-' + cycle, name: 'parallel_b', arguments: 'ARGS-B-' + cycle },
      { type: 'function_call_output', call_id: 'a-' + cycle, output: 'OUTPUT-A-' + cycle },
      { type: 'custom_tool_call', call_id: 'c-' + cycle, name: 'custom_c', input: 'INPUT-C-' + cycle },
      { type: 'function_call_output', call_id: 'b-' + cycle, output: 'OUTPUT-B-' + cycle },
      { type: 'custom_tool_call_output', call_id: 'c-' + cycle, output: 'OUTPUT-C-' + cycle },
      message('assistant', 'chain-final-' + cycle),
    )
  }
  return result
}

function assertToolPairs(input, pending = new Set()) {
  const calls = new Map()
  for (const item of input) {
    if (['function_call', 'custom_tool_call', 'local_shell_call'].includes(item.type)) {
      assert.equal(calls.has(item.call_id), false, 'duplicate retained call ' + item.call_id)
      calls.set(item.call_id, item)
    }
    if (['function_call_output', 'custom_tool_call_output', 'local_shell_call_output'].includes(item.type)) {
      assert.ok(calls.has(item.call_id), 'orphaned retained output ' + item.call_id)
      calls.delete(item.call_id)
    }
  }
  assert.deepEqual(new Set(calls.keys()), pending)
}

test('overlapping parallel calls and outputs remain paired across the summary boundary', () => {
  const input = toolChain(50)
  assert.equal(hasCompleteHistory(input), true)
  const cut = summaryCut(input, 14)
  assert.ok(cut.end > 0)
  assertToolPairs(input.slice(0, cut.end))
  assertToolPairs(input.slice(cut.end))
})

test('non-array and malformed inputs are left to the host', () => {
  for (const input of ['single input string', null, { role: 'user', content: 'not-an-array' }, []]) assert.equal(run({ input }), undefined)
})

test('media blocks and verbose tool results remain intact on the initial request', () => {
  const input = history(100)
  input[0].content.push(
    { type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(2 * 1024 * 1024) },
    { type: 'input_file', file_id: 'original' }, { type: 'input_audio', input_audio: { data: 'QQ==', format: 'wav' } },
    { type: 'input_video', video_url: 'https://example.invalid/video' },
  )
  input.push({ type: 'function_call', call_id: 'call-1', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call-1', output: '完整输出🙂'.repeat(22000) })
  assert.equal(run({ input }), undefined)
})

test('a chained request is never made stateless by the shipped configuration, even at the threshold', async () => {
  const pkg = JSON.parse(await (await import('node:fs/promises')).readFile(new URL('../package.json', import.meta.url), 'utf8'))
  for (const input of [[message('user', 'next')], history(100)]) {
    for (const chain of [{ conversation: 'id' }, { previous_response_id: 'resp' }]) {
      assert.equal(run({ input, ...chain }, { options: pkg.magpie.options }), undefined)
      assert.equal(run({ input, ...chain }), undefined)
    }
  }
})

test('only Pirten Responses text is redacted, without changing chained references', () => {
  const key = 'sk-' + 'F'.repeat(24)
  const token = 'ghp_' + 'T'.repeat(36)
  const opaque = { type: 'input_image', image_url: 'data:image/png;base64,' + key }
  const body = {
    model: key, instructions: 'task-manager disk-usage mask-id ' + key, previous_response_id: key,
    tools: [{ type: 'function', name: 'echo', description: key }],
    input: [
      { role: 'developer', content: 'see docs.Example.org/' + token },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: key }], encrypted_content: key },
      { type: 'message', role: 'user', content: [opaque, { type: 'input_text', text: 'Bearer ' + 'Z'.repeat(28) }] },
      { type: 'function_call', call_id: key, arguments: JSON.stringify({ token, url: 'DOCS.example.org', number: 5 }) },
      { type: 'function_call_output', call_id: key, output: [{ type: 'text', text: key }] },
      { type: 'local_shell_call', action: { type: 'exec', command: ['echo', key] } },
      { type: 'custom_tool_call', input: 'echo ' + token },
      { type: 'custom_tool_call_output', output: 'got ' + key },
      { type: 'compaction', encrypted_content: key },
    ],
  }
  const options = { summaryMode: 'local', redactTerms: ['docs.example.org'], providerIds: ['pirten'] }
  for (const provider of ['other', 'pirten-2']) assert.equal(run(body, { provider, options }), undefined)
  assert.equal(run(body, { options: { enabled: false } }), undefined)
  assert.equal(run(body, { protocol: 'chat-completions' }), undefined)
  const result = run(body, { options })
  assert.equal(result.instructions, 'task-manager disk-usage mask-id [REDACTED_KEY]')
  assert.equal(result.model, key)
  assert.equal(result.previous_response_id, key)
  assert.deepEqual(result.tools, body.tools)
  const items = result.input
  assert.equal(items[0].content, 'see [REDACTED_TERM]/[REDACTED_TOKEN]')
  assert.equal(items[1].summary[0].text, '[REDACTED_KEY]')
  assert.equal(items[1].encrypted_content, key)
  assert.deepEqual(items[2].content[0], opaque)
  assert.equal(items[2].content[1].text, 'Bearer [REDACTED_TOKEN]')
  assert.equal(items[3].call_id, key)
  assert.deepEqual(JSON.parse(items[3].arguments), { token: '[REDACTED_TOKEN]', url: '[REDACTED_TERM]', number: 5 })
  assert.equal(items[4].output[0].text, '[REDACTED_KEY]')
  assert.deepEqual(items[5].action.command, ['echo', '[REDACTED_KEY]'])
  assert.equal(items[6].input, 'echo [REDACTED_TOKEN]')
  assert.equal(items[7].output, 'got [REDACTED_KEY]')
  assert.deepEqual(items[8], body.input[8])
  assert.equal(run(result, { options }), undefined)
})

test('redaction handles string inputs, private key blocks, JWTs, literal terms and disabled rules', () => {
  const jwt = ['eyJ' + 'A'.repeat(16), 'eyJ' + 'B'.repeat(14), 'C'.repeat(30)].join('.')
  const delimiter = label => '-'.repeat(5) + label + ' PRIVATE KEY' + '-'.repeat(5)
  const pem = [delimiter('BEGIN'), 'dummy test material', delimiter('END')].join('\n')
  const body = { input: jwt + '\n' + pem + ' PRE[123] pre1' }
  assert.equal(run(body, { options: { redactSecrets: false } }), undefined)
  assert.equal(run(body, { options: { redactTerms: ['pre[123]'] } }).input,
    '[REDACTED_JWT]\n[REDACTED_PRIVATE_KEY] [REDACTED_TERM] pre1')
  assert.equal(run({ input: 'private' }, { options: { redactSecrets: false, redactTerms: ['PRIVATE'] } }).input, '[REDACTED_TERM]')
  assert.equal(run({ input: 'plain text' }, { options: { redactTerms: [null, '', ' ', 'a'.repeat(257)] } }), undefined)
})

test('legacy options cannot collapse the history when redacting a long input', () => {
  const input = history(100)
  const token = 'github_pat_' + 'X'.repeat(28)
  input[0] = message('user', token)
  const result = run({ input })
  assert.equal(result.input.length, input.length)
  assert.deepEqual(result.input.slice(1), input.slice(1))
  assert.equal(result.input[0].content[0].text, '[REDACTED_TOKEN]')
})

test('redaction changes only JSON string values in tool arguments, even with escaped values and numeric IDs', () => {
  const args = '{ "name": "quote: \\"private\\"", "private": [12345678901234567890,"priv\\u0061te"] }'
  const options = { redactTerms: ['private'] }
  const result = run({ input: [{ type: 'function_call', arguments: args }] }, { options })
  assert.equal(result.input[0].arguments,
    '{ "name": "quote: \\"[REDACTED_TERM]\\"", "private": [12345678901234567890,"[REDACTED_TERM]"] }')
})

test('the Responses allowlist defaults to two exact provider IDs, and explicit exclusions are honored', () => {
  const body = { input: 'DEMO-123456' }
  for (const provider of ['pirten', 'pirten-2']) {
    const options = { redactPatterns: ['DEMO-[0-9]{6}'] }
    assert.equal(run(body, { provider, options }).input, '[REDACTED_PATTERN]')
    for (const providerIds of [[], null, ['not-this-one'], [''], '*']) {
      assert.equal(run(body, { provider, options: { ...options, providerIds } }), undefined)
    }
  }
  for (const provider of ['pirten-22', 'pirten-2-test', 'other']) {
    assert.equal(run(body, { provider, options: { redactTerms: ['DEMO'] } }), undefined)
  }
  const opts = { providerIds: ['partner'], redactTerms: ['DEMO'] }
  assert.equal(run(body, { provider: 'partner', options: opts }).input, '[REDACTED_TERM]-123456')
  assert.equal(run(body, { provider: 'pirten-2', options: opts }), undefined)
})

test('patterns mask JSON values only, preserve numbers and placeholders, and count actual hits', async () => {
  const { createRedactor } = await import('../pirten-continuation.middleware.js')
  const opts = {
    redactPatterns: [{ pattern: '\\bDEMO-\\d{6}\\b', flags: 'gi', replacement: '[REDACTED_TICKET]' }, '[0-9]{6}', 'TICKET'],
    redactTerms: ['internal.example'],
  }
  const args = '{"DEMO-654321":"demo-123456","id":123456,"items":["654321","internal.example"]}'
  const body = {
    instructions: 'internal.example',
    input: [
      { type: 'function_call', name: 'DEMO-654321', call_id: '654321', arguments: args },
      message('user', 'DEMO-123456'),
    ],
  }
  const stats = { hits: 0 }
  const redact = createRedactor(opts)
  const masked = redact(body, stats)
  assert.equal(stats.hits, 5)
  assert.equal(
    masked.input[0].arguments,
    '{"DEMO-654321":"[REDACTED_TICKET]","id":123456,"items":["[REDACTED_PATTERN]","[REDACTED_TERM]"]}'
  )
  assert.equal(masked.input[0].call_id, '654321')
  assert.equal(masked.input[0].name, 'DEMO-654321')
  assert.equal(redact(masked, stats), masked)
  assert.equal(stats.hits, 5)
  assert.deepEqual(run(body, { options: opts }), masked)
})

test('invalid patterns never suppress valid rules, built-in secrets, or expose the rejected values', async () => {
  const { createRedactor } = await import('../pirten-continuation.middleware.js')
  const patterns = [
    'DEMO-\\d{4,6}',
    '[bad',
    '(x+)+$',
    'a.*b',
    'abc|def',
    'a{9999}',
    'a{0}',
    { pattern: 'HELLO', flags: 'z' },
    { pattern: 'WORLD', replacement: '$&' },
    'x'.repeat(257),
  ]
  const redact = createRedactor({ redactPatterns: patterns })
  assert.equal(redact.config.patternCount, 1)
  assert.equal(redact.config.invalidPatterns, patterns.length - 1)
  assert.doesNotMatch(JSON.stringify(redact.config), /DEMO|WORLD|HELLO/)
  const stats = { hits: 0 }
  const result = redact({ input: 'DEMO-12345 and sk-' + 'A'.repeat(18) + ' HELLO WORLD' }, stats)
  assert.equal(result.input, '[REDACTED_PATTERN] and [REDACTED_KEY] HELLO WORLD')
  assert.equal(stats.hits, 2)
})

test('internal route details stay on the configured loopback origin and never trust a supplied receipt', () => {
  const body = { input: 'plain', _pirten_local: { provider: 'pirten', hits: 99 } }
  const call = (id, origin) => onProvider(body, { protocol: 'responses', provider: { id, origin }, options: { port: 9876 } })
  assert.deepEqual(call('pirten-2', 'http://127.0.0.1:9876')._pirten_local, { provider: 'pirten-2', hits: 0 })
  assert.equal(call('other', 'http://127.0.0.1:9876')._pirten_local.provider, null)
  assert.equal(call('other', 'https://other.example'), undefined)
  for (const origin of ['https://second.example', 'http://127.0.0.1:9877', 'http://127.0.0.1:9876.example']) {
    assert.deepEqual(call('pirten-2', origin), { input: 'plain' })
  }
  assert.equal(body._pirten_local.hits, 99)
})

test('custom anchors apply to the whole field and malformed tool arguments still get masked', async () => {
  const { createRedactor } = await import('../pirten-continuation.middleware.js')
  const redact = createRedactor({ redactTerms: ['HIDE'], redactPatterns: ['^code', 'end$', '[0-9]{6}'] })
  const stats = { hits: 0 }
  const masked = redact(
    {
      input: [
        message('user', 'code endHIDEcode end'),
        { type: 'function_call', arguments: '["one", HIDE' },
        { type: 'function_call', arguments: '123456' },
      ],
    },
    stats
  )
  assert.equal(masked.input[0].content[0].text, '[REDACTED_PATTERN] end[REDACTED_TERM]code [REDACTED_PATTERN]')
  assert.equal(masked.input[1].arguments, '["one", [REDACTED_TERM]')
  assert.equal(masked.input[2].arguments, '123456')
  assert.equal(stats.hits, 4)
  assert.deepEqual(redact(masked, stats), masked)
  assert.equal(stats.hits, 4)
})
