import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { parseKimiConfig, parseToml } from '../skills/kimi/scripts/model-config.mjs';
import { modelRoute } from '../skills/kimi/scripts/sessions.mjs';
import { poolModels } from '../skills/kimi/scripts/collaboration.mjs';
import { RequestMeter } from '../skills/kimi/scripts/request-meter.mjs';
import { meterProfile } from '../skills/kimi/scripts/meter-profile.mjs';
import { Budget, receipt, ReceiptReader } from '../skills/kimi/scripts/metering.mjs';

const prompt = 'PRIVATE-FIXTURE-TEXT';
const key = 'upstream-test-credential';
const usage = { prompt_tokens: 1600, completion_tokens: 50, total_tokens: 1650, prompt_cache_hit_tokens: 1400 };
const data = { model: 'worker', messages: [{ role: 'user', content: prompt }], stream: true, max_tokens: 4096 };
const declaration = (provider, url) => [
  'default_model = "a/b"',
  '[providers."fixture.test"]',
  'type = "' + provider + '"',
  'api_key = "' + key + '"',
  'base_url = "' + url + '"',
  'custom_headers = { "X-Private" = "synthetic-header" }',
  '[models."a/b"]',
  'provider = "fixture.test"',
  'model = "worker"',
  'max_context_size = 100000',
  '[[permission.rules]]',
  'decision = "ask"',
  'pattern = "Write"',
].join('\n');
function options(source, budget = 0, budgetBasis = 'net') {
  const [m] = parseKimiConfig({ source }).models;
  return { model: m.alias, route: modelRoute(m), pool: '[]', budget, budgetBasis };
}
function events(res, result = usage) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  res.write('data: {"choices":[]}\n\n');
  if (result) res.write('data: ' + JSON.stringify({ choices: [], usage: result }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

async function fixture(t, { budget = 0, basis, type = 'openai', respond = res => events(res) } = {}) {
  const calls = [];
  const upstream = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    calls.push({ path: req.url, headers: req.headers, data: JSON.parse(text) });
    respond(res, calls.length);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const endpoint = 'http://127.0.0.1:' + upstream.address().port + '/custom/v1';
  const source = declaration(type, endpoint);
  const meter = new RequestMeter(options(source, budget, basis));
  t.after(async () => {
    await meter.close(50);
    upstream.closeAllConnections();
    upstream.close();
  });
  const profile = await meter.start(source);
  const config = parseToml(profile.text);
  const provider = config.providers['fixture.test'];
  const url = provider.base_url + (type === 'openai_responses' ? '/responses' : '/chat/completions');
  const headers = { Authorization: 'Bearer ' + profile.env[provider.api_key_env], 'Content-Type': 'application/json' };
  const post = async (payload = data, extra, destination = url) => {
    const response = await fetch(destination, { method: 'POST', headers: { ...headers, ...extra },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(5000) });
    return { status: response.status, text: await response.text() };
  };
  return { meter, budget: meter.budget, config, profile, endpoint, calls, post, url };
}

test('只允许本次指定的服务商和模型，不记录请求正文、密钥或鉴权头，任务结束后端口关闭', async t => {
  const f = await fixture(t);
  const { meter, budget, config, calls, profile, url, post } = f;
  assert.deepEqual(Object.keys(config.providers), ['fixture.test']);
  assert.equal(config.permission.rules[0].decision, 'ask');
  for (const secret of [prompt, key, 'synthetic-header', f.endpoint]) assert(!JSON.stringify(profile).includes(secret));
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\//);
  for (const request of [
    () => post(data, { authorization: 'Bearer wrong' }),
    () => post(data, { origin: 'https://attacker.invalid' }),
    () => post(data, {}, url + '?model=other'),
    () => post({ ...data, model: 'not-selected' }),
  ]) assert.equal((await request()).status, 403);
  assert.equal(calls.length, 0);
  assert.equal((await post(data, { 'X-Forwarded-Host': 'other.invalid', Cookie: 'private' })).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/custom/v1/chat/completions');
  assert.equal(calls[0].headers.authorization, 'Bearer ' + key);
  assert.equal(calls[0].headers['x-private'], 'synthetic-header');
  assert.equal(calls[0].headers.cookie, undefined);
  assert.equal(calls[0].headers['x-forwarded-host'], undefined);
  assert.equal(calls[0].data.messages[0].content, prompt);
  assert.equal(calls[0].data.stream_options.include_usage, true);
  for (const secret of [prompt, key, 'synthetic-header', f.endpoint]) assert(!JSON.stringify(budget).includes(secret));
  await meter.close();
  assert.equal(meter.server.listening, false);
  assert.equal(meter.routes.size, 0);
  await assert.rejects(post());
});

test('线路变化、明文远端、URL 凭证、注册表与环境覆盖在启动前拒绝，原始密钥不进入配置', () => {
  for (const url of ['http://fake.example/v1', 'https://test:private@fixture.invalid/v1',
    'https://invalid.example/v1?token=secret', 'not-a-url']) {
    const source = declaration('openai', url);
    assert.throws(() => meterProfile(source, options(source, 1000), 'http://127.0.0.1:1', {}), /预算/);
  }
  const origin = 'http://127.0.0.1:1';
  const src = declaration('openai', 'https://test.invalid/v1');
  assert.throws(() => meterProfile(src.replace('test.invalid','other.invalid'), options(src), origin, {}), /线路/);
  assert.throws(() => meterProfile(src, options(src), origin, { KIMI_MODEL_NAME: 'unexpected' }), /预算/);
  const changed = src.replace('api_key =', 'registry = "other"\napi_key =');
  assert.throws(() => meterProfile(changed, options(changed), origin, {}), /预算/);
  const fromEnv = src.replace('api_key = "' + key + '"', 'api_key_env = "TOKEN_FIXTURE"');
  assert.throws(() => meterProfile(fromEnv, options(fromEnv), origin, {}), /预算/);
  const local = meterProfile(fromEnv, options(fromEnv), origin, { TOKEN_FIXTURE: key });
  assert(!JSON.stringify(local.profile).includes(key));
  const oauth = src.replace('api_key = "' + key + '"', 'oauth = { storage = "file", key = "account-ref" }');
  assert.equal(parseToml(meterProfile(oauth, options(oauth), origin, {}).profile.text)
    .providers['fixture.test'].oauth.key, 'account-ref');
});

for (const basis of ['net', 'total']) {
  test('并发共用一个预算，回执前不能重复预留，收到回执后按 ' + basis + ' 计算', async t => {
    const hold = Promise.withResolvers(), ready = Promise.withResolvers();
    const f = await fixture(t, { budget: 2600, basis, respond(res, n) {
      if (n === 1) { ready.resolve(); hold.promise.then(() => events(res)); }
      else events(res);
    } });
    const first = f.post();
    await ready.promise;
    const next = f.post();
    try {
      for (let i = 0; i < 50 && !f.budget.waiters.size; i++) await delay(10);
      assert.equal(f.budget.waiters.size, 1);
      assert.equal(f.calls.length, 1);
      assert.equal(f.budget.reserved, 2600);
      assert(f.calls[0].data.max_tokens > 0 && f.calls[0].data.max_tokens < 2600);
    } finally { hold.resolve(); }
    assert.equal((await first).status, 200);
    assert.equal((await next).status, basis === 'net' ? 200 : 400);
    assert.equal(f.calls.length, basis === 'net' ? 2 : 1);
    assert.equal(f.budget.spent, basis === 'net' ? 500 : 1650);
    assert.equal(f.budget.reserved, 0);
    assert.equal(f.budget.pending, 0);
  });
}

test('不支持的输入、并行候选或无可靠上限时拒绝发送，不能绕开预算', async t => {
  const f = await fixture(t, { budget: 1000 });
  assert.equal((await f.post()).status, 400);
  assert.equal(f.calls.length, 0);
  const models = new Map([['worker', 'a/b']]);
  for (const change of [
    { n: 2 }, { messages: [{ content: [{ type: 'image_url', image_url: 'file' }] }] },
    { tools: [{ type: 'web_search' }] }, { max_tokens: -1 }, { previous_response_id: 'id' },
    { max_completion_tokens: 1 }, { messages: [{ audio: {} }] }, { extra_context: { file: 'url' } },
    { messages: [{ attachments: [{}] }] },
  ]) {
    const budget = new Budget({ budget: 100000 });
    assert.equal(await budget.reserve({ ...data, ...change }, { type: 'openai', models }, new AbortController().signal), null);
    assert.equal(budget.pending, 0);
    assert.ok(budget.fault);
  }
});

test('Responses API 的 JSON 非流式回执和输出上限，按缓存读核算', async t => {
  const f = await fixture(t, { budget: 3500, type: 'openai_responses', respond(res) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ usage: { input_tokens: 150, output_tokens: 8,
      input_tokens_details: { cached_tokens: 50 } } }));
  } });
  assert.equal((await f.post({ model: 'worker', input: 'hello', max_output_tokens: 51 })).status, 200);
  assert.equal(f.calls[0].path, '/custom/v1/responses');
  assert.equal(f.calls[0].data.max_output_tokens, 51);
  assert.equal(f.budget.spent, 108);
});

