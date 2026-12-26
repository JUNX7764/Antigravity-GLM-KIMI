// A reservation is made synchronously before the HTTP request is opened.
// Outstanding reservations are shared by the main agent and all its workers.
const count = n => Number.isSafeInteger(n) && n >= 0;
const positive = n => count(n) && n > 0;
const missing = '服务商未返回可核实的用量，无法继续控制预算，已停止派发。';

function one(...fields) {
  const values = fields.filter(v => v !== undefined);
  return values.length && values.every(v => count(v) && v === values[0]) ? values[0] : null;
}

export function receipt(usage) {
  if (!usage || typeof usage !== 'object' || usage.estimated || usage.source === 'estimated') return;
  const prompt = one(usage.prompt_tokens, usage.input_tokens);
  const output = one(usage.completion_tokens, usage.output_tokens);
  if (prompt == null || output == null || !positive(prompt + output) ||
      (usage.total_tokens !== undefined && usage.total_tokens !== prompt + output)) return;
  const cached = [usage.prompt_tokens_details?.cached_tokens, usage.input_tokens_details?.cached_tokens,
    usage.prompt_cache_hit_tokens, usage.cached_tokens];
  const cacheUnspecified = cached.every(v => v === undefined);
  const read = cacheUnspecified ? 0 : one(...cached);
  if (read == null || read > prompt) return;
  return { input: prompt - read, output, read, write: 0, total: prompt + output, cacheUnspecified };
}

// Look only at the terminal usage field. Retain neither generated text nor
// headers. Some providers send usage on the last choice, others after it.
export class ReceiptReader {
  constructor(stream) {
    this.stream = stream;
    this.decoder = new TextDecoder();
    this.partial = '';
    this.data = '';
  }
  frame(text) {
    if (!text || text.trim() === '[DONE]') return;
    let obj;
    try { obj = JSON.parse(text); } catch { return; }
    const usage = obj.usage ?? (['response.completed', 'response.incomplete'].includes(obj.type)
      ? obj.response?.usage : undefined);
    if (usage != null) {
      const parsed = receipt(usage);
      if (!parsed || (this.value && JSON.stringify(parsed) !== JSON.stringify(this.value))) this.invalid = true;
      else this.value = parsed;
    }
  }
  line(line) {
    if (!line) {
      this.frame(this.data);
      this.data = '';
    } else if (line.startsWith('data:')) {
      this.data += (this.data ? '\n' : '') + line.slice(5).trimStart();
    }
  }
  push(bytes) {
    if (this.invalid) return;
    this.partial += this.decoder.decode(bytes, { stream: true });
    if (this.stream) {
      const lines = this.partial.split(/\r?\n/);
      this.partial = lines.pop();
      for (const line of lines) this.line(line);
    }
    if (this.partial.length + this.data.length > 8 * 1024 * 1024) {
      this.invalid = true;
      this.partial = this.data = '';
    }
  }
  finish() {
    this.partial += this.decoder.decode();
    if (this.stream) {
      this.line(this.partial);
      this.line('');
    } else this.frame(this.partial);
    return this.invalid ? undefined : this.value;
  }
}

// Chat API text is byte-tokenized. Reserve one token per UTF-8 byte of the
// entire serialized request, plus template overhead, without assuming a cache
// hit. Media, references to server-side context and multiple completions have
// no such local bound and are refused with a nonzero budget.
const localFields = new Set([
  'model', 'messages', 'input', 'instructions', 'stream', 'stream_options', 'tools', 'tool_choice',
  'parallel_tool_calls', 'prompt_cache_key', 'prompt_cache_retention', 'reasoning', 'reasoning_effort',
  'thinking', 'text', 'temperature', 'max_tokens', 'max_completion_tokens', 'max_output_tokens',
  'response_format', 'store', 'n', 'top_p', 'top_k', 'stop', 'seed', 'frequency_penalty', 'presence_penalty',
  'user', 'service_tier', 'metadata', 'include', 'truncation', 'logprobs', 'top_logprobs', 'logit_bias',
  'safety_identifier', 'verbosity',
]);
function allowance(body, responses) {
  const items = responses ? body.input : body.messages;
  if (Object.keys(body).some(name => !localFields.has(name))) return;
  if (!(responses && typeof items === 'string') && !Array.isArray(items)) return;
  if (body.n != null && body.n !== 1) return;
  if (body.tools != null && (!Array.isArray(body.tools) || body.tools.some(t => t?.type !== 'function'))) return;
  for (const item of Array.isArray(items) ? items : []) {
    if (responses && item?.type && !['message', 'function_call', 'function_call_output', 'reasoning'].includes(item.type))
      return;
    if (!item || typeof item !== 'object' || item.audio || item.encrypted_content || item.attachments ||
        item.file_id || item.image_url || item.video_url || item.input_audio || (!responses && item.type)) return;
    for (const value of [item.content, item.output]) {
      if (value == null || typeof value === 'string') continue;
      if (!Array.isArray(value) || value.some(p => !['text', 'input_text', 'output_text', 'refusal'].includes(p?.type)))
        return;
    }
  }
  return Buffer.byteLength(JSON.stringify(body)) + 1024 +
    64 * ((Array.isArray(items) ? items.length : 1) + (body.tools?.length || 0));
}

