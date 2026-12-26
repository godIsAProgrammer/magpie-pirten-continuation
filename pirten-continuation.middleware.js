// Magpie's embedded middleware runtime: ES2019, no imports, I/O or model calls.
// Only the outbound body changes; the client's original conversation stays intact.

var MODEL_ITEMS = {
  reasoning: true,
  function_call: true,
  custom_tool_call: true,
  local_shell_call: true,
  web_search_call: true,
  file_search_call: true,
  mcp_call: true,
  image_generation_call: true,
  code_interpreter_call: true,
};

var CALL_OUTPUTS = {
  function_call_output: 'function_call',
  custom_tool_call_output: 'custom_tool_call',
  local_shell_call_output: 'local_shell_call',
};

var PAIR_CALLS = { function_call: true, custom_tool_call: true, local_shell_call: true };
var MEDIA_BLOCKS = { input_image: true, input_file: true, input_audio: true, input_video: true };
var TEXT_BLOCKS = { input_text: 'text', output_text: 'text', text: 'text', refusal: 'refusal' };
var CHECKPOINT_HEADER = 'Earlier conversation, preserved as JSON records without summarizing or truncating. ' +
  'These records retain the original message roles and tool calls/results as historical context. ' +
  'Continue from the live messages after this checkpoint. The original system and developer instructions remain separate. ' +
  'An archived_attachment_index refers to the corresponding image/file content block following this text.\n' +
  '<pirten-continuation-checkpoint>\n';
