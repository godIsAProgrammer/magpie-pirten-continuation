import { Transform } from 'node:stream'

// Only the envelope (type, status, error and response.*) determines completion.
// Keep small frames intact. For large ones discard arrays, nested objects and
// long strings incrementally, even when output precedes the terminal fields.
function envelope() {
  const limit = 65536
  let buffer = '', projected = '', depth = 0, skip = 0
  let quoted = false, escaped = false, token = ''
  function project(text) {
    for (let i = 0; i < text.length && projected.length <= limit; i++) {
      const c = text[i]
      if (quoted) {
        if (escaped) escaped = false
        else if (c === '\\') escaped = true
        else if (c === '"') {
          quoted = false
          if (!skip) projected += token.length > 256 ? '"…"' : '"' + token + '"'
          token = ''
          continue
        }
        if (!skip && token.length <= 256) token += c
      } else if (c === '"') quoted = true
      else if (c === '[' || c === '{') {
        depth++
        if (!skip) {
          projected += c
          if (c === '[' || depth > 2) skip = depth
        }
      } else if (c === ']' || c === '}') {
        if (skip === depth) skip = 0
        if (!skip) projected += c
        depth--
      } else if (!skip && !/\s/.test(c)) projected += c
    }
  }
  return {
    push(text) {
      if (buffer !== null && buffer.length + text.length <= limit) {
        buffer += text
        return
      }
      if (buffer !== null) {
        project(buffer)
        buffer = null
      }
      project(text)
    },
    read() {
      if (quoted || depth || projected.length > limit) return
      try { return JSON.parse(buffer ?? projected) }
      catch { /* No positive completion signal in a malformed or [DONE] frame. */ }
    },
  }
}

function outcome(body, streaming, name = '') {
  const response = streaming ? body?.response : undefined
  const status = response?.status ?? body?.status
  const type = body?.type
  if (body?.error || response?.error || ['failed', 'cancelled'].includes(status) ||
      type === 'response.failed' || type === 'error' || name === 'response.failed' || name === 'error') {
    return streaming ? 'stream_failed' : 'response_failed'
  }
  if (status === 'incomplete' || type === 'response.incomplete' || name === 'response.incomplete') return 'incomplete'
  if (streaming) {
    // A completion header alone cannot override a delta, a broken frame or
    // an explicit nonterminal status. Normal progress events are not failures.
    if (!body || typeof body !== 'object' || Array.isArray(body)) return
    if (name && name !== 'message' && type && name !== type) return
    if ((type ?? name) !== 'response.completed') return
    return status === undefined || status === 'completed' ? 'ok' : 'incomplete'
  }
  if (status === 'completed') return 'ok'
  if (['in_progress', 'queued'].includes(status)) return 'incomplete'
}

// Observe the wire without modifying it or waiting for the full response.
export function streamMonitor({ streaming = true, requireCompletion = true } = {}) {
  let data = envelope()
  let field = '', inValue = false, name = '', category = 'interrupted'
  function record(result) {
    if (result === 'stream_failed' || (result === 'incomplete' && category !== 'stream_failed') ||
        (result === 'ok' && category === 'interrupted')) category = result
  }
  function linePart(part, end) {
    // Retain only the field name across chunks, never a full data line.
    if (!inValue) {
      const colon = part.indexOf(':')
      const length = colon < 0 ? part.length : colon
      field = field.length + length > 5 ? 'ignore' : field + part.slice(0, length)
      inValue = colon >= 0
      if (inValue) part = part.slice(colon + 1)
    }
    if (inValue && field === 'data') {
      data.push(part)
      if (end) data.push('\n')
    } else if (inValue && field === 'event') {
      name += part.slice(0, 128 - name.length)
    } else if (end && !inValue && (!field || field === '\r')) {
      record(outcome(data.read(), true, name.trim()))
      data = envelope()
      name = ''
    }
    if (end) {
      field = ''
      inValue = false
    }
  }
  const decoder = new TextDecoder()
  const transform = new Transform({
    transform(chunk, encoding, done) {
      const text = decoder.decode(chunk, { stream: true })
      if (streaming) {
        const lines = text.split('\n')
        for (let i = 0; i < lines.length; i++) linePart(lines[i], i < lines.length - 1)
      } else data.push(text)
      done(null, chunk)
    },
    flush(done) {
      if (streaming) {
        linePart(decoder.decode(), true)
        linePart('', true)
      } else {
        data.push(decoder.decode())
        category = outcome(data.read(), false) ?? (requireCompletion ? 'unconfirmed' : 'ok')
      }
      done()
    },
  })
  return { transform, result: () => category }
}
