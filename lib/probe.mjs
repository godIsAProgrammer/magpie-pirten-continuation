// Only a complete error or the prelude of a Responses stream can trigger a retry.
const limit100 = /本会话累计调用已达\s*100\s*次上限/
const contextCodes = ['context_length_exceeded', 'context_window_exceeded']
const statuses = [400, 413, 422]

// The provider explicitly asks for a new session here. A generic context error
// only asks for less input and must keep the existing session.
const newSession = /^(?:pirten\s*[:：]\s*)?当前会话上下文已接近\s*\d+\s*K\s*上限[，,。]\s*请(?:直接)?新开(?:一个)?会话继续(?:$|[（(，,。.\s])/i
const sessionCodes = ['error', 'invalid_request_error', ...contextCodes]

function sessionMessage(data) {
  const error = data?.error ?? data
  if (!error || data.output?.length || data.choices?.length || data.usage?.output_tokens > 0) return ''
  const codes = [data.status, data.status_code, error.status, error.status_code]
  if (codes.some(s => Number(s) >= 400 && Number(s) !== 400)) return ''
  if ([data.code, error.code, error.type].some(c => c && !sessionCodes.includes(c))) return ''
  const message = typeof error === 'string' ? error : error.message
  return typeof message === 'string' ? message.trim().replace(/^stream disconnected before completion:\s*/i, '') : ''
}

export function isSessionContextError(data) {
  const text = sessionMessage(data)
  if (!text.startsWith('{')) return newSession.test(text)
  // Codex can put the complete provider error JSON inside error.message.
  // Unwrap at most one such envelope. Never search arbitrary fields or quotes.
  try {
    const inner = JSON.parse(text)
    return Boolean(inner?.error) && newSession.test(sessionMessage(inner))
  } catch { return false }
}

export function isSensitiveError(data) {
  const error = data?.error ?? data
  const message = typeof error === 'string' ? error : error?.message
  return typeof message === 'string' && message.includes('疑似真实密钥或敏感违规内容')
}

function classify(data) {
  if (!data || data.output?.length || data.choices?.length || data.usage?.output_tokens > 0) return
  const error = data.error ?? data
  for (const status of [data.status, data.status_code, error.status, error.status_code]) {
    if (Number(status) >= 400 && !statuses.includes(Number(status))) return
  }
  const msg = typeof error === 'string' ? error : error.message
  if (isSensitiveError(error)) return 'sensitive_blocked'
  if (isSessionContextError(data)) return 'session_context'
  if (typeof msg === 'string' && limit100.test(msg)) return 'session_100'
  if (contextCodes.includes(error.code) || contextCodes.includes(error.type)) return 'context'
  if (typeof msg !== 'string') return
  if (/本站只收文本/.test(msg)) return 'image_blocked'
  // A validation error may quote the offending parameter or a user's message.
  // Match the diagnosis at the start, after optional gateway/error labels.
  const diagnosis = msg.trim()
    .replace(/^stream disconnected before completion:\s*/i, '')
    .replace(/^(?:(?:pirten|omniai|error|bad request|invalid_request_error|错误)\s*[:：]\s*)+/i, '')
  if (/^当前会话(?:模型已回复|已达)\s*\d+\s*轮[，,\s]*(?:达到)?上限/.test(diagnosis) ||
      /^this conversation has reached \d+ model turns\b/i.test(diagnosis)) return 'turns'
  if (/^context_(?:length|window)_exceeded(?:$|[\s:：,，.])/i.test(diagnosis) ||
      /^(?:(?:this|the) model['’]s )?maximum context length (?:is|of) \d+\b/i.test(diagnosis) ||
      /^(?:(?:(?:your|the|this) )?(?:input|prompt|request) )?exceeds the (?:model['’]s )?context window\b/i.test(diagnosis) ||
      /^上下文(?:窗口|长度)?(?:过长|(?:已)?(?:超过|超出|达到)(?:最大)?(?:长度)?(?:限制|上限))/.test(diagnosis)) return 'context'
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
        !event.response?.output?.length && !event.response?.usage?.output_tokens) continue
    if (event?.type === 'response.failed') return classify(event.response) || false
    if (event?.type === 'error') return classify(event) || false
    return false // Any other event, including tool calls, commits the stream.
  }
}

// Replay the bytes already read and any outstanding read, including on timeout.
export async function probeResponse(response, enabled) {
  const stream = enabled && response.status === 200 && response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')
  if (!response.body || !(stream || response.status === 400 || (enabled && statuses.includes(response.status)))) return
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
          try { reason = classify(JSON.parse(text)) }
          catch {
            // A damaged JSON envelope, an HTML page or an event stream may
            // contain echoed input. Only interpret a standalone error message.
            if (!/^\s*(?:[\[{"<]|data:|event:)/i.test(text)) reason = classify(text.trim())
          }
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
