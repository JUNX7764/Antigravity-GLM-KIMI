// Real Kimi CLI, fake account, loopback OAuth and streaming model. No live login.
// KIMI_BIN selects an absolute executable. KIMI_PLUGIN_ROOT can point at an installation.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const plugin = path.resolve(process.env.KIMI_PLUGIN_ROOT || repo);
const bin = process.env.KIMI_BIN || path.join(os.homedir(), '.kimi-code/bin/kimi');
assert(path.isAbsolute(bin), 'KIMI_BIN 必须为绝对路径');
fs.accessSync(bin, fs.constants.X_OK);
const tmp = path.join(repo, '.tmp');
fs.mkdirSync(tmp, { recursive: true });
assert(fs.lstatSync(tmp).isDirectory());
const root = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'oauth-cli-')));
const home = root + '/kimi', state = root + '/state', work = root + '/work';
const model = 'kimi-code/k3.2-flash';
const marker = randomBytes(24).toString('hex');
let generation = 0, credential, lock, failure, denyGrant = false, rejected = 0, supervisor;
const turns = [];
const server = http.createServer((req, res) => {
  handle(req, res).catch(error => {
    failure ??= error;
    res.writeHead(400).end();
  });
});

function tokens() {
  return {
    access_token: marker + '-access-' + generation,
    refresh_token: marker + '-refresh-' + generation,
    token_type: 'Bearer', expires_in: 7200, scope: 'fixture',
  };
}

function expire() {
  fs.writeFileSync(credential, JSON.stringify({ ...tokens(), expires_at: 1 }), { mode: 0o600 });
}

// Only inspect regular files in this fixture. Never follow runtime links into shared data.
function checkForCopies(dir) {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, item.name);
    if (item.isDirectory()) checkForCopies(file);
    if (item.isFile() && file !== credential)
      assert(!fs.readFileSync(file).includes(marker), '发现凭据副本 ' + path.relative(root, file));
  }
}

