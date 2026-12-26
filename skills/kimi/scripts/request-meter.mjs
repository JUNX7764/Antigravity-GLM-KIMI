import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { paths } from './runtime.mjs';
import { meterProfile } from './meter-profile.mjs';
import { Budget, ReceiptReader } from './metering.mjs';

const maxRequest = 16 * 1024 * 1024;
const receiptGrace = 5000;

function reject(res, code, message = '本机计量请求被拒绝', extraHeaders = {}) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(code, { ...extraHeaders, 'Content-Type': 'application/json', Connection: 'close' });
  res.end(JSON.stringify({ error: { type: 'request_error', message } }));
}

async function readBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > maxRequest) throw Error();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function headersFor(req, route, body) {
  const headers = { 'content-type': 'application/json', 'content-length': body.length, 'accept-encoding': 'identity' };
  for (const [key, value] of Object.entries(req.headers)) {
    if (/^(?:accept|user-agent|openai-.*|x-msh-.*|x-stainless-.*)$/.test(key)) headers[key] = value;
  }
  if (route.oauth) headers.authorization = req.headers.authorization;
  else if (route.apiKey) headers.authorization = 'Bearer ' + route.apiKey;
  return { ...headers, ...route.headers };
}

// Keep reading the upstream after a CLI cancellation. Closing the downstream
// must not discard the last SSE usage frame. Never pipe error bodies, forward
// cookies, follow redirects or put upstream details into a task error.
async function relay(request, downstream, signal) {
  const [response] = await once(request, 'response');
  if (response.statusCode < 200 || response.statusCode >= 300 || response.aborted) {
    const code = response.statusCode;
    const retryAfter = response.headers['retry-after'];
    const aborted = response.aborted;
    response.destroy();
    const safeUpstreamError = !aborted && code >= 400 && code <= 599;
    const extraHeaders = {};
    if (safeUpstreamError && typeof retryAfter === 'string') {
      const value = retryAfter.trim();
      if (/^\d{1,6}$/.test(value) || /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) {
        extraHeaders['Retry-After'] = value;
      }
    }
    reject(downstream, safeUpstreamError ? code : 400, '服务商请求失败，HTTP ' + code, extraHeaders);
    return safeUpstreamError ? { upstreamError: true, statusCode: code } : undefined;
  }
  const type = response.headers['content-type'] || '';
  const sse = /^text\/event-stream\b/i.test(type);
  if ((!sse && !/^application\/json\b/i.test(type)) ||
      !['identity', undefined].includes(response.headers['content-encoding'])) {
    response.destroy();
    reject(downstream, 400, '无法读取服务商回执');
    return;
  }
  const reader = new ReceiptReader(sse);
  if (!downstream.destroyed) downstream.writeHead(200, {
    'Content-Type': sse ? 'text/event-stream' : 'application/json', 'Cache-Control': 'no-store',
  });
  try {
    for await (const chunk of response) {
      reader.push(chunk);
      if (!downstream.destroyed && !downstream.write(chunk))
        await once(downstream, 'drain', { signal }).catch(() => {});
    }
  } catch {
    // A transport failure after a complete usage event must still reach the
    // caller as an interruption. Never parse an unterminated fragment here.
    downstream.destroy();
    return sse && !reader.invalid ? reader.value : undefined;
  }
  if (!downstream.destroyed) downstream.end();
  return reader.finish();
}

export class RequestMeter {
  constructor(run) {
    this.run = run;
    this.budget = new Budget(run);
    this.active = new Set();
    this.upstream = new Set();
  }
  async start(source = fs.readFileSync(paths().config, 'utf8')) {
    const server = this.server = http.createServer({ maxHeaderSize: 32768 }, (req, res) => {
      res.on('error', () => res.destroy());
      const job = this.handle(req, res).catch(() => reject(res, 400));
      this.active.add(job);
      job.finally(() => this.active.delete(job));
    });
    server.maxConnections = 64;
    server.headersTimeout = 10000;
    server.requestTimeout = 30000;
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    this.host = '127.0.0.1:' + server.address().port;
    try {
      const { routes, profile } = meterProfile(source, this.run, 'http://' + this.host);
      this.routes = routes;
      return profile;
    } catch (e) {
      await this.close();
      throw e;
    }
  }
  async handle(req, res) {
    const route = this.routes?.get(req.url);
    const auth = req.headers.authorization;
    if (req.method !== 'POST' || req.headers.host !== this.host || req.headers.origin || !route ||
        (route.oauth ? !/^Bearer \S+$/.test(auth || '') : auth !== 'Bearer ' + route.token))
      return reject(res, 403);
    if (!/^application\/json\b/i.test(req.headers['content-type']) || req.headers['content-encoding'] ||
        Number(req.headers['content-length']) > maxRequest) return reject(res, 400);
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    let data;
    try { data = await readBody(req); } catch { return reject(res, 400); }
    if (!route.models.has(data?.model)) return reject(res, 403);
    if (data.stream && route.type !== 'openai_responses')
      data.stream_options = { ...data.stream_options, include_usage: true };
    const ticket = await this.budget.reserve(data, route, controller.signal);
    if (!ticket) return reject(res, 400, this.budget.fault || '任务已停止');
    let request, actual, timer;
    const disconnected = () => {
      if (!res.writableFinished) timer = setTimeout(() => request.destroy(), receiptGrace).unref();
    };
    try {
      const bytes = Buffer.from(JSON.stringify(data));
      const transport = route.url.protocol === 'https:' ? https : http;
      request = transport.request(route.url, { method: 'POST', agent: false, rejectUnauthorized: true,
        headers: headersFor(req, route, bytes) });
      this.upstream.add(request);
      request.on('error', () => {});
      if (controller.signal.aborted) disconnected();
      else controller.signal.addEventListener('abort', disconnected, { once: true });
      request.end(bytes);
      actual = await relay(request, res, controller.signal);
    } catch {
      reject(res, 400, '服务商连接中断，未能核实本次用量');
    } finally {
      controller.signal.removeEventListener('abort', disconnected);
      clearTimeout(timer);
      this.upstream.delete(request);
      request?.destroy();
      const upstreamError = Boolean(actual?.upstreamError);
      this.budget.settle(ticket, upstreamError ? undefined : actual, { upstreamError });
    }
  }
  stop() {
    this.budget.stop();
    if (this.server?.listening) this.server.close();
  }
  async close(grace = receiptGrace) {
    this.stop();
    this.server?.closeAllConnections();
    const drained = Promise.all([...this.active]);
    await Promise.race([drained, delay(grace, null, { ref: false })]);
    for (const request of this.upstream) request.destroy();
    await drained;
    this.routes?.clear();
  }
}
