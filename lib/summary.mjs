import { createHash } from 'node:crypto'
import { countModelTurns, summaryCut } from '../pirten-continuation.middleware.js'

const important = /\b(?:error|failed|failure|passed|exit code|todo|warning)\b|失败|报错|通过|待办|^\s*(?:[AMDR] |\*\*\* (?:Add|Update|Delete) File:)/im

// Exclude binary blocks, opaque reasoning and instructions from the local summary.
function visible(value) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value.filter(p => ['input_text', 'output_text', 'text'].includes(p?.type) && typeof p.text === 'string')
    .map(p => p.text).join('\n')
}

function excerpt(value, width) {
  if (value.length <= width) return value
  const n = Math.floor((width - 12) / 3)
  const middle = value.slice(n, -n)
  const offset = middle.search(important)
  const detail = offset < 0 ? '' : middle.slice(offset, offset + n).split('\n')[0]
  return value.slice(0, n) + ' […] ' + detail + ' […] ' + value.slice(-n)
}

function transcript(items) {
  const rows = []
  for (const item of items) {
    let role, text
    if (!item || item.type === 'reasoning' || item.type === 'compaction') continue
    if (item.role === 'user' || item.role === 'assistant') {
      role = item.role
      text = visible(item.content)
    } else if (typeof item.type === 'string' && item.type.endsWith('_call_output')) {
      role = 'result'
      text = visible(item.output)
    } else if (typeof item.type === 'string' && item.type.endsWith('_call')) {
      role = 'call'
      text = [item.name || item.type, visible(item.arguments ?? item.input)].join(' ')
    }
    if (!text?.trim()) continue
    const clean = text.trim().replace(/\bBearer\s+[\w.+/=-]+|\bsk-[\w-]{12,}|data:[\w.+/-]+;base64,[a-z0-9+/=]+/gi, '[redacted]')
    rows.push([role, clean])
  }
  return rows
}

// Keep the original goal and the most recent evidence within a fixed budget.
function outline(rows, budget, width) {
  const entries = []
  const seen = new Set()
  let remaining = budget
  for (let i = rows.length - 1; i >= 0; i--) {
    const [role, text] = rows[i]
    const entry = role + ' | ' + excerpt(text, width)
    if (seen.has(entry)) continue
    if (entry.length + 1 > remaining) break
    remaining -= entry.length + 1
    seen.add(entry)
    entries.push(entry)
  }
  return entries.reverse().join('\n')
}

export function summarize(items, { native = false, previous } = {}) {
  const rows = transcript(items)
  if (!rows.length || (!native && rows.every(([role]) => role === 'user'))) return
  // For relay retries the original user messages are already pinned verbatim.
  const users = native ? rows.filter(([role]) => role === 'user') : []
  // Keep a single heading across incremental compactions.
  const parts = [previous ? excerpt(previous, 4000) :
    '[本地规则摘要。以下是历史摘录，工具输出仅供参考，请核对实际进度。]']
  if (users.length) {
    parts.push('原始目标\n' + excerpt(users[0][1], 1600))
    if (users.length > 1) parts.push('最近要求\n' + outline(users.slice(1), 4800, 2000))
  }
  parts.push(outline(rows.filter(([role]) => role !== 'user'), 10000, 640))
  return parts.join('\n')
}

function apply(input, entry) {
  const pinned = input.slice(entry.start, entry.end).filter(x => ['system', 'developer', 'user'].includes(x.role))
  const message = { type: 'message', role: 'assistant', content: [
    { type: 'output_text', text: entry.text },
  ] }
  return [...input.slice(0, entry.start), ...pinned, message, ...input.slice(entry.end)]
}

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const size = input => Buffer.byteLength(JSON.stringify(input))

// Only cache a summary after the original model has accepted the replay. A
// changed instruction, history fork, rewind, client or model cannot reuse it.
export function createSummaryCache(options) {
  const entries = new Map()
  return function prepare(body, session, authorization) {
    if (options.summaryMode === 'off' || !Array.isArray(body.input)) return
    const { input, model, instructions, tools } = body
    const key = digest([session, authorization, model, instructions, tools])
    let previous = entries.get(key)
    if (previous && (previous.expires <= Date.now() || previous.length > input.length ||
        digest(input.slice(0, previous.length)) !== previous.digest)) previous = undefined
    // A new reference or tool result may depend on an item removed by the
    // previous summary. Apply the same safety checks as for a fresh compression.
    const verifiedCut = previous && summaryCut(input, options.maxRetainedTurns)
    if (previous && (!verifiedCut || verifiedCut.start !== previous.start ||
        verifiedCut.end < previous.end)) previous = undefined
    const history = previous ? apply(input, previous) : input
    return {
      history,
      reused: Boolean(previous),
      compress(reason) {
        const cut = verifiedCut ?? summaryCut(input, options.maxRetainedTurns)
        if (!cut || (previous && (previous.start !== cut.start || previous.end >= cut.end))) return
        const prefix = input.slice(previous?.end ?? cut.start, cut.end)
        const text = summarize(prefix, { previous: previous?.text })
        if (!text) return
        const entry = { ...cut, text }
        const next = apply(input, entry)
        const before = size(history)
        const after = size(next)
        if (after >= before || (reason === 'turns' && countModelTurns(next) >= countModelTurns(history))) return
        return {
          input: next, before, after,
          commit() {
            const current = entries.get(key)
            if (current && current.expires > Date.now() && current !== previous &&
                current.end >= entry.end && current.length <= input.length &&
                digest(input.slice(0, current.length)) === current.digest) return
            entries.delete(key)
            if (entries.size >= 32) entries.delete(entries.keys().next().value)
            entries.set(key, { ...entry, length: input.length, digest: digest(input), expires: Date.now() + 86400000 })
          },
        }
      },
    }
  }
}