export class Budget {
  constructor({ budget = 0, budgetBasis = 'net' }) {
    this.limit = budget;
    this.basis = budgetBasis;
    this.spent = this.reserved = this.missing = this.pending = this.blocked = this.upstreamErrors = 0;
    this.records = [];
    this.waiters = new Set();
  }
  refuse(message) {
    this.fault ||= message;
    this.blocked++;
    return null;
  }
  wake() {
    for (const notify of this.waiters) notify();
    this.waiters.clear();
  }
  stop() {
    this.stopped = true;
    this.wake();
  }
  async reserve(body, route, signal) {
    if (this.stopped || signal.aborted) return null;
    if (this.fault) return this.refuse(this.fault);
    const responses = route.type === 'openai_responses';
    const key = responses ? 'max_output_tokens' :
      (body.max_completion_tokens !== undefined || (route.type === 'kimi' && body.max_tokens === undefined)
        ? 'max_completion_tokens' : 'max_tokens');
    const caps = ['max_tokens', 'max_completion_tokens', 'max_output_tokens'].filter(k => body[k] !== undefined);
    const prompt = this.limit && allowance(body, responses);
    if (this.limit && (!prompt || caps.some(k => k !== key || !positive(body[k]))))
      return this.refuse('此请求的输入或输出范围无法可靠核算，预算保护已拦截，未转发。');
    while (!this.stopped && !this.fault && !signal.aborted) {
      const available = this.limit - this.spent - this.reserved;
      if (this.limit && available <= prompt) {
        if (!this.pending || this.limit - this.spent <= prompt)
          return this.refuse('剩余预算不足以覆盖本次输入和输出，已在请求发出前拦截。');
        // The budget may be available once a parallel request returns its receipt.
        await new Promise(resolve => {
          const done = () => {
            signal.removeEventListener('abort', done);
            this.waiters.delete(done);
            resolve();
          };
          this.waiters.add(done);
          signal.addEventListener('abort', done, { once: true });
        });
        continue;
      }
      if (this.limit) body[key] = Math.min(body[key] ?? 8192, available - prompt);
      const amount = this.limit ? prompt + body[key] : 0;
      this.reserved += amount;
      this.pending++;
      return { model: route.models.get(body.model), amount, cap: body[key] };
    }
    return this.fault ? this.refuse(this.fault) : null;
  }
  settle(ticket, actual, { upstreamError = false } = {}) {
    if (ticket.settled) return;
    ticket.settled = true;
    this.pending--;
    this.reserved -= ticket.amount;
    if (upstreamError) {
      this.upstreamErrors++;
      this.wake();
      return;
    }
    if (!actual) {
      this.missing++;
      if (this.limit) this.fault ||= missing;
    } else {
      this.records.push({ model: ticket.model, ...actual });
      this.spent += actual.total - (this.basis === 'total' ? 0 : actual.read);
      if (this.limit && (actual.total > ticket.amount || actual.output > ticket.cap || this.spent > this.limit))
        this.fault ||= '服务商回执超出预留范围，已停止后续请求。请核对预算及服务商账单。';
    }
    this.wake();
  }

  data(wire) {
    // Only match exact provider receipts. Never infer the agent of a cancelled
    // request from order, and never add CLI estimates to provider totals.
    const key = r => JSON.stringify([r.model, r.total, r.output, r.read]);
    const byUsage = new Map();
    for (const r of wire) {
      // Kimi 2.11 omits source for provider usage, but labels estimates.
      if (!['provider', 'unknown'].includes(r.source)) continue;
      const id = key(r);
      if (!byUsage.has(id)) byUsage.set(id, []);
      byUsage.get(id).push(r);
    }
    const groups = new Map();
    let total = 0, cacheRead = 0;
    for (const r of this.records) {
      const cli = byUsage.get(key(r))?.pop();
      const agent = cli?.agent || '未归属';
      const id = JSON.stringify([agent, r.model]);
      const row = groups.get(id) || { agent, model: r.model, source: 'provider',
        input: 0, output: 0, read: 0, write: 0, total: 0, requests: 0 };
      row.requests++;
      if (r.cacheUnspecified) row.cacheUnspecified = true;
      row.input += r.input - (cli?.write || 0);
      row.write += cli?.write || 0;
      row.output += r.output;
      row.read += r.read;
      row.total += r.total;
      total += r.total;
      cacheRead += r.read;
      groups.set(id, row);
    }
    // An unexpected CLI request without a corresponding transfer is also a
    // gap. This can happen if a future CLI adds another inference route.
    const extra = Math.max(0, wire.length - this.records.length - this.missing - this.pending);
    const missing = this.missing + extra;
    const known = this.records.length > 0 || !(this.pending + missing);
    return { rows: [...groups.values()], total: known ? total : null, cacheRead: known ? cacheRead : null,
      budgetUsed: known ? this.spent : null, metered: true, received: this.records.length,
      missing, pending: this.pending, reserved: this.reserved, blocked: this.blocked,
      cacheUnspecified: this.records.some(r => r.cacheUnspecified), incomplete: missing > 0 };
  }
}
