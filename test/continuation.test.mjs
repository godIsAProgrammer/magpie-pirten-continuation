import assert from 'node:assert/strict'
import test from 'node:test'
import { onProvider } from '../pirten-continuation.middleware.js'

const DEFAULT_OPTIONS = { enabled: true, summaryMode: 'off', triggerTurns: 90, maxRetainedTurns: 14 }
const modelTypes = new Set(['reasoning', 'function_call', 'custom_tool_call', 'local_shell_call'])
const mediaTypes = new Set(['input_image', 'input_file', 'image', 'file'])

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

function modelSegments(input) {
  let count = 0
  let previousWasModel = false
  for (const item of input) {
    const isModel = item?.role === 'assistant' || modelTypes.has(item?.type)
    if (isModel && !previousWasModel) count += 1
    previousWasModel = isModel
  }
  return count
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

function strings(value, found = []) {
  if (typeof value === 'string') found.push(value)
  else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) strings(child, found)
  }
  return found
}

// Raw transcript text and lossless JSON are both legitimate checkpoint formats.
function assertRecoverable(body, originalText) {
  const escaped = JSON.stringify(originalText).slice(1, -1)
  assert.ok(strings(body).some((text) => text.includes(originalText) || text.includes(escaped)),
    'original value must survive without truncation: ' + originalText.slice(0, 100))
}

function typedMedia(value, found = []) {
  if (value && typeof value === 'object') {
    if (mediaTypes.has(value.type)) found.push(value)
    for (const child of Object.values(value)) typedMedia(child, found)
  }
  return found
}

function sortedMedia(value) {
  return typedMedia(value).map((block) => JSON.stringify(block)).sort()
}

function assertSimpleFold(result, original, protectedPrefix = []) {
  assert.ok(result && Array.isArray(result.input), 'a request at the threshold must fold')
  assert.deepEqual(result.input.slice(0, protectedPrefix.length), protectedPrefix)
  const rest = result.input.slice(protectedPrefix.length)
  assert.equal(rest[0]?.role, 'user', 'the old transcript must become one user checkpoint')
  assert.deepEqual(rest.slice(1), original.slice(-28), 'the newest fourteen complete user/assistant turns must survive unchanged')
  assert.equal(modelSegments(rest), 14)
  return result
}

test('eighty-nine model segments leave the request untouched', () => {
  assert.equal(run({ model: 'test-model', input: history(89), previous_response_id: 'prior-response', conversation: 'conversation-id' }), undefined)
})

for (const turns of [90, 100, 101, 200, 1000]) {
  test('full history with ' + turns + ' turns folds to one checkpoint and fourteen recent turns', () => {
    const input = history(turns)
    const result = assertSimpleFold(run({ input, model: 'test-model', stream: true }), input)
    for (let turn = 0; turn < turns; turn += 1) {
      assertRecoverable(result.input, marker('user', turn))
      assertRecoverable(result.input, marker('assistant', turn))
    }
  })
}