test('回执可能跨任意字节分片，兼容缓存字段和重复帧，冲突、负数、空值和估算均不作为实耗', () => {
  for (const bad of [
    null, {}, { prompt_tokens: 10 }, { ...usage, source: 'estimated' }, { ...usage, total_tokens: 2 }, { ...usage, completion_tokens: -1 },
    { ...usage, prompt_cache_hit_tokens: 2000 }, { ...usage, prompt_tokens_details: { cached_tokens: 200 } },
    { ...usage, completion_tokens: 1.1 }, { input_tokens: 0, output_tokens: 0 },
  ]) assert.equal(receipt(bad), undefined);
  for (const record of [{ usage }, { type: 'response.completed', response: { usage } }]) {
    const reader = new ReceiptReader(true);
    const packet = 'data: ' + JSON.stringify({ ...record, text: '中文' }) + '\r\n\r\n';
    for (const b of Buffer.from('data: {"usage":null}\r\n\r\n' + packet + packet + 'data: [DONE]'))
      reader.push(Buffer.of(b));
    assert.equal(reader.finish().total, 1650);
  }
  const reader = new ReceiptReader(true);
  for (const cached of [1,2]) reader.push(Buffer.from('data: ' + JSON.stringify({
    usage: { ...usage, prompt_cache_hit_tokens: cached },
  }) + '\n\n'));
  assert.equal(reader.finish(), undefined);
});

