import { randomUUID } from 'node:crypto'
import { summarize } from './summary.mjs'

export { checkpointPrompt, isMagpieCheckpoint } from '../pirten-continuation.middleware.js'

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
