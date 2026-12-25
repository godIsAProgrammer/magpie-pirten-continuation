import { randomUUID } from 'node:crypto'
import { summarize } from './summary.mjs'

// Magpie sends Codex checkpoints to the configured compact_model, separately
// from the original model's relay. Never forward the client's headers or tools.
export function compactProvider() {
  const id = 'pirten-compact'
  async function handle(_url, init) {
    const body = JSON.parse(init.body)
    const input = body.input
    const last = Array.isArray(input) && input.at(-1)
    const prompt = Array.isArray(last?.content) ? last.content[0]?.text : last?.content
    if (new Headers(init.headers).get('x-magpie-caller-elsewhere') || body.model !== 'summary' ||
        last?.role !== 'user' || typeof prompt !== 'string' ||
        !prompt.startsWith('You are performing a CONTEXT CHECKPOINT COMPACTION.')) {
      return Response.json({ error: { message: 'Only local Magpie Codex compaction is supported.' } }, { status: 400 })
    }
    init.signal?.throwIfAborted()
    const summary = summarize(input.slice(0, -1), { native: true })
    if (!summary) return Response.json({ error: { message: 'No visible history to summarize.' } }, { status: 400 })
    const reply = {
      object: 'response', id: 'resp_' + randomUUID(), status: 'completed', model: body.model,
      output: [{ type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: summary, annotations: [] }] }],
    }
    return Response.json(reply)
  }
  return {
    config(cfg) {
      cfg.provider ??= {}
      cfg.provider[id] = {
        name: 'Pirten Compact', api: 'http://127.0.0.1:1/v1', npm: '@ai-sdk/openai', passthrough: true,
        models: { summary: { name: 'Codex compaction only' } },
      }
    },
    auth: {
      provider: id,
      methods: [{ type: 'api', label: 'Local only — enter local', placeholder: 'local' }],
      async loader() { return { fetch: handle } },
    },
  }
}