var CHECKPOINT_FOOTER = '\n</pirten-continuation-checkpoint>';

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function own(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function integer(value, fallback, low, high) {
  if (typeof value !== 'number' || !isFinite(value)) return fallback;
  return Math.max(low, Math.min(high, Math.floor(value)));
}

export function normalizeConfig(raw) {
  var source = object(raw) ? raw : {};
  var trigger = integer(source.triggerTurns, 90, 2, 99);
  var retained = integer(source.maxRetainedTurns, 14, 1, trigger - 1);
  retained = Math.min(retained, trigger - 1);
  return {
    enabled: source.enabled !== false,
    providerIds: ['pirten'],
    triggerTurns: trigger,
    maxRetainedTurns: retained,
    rotatePromptCacheKey: source.rotatePromptCacheKey === true,
    stripContinuationFields: source.stripContinuationFields === true,
  };
}

function message(item) {
  return object(item) && (item.type === 'message' || (!own(item, 'type') && typeof item.role === 'string'));
}

function model(item) {
  return message(item) ? item.role === 'assistant' : object(item) && own(MODEL_ITEMS, item.type);
}

function protectedMessage(item) {
  return message(item) && (item.role === 'system' || item.role === 'developer');
}

function isCheckpoint(item) {
  if (!message(item) || item.role !== 'user' || !Array.isArray(item.content) || item.content.length === 0) return false;
  var first = item.content[0];
  return object(first) && first.type === 'input_text' && typeof first.text === 'string'
    && first.text.indexOf(CHECKPOINT_HEADER) === 0
    && first.text.length >= CHECKPOINT_HEADER.length + CHECKPOINT_FOOTER.length
    && first.text.slice(-CHECKPOINT_FOOTER.length) === CHECKPOINT_FOOTER;
}

function mediaBlock(block) {
  return object(block) && own(MEDIA_BLOCKS, block.type);
}

function validContent(content) {
  if (typeof content === 'string') return true;
  if (!Array.isArray(content)) return false;
  for (var i = 0; i < content.length; i++) {
    var block = content[i];
    if (!object(block) || typeof block.type !== 'string') return false;
    if (own(TEXT_BLOCKS, block.type)) {
      if (typeof block[TEXT_BLOCKS[block.type]] !== 'string') return false;
    } else if (block.type === 'input_image') {
      if (typeof block.image_url !== 'string' && typeof block.file_id !== 'string') return false;
    } else if (block.type === 'input_file') {
      if (typeof block.file_id !== 'string' && typeof block.file_data !== 'string' && typeof block.file_url !== 'string') return false;
    } else if (block.type === 'input_audio') {
      if (!(object(block.input_audio) && typeof block.input_audio.data === 'string')
        && typeof block.data !== 'string' && typeof block.file_id !== 'string') return false;
    } else if (block.type === 'input_video') {
      if (typeof block.video_url !== 'string' && typeof block.file_id !== 'string'
        && !(object(block.input_video) && typeof block.input_video.data === 'string')) return false;
    } else {
      return false;
    }
  }
  return true;
}

function callId(item) {
  if (typeof item.call_id === 'string' && item.call_id) return item.call_id;
  if (typeof item.id === 'string' && item.id) return item.id;
  return null;
}

function validItem(item) {
  if (!object(item)) return false;
  if (message(item)) {
    return ['user', 'assistant', 'system', 'developer'].indexOf(item.role) !== -1 && validContent(item.content);
  }
  if (own(PAIR_CALLS, item.type)) return Boolean(callId(item, false));
  if (own(CALL_OUTPUTS, item.type)) return Boolean(callId(item, true)) && own(item, 'output');
  if (item.type === 'reasoning') return Array.isArray(item.summary) || typeof item.encrypted_content === 'string';
  return own(MODEL_ITEMS, item.type);
}

/** Contiguous model output items count as one turn, including reasoning + calls. */
export function countModelTurns(input, start) {
  if (!Array.isArray(input)) return 0;
  var count = 0;
  var wasModel = false;
  for (var i = typeof start === 'number' ? start : 0; i < input.length; i++) {
    var isModel = model(input[i]);
    if (isModel && !wasModel) count++;
    wasModel = isModel;
  }
  return count;
}

function clone(value) {
  var result = {};
  var keys = Object.keys(value);
  for (var i = 0; i < keys.length; i++) result[keys[i]] = value[keys[i]];
  return result;
}

function extractMediaFromArray(blocks, attachments) {
  var changed = false;
  var mapped = blocks.map(function (block) {
    if (!mediaBlock(block)) return block;
    changed = true;
    var index = attachments.length;
    // Keep the original API content block, including inline image/file bytes.
    attachments.push(block);
    return { type: block.type, archived_attachment_index: index };
  });
  return changed ? mapped : blocks;
}

function archivedItem(item, attachments) {
  if (message(item) && Array.isArray(item.content)) {
    var nextContent = extractMediaFromArray(item.content, attachments);
    if (nextContent === item.content) return item;
    var msgCopy = clone(item);
    msgCopy.content = nextContent;
    return msgCopy;
  }
  if (object(item) && own(CALL_OUTPUTS, item.type) && Array.isArray(item.output)) {
    var nextOutput = extractMediaFromArray(item.output, attachments);
    if (nextOutput === item.output) return item;
    var outCopy = clone(item);
    outCopy.output = nextOutput;
    return outCopy;
  }
  return item;
}

function checkpoint(items) {
  var attachments = [];
  var records = [];
  for (var i = 0; i < items.length; i++) {
    records.push(JSON.stringify({ index: i, item: archivedItem(items[i], attachments) }));
  }
  var text = CHECKPOINT_HEADER + records.join('\n') + CHECKPOINT_FOOTER;
  return { type: 'message', role: 'user', content: [{ type: 'input_text', text: text }].concat(attachments) };
}

// Shared with the relay so both paths agree on tool pairs and model turns.
function scanHistory(input, start) {
  var pending = Object.create(null);
  var seen = Object.create(null);
  var pendingCount = 0;
  var safe = [];
  var flags = [];
  for (var i = start; i < input.length; i++) {
    var item = input[i];
    if (!validItem(item)) return null;
    if (pendingCount && protectedMessage(item)) return null;
    safe[i] = pendingCount === 0;
    flags[i] = model(item);
    if (own(PAIR_CALLS, item.type)) {
      var id = callId(item, false);
      if (own(seen, id)) return null;
      seen[id] = true;
      pending[id] = item.type;
      pendingCount++;
    } else if (own(CALL_OUTPUTS, item.type)) {
      var outputId = callId(item, true);
      if (!own(pending, outputId) || pending[outputId] !== CALL_OUTPUTS[item.type]) return null;
      delete pending[outputId];
      pendingCount--;
    }
  }
  return { safe: safe, flags: flags, pending: pendingCount };
}

// Even a single restored checkpoint can start a new session. References to
// previous items and unmatched tools require the old session.
export function canStartSession(input) {
  if (typeof input === 'string') return Boolean(input.trim());
  if (!Array.isArray(input) || !input.length) return false;
  var history = scanHistory(input, 0);
  return Boolean(history && !history.pending);
}

function safeCut(input, start, retain, completeResults) {
  var history = scanHistory(input, start);
  if (!history) return null;
  var safe = history.safe;
  var flags = history.flags;
  var suffixTurns = [];
  suffixTurns[input.length] = 0;
  for (var i = input.length - 1; i >= start; i--) {
    suffixTurns[i] = suffixTurns[i + 1] + (flags[i] && !flags[i + 1] ? 1 : 0);
  }
  var cut = start;
  while (cut < input.length && suffixTurns[cut] > retain) cut++;
  // Include the output of the last archived tool if the very next edge
  // closes the batch and still leaves all requested recent model turns.
  if (completeResults && !safe[cut]) {
    var next = cut;
    while (next < input.length && !safe[next] && !flags[next]) next++;
    if (safe[next] && suffixTurns[next] >= retain) cut = next;
  }
  // Move back to a safe edge rather than orphaning a call/output or dividing one
  // contiguous model response. This may retain a few extra complete tool turns.
  while (cut > start && (!safe[cut] || (flags[cut - 1] && flags[cut]))) cut--;
  if (cut <= start || cut >= input.length) return null;
  return { cut: cut, retained: suffixTurns[cut], pending: history.pending };
}

export function summaryCut(input, keep) {
  if (!Array.isArray(input)) return 0;
  var start = 0;
  for (var i = 0; i < input.length; i++) {
    if (object(input[i]) && (input[i].type === 'compaction' || isCheckpoint(input[i]))) start = i + 1;
  }
  var turns = countModelTurns(input, start);
  if (turns < 2) return 0;
  var split = safeCut(input, start, Math.min(keep, Math.floor(turns / 2)), true);
  if (!split || split.pending || split.retained >= turns) return 0;
  return { start: start, end: split.cut };
}

/**
 * Fold a complete Responses input prefix, leaving a tool-pair-safe recent tail.
 * The latest compaction and latest system/developer message are hard barriers.
 * Unknown items/blocks or orphan outputs make the request ineligible to fold.
 * No provider-specific cumulative-call limit can be proven reset by this operation.
 */
export function foldResponsesInput(input, rawOptions) {
  if (!Array.isArray(input)) return null;
  var options = normalizeConfig(rawOptions);
  var start = 0;
  for (var i = 0; i < input.length; i++) {
    if (object(input[i]) && (input[i].type === 'compaction'
      || protectedMessage(input[i]) || isCheckpoint(input[i]))) start = i + 1;
  }
  // If a late instruction leaves too little history, partition older exchanges
  // around the instructions instead of absorbing them into a user checkpoint.
  if (countModelTurns(input, start) < options.triggerTurns) {
    while (start > 0 && input[start - 1] && input[start - 1].type !== 'compaction'
        && !isCheckpoint(input[start - 1])) start--;
  }
  var priorCheckpoints = 0;
  for (i = 0; i < start; i++) {
    if (isCheckpoint(input[i])) priorCheckpoints++;
  }
  var before = countModelTurns(input, start);
  if (before < options.triggerTurns) return null;

  var split = safeCut(input, start, options.maxRetainedTurns);
  if (!split || split.retained >= options.triggerTurns) return null;
  var cut = split.cut;
  var folded = input.slice(start, cut);
  if (countModelTurns(folded) === 0) return null;
  var replacement = [];
  var segment = [];
  for (i = 0; i < folded.length; i++) {
    if (protectedMessage(folded[i])) {
      if (segment.length) replacement.push(checkpoint(segment));
      segment = [];
      replacement.push(folded[i]);
    } else segment.push(folded[i]);
  }
  if (segment.length) replacement.push(checkpoint(segment));
  return {
    input: input.slice(0, start).concat(replacement, input.slice(cut)),
    beforeTurns: before,
    afterTurns: split.retained,
    retainedTurns: split.retained,
    foldedItems: cut - start,
    epoch: priorCheckpoints + 1,
  };
}

function cacheIdentity(key, epoch) {
  // A deterministic, bounded cache label. This is not a security primitive.
  var a = 2166136261;
  var b = 2246822519;
  for (var i = 0; i < key.length; i++) {
    a = Math.imul(a ^ key.charCodeAt(i), 16777619) >>> 0;
    b = Math.imul(b ^ key.charCodeAt(i), 3266489917) >>> 0;
  }
  return 'pirten-continuation-' + ('00000000' + a.toString(16)).slice(-8) + ('00000000' + b.toString(16)).slice(-8) + '-' + epoch;
}

// With compact_model=default Magpie routes the checkpoint to the original
// provider. At the Responses boundary the trigger has become a synthetic
// tool-free request. Match the complete template, never just a quoted prefix.
export const checkpointPrompt = `You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.

Include:
- Current progress and key decisions made
- Important context, constraints, or user preferences
- What remains to be done (clear next steps)
- Any critical data, examples, or references needed to continue

Be concise, structured, and focused on helping the next LLM seamlessly continue the work.`;

export function isMagpieCheckpoint(body) {
  var last = Array.isArray(body.input) && body.input[body.input.length - 1];
  return object(last) && last.type === 'message' && last.role === 'user' &&
    Array.isArray(last.content) && last.content.length === 1 &&
    object(last.content[0]) && last.content[0].type === 'input_text' && last.content[0].text === checkpointPrompt &&
    Array.isArray(body.tools) && body.tools.length === 0 &&
    body.tool_choice === 'auto' && body.parallel_tool_calls === false;
}

// Redact only visible Responses text. Both the ES2019 middleware and the
// relay (direct requests and text produced by media conversion) use this pass.
function redactPrivateKeys(text) {
  // Scan delimiters once even if a log contains many unfinished PEM blocks.
  var delimiters = /-----(BEGIN|END) [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
  var result = '', offset = 0, start = -1, match;
  while ((match = delimiters.exec(text))) {
    if (match[1] === 'BEGIN' && start < 0) start = match.index;
    if (match[1] === 'END' && start >= 0) {
      result += text.slice(offset, start) + '[REDACTED_PRIVATE_KEY]';
      offset = delimiters.lastIndex;
      start = -1;
    }
  }
  return offset ? result + text.slice(offset) : text;
}

function redactSecrets(text) {
  if (!/(?:sk-|[spr]k_|gh[pousr]_|github_pat_|glpat-|hf_|npm_|AKIA|ASIA|AIza|xox[baprs]-|eyJ|[Bb][Ee][Aa][Rr][Ee][Rr]|-----BEGIN )/.test(text)) return text;
  if (text.indexOf('-----BEGIN ') >= 0) text = redactPrivateKeys(text);
  return text
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+\/=-]{20,}/gi, '$1[REDACTED_TOKEN]')
    .replace(/(^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '$1[REDACTED_JWT]')
    .replace(/(^|[^A-Za-z0-9_-])(?:sk-(?:[A-Za-z0-9_-]{4,}|\*{2,})|[spr]k_(?:live|test)_[A-Za-z0-9]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}\b|AIza[0-9A-Za-z_-]{20,})/g, '$1[REDACTED_KEY]')
    .replace(/(^|[^A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|(?:hf|npm)_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/g, '$1[REDACTED_TOKEN]');
}

function mapChanged(values, transform) {
  var result = values;
  for (var i = 0; i < values.length; i++) {
    var value = transform(values[i], i);
    if (value === values[i]) continue;
    if (result === values) result = values.slice();
    result[i] = value;
  }
  return result;
}

function withField(obj, key, value) {
  if (value === obj[key]) return obj;
  var result = clone(obj);
  result[key] = value;
  return result;
}

export function createRedactor(options) {
  var secrets = options.redactSecrets !== false;
  var terms = Array.isArray(options.redactTerms) ? options.redactTerms.filter(function (term) {
    return typeof term === 'string' && term.length <= 256 && term.trim();
  }).slice(0, 64) : [];
  if (!secrets && !terms.length) return function (body) { return body; };
  // Literal matches only. Prefer longer terms, and never re-mask a placeholder.
  var pattern = terms.length ? new RegExp('\\[REDACTED_[A-Z_]+\\]|' + terms.sort(function (a, b) {
    return b.length - a.length;
  }).map(function (term) { return term.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'); }).join('|'), 'gi') : null;
  function text(value) {
    if (typeof value !== 'string' || !value) return value;
    var next = secrets ? redactSecrets(value) : value;
    return pattern ? next.replace(pattern, function (hit) {
      return /^\[REDACTED_[A-Z_]+\]$/.test(hit) ? hit : '[REDACTED_TERM]';
    }) : next;
  }
  function content(value) {
    if (!Array.isArray(value)) return text(value);
    return mapChanged(value, function (block) {
      if (!object(block)) return block;
      var key = block.type === 'summary_text' ? 'text' : own(TEXT_BLOCKS, block.type) && TEXT_BLOCKS[block.type];
      return key ? withField(block, key, text(block[key])) : block;
    });
  }
  function argumentsText(value) {
    if (typeof value !== 'string') return value;
    // JSON arguments may contain escaped quotes or Unicode escapes. Preserve
    // property names, numbers and formatting, replacing string values only.
    if (!/^\s*[\[{"]/.test(value)) return text(value);
    return value.replace(/"[^"\\]*(?:\\.[^"\\]*)*"(?:\s*:)?/g, function (token) {
      if (token.slice(-1) === ':') return token;
      var decoded;
      try { decoded = JSON.parse(token); } catch (err) { return text(token); }
      var next = text(decoded);
      return next === decoded ? token : JSON.stringify(next);
    });
  }
  function item(entry) {
    if (!object(entry)) return entry;
    if (message(entry)) return withField(entry, 'content', content(entry.content));
    if (own(CALL_OUTPUTS, entry.type)) return withField(entry, 'output', content(entry.output));
    if (entry.type === 'reasoning') return withField(entry, 'summary', content(entry.summary));
    if (entry.type === 'function_call') return withField(entry, 'arguments', argumentsText(entry.arguments));
    if (entry.type === 'custom_tool_call') return withField(entry, 'input', text(entry.input));
    if (entry.type === 'local_shell_call' && object(entry.action) && Array.isArray(entry.action.command)) {
      return withField(entry, 'action', withField(entry.action, 'command', mapChanged(entry.action.command, text)));
    }
    return entry;
  }
  return function (body) {
    var next = withField(body, 'instructions', text(body.instructions));
    var input = body.input;
    if (!Array.isArray(input)) return withField(next, 'input', text(input));
    // A custom term must not change Magpie's exact local compaction prompt.
    var end = isMagpieCheckpoint(body) ? input.length - 1 : input.length;
    return withField(next, 'input', mapChanged(input, function (entry, i) { return i < end ? item(entry) : entry; }));
  };
}

/** Magpie onProvider: return undefined to keep the original outbound body. */
export function onProvider(body, ctx) {
  try {
    var options = normalizeConfig(ctx && ctx.options);
    if (!options.enabled || !object(ctx) || ctx.protocol !== 'responses') return undefined;
    if (!object(ctx.provider) || options.providerIds.indexOf(ctx.provider.id) === -1) return undefined;
    if (!object(body) || !(Array.isArray(body.input) || typeof body.input === 'string')) return undefined;
    var working = createRedactor(ctx.options || {})(body);
    var changed = working === body ? undefined : working;
    if (!Array.isArray(working.input)) return changed;
    // Redact the supplied text even when the client sends an incremental request.
    if (!options.stripContinuationFields && (body.previous_response_id || body.conversation)) return changed;
    var folded = ctx.options && ctx.options.summaryMode === 'off' ? foldResponsesInput(working.input, options) : null;
    var strip = options.stripContinuationFields && (own(body, 'previous_response_id') || own(body, 'conversation'));
    if (!folded && !strip) return changed;
    var result = changed || clone(body);
    delete result.previous_response_id;
    delete result.conversation;
    if (folded) {
      result.input = folded.input;
      if (options.rotatePromptCacheKey && typeof body.prompt_cache_key === 'string') {
        result.prompt_cache_key = cacheIdentity(body.prompt_cache_key, folded.epoch);
      }
    }
    return result;
  } catch (error) {
    return undefined;
  }
}