async function handle(req, res) {
  let body = '';
  for await (const chunk of req) body += chunk;
  const json = (data, code = 200) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  if (req.method === 'POST' && req.url === '/api/oauth/token') {
    const params = new URLSearchParams(body);
    assert.equal(params.get('grant_type'), 'refresh_token');
    assert(params.get('refresh_token') === tokens().refresh_token, '复用了旧的刷新凭据');
    assert(fs.statSync(lock).isDirectory(), '刷新未使用共享 OAuth 锁');
    checkForCopies(state + '/.tmp');
    if (denyGrant) {
      rejected++;
      return json({ error: 'invalid_grant', error_description: marker }, 401);
    }
    // Keep the refresh in flight while the other process acquires the same lock.
    await sleep(200);
    generation++;
    return json(tokens());
  }
  assert(req.headers.authorization === 'Bearer ' + tokens().access_token, '请求未使用最新凭据');
  if (req.method === 'GET' && req.url === '/v1/usages') return supervisor ? json({}, 503) : json({});
  if (req.method === 'POST' && req.url === '/v1/client_configs') return json({});
  assert.equal(req.method + ' ' + req.url, 'POST /v1/chat/completions');
  checkForCopies(state + '/.tmp');
  const request = JSON.parse(body);
  const prompt = request.messages.findLast(m => m.role === 'user' && /^fixture-/.test(m.content));
  const step = prompt?.content.match(/^fixture-(start|resume|long|left|right|meter|normal)$/)?.[1];
  assert(step, '模拟模型收到意料外的请求');
  const prior = turns.filter(t => t.step === step).length;
  const twoSteps = step === 'long' || step === 'normal';
  assert(prior === 0 || (twoSteps && prior === 1), '模型请求重复 ' + step);
  turns.push({ step, generation });
  if (step === 'resume') assert(request.messages.some(m => m.role === 'assistant' && m.content === 'done-start'));
  let result = { content: 'done-' + step };
  if (twoSteps && !prior) {
    // Force expiry *after* inference starts. A launch-only check cannot pass this case.
    if (supervisor) supervisor.kill('SIGTERM');
    expire();
    result = { tool_calls: [{ index: 0, id: 'call_probe', type: 'function', function: {
      name: 'Bash', arguments: JSON.stringify({ command: 'printf oauth_probe_ok', description: 'fixture' }),
    } }] };
  } else if (twoSteps) {
    assert(request.messages.some(m => m.role === 'tool' && m.tool_call_id === 'call_probe' &&
      JSON.stringify(m.content).includes('oauth_probe_ok')), '未收到原工具执行结果');
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
  const frame = (delta, finish_reason) => res.write('data: ' + JSON.stringify({
    id: 'fixture-' + turns.length, object: 'chat.completion.chunk', model: request.model,
    created: Math.floor(Date.now() / 1000), choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n');
  frame({ role: 'assistant', ...result }, null);
  frame({}, result.tool_calls ? 'tool_calls' : 'stop');
  res.write('data: ' + JSON.stringify({ id: 'fixture-' + turns.length, object: 'chat.completion.chunk',
    model: request.model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

const original = { env: process.env, cwd: process.cwd() };
try {
  for (const dir of [work, state, root + '/home', root + '/tmp', home + '/credentials', home + '/oauth'])
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const oauthHost = 'http://127.0.0.1:' + server.address().port;
  const baseUrl = oauthHost + '/v1';
  // Kimi 2.11 scopes non-default hosts separately from the user's normal account.
  const name = 'kimi-code-env-' + createHash('sha256').update(JSON.stringify({ oauthHost, baseUrl })).digest('hex').slice(0, 16);
  credential = home + '/credentials/' + name + '.json';
  lock = home + '/oauth/' + name + '.lock';
  const config = `default_model = "${model}"
telemetry = false
[model_catalog]
refresh_on_start = false
[providers."managed:kimi-code"]
type = "kimi"
base_url = "${baseUrl}"
model_source = "static"
oauth = { storage = "file", key = "oauth/${name}", oauth_host = "${oauthHost}" }
[models."${model}"]
provider = "managed:kimi-code"
model = "k3.2-flash"
max_context_size = 100000
`;
  fs.writeFileSync(home + '/config.toml', config, { mode: 0o600 });
  fs.writeFileSync(home + '/device_id', 'oauth-test');
  expire();
  const env = {
    PATH: path.dirname(process.execPath) + ':/usr/bin:/bin:/usr/sbin:/sbin', SHELL: '/bin/sh',
    HOME: root + '/home', TMPDIR: root + '/tmp/', GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: root,
    KIMI_BIN: bin, KIMI_CODE_HOME: home, KIMI_COLLABORATOR_STATE_HOME: state,
    KIMI_CODE_BASE_URL: baseUrl, KIMI_CODE_OAUTH_HOST: oauthHost, KIMI_DISABLE_TELEMETRY: '1',
    NO_PROXY: '127.0.0.1,localhost', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
  };
  process.chdir(work);
  process.env = env;
  const { fencedCommand } = await import(pathToFileURL(path.join(plugin, 'skills/kimi/scripts/write-fence.mjs')));

  async function run(step, session) {
    const args = [...(session ? ['-S', session] : []), '-m', model, '-p', 'fixture-' + step, '--output-format', 'stream-json'];
    const command = fencedCommand(bin, args, env, work);
    try {
      const child = spawn(command.bin, command.args, {
        env: command.env, cwd: work, stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000,
      });
      const closed = once(child, 'close');
      let stdout = '', stderr = '', problem = '';
      if (child.pid) command.mark(child.pid, message => {
        problem = message;
        child.kill();
      });
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      const [code] = await closed;
      if (failure) throw failure;
      assert(!stdout.includes(marker) && !stderr.includes(marker) && !problem.includes(marker), 'CLI 输出包含凭据');
      checkForCopies(path.dirname(command.env.KIMI_CODE_HOME));
      if (step === 'invalid') {
        assert.match(problem, /登录/);
        assert.notEqual(code, 0);
        return;
      }
      assert.equal(problem, '', problem);
      assert.equal(code, 0, step + ' ' + stderr.slice(-500) + ' ' + stdout.slice(-350));
      const events = stdout.trim().split('\n').map(line => JSON.parse(line));
      assert(events.some(e => e.role === 'assistant' && e.content === 'done-' + step), '缺少最终回复 ' + step);
      const id = events.find(e => e.type === 'session.resume_hint')?.session_id;
      assert(id, '未保留会话编号');
      return id;
    } finally {
      command.cleanup();
    }
  }

  const first = await run('start');
  assert.equal(await run('resume', first), first);
  assert.deepEqual(turns, [{ step: 'start', generation: 1 }, { step: 'resume', generation: 1 }]);
  console.log('PASS 过期凭据刷新一次，原会话继续且保留上下文');
  expire();
  await run('long');
  assert.deepEqual(turns.slice(2), [{ step: 'long', generation: 2 }, { step: 'long', generation: 3 }]);
  console.log('PASS 启动和工具执行期间连续两次过期，原任务续期，无重复请求');
  expire();
  const concurrent = await Promise.allSettled([run('left'), run('right')]);
  for (const result of concurrent) if (result.status === 'rejected') throw result.reason;
  assert.notEqual(concurrent[0].value, concurrent[1].value);
  assert.deepEqual(turns.slice(4).map(t => t.step).sort(), ['left', 'right']);
  assert(turns.slice(4).every(t => t.generation === 4));
  assert.equal(generation, 4);
  const saved = JSON.parse(fs.readFileSync(credential, 'utf8'));
  assert(saved.access_token === tokens().access_token && saved.refresh_token === tokens().refresh_token);
  assert.equal(fs.statSync(credential).mode & 0o777, 0o600);
  assert(!fs.existsSync(lock));
  assert.equal(fs.readFileSync(home + '/config.toml', 'utf8'), config);
  checkForCopies(root);
  console.log('PASS 两个并发任务共用一次刷新，配置未变，输出和临时文件未发现凭据副本');
  const moduleAt = name => import(pathToFileURL(path.join(plugin, 'skills/kimi/scripts', name + '.mjs')));
  const { Kap } = await moduleAt('kap-client');
  const { RequestMeter } = await moduleAt('request-meter');
  const { modelRoute, parseKimiConfig } = await moduleAt('kimi-lib');
  const { poolModels } = await moduleAt('collaboration');
  const cfg = parseKimiConfig({ source: config });
  const job = { model, route: modelRoute(cfg.models[0]), pool: JSON.stringify(poolModels(cfg)), execution: 'swarm',
    budget: 0, concurrency: 1, effectivePermissionMode: 'auto', projectName: 'fixture' };
  const meter = new RequestMeter(job);
  const kap = new Kap(job, work, () => {});
  expire();
  try {
    await kap.start(await meter.start(config));
    await kap.open();
    await kap.submit('fixture-meter-01', 'fixture-meter');
    const until = Date.now() + 20000;
    while (!meter.budget.records.length && !kap.fault && !failure && Date.now() < until) await sleep(100);
    if (failure) throw failure;
    assert(!kap.fault, kap.fault);
    assert.equal(meter.budget.records.length, 1, 'KAP 未返回计量回执');
    assert.deepEqual(turns.slice(6), [{ step: 'meter', generation: 5 }]);
    checkForCopies(root);
  } finally {
    await kap.close();
    await meter.close();
  }
  console.log('PASS 协作模式通过本机计量服务续期，收到一次使用回执');
  const runner = path.join(plugin, 'skills/kimi/scripts/run-kimi.mjs');
  const launch = step => spawn(process.execPath, [runner, 'run', work, '--conv-id', 'conv-' + step,
    '--new-session', '--model', model, '--permission', 'auto', '--timeout', '35', '-p', 'fixture-' + step],
    { env, cwd: work, stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000, killSignal: 'SIGKILL' });
  supervisor = launch('normal');
  let output = '';
  supervisor.stdout.on('data', b => { output += b; });
  supervisor.stderr.on('data', b => { output += b; });
  const [cancelled] = await once(supervisor, 'close');
  assert(!output.includes(marker));
  assert.equal(cancelled, 130, output.slice(-450));
  const status = () => JSON.parse(fs.readFileSync(state + '/antigravity-kimi-status.json', 'utf8'));
  assert.equal(status().lastRun.status, 'done');
  assert.deepEqual(turns.slice(7), [{ step: 'normal', generation: 5 }, { step: 'normal', generation: 6 }]);
  supervisor = null;
  console.log('PASS 宿主取消等待后原任务继续续期，附带的用量查询返回 503 仍可收口');
  denyGrant = true;
  expire();
  await run('invalid');
  assert.equal(rejected, 1);
  assert.equal(turns.length, 9);
  assert(!fs.existsSync(lock));
  checkForCopies(root);
  console.log('PASS 续期被拒后提示核对登录状态，没有推理请求或敏感信息输出');
} finally {
  process.env = original.env;
  process.chdir(original.cwd);
  server.closeAllConnections();
  server.close();
  execFileSync('trash', [root]);
}
