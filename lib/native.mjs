import { randomUUID } from 'node:crypto'
import { summarize } from './summary.mjs'

// With compact_model=default Magpie routes the checkpoint to the original
// provider. At the Responses boundary the trigger has become a synthetic
// tool-free request. Match the complete template, never just a quoted prefix.
export const checkpointPrompt = `You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.

Include:
- Current progress and key decisions made
- Important context, constraints, or user preferences
- What remains to be done (clear next steps)
- Any critical data, examples, or references needed to continue

Be concise, structured, and focused on helping the next LLM seamlessly continue the work.`

export function isMagpieCheckpoint(body) {
  const last = Array.isArray(body.input) && body.input.at(-1)
  return last?.type === 'message' && last.role === 'user' &&
    Array.isArray(last.content) && last.content.length === 1 &&
    last.content[0]?.type === 'input_text' && last.content[0].text === checkpointPrompt &&
    Array.isArray(body.tools) && body.tools.length === 0 &&
    body.tool_choice === 'auto' && body.parallel_tool_calls === false
}

// Magpie consumes the summary as a normal Responses reply and handles the
// actual Codex checkpoint and its later restoration.
export function checkpointReply(body) {
  const text = summarize(body.input.slice(0, -1), { native: true })
  if (!text) return
  const message = {
    id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  }
  return {
    object: 'response', id: 'resp_' + randomUUID(), status: 'completed',
    model: body.model, output: [message],
  }
}

export function checkpointStream(reply) {
  const item = reply.output[0]
  const events = [
    { type: 'response.created', response: { ...reply, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: reply },
  ]
  return events.map((event, sequence_number) =>
    'event: ' + event.type + '\ndata: ' + JSON.stringify({ ...event, sequence_number }) + '\n\n').join('')
}
