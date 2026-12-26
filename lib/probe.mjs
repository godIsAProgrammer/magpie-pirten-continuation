// Only a complete error or the prelude of a Responses stream can trigger a retry.
const contextCodes = ['context_length_exceeded', 'context_window_exceeded']
const statuses = [400, 413, 422]
const sessionCodes = ['error', 'invalid_request_error']
const callsLimit = /^(?:pirten(?:-2)?\s*[:：]\s*)?本会话累计调用已达\s*100\s*次上限[，,。]\s*请(?:直接)?新开(?:一个)?会话继续(?:$|[（(，,。.\s])/i
const newSession = /^(?:pirten(?:-2)?\s*[:：]\s*)?当前会话上下文已接近\s*\d+\s*K\s*上限[，,。]\s*请(?:直接)?新开(?:一个)?会话继续(?:$|[（(，,。.\s])/i
const hasOutput = d => d?.output?.length || d?.choices?.length || d?.usage?.output_tokens > 0 || d?.output_text || d?.delta

// The usage log and live relay must agree. Only inspect the error envelope,
// never arbitrary nested fields or quoted parameters. A diagnosis by itself
// doesn't guarantee the request can be safely replayed.
export function classifyError(data, status, depth = 0) {
  if (!data || (status !== 200 && !statuses.includes(status)) || hasOutput(data) || hasOutput(data.response)) return
  const error = data.error ?? data
  if (!error || hasOutput(error)) return
  const codes = [data.status, data.status_code, error.status, error.status_code]
  if (codes.some(s => Number(s) >= 400 && !statuses.includes(Number(s)))) return
  const raw = typeof error === 'string' ? error : error.message
  const msg = typeof raw === 'string' ? raw.trim().replace(/^stream disconnected before completion:\s*/i, '') : ''
  if (msg.includes('疑似真实密钥或敏感违规内容')) return 'sensitive_blocked'
  if (msg.includes('本站只收文本')) return 'image_blocked'
  const kinds = [data.code, data.type, error.code, error.type].filter(Boolean)
  if (kinds.some(k => !sessionCodes.includes(k) && !contextCodes.includes(k))) return
  const context = kinds.some(k => contextCodes.includes(k))
  const sessionStatus = (status === 400 || status === 200) && !codes.some(s => Number(s) >= 400 && Number(s) !== 400)
  if (sessionStatus && !data.param && !error.param && newSession.test(msg)) return 'session_context'
  if (data.param || error.param) return context && !msg ? 'context' : undefined
  if (!depth && msg.startsWith('{')) {
    // Codex sometimes wraps a provider error inside error.message. Do not
    // expand the set of retry triggers on the basis of untrusted text.
    try {
      const inner = JSON.parse(msg)
      if (inner?.error && sessionStatus && classifyError(inner, status, 1) === 'session_context') return 'session_context'
    } catch { /* not a complete envelope */ }
    return
  }
  if (sessionStatus && callsLimit.test(msg)) return 'session_100'
  if (/^(?:pirten(?:-2)?\s*[:：]\s*)?本会话累计调用已达\s*100\s*次上限(?:$|[，,。.（(\s])/i.test(msg)) return 'call_limit'
  const diagnosis = msg.replace(/^(?:(?:pirten(?:-2)?|omniai|error|bad request|invalid_request_error|错误)\s*[:：]\s*)+/i, '')
  if (/^当前会话(?:模型已回复|已达)\s*\d+\s*轮[，,\s]*(?:达到)?上限(?:$|[，,。.（(\s])/.test(diagnosis) ||
      /^this conversation has reached \d+ model turns\b/i.test(diagnosis)) return 'turns'
  if (/^当前会话上下文已接近\s*\d+\s*K\s*上限(?:$|[，,。.（(\s])/i.test(diagnosis)) return 'context_near'
  // A server-side cap or instruction to start a new conversation takes
  // precedence over a generic context code in the same envelope.
  if (/新开|新建会话|累计调用|轮上限|达到上限|start (?:a )?new (?:session|conversation)|model turns|quota/i.test(msg)) return
  if (context) return 'context'
  if (/^context_(?:length|window)_exceeded(?:$|[\s:：,，.])/i.test(diagnosis) ||
      /^(?:(?:this|the) model['’]s )?maximum context length (?:is|of) \d+\b/i.test(diagnosis) ||
      /^(?:(?:(?:your|the|this) )?(?:input|prompt|request) )?exceeds the (?:model['’]s )?context window\b/i.test(diagnosis) ||
      /^上下文(?:窗口|长度)?(?:过长|(?:已)?(?:超过|超出|达到)(?:最大)?(?:长度)?(?:限制|上限))/.test(diagnosis)) return 'context'
}

export function classifyWire(value, status) {
  if (typeof value !== 'string') return classifyError(value, status)
  try { return classifyError(JSON.parse(value), status) }
  catch {
    if (!/^\s*(?:[\[{"<]|data:|event:)/i.test(value)) return classifyError(value.trim(), status)
  }
}

function prelude(text) {
  const frames = text.split(/\r?\n\r?\n/)
  frames.pop()
  for (const frame of frames) {
    const lines = frame.split(/\r?\n/)
    const data = lines.filter(x => x.startsWith('data:'))
    if (!data.length) continue
    const event = JSON.parse(data.map(x => x.slice(5)).join('\n'))
    const name = lines.findLast(x => x.startsWith('event:'))?.slice(6).trim()
    if (name && name !== 'message' && name !== event?.type) return false
    if (['response.created', 'response.in_progress'].includes(event?.type) &&
        !hasOutput(event.response) && !hasOutput(event)) continue
    if (hasOutput(event)) return false
    if (event?.type === 'response.failed') return classifyError(event.response, 200) || false
    if (event?.type === 'error') return classifyError(event, 200) || false
    return false // Any other event, including tool calls, commits the stream.
  }
}

// Replay the bytes already read and any outstanding read, including on timeout.
export async function probeResponse(response, enabled) {
  const stream = enabled && response.status === 200 && response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')
  if (!response.body || !(stream || statuses.includes(response.status))) return
  const reader = response.body.getReader()
  const chunks = []
  let pending, timer, reason, bytes = 0
  const timeout = new Promise(resolve => { timer = setTimeout(resolve, 1500) })
  try {
    while (reason === undefined && bytes < 65536 && chunks.length < 256) {
      pending = reader.read()
      const part = await Promise.race([pending, timeout])
      if (!part) break
      pending = undefined
      if (part.done) {
        if (!stream) {
          const text = Buffer.concat(chunks).toString('utf8')
          reason = classifyWire(text, response.status)
        }
        break
      }
      chunks.push(part.value)
      bytes += part.value.length
      if (bytes > 65536) break
      if (stream) {
        try { reason = prelude(Buffer.concat(chunks).toString('utf8')) }
        catch { break }
      }
    }
  } finally { clearTimeout(timer) }
  async function* replay() {
    try {
      yield* chunks
      while (true) {
        const next = await (pending || reader.read())
        pending = undefined
        if (next.done) return
        yield next.value
      }
    } finally { await reader.cancel().catch(() => {}) }
  }
  return { reason, replay, cancel: () => reader.cancel().catch(() => {}) }
}