test('停止后有界等待迟到的回执，未归属不能塞给主控，估算不重复累计', async t => {
  const ready = Promise.withResolvers();
  const f = await fixture(t, { respond(res) { ready.resolve(res); } });
  const client = f.post().catch(() => null);
  const upstream = await ready.promise;
  const closing = f.meter.close(1000);
  await delay(50);
  events(upstream);
  await closing;
  await client;
  const estimates = [{ model: 'a/b', agent: 'main', source: 'estimated', total: 1650, read: 1400, output: 50, write: 0 }];
  const paid = f.budget.data(estimates);
  assert.equal(paid.rows[0].agent, '未归属');
  assert.equal(paid.total, 1650);
  assert.equal(paid.budgetUsed, 250);
  assert.equal(paid.incomplete, false);
  assert.equal(f.budget.data([{ ...estimates[0], source: 'provider' }]).rows[0].agent, 'main');
  assert.equal(f.budget.data(estimates).received, 1);
});

test('服务商未应答时按时关闭，计为缺失，不把未知当作 0', { timeout: 3000 }, async t => {
  const ready = Promise.withResolvers();
  const f = await fixture(t, { budget: 3000, respond() { ready.resolve(); } });
  const client = f.post().catch(() => null);
  await ready.promise;
  await f.meter.close(60);
  await client;
  const paid = f.budget.data([]);
  assert.equal(paid.total, null);
  assert.equal(paid.incomplete, true);
  assert.equal(paid.missing, 1);
  assert.equal(paid.pending, 0);
  assert.equal(f.meter.upstream.size, 0);
  assert.match(f.budget.fault, /回执|用量/);
});