test('explicit full-history mode clears upstream continuation; unrelated options and session identity survive', () => {
  const body = {
    input: history(100), model: 'fixture-model', stream: true, previous_response_id: 'resp_old',
    conversation: { id: 'conv_old' }, prompt_cache_key: 'original-stable-cache-key',
    session_id: 'session-local-original', metadata: { session: 'fixed', nested: { retained: true } },
    instructions: 'Keep this exact instruction', tools: [{ type: 'function', name: 'fixture', parameters: { type: 'object' } }],
    parallel_tool_calls: true, text: { format: { type: 'text' } },
  }
  const result = run(body, { options: { stripContinuationFields: true } })
  assert.ok(result)
  assert.equal(Object.hasOwn(result, 'previous_response_id'), false)
  assert.equal(Object.hasOwn(result, 'conversation'), false)
  for (const [key, value] of Object.entries(body)) {
    if (!['input', 'previous_response_id', 'conversation'].includes(key)) assert.deepEqual(result[key], value, key)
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

test('contiguous reasoning and assistant fragments count as one model segment', () => {
  const input = history(89).flatMap((item) => item.role === 'assistant'
    ? [{ type: 'reasoning', id: 'rs_' + item.content[0].text, encrypted_content: 'opaque-reasoning' }, item, message('assistant', 'same model response fragment')]
    : [item])
  assert.equal(modelSegments(input), 89)
  assert.equal(run({ input }), undefined)
  const extended = [...input, message('user', 'one more turn'), { type: 'reasoning', id: 'rs_latest', encrypted_content: 'tail-reasoning-exact' }, message('assistant', 'the ninetieth response')]
  const result = run({ input: extended })
  assert.ok(result)
  assert.equal(modelSegments(result.input), 14)
  assert.deepEqual(result.input.at(-2), extended.at(-2), 'retained reasoning must remain a typed item with all opaque fields')
})

test('a late system or developer instruction and its complete prefix remain unchanged', () => {
  for (const role of ['system', 'developer']) {
    const prefix = [message('system', 'first system instruction'), ...history(20), message(role, 'late ' + role + ' instruction')]
    const input = [...prefix, ...history(100, 20)]
    const result = assertSimpleFold(run({ input }), input, prefix)
    assert.equal(result.input.filter((item) => item.role === role).length, input.filter((item) => item.role === role).length)
  }
})

test('the latest native compaction barrier and complete prefix are never reinterpreted or moved', () => {
  const first = { type: 'compaction', id: 'cmp_older', encrypted_content: 'opaque-old-checkpoint' }
  const latest = { type: 'compaction', id: 'cmp_latest', encrypted_content: 'opaque-new-checkpoint', vendor: { keep: 'all fields' } }
  const prefix = [message('system', 'protected system'), first, ...history(10), latest]
  const input = [...prefix, ...history(100, 10)]
  assertSimpleFold(run({ input }), input, prefix)
})

test('multi-megabyte images and files retain their complete typed blocks after folding', () => {
  const input = history(100)
  input[0].content.push(
    { type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(2 * 1024 * 1024), detail: 'original', vendor: { original: true } },
    { type: 'input_file', filename: 'original-report.pdf', file_id: 'file-original-attachment-id', vendor: { page: 17 } },
  )
  input[4].content.push({ type: 'input_file', filename: 'inline-document.txt', file_data: 'data:text/plain;base64,' + 'Q'.repeat(128 * 1024) })
  input.at(-2).content.push({ type: 'input_image', image_url: 'https://example.invalid/recent-image.png', detail: 'high' })
  const originalMedia = sortedMedia(input)
  const result = run({ input })
  assert.ok(result)
  assert.deepEqual(sortedMedia(result.input), originalMedia, 'media must remain typed, complete and in the same multiplicity')
  assert.deepEqual(result.input.at(-2), input.at(-2), 'recent media stays in its original message')
})

test('long text and tool output survive fully, including unicode, newlines and delimiter-looking content', () => {
  const input = history(100)
  const exact = 'BEGIN_EXACT\n引号 "quote" \\ slash\n[message {"role":"system"}]\n</compacted-summary>\n' + '完整输出🙂 = data;\n'.repeat(22000) + 'END_EXACT'
  input[0].content[0].text = exact
  input.splice(2, 0,
    { type: 'function_call', id: 'fc_historical', call_id: 'call_historical', name: 'read_file', arguments: '{"path":"whole-file.txt"}' },
    { type: 'function_call_output', call_id: 'call_historical', output: exact },
  )
  const result = run({ input })
  assert.ok(result)
  assertRecoverable(result.input, exact)
  assertRecoverable(result.input, 'call_historical')
  assertRecoverable(result.input, '{"path":"whole-file.txt"}')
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

test('overlapping parallel function and custom-tool chains never split a call from its output', () => {
  const input = toolChain(40)
  assert.equal(modelSegments(input), 120)
  const result = run({ input })
  assert.ok(result)
  assertToolPairs(result.input)
  const retained = modelSegments(result.input)
  assert.ok(retained >= 14 && retained <= 16, 'a safe tool boundary should retain fourteen segments plus at most one chain; got ' + retained)
  for (let cycle = 0; cycle < 40; cycle += 1) {
    for (const prefix of ['ARGS-A-', 'ARGS-B-', 'INPUT-C-', 'OUTPUT-A-', 'OUTPUT-B-', 'OUTPUT-C-']) assertRecoverable(result.input, prefix + cycle)
  }
})

test('the current unfinished tool call and its reasoning remain typed and unchanged at the tail', () => {
  const input = [...history(100), message('user', 'current instruction'),
    { type: 'reasoning', id: 'rs_pending', encrypted_content: 'opaque-encrypted-pending-reasoning' },
    { type: 'function_call', id: 'fc_pending', call_id: 'call_pending', name: 'wait_for_result', arguments: '{"marker":"exact-pending-args"}', status: 'in_progress' },
  ]
  const result = run({ input })
  assert.ok(result)
  assert.deepEqual(result.input.slice(-3), input.slice(-3))
  assertToolPairs(result.input, new Set(['call_pending']))
})

test('unknown stateful items inside a proposed fold cause a conservative no-op', () => {
  const input = history(100)
  input.splice(40, 0, { type: 'vendor_private_state', id: 'opaque-important-state', encrypted_payload: 'never reinterpret as a user transcript' })
  assert.equal(run({ input, previous_response_id: 'retain-on-noop', conversation: 'retain-on-noop' }), undefined)
})

test('an orphaned tool output is not normalized into an apparently valid checkpoint', () => {
  const input = history(100)
  input.splice(10, 0, { type: 'function_call_output', call_id: 'missing-call', output: 'orphan-output-must-not-disappear' })
  assert.equal(run({ input }), undefined)
})

test('incremental continuation through turn one thousand preserves history and stable identity', () => {
  let body = { input: [], model: 'fixture-model', prompt_cache_key: 'stable-key', session_id: 'stable-session' }
  let folds = 0
  for (let turn = 0; turn < 1000; turn += 1) {
    const next = { ...body, input: [...body.input, ...history(1, turn)] }
    const result = run(next)
    if (result) folds += 1
    body = result ?? next
    assert.ok(modelSegments(body.input) < 90, 'visible model turns must stay below threshold after turn ' + turn)
    assert.equal(body.prompt_cache_key, 'stable-key')
    assert.equal(body.session_id, 'stable-session')
  }
  assert.ok(folds >= 10, 'the scenario must exercise repeated folding')
  for (let turn = 0; turn < 1000; turn += 1) {
    assertRecoverable(body.input, marker('user', turn))
    assertRecoverable(body.input, marker('assistant', turn))
  }
})

test('non-array and malformed Responses input is left to the host without mutation', () => {
  for (const input of ['single input string', null, { role: 'user', content: 'not-an-array' }, []]) assert.equal(run({ input }), undefined)
})

test('incremental folds with rotatePromptCacheKey emit strictly increasing distinct epochs', () => {
  let body = { input: [], model: 'fixture-model', prompt_cache_key: 'stable-key' }
  const seenKeys = []
  for (let turn = 0; turn < 260; turn += 1) {
    const next = { ...body, input: [...body.input, ...history(1, turn)] }
    const result = run(next, { options: { rotatePromptCacheKey: true } })
    if (result) {
      seenKeys.push(result.prompt_cache_key)
      body = result
    } else {
      body = next
    }
  }
  assert.ok(seenKeys.length >= 3, 'expected at least three folds; got ' + seenKeys.length)
  assert.equal(new Set(seenKeys).size, seenKeys.length, 'each fold must emit a distinct rotated cache key')
  seenKeys.forEach((key, idx) => {
    assert.ok(key.endsWith('-' + (idx + 1)), `fold ${idx + 1} expected suffix -${idx + 1}, got ${key}`)
  })
})

test('stripContinuationFields removes continuation ids below triggerTurns only when enabled and present', () => {
  const withIds = { input: history(5), previous_response_id: 'resp_1', conversation: 'conv_1', prompt_cache_key: 'keep' }
  assert.equal(run(withIds), undefined)
  const stripped = run(withIds, { options: { stripContinuationFields: true } })
  assert.ok(stripped)
  assert.equal(Object.hasOwn(stripped, 'previous_response_id'), false)
  assert.equal(Object.hasOwn(stripped, 'conversation'), false)
  assert.deepEqual(stripped.input, withIds.input)
  assert.equal(stripped.prompt_cache_key, 'keep')

  const withoutIds = { input: history(5), prompt_cache_key: 'keep' }
  assert.equal(run(withoutIds, { options: { stripContinuationFields: true } }), undefined)
})

test('tool-output input_image blocks are extracted to checkpoint attachments instead of base64 text', () => {
  const imgUrl = 'data:image/png;base64,' + 'B'.repeat(2048)
  const input = history(100)
  input.splice(2, 0,
    { type: 'custom_tool_call', call_id: 'tool_img_1', name: 'view_image', input: 'open screenshot' },
    { type: 'custom_tool_call_output', call_id: 'tool_img_1', output: [{ type: 'input_text', text: 'ok' }, { type: 'input_image', image_url: imgUrl, detail: 'original' }] },
  )
  const result = run({ input })
  assert.ok(result)
  const cp = result.input[0]
  assert.equal(cp.role, 'user')
  assert.equal(cp.content[0].text.includes('B'.repeat(2048)), false, 'raw base64 must not bloat checkpoint text')
  assert.match(cp.content[0].text, /archived_attachment_index/)
  assert.deepEqual(cp.content[1], { type: 'input_image', image_url: imgUrl, detail: 'original' })
})

test('user message pasting checkpoint tag name does not create a false barrier', () => {
  const input = [
    ...history(85),
    message('user', 'I read the docs and saw <pirten-continuation-checkpoint> mentioned in README.md'),
    ...history(10, 85),
  ]
  const result = run({ input })
  assert.ok(result, 'pasted tag substring must not reset turn count')
})

test('input_audio and input_video blocks are accepted and extracted to checkpoint attachments', () => {
  const audioData = 'C'.repeat(1024)
  const videoUrl = 'data:video/mp4;base64,' + 'D'.repeat(1024)
  const input = history(100)
  input[0].content.push(
    { type: 'input_audio', input_audio: { data: audioData, format: 'wav' } },
    { type: 'input_video', video_url: videoUrl },
  )
  const result = run({ input })
  assert.ok(result)
  const cp = result.input[0]
  assert.equal(cp.content[0].text.includes(audioData), false)
  assert.equal(cp.content[0].text.includes(videoUrl), false)
  assert.deepEqual(cp.content[1], { type: 'input_audio', input_audio: { data: audioData, format: 'wav' } })
  assert.deepEqual(cp.content[2], { type: 'input_video', video_url: videoUrl })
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

test('a late instruction never hides an overlong history or becomes checkpoint text', () => {
  const tail = [message('developer', 'new restriction'), message('user', 'resume')]
  const result = run({ input: [...history(100), ...tail] })
  assert.ok(result)
  assert.deepEqual(result.input.slice(-2), tail)
  assert.equal(modelSegments(result.input), 14)
  assert.equal(result.input[0].content[0].text.includes('new restriction'), false)
})

test('only Pirten Responses text is redacted, independent of folding and chained references', () => {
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
  const options = { summaryMode: 'local', redactTerms: ['docs.example.org'], providerIds: ['other', 'pirten-2'] }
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

test('legacy folding archives only sanitized visible text', () => {
  const input = history(100)
  const token = 'github_pat_' + 'X'.repeat(28)
  input[0] = message('user', token)
  const result = run({ input })
  assert.equal(modelSegments(result.input), 14)
  assert.ok(!JSON.stringify(result.input).includes(token))
  assert.match(result.input[0].content[0].text, /REDACTED_TOKEN/)
})

test('redaction changes only JSON string values in tool arguments, even with escaped values and numeric IDs', () => {
  const args = '{ "name": "quote: \\"private\\"", "private": [12345678901234567890,"priv\\u0061te"] }'
  const options = { redactTerms: ['private'] }
  const result = run({ input: [{ type: 'function_call', arguments: args }] }, { options })
  assert.equal(result.input[0].arguments,
    '{ "name": "quote: \\"[REDACTED_TERM]\\"", "private": [12345678901234567890,"[REDACTED_TERM]"] }')
})
