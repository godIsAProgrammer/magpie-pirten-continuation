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

export function providerList(source) {
  if (source === undefined) return ['pirten', 'pirten-2'];
  if (!Array.isArray(source)) return [];
  var ids = [];
  for (var i = 0; i < Math.min(source.length, 16); i++) {
    var id = source[i];
    if (typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id) && ids.indexOf(id) < 0) ids.push(id);
  }
  return ids;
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

// Only a fully self-contained history may be shortened and resubmitted.
export function hasCompleteHistory(input) {
  if (!Array.isArray(input) || !input.length) return false;
  var history = scanHistory(input, 0);
  return Boolean(history && !history.pending);
}

function safeCut(input, start, retain) {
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
  if (!safe[cut]) {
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
  var split = safeCut(input, start, Math.min(keep, Math.floor(turns / 2)));
  if (!split || split.pending || split.retained >= turns) return 0;
  return { start: start, end: split.cut };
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
function redactPrivateKeys(text, hit) {
  // Scan delimiters once even if a log contains many unfinished PEM blocks.
  var delimiters = /-----(BEGIN|END) [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
  var result = '', offset = 0, start = -1, match;
  while ((match = delimiters.exec(text))) {
    if (match[1] === 'BEGIN' && start < 0) start = match.index;
    if (match[1] === 'END' && start >= 0) {
      hit();
      result += text.slice(offset, start) + '[REDACTED_PRIVATE_KEY]';
      offset = delimiters.lastIndex;
      start = -1;
    }
  }
  return offset ? result + text.slice(offset) : text;
}

function redactSecrets(text, hit) {
  if (!/(?:sk-|[spr]k_|gh[pousr]_|github_pat_|glpat-|hf_|npm_|AKIA|ASIA|AIza|xox[baprs]-|eyJ|[Bb][Ee][Aa][Rr][Ee][Rr]|-----BEGIN )/.test(text)) return text;
  if (text.indexOf('-----BEGIN ') >= 0) text = redactPrivateKeys(text, hit);
  function mask(label) {
    return function (match, prefix) { hit(); return prefix + label; };
  }
  return text
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+\/=-]{20,}/gi, mask('[REDACTED_TOKEN]'))
    .replace(/(^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, mask('[REDACTED_JWT]'))
    .replace(/(^|[^A-Za-z0-9_-])(?:sk-(?:[A-Za-z0-9_-]{4,}|\*{2,})|[spr]k_(?:live|test)_[A-Za-z0-9]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}\b|AIza[0-9A-Za-z_-]{20,})/g, mask('[REDACTED_KEY]'))
    .replace(/(^|[^A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|(?:hf|npm)_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/g, mask('[REDACTED_TOKEN]'));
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

// Both Magpie's synchronous ES2019 engine and the relay run these rules.
// Allow literals, character classes, anchors, fixed repetitions and one
// bounded range. No nested quantifiers, groups, alternation or backreferences.
function compilePattern(entry) {
  var source = typeof entry === 'string' ? entry : object(entry) && entry.pattern;
  var flags = object(entry) && own(entry, 'flags') ? entry.flags : '';
  var replacement = object(entry) && own(entry, 'replacement') ? entry.replacement : '[REDACTED_PATTERN]';
  if (typeof source !== 'string' || !source.trim() || source.length > 256 ||
      typeof flags !== 'string' || !/^(?:g?i?|ig)$/.test(flags) ||
      typeof replacement !== 'string' || !/^\[REDACTED_[A-Z_]{1,32}\]$/.test(replacement)) return null;
  var width = 0, ranges = 0, i = 0;
  while (i < source.length) {
    var ch = source.charAt(i++);
    if (ch === '^' || ch === '$') continue;
    if (ch === '\\') {
      var escape = source.charAt(i++);
      if (escape === 'b' || escape === 'B') continue;
      if (!escape || !/^(?:[dDsSwWnrt]|[^A-Za-z0-9])$/.test(escape)) return null;
    } else if (ch === '[') {
      var begin = i;
      while (i < source.length && source.charAt(i) !== ']') {
        if (source.charAt(i) === '\\') i++;
        i++;
      }
      if (i >= source.length || i === begin) return null;
      i++;
    } else if ('()|+*?{}]'.indexOf(ch) >= 0) return null;
    var repeat = 1;
    if (source.charAt(i) === '{') {
      var match = /^\{([1-9]\d{0,2})(?:,([1-9]\d{0,2}))?\}/.exec(source.slice(i));
      if (!match) return null;
      repeat = Number(match[2] || match[1]);
      if (repeat < Number(match[1]) || (match[2] && ++ranges > 1)) return null;
      i += match[0].length;
    }
    width += repeat;
    if (width > 256) return null;
  }
  if (!width) return null;
  try {
    var regex = new RegExp(source, flags.indexOf('i') >= 0 ? 'gi' : 'g');
    return { regex: regex, replacement: replacement };
  } catch (error) { return null; }
}

function compileRedaction(options) {
  var terms = [], patterns = [];
  var rawTerms = Array.isArray(options.redactTerms) ? options.redactTerms : [];
  var rawPatterns = Array.isArray(options.redactPatterns) ? options.redactPatterns : [];
  for (var i = 0; i < Math.min(64, rawTerms.length); i++) {
    var term = rawTerms[i];
    if (typeof term === 'string' && term.length <= 256 && term.trim()) terms.push(term);
  }
  for (var j = 0; j < Math.min(32, rawPatterns.length); j++) {
    var rule = compilePattern(rawPatterns[j]);
    if (rule) patterns.push(rule);
  }
  var config = {
    termCount: terms.length, patternCount: patterns.length,
    invalidTerms: rawTerms.length - terms.length + Number(options.redactTerms !== undefined && !Array.isArray(options.redactTerms)),
    invalidPatterns: rawPatterns.length - patterns.length + Number(options.redactPatterns !== undefined && !Array.isArray(options.redactPatterns)),
  };
  if (terms.length) {
    var source = terms.sort(function (a, b) { return b.length - a.length; })
      .map(function (term) { return term.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'); }).join('|');
    patterns.unshift({ regex: new RegExp(source, 'gi'), replacement: '[REDACTED_TERM]' });
  }
  return { patterns: patterns, config: config };
}

// Keep previously masked spans out of all subsequent custom rules. The relay
// may see an already masked request from the middleware, including JSON values.
function maskCustom(value, rule, hit) {
  var placeholders = /\[REDACTED_[A-Z_]+\]/g;
  var pos = 0, result = '', match, protectedSpan;
  rule.regex.lastIndex = 0;
  // Match the whole field so that a previous mask cannot create new ^ or $
  // boundaries. Advance through the placeholders only when a rule matches.
  while ((match = rule.regex.exec(value))) {
    if (!match[0].length) { rule.regex.lastIndex = match.index + 1; continue; }
    if (protectedSpan === undefined) protectedSpan = placeholders.exec(value);
    while (protectedSpan && placeholders.lastIndex <= match.index) protectedSpan = placeholders.exec(value);
    if (protectedSpan && protectedSpan.index < rule.regex.lastIndex) {
      rule.regex.lastIndex = placeholders.lastIndex;
      continue;
    }
    result += value.slice(pos, match.index) + rule.replacement;
    pos = rule.regex.lastIndex;
    hit();
  }
  return pos ? result + value.slice(pos) : value;
}

export function createRedactor(options) {
  var secrets = options.redactSecrets !== false;
  var compiled = compileRedaction(options);
  var hits = 0;
  function hit() { hits++; }
  function text(value) {
    if (typeof value !== 'string' || !value) return value;
    var next = secrets ? redactSecrets(value, hit) : value;
    for (var i = 0; i < compiled.patterns.length; i++) next = maskCustom(next, compiled.patterns[i], hit);
    return next;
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
    try { JSON.parse(value); } catch (error) { return text(value); }
    if (!/^\s*[\[{"]/.test(value)) return value;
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
  function redact(body, stats) {
    hits = 0;
    var next = withField(body, 'instructions', text(body.instructions));
    var input = body.input;
    // A custom term must not change Magpie's exact local compaction prompt.
    var end = !Array.isArray(input) ? 0 : isMagpieCheckpoint(body) ? input.length - 1 : input.length;
    var result = Array.isArray(input) ? mapChanged(input, function (entry, i) {
      return i < end ? item(entry) : entry;
    }) : text(input);
    if (stats) stats.hits = (stats.hits || 0) + hits;
    return withField(next, 'input', result);
  }
  redact.config = compiled.config;
  return redact;
}

/** Magpie onProvider: return undefined to keep the original outbound body. */
export function onProvider(body, ctx) {
  try {
    var options = object(ctx) && object(ctx.options) ? ctx.options : {};
    if (!object(ctx) || ctx.protocol !== 'responses' || !object(ctx.provider) || !object(body)) return undefined;
    var port = Number(ctx.options && ctx.options.port);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) port = 18886;
    var local = ctx.provider.origin === 'http://127.0.0.1:' + port || ctx.provider.origin === 'http://localhost:' + port;
    // A nonparticipant accidentally pointed at the relay must not look like a
    // direct request for its default route. Leave all other origins untouched.
    if (options.enabled === false || providerList(options.providerIds).indexOf(ctx.provider.id) < 0) {
      return local ? withField(body, '_pirten_local', { provider: null }) : undefined;
    }
    if (!(Array.isArray(body.input) || typeof body.input === 'string')) return undefined;
    var stats = { hits: 0 };
    var working = createRedactor(ctx.options || {})(body, stats);
    // Only the configured loopback origin understands this internal receipt.
    // The relay validates its route, then removes it before any forwarding.
    if (local) {
      working = withField(working, '_pirten_local', { provider: ctx.provider.id, hits: stats.hits });
    } else if (own(working, '_pirten_local')) {
      working = clone(working);
      delete working._pirten_local;
    }
    return working === body ? undefined : working;
  } catch (error) {
    return undefined;
  }
}