test('无回执、重定向或服务商未遵守上限时，阻止后续请求且不将上游错误原文返回', async t => {
  for (const respond of [
    res => events(res, null),
    res => res.writeHead(307, { Location: '/other' }).end(key),
    res => events(res, { prompt_tokens: 10, completion_tokens: 8000 }),
  ]) {
    const f = await fixture(t, { budget: 3000, respond });
    const first = await f.post();
    assert(!first.text.includes(key));
    assert.equal((await f.post()).status, 400);
    assert.equal(f.calls.length, 1);
    assert.equal(f.budget.blocked, 1);
    assert.ok(f.budget.fault);
  }
});

test('重放三份回执实数，CLI 只记录 23723 时恢复 33471，补写记录只影响归属', () => {
  const budget = new Budget({});
  const wire = [];
  for (const [i, total] of [14070, 9653, 9748].entries()) {
    const actual = receipt({ prompt_tokens: total - 100, completion_tokens: 100, prompt_cache_hit_tokens: 2000 });
    budget.pending++;
    const ticket = { model: 'm', amount: 0 };
    budget.settle(ticket, actual);
    budget.settle(ticket, actual);
    wire.push({ ...actual, source: 'unknown', agent: ['main','agent-0','agent-1'][i], model: 'm' });
  }
  const partial = wire.slice(0, 2);
  assert.equal(partial.reduce((n, item) => n + item.total, 0), 23723);
  const summary = budget.data(partial);
  assert.equal(summary.rows.find(row => row.agent === '未归属').total, 9748);
  assert.equal(summary.total, 33471);
  assert.equal(summary.budgetUsed, 27471);
  assert.equal(budget.data(wire).total, 33471);
  assert.equal(budget.data(wire).rows.some(row => row.agent === '未归属'), false);
});

test('服务商未单列缓存时按全部输入计量，额外 CLI 调用明确标为缺失', async t => {
  const f = await fixture(t, { respond: res => events(res, { prompt_tokens: 100, completion_tokens: 1 }) });
  await f.post();
  assert.equal(f.budget.spent, 101);
  assert.equal(f.budget.data([]).cacheUnspecified, true);
  assert.equal(f.budget.data([{},{}]).missing, 1);
  assert.equal(f.budget.data([{},{}]).total, 101);
});

test('主模型和子模型的服务商、凭证分别绑定，两个端点共用总预算', async t => {
  const calls = [];
  async function provider() {
    const server = http.createServer(async (req,res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      calls.push({ port: server.address().port, auth: req.headers.authorization, payload: JSON.parse(body) });
      events(res);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    return server.address().port;
  }
  const a = await provider(), b = await provider();
  const source = declaration('openai', 'http://127.0.0.1:' + a + '/v1') + [
    '', '[secondary_model]', 'default_model = "second/worker"', '[providers.second]',
    'type = "kimi"', 'api_key = "second-token"', 'base_url = "http://127.0.0.1:' + b + '/v1"',
    '[models."second/worker"]', 'provider = "second"', 'model = "other"',
  ].join('\n');
  const run = options(source, 4200, 'total');
  run.pool = JSON.stringify(poolModels(parseKimiConfig({ source })));
  const meter = new RequestMeter(run);
  t.after(() => meter.close(50));
  const profile = await meter.start(source);
  assert(!JSON.stringify(profile).includes('second-token'));
  const providers = parseToml(profile.text).providers;
  const main = providers['fixture.test'], secondary = providers.second;
  const send = async (def, model, credentials = def) => {
    const response = await fetch(def.base_url + '/chat/completions', {
      method:'POST', headers:{'content-type':'application/json',
        authorization:'Bearer ' + profile.env[credentials.api_key_env]},
      body:JSON.stringify({ model, messages:data.messages, stream:true }),
    });
    await response.text();
    return response.status;
  };
  assert.equal(await send(main, 'worker', secondary), 403);
  assert.equal(await send(secondary, 'worker'), 403);
  assert.equal(await send(main, 'worker'), 200);
  assert.equal(await send(secondary, 'other'), 200);
  assert.equal(await send(main, 'worker'), 400);
  assert.equal(meter.budget.spent, 3300);
  assert.deepEqual(calls.map(c => [c.port, c.auth]), [[a,'Bearer ' + key], [b, 'Bearer second-token']]);
  assert(calls[0].payload.max_tokens > 0);
  assert(calls[1].payload.max_completion_tokens > 0);
});

test('完整用量帧之后上游断线，保留已核实回执且下游仍收到中断', async t => {
  const f = await fixture(t, { budget: 3000, respond(res) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [], usage }) + '\n\n');
    setTimeout(() => res.destroy(), 30);
  } });
  await assert.rejects(f.post());
  const result = f.budget.data([]);
  assert.equal(result.received, 1);
  assert.equal(result.missing, 0);
  assert.equal(result.total, 1650);
});

test('上游 429/503 错误透传状态码和安全 Retry-After，不泄露正文、不计缺失且不熔断预算', async t => {
  const f = await fixture(t, { budget: 3000, respond(res, n) {
    if (n === 1) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '2' });
      res.end(JSON.stringify({ error: { message: 'rate limit ' + key } }));
    } else if (n === 2) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': 'not-a-valid-delay' });
      res.end(key);
    } else if (n === 3) {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('down ' + key);
    } else {
      events(res);
    }
  } });
  const r1 = await fetch(f.url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + f.profile.env[f.config.providers['fixture.test'].api_key_env], 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  const t1 = await r1.text();
  assert.equal(r1.status, 429);
  assert.equal(r1.headers.get('retry-after'), '2');
  assert(!t1.includes(key));

  const r2 = await fetch(f.url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + f.profile.env[f.config.providers['fixture.test'].api_key_env], 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  const t2 = await r2.text();
  assert.equal(r2.status, 429);
  assert.equal(r2.headers.get('retry-after'), null);
  assert(!t2.includes(key));

  const r3 = await f.post();
  assert.equal(r3.status, 503);
  assert(!r3.text.includes(key));

  assert.equal(f.budget.fault, undefined);
  assert.equal(f.budget.missing, 0);
  assert.equal(f.budget.upstreamErrors, 3);
  assert.equal(f.budget.reserved, 0);

  const ok = await f.post();
  assert.equal(ok.status, 200);
  assert.equal(f.budget.spent, 250);
  assert.equal(f.budget.missing, 0);
  assert.equal(f.budget.data([]).incomplete, false);
});

test('meterProfile 移除含明文密钥的非推理 services，保留 oauth service，并在不支持时指明服务商名', () => {
  const origin = 'http://127.0.0.1:1';
  const withServices = declaration('openai', 'https://test.invalid/v1') + [
    '',
    '[services.search]',
    'api_key = "service-secret-value"',
    '[services.storage]',
    'oauth = { storage = "file", key = "storage-ref" }',
  ].join('\n');
  const generated = meterProfile(withServices, options(withServices), origin, {});
  assert(!generated.profile.text.includes('service-secret-value'));
  const parsed = parseToml(generated.profile.text);
  assert.equal(parsed.services?.search, undefined);
  assert.equal(parsed.services?.storage?.oauth?.key, 'storage-ref');

  const anthropic = declaration('anthropic', 'https://anthropic.invalid/v1');
  assert.throws(() => meterProfile(anthropic, options(anthropic), origin, {}), /fixture\.test.*anthropic/);
});
