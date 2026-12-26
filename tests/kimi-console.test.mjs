import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runner = path.join(root, 'skills/kimi/scripts/run-kimi.mjs');
let temp, current, other, home, state, configPath, env, server, base;
const model = 'kimi-code/k3.1-pro';
const effortModel = 'kimi-code/k3-effort';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

before(async () => {
  temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-console-regression-')));
  home = path.join(temp, 'home'); state = path.join(temp, 'state');
  current = path.join(temp, 'current'); other = path.join(temp, 'other');
  for (const dir of [home, state, current, other]) fs.mkdirSync(dir, { recursive: true });
  configPath = path.join(home, 'config.toml');
  // 保留注释与其它字段：思考档位相关回归依赖它们原样不变
  fs.writeFileSync(configPath, `# 回归夹具\ndefault_model = "${model}"\ndefault_permission_mode = "auto"\n\n[thinking]\nenabled = true\neffort = "high"   # 全局当前档位\n\n[providers.kimi-code]\ntype = "kimi"\nbase_url = "https://example.invalid"\n\n[models."${model}"]\nprovider = "kimi-code"\nmodel = "fake"\n\n[models."${effortModel}"]\nprovider = "kimi-code"\nmodel = "fake-effort"\nsupport_efforts = ["low", "high", "xhigh"]\ndefault_effort = "high"\n`);
  const sessions = [
    { id: 'current', title: 'Current', workDir: current },
    { id: 'other', title: 'Other', projectWorkDir: other },
    { id: 'unknown', title: 'Unknown' },
    // 无标题会话：wire.jsonl 的第一条用户消息就是它的兜底展示标题
    { id: 'untitled', title: '', lastPrompt: '', workDir: other, wirePrompt: '  第一段用户消息\n\n第二段   用户消息  ' + '补'.repeat(120) },
    // 既无标题也读不到 wire.jsonl：后端不编造，前端退回显示会话 ID
    { id: 'blank', title: '', lastPrompt: '', workDir: other, noWire: true },
  ];
  for (const s of sessions) {
    s.sessionDir = path.join(home, 'sessions', 'fixtures', s.id);
    const dir = path.join(s.sessionDir, 'agents/main'); fs.mkdirSync(dir, { recursive: true });
    if (s.noWire) continue;
    const events = [
      { type: 'profile.bind', modelAlias: model },
      { type: 'turn.prompt', turnId: 1, time: 1, origin: { kind: 'user' }, input: [{ type: 'text', text: s.wirePrompt || '用户第一段\n\n用户第二段' }] },
      { type: 'context.append_loop_event', time: 2, event: { turnId: 1, type: 'content.part', part: { type: 'text', text: '助手第一段\n\n助手第二段' } } },
      { type: 'context.append_loop_event', time: 3, event: { turnId: 1, type: 'content.part', part: { type: 'text', text: '助手第三段' } } },
    ];
    fs.writeFileSync(path.join(dir, 'wire.jsonl'), events.map(JSON.stringify).join('\n'));
  }
  const fixture = path.join(temp, 'sessions.json'); fs.writeFileSync(fixture, JSON.stringify(sessions));
  const fake = path.join(temp, 'fake-kimi');
  fs.writeFileSync(fake, `#!/usr/bin/env node\nconst fs = require('fs');\nif (process.argv[2] === 'session' && process.argv[3] === 'list') { const slow = process.env.FAKE_SESSIONS + '.slow'; if (fs.existsSync(slow)) { fs.writeFileSync(slow + '.started', process.cwd()); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1800); } console.log(fs.readFileSync(process.env.FAKE_SESSIONS, 'utf8')); }\nelse if (process.argv.includes('--version')) console.log('2.9.0');\nelse if (process.argv.includes('--help')) console.log('--yolo --auto');\nelse if (process.argv[2] === 'doctor') console.log('OK');\nelse process.exit(1);\n`, { mode: 0o755 });
  env = { ...process.env, KIMI_CODE_HOME: home, KIMI_COLLABORATOR_STATE_HOME: state, KIMI_BIN: fake, FAKE_SESSIONS: fixture, KIMI_CONSOLE_STANDALONE: '1', KIMI_UPDATE_CHECK: '0', GIT_CEILING_DIRECTORIES: temp };
  const socket = net.createServer(); await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port; await new Promise((resolve) => socket.close(resolve));
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [path.join(root, 'sidecars/kimi-console/server.mjs')], { cwd: root, env: { ...env, PORT: String(port) }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/healthz')).ok) return; } catch {} await wait(50); }
  throw new Error('test server failed to start');
});
after(async () => {
  if (server && server.exitCode === null) { server.kill(); await new Promise((resolve) => server.once('exit', resolve)); }
  if (temp) {
    try { fs.rmSync(temp, { recursive: true, force: true }); }
    catch (error) { console.error(`temporary fixtures retained: ${temp} (${error.message})`); }
  }
});
async function api(route, body) {
  const response = await fetch(base + route, body ? { method: 'POST', headers: { 'content-type': 'application/json', 'x-kimi-console-request': '1' }, body: JSON.stringify(body) } : {});
  return { status: response.status, data: await response.json() };
}
const params = (workspace, extra = {}) => ({ workspace, convId: 'conv-regression', model, permissionMode: 'auto', ...extra });

// 直接摆状态文件：模拟不同对话归属的任务（pid 用测试进程自身，保证“监督进程仍存活”）
const statusFile = () => path.join(state, 'antigravity-kimi-status.json');
function writeState(mutate) {
  const current = fs.existsSync(statusFile()) ? JSON.parse(fs.readFileSync(statusFile(), 'utf8')) : { schemaVersion: 1, updatedAt: 0, workspaceDefaults: {}, conversations: {}, runs: {}, activeRun: null, lastRun: null, cliCapabilities: null };
  mutate(current);
  fs.writeFileSync(statusFile(), JSON.stringify(current, null, 2));
  return current;
}
const liveRun = (runId, convId, overrides = {}) => ({
  runId, convId, workspace: current, projectName: 'current', model, status: 'running', step: '运行中',
  pid: process.pid, pgid: process.pid, supervisorPid: process.pid,
  startedAt: Date.now() - 1000, updatedAt: Date.now(), finishedAt: null, logs: [], steps: [], git: {},
  ...overrides,
});
const statusQuery = (convId) => '/api/status?' + new URLSearchParams({ workspace: current, convId });

test('sessions filtering, cross-project bind and handoff normalize all paragraphs', async () => {
  const q = new URLSearchParams({ workspace: current, all: '0' });
  assert.deepEqual((await api('/api/sessions?' + q)).data.sessions.map((s) => s.id), ['current']);
  q.set('all', '1'); const list = (await api('/api/sessions?' + q)).data.sessions;
  assert.deepEqual(new Set(list.map((s) => s.id)), new Set(['current', 'other', 'unknown', 'untitled', 'blank']));
  assert.equal(list.find((s) => s.id === 'other').workDirExists, true);
  assert.equal(list.find((s) => s.id === 'unknown').workDirExists, false);
  const bind = await api('/api/bind', params(other, { sessionId: 'other', forceResume: true }));
  assert.equal(bind.status, 200, JSON.stringify(bind.data));
  assert.deepEqual(bind.data.notices, []); assert.deepEqual(bind.data.warnings, []);
  for (const fragment of ['用户第一段', '用户第二段', '助手第一段', '助手第二段', '助手第三段']) assert.ok(bind.data.message.includes(fragment), fragment);
  assert.doesNotMatch(bind.data.message, /\n\s*\n/);
  const handoff = await api('/api/handoff', params(other, { sessionId: 'other' }));
  assert.equal(handoff.status, 200, JSON.stringify(handoff.data));
  for (const fragment of ['用户第一段', '用户第二段', '助手第一段', '助手第二段', '助手第三段']) assert.ok(handoff.data.message.includes(fragment), fragment);
  assert.doesNotMatch(handoff.data.message, /\n\s*\n/);
  assert.equal(handoff.data.packet.text, handoff.data.message);
});

test('无标题会话从 wire.jsonl 提取首句摘要，有标题的会话不被覆盖', async () => {
  const list = (await api('/api/sessions?' + new URLSearchParams({ workspace: current, all: '1' }))).data.sessions;
  const untitled = list.find((s) => s.id === 'untitled');
  assert.equal(untitled.title, '', '标题本身保持为空');
  assert.equal(untitled.summaryFromWire, true);
  // 换行与多余空白被折叠，并截断到约 48 字（超出部分以 … 结尾）
  assert.ok(untitled.lastPrompt.startsWith('第一段用户消息 第二段 用户消息'), untitled.lastPrompt);
  assert.doesNotMatch(untitled.lastPrompt, /[\n\r\t]| {2,}/);
  assert.equal(untitled.lastPrompt.length, 49, untitled.lastPrompt);
  assert.ok(untitled.lastPrompt.endsWith('…'));

  // 有标题的会话一律不读 wire.jsonl，也不覆盖已有内容
  const titled = list.find((s) => s.id === 'current');
  assert.equal(titled.title, 'Current');
  assert.equal(titled.lastPrompt, '');
  assert.equal('summaryFromWire' in titled, false);
  const other = list.find((s) => s.id === 'other');
  assert.equal(other.title, 'Other');
  assert.equal(other.lastPrompt, '');

  // 读不到 wire.jsonl 时不编造：前端会退回显示会话 ID
  const blank = list.find((s) => s.id === 'blank');
  assert.equal(blank.title, '');
  assert.equal(blank.lastPrompt, '');
  assert.equal('summaryFromWire' in blank, false);

  // 搜索也能命中补出来的摘要
  const searched = (await api('/api/sessions?' + new URLSearchParams({ workspace: current, all: '1', q: '第一段用户消息' }))).data.sessions;
  assert.deepEqual(searched.map((s) => s.id), ['untitled']);
});

test('explicitly empty sessionId does not inherit an old binding in handoff', async () => {
  const bind = await api('/api/bind', params(other, { sessionId: 'other', forceResume: true }));
  assert.equal(bind.status, 200, JSON.stringify(bind.data));
  assert.equal(bind.data.binding.sessionTitle, 'Other');
  assert.equal(bind.data.binding.model, model);
  const handoff = await api('/api/handoff', params(other, { sessionId: '' }));
  assert.equal(handoff.status, 200, JSON.stringify(handoff.data));
  assert.equal(handoff.data.packet.title, '新开独立会话');
  assert.deepEqual(handoff.data.packet.summary.turns, []);
  assert.equal(handoff.data.packet.summary.lastModel, null);
  for (const fragment of ['Other', model, '用户第一段', '用户第二段', '助手第一段', '助手第二段', '助手第三段']) {
    assert.ok(!JSON.stringify(handoff.data).includes(fragment), `unexpected old session content: ${fragment}`);
  }
});

test('API preserves blocked data and object error details', async () => {
  const blocked = await api('/api/bind', params(current, { sessionId: 'other' }));
  assert.equal(blocked.status, 400); assert.equal(blocked.data.blocked.code, 'SESSION_WORKDIR_MISMATCH');
  assert.ok(blocked.data.blocked.message); assert.ok(blocked.data.blocked.hint);
  assert.deepEqual(blocked.data.data.blocked, blocked.data.blocked);
  assert.ok(blocked.data.error.includes(blocked.data.blocked.message));
  const objectError = await api('/api/bind', params(current, { permissionMode: '--model' }));
  assert.equal(objectError.status, 400); assert.equal(objectError.data.data.error.code, 'USAGE');
  assert.ok(objectError.data.error.includes(objectError.data.data.error.message));
  assert.ok(objectError.data.error.includes(objectError.data.data.error.hint));
  assert.doesNotMatch(objectError.data.error, /\[object Object\]/);
});

test('show-session reports workDir, projectWorkDir, then unknown', () => {
  for (const [id, expected] of [['current', current], ['other', other], ['unknown', '未知']]) {
    const proc = spawnSync(process.execPath, [runner, 'show-session', id], { env, encoding: 'utf8' });
    assert.equal(proc.status, 0, proc.stderr); assert.ok(JSON.parse(proc.stdout).transcript.includes(`工作目录：${expected}`));
  }
});

test('关闭跨目录显示时立即撤销其他目录的草稿及续聊确认，不受请求延迟或失败影响', async (t) => {
  if (!process.env.PLAYWRIGHT_CORE || !process.env.CHROME_PATH) return t.skip('set PLAYWRIGHT_CORE and CHROME_PATH to run browser regression');
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript((workspace) => { window.sidecar = { conversationId: 'regression', getWorkspaceUris: async () => [new URL('file://' + workspace).href], fetch: window.fetch.bind(window), agent: { sendMessage: async () => {} } }; }, current);
  let hold = false, fail = false, mismatch = false, release;
  const posts = [];
  const sessionRow = (id) => page.locator(`#sessions .session[data-session-id="${id}"]`);
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/sessions' && hold && url.searchParams.get('all') === '0') {
      await new Promise((resolve) => { release = resolve; });
      if (fail) return route.fulfill({ status: 500, json: { ok: false, error: '模拟失败' } });
    }
    if (url.pathname === '/api/sessions' && mismatch) {
      const response = await route.fetch(); const body = await response.json();
      for (const s of body.sessions) if (s.id === 'other') s.lastModel = { known: true, alias: 'different/model' };
      return route.fulfill({ response, json: body });
    }
    if (['/api/bind', '/api/handoff'].includes(url.pathname)) { posts.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true, message: 'done' } }); }
    return route.continue();
  });
  await page.goto(base); await page.waitForSelector('#sessions .session');
  // 等首轮状态画完（会话列表在加载选项后就有占位项，工作区要等第一次轮询）
  await page.waitForFunction(() => document.getElementById('workspace').textContent.startsWith('当前工作目录：'));
  // 新文案与默认隐藏的「强制续聊」
  assert.equal(await page.locator('details > summary').first().textContent(), 'Kimi 历史会话');
  assert.equal(await page.locator('#showAll').locator('..').textContent().then((t) => t.trim()), '显示其他目录的 Kimi 会话');
  assert.match(await page.locator('#workspace').textContent(), /^当前工作目录：/);
  assert.equal(await page.locator('#sessions .session').first().textContent(), '新开独立会话不带历史记忆，从零开始');
  assert.equal(await page.locator('#forceRow').isVisible(), false, '没有跨模型提示时「强制续聊」应隐藏');
  await page.locator('#showAll').check(); await sessionRow('other').waitFor();
  await sessionRow('other').click();
  hold = true; await page.locator('#showAll').uncheck();
  assert.equal(await sessionRow('other').count(), 0);
  await page.locator('#apply').click(); await page.waitForTimeout(100);
  assert.equal(posts.at(-1).sessionId, ''); assert.equal(posts.at(-1).workspace, current);
  fail = true; release(); await page.getByText('模拟失败').waitFor();
  await page.locator('#handoff').click(); await page.waitForTimeout(100); assert.equal(posts.at(-1).sessionId, '');
  hold = false; fail = false; await page.locator('#showAll').check(); await sessionRow('other').waitFor();
  // 隐藏跨目录选择后，不得继续沿用它的强制续聊确认。
  mismatch = true;
  await page.locator('#showAll').uncheck(); await page.locator('#showAll').check(); await sessionRow('other').waitFor();
  await sessionRow('other').click(); await page.getByText(/与当前模型不同/).waitFor();
  // 出现跨模型提示时「强制续聊」才露出来；勾选后即便提示消失也要保持可见
  await page.locator('#forceRow').waitFor({ state: 'visible' });
  await page.locator('#force').check();
  hold = true; release = undefined; await page.locator('#showAll').uncheck();
  for (let i = 0; i < 100 && !release; i++) await wait(10);
  assert.ok(release, 'the filtered request must be pending');
  await page.locator('#handoff').click(); await page.waitForTimeout(100); assert.equal(posts.at(-1).sessionId, '');
  const pendingResponse = page.waitForResponse((response) => response.url().includes('/api/sessions?') && response.url().includes('all=0'));
  release(); await pendingResponse;
});

test('控制台思考档位控件：按模型渲染、回填默认值、随模型切换、随应用提交', async (t) => {
  if (!process.env.PLAYWRIGHT_CORE || !process.env.CHROME_PATH) return t.skip('set PLAYWRIGHT_CORE and CHROME_PATH to run browser regression');
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  // 干净的对话与项目记忆：不带任何绑定，档位应回填模型默认值
  writeState((s) => { s.conversations = {}; s.workspaceDefaults = {}; });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript((workspace) => { window.sidecar = { conversationId: 'ui-effort', getWorkspaceUris: async () => [new URL('file://' + workspace).href], fetch: window.fetch.bind(window), agent: { sendMessage: async () => {} } }; }, current);
  const posts = [];
  await page.route('**/api/bind', async (route) => { posts.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true, message: 'done' } }); });
  const submit = async () => { const before = posts.length; await page.locator('#apply').click(); for (let i = 0; i < 200 && posts.length === before; i++) await wait(10); return posts.at(-1); };

  await page.goto(base);
  // 等首轮状态真正画完（健康检查可能耗时 2 秒）：初始化会把模型重置成绑定/项目记忆值
  await page.waitForFunction(() => { const text = document.getElementById('workspace').textContent; return !!text && !text.includes('正在获取'); });
  await page.waitForSelector('#effort input[type=radio]');
  // 默认模型不支持档位：控件禁用并提示
  assert.equal(await page.locator('#model').inputValue(), model);
  assert.equal(await page.locator('#effort input:not([disabled])').count(), 0);
  assert.equal(await page.locator('#effortHint').textContent(), '当前模型不支持切换思考档位');

  // 切到支持档位的模型：渲染全部可选项并回填 defaultEffort
  await page.locator('#model').selectOption(effortModel);
  assert.deepEqual(await page.locator('#effort label').allTextContents(), ['沿用原档位', 'low', 'high', 'xhigh']);
  assert.equal(await page.locator('#effort input:checked').inputValue(), 'default');
  assert.equal(await page.locator('#effort input:not([disabled])').count(), 4);

  // 默认项明确告诉运行器沿用原档位，选档位后随表单提交
  assert.equal((await submit()).effort, 'default');
  await page.locator('#effort label').filter({ hasText: 'xhigh' }).click();
  assert.equal(await page.locator('#effort input:checked').inputValue(), 'xhigh');
  assert.equal((await submit()).effort, 'xhigh');

  // 切回不支持的模型：控件重新禁用，且不再提交档位
  await page.locator('#model').selectOption(model);
  assert.equal(await page.locator('#effort input:not([disabled])').count(), 0);
  assert.equal(await page.locator('#effortHint').textContent(), '当前模型不支持切换思考档位');
  assert.equal((await submit()).effort, '');
});

test('/api/options 返回全局思考档位，/api/bind 把生效档位同步进消息', async () => {
  const options = await api('/api/options');
  assert.equal(options.status, 200);
  assert.equal(options.data.thinkingEffort, 'high');
  const supported = options.data.models.find((m) => m.alias === effortModel);
  assert.deepEqual(supported.supportEfforts, ['low', 'high', 'xhigh']);
  assert.equal(supported.defaultEffort, 'high');
  assert.deepEqual(options.data.models.find((m) => m.alias === model).supportEfforts, []);

  const before = fs.readFileSync(configPath, 'utf8');
  const bind = await api('/api/bind', params(current, { model: effortModel, effort: 'low' }));
  assert.equal(bind.status, 200, JSON.stringify(bind.data));
  assert.equal(bind.data.effort, 'low');
  assert.equal(bind.data.binding.effort, 'low');
  assert.match(bind.data.message, /^思考档位：low$/m);
  assert.doesNotMatch(bind.data.message, /\n\s*\n/);

  // 项目记忆与绑定都记住了档位，控制台刷新后仍能回填
  const status = await api(statusQuery('conv-regression'));
  assert.equal(status.data.binding.effort, 'low');
  assert.equal(status.data.defaults.effort, 'low');

  // 不支持档位的模型：不输出该行，config.toml 也不变
  const plain = await api('/api/bind', params(current, { model, effort: 'low' }));
  assert.equal(plain.status, 200, JSON.stringify(plain.data));
  assert.equal(plain.data.effort, null);
  assert.doesNotMatch(plain.data.message, /^思考档位：/m);
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);
});

test('多对话任务归属隔离：/api/status 不串台', async () => {
  const now = Date.now();
  writeState((s) => {
    s.runs = {
      'run-a': liveRun('run-a', 'conv-a', { startedAt: now - 1000 }),
      'run-b': liveRun('run-b', 'conv-b', { startedAt: now - 2000 }),
      'run-manual': liveRun('run-manual', null, { startedAt: now - 5000 }),
      'run-done-b': liveRun('run-done-b', 'conv-b', { status: 'done', finishedAt: now, durationS: 3 }),
    };
    s.activeRun = s.runs['run-a'];
    s.lastRun = s.runs['run-done-b'];
  });

  const a = await api(statusQuery('conv-a'));
  assert.equal(a.status, 200, JSON.stringify(a.data));
  assert.equal(a.data.activeRun.runId, 'run-a');
  assert.equal(a.data.lastRun, null, '不能回退显示别的对话的 lastRun');

  const b = await api(statusQuery('conv-b'));
  assert.equal(b.data.activeRun.runId, 'run-b');
  assert.equal(b.data.lastRun.runId, 'run-done-b');

  // 没有归属任务的对话只看得到无 convId 的终端手动任务，绝不回退到别的对话
  const c = await api(statusQuery('conv-c'));
  assert.equal(c.data.activeRun.runId, 'run-manual');
  assert.equal(c.data.lastRun, null);

  // 不传 convId 时保持旧行为：同工作区的任务都可见
  const all = await api('/api/status?' + new URLSearchParams({ workspace: current }));
  assert.equal(all.data.activeRun.runId, 'run-a');
  assert.equal(all.data.lastRun.runId, 'run-done-b');

  // 去掉手动任务后：本对话没有任何任务就是空，不能退化成别人的任务
  writeState((s) => {
    delete s.runs['run-manual'];
    s.activeRun = s.runs['run-a'];
  });
  const empty = await api(statusQuery('conv-c'));
  assert.equal(empty.data.activeRun, null);
  assert.equal(empty.data.lastRun, null);
});

test('多对话任务归属隔离：/api/stop 不误停其他对话的任务', async () => {
  const now = Date.now();
  writeState((s) => {
    s.runs = {
      'run-stop-a': liveRun('run-stop-a', 'conv-stop-a', { startedAt: now - 1000 }),
      'run-stop-b': liveRun('run-stop-b', 'conv-stop-b', { startedAt: now - 2000 }),
    };
    s.activeRun = s.runs['run-stop-a'];
    s.lastRun = null;
  });

  const denied = await api('/api/stop', { workspace: current, convId: 'conv-stop-a', runId: 'run-stop-b' });
  assert.equal(denied.status, 400);
  assert.match(denied.data.error, /其他对话/);
  let state = JSON.parse(fs.readFileSync(statusFile(), 'utf8'));
  assert.equal(state.runs['run-stop-b'].status, 'running', '别的对话的任务不能被停');

  // 没有 runId 时也只停本对话的任务
  const deniedImplicit = await api('/api/stop', { workspace: current, convId: 'conv-stop-c' });
  assert.equal(deniedImplicit.status, 200);
  assert.equal(deniedImplicit.data.stopped.length, 0);
  state = JSON.parse(fs.readFileSync(statusFile(), 'utf8'));
  assert.equal(state.runs['run-stop-a'].status, 'running');
  assert.equal(state.runs['run-stop-b'].status, 'running');

  // liveRun 用测试进程模拟存活 PID。即便归属对话正确，也不应假报已停止。
  const unrelated = await api('/api/stop', { workspace: current, convId: 'conv-stop-a', runId: 'run-stop-a' });
  assert.equal(unrelated.status, 400, JSON.stringify(unrelated.data));
  assert.match(unrelated.data.error, /无法确认/);
  state = JSON.parse(fs.readFileSync(statusFile(), 'utf8'));
  assert.equal(state.runs['run-stop-a'].status, 'running');
  assert.notEqual(state.runs['run-stop-a'].stopRequested, true);
  assert.equal(state.runs['run-stop-b'].status, 'running', '另一个对话的任务必须原封不动');

  const b = await api(statusQuery('conv-stop-b'));
  assert.equal(b.data.activeRun.runId, 'run-stop-b');
});

test('/api/status 遇到监督进程已退出的孤儿任务会自动收口', async () => {
  const log = path.join(temp, 'orphan.stream.jsonl');
  fs.writeFileSync(log, [
    JSON.stringify({ role: 'meta', type: 'system.version', version: 'fake 1.0' }),
    JSON.stringify({ role: 'assistant', content: '已跑完' }),
    JSON.stringify({ role: 'meta', type: 'session.resume_hint', session_id: 'session_orphan' }),
  ].join('\n'));
  writeState((s) => {
    s.runs = { 'run-orphan': liveRun('run-orphan', 'conv-orphan', { pid: 999999, pgid: 999999, supervisorPid: 999998, logFile: log }) };
    s.activeRun = s.runs['run-orphan'];
    s.lastRun = null;
  });

  const res = await api(statusQuery('conv-orphan'));
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.activeRun, null, '控制台不应继续挂着“运行中”');
  assert.equal(res.data.lastRun.runId, 'run-orphan');
  assert.equal(res.data.lastRun.status, 'done');
  const state = JSON.parse(fs.readFileSync(statusFile(), 'utf8'));
  assert.equal(state.runs['run-orphan'].status, 'done');
  assert.equal(state.activeRun, null);
  assert.equal(state.runs['run-orphan'].finalMessage, '已跑完');
});

test('任务播报区分未统计、Git 零改动和旧记录中的文件清单', () => {
  const dir = fs.mkdtempSync(path.join(temp, 'banner-'));
  const hook = path.join(root, 'skills/kimi/scripts/telemetry-hook.mjs');
  const convId = 'conv-git-report';
  const banner = (runId, git, extra = {}) => {
    const lastRun = { runId, convId, status: 'done', finishedAt: Date.now(), git, ...extra };
    fs.writeFileSync(path.join(dir, 'antigravity-kimi-status.json'), JSON.stringify({ lastRun }));
    const result = spawnSync(process.execPath, [hook], {
      env: { ...env, KIMI_COLLABORATOR_STATE_HOME: dir }, encoding: 'utf8',
      input: JSON.stringify({ hookEventName: 'PreInvocation', conversationId: convId, lastUserInput: '继续' }),
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).injectSteps[0].systemMessage.systemMessage;
  };
  assert.match(banner('plain', { isRepo: false, changedFiles: [] }), /未统计文件改动/);
  assert.match(banner('missing', undefined), /未统计文件改动/);
  assert.match(banner('clean', { isRepo: true, changedFiles: [] }), /无文件改动/);
  const tower = { execution: 'tower', towerKey: 'run-a', delivery: { files: ['a', 'b'], blocked: false } };
  const pending = banner('tower', { isRepo: true, changedFiles: [] }, tower);
  assert.match(pending, /副本.*2 个文件.*等待验收/);
  assert.doesNotMatch(pending, /无文件改动/);
  assert.match(banner('tower-applied', {}, { ...tower, appliedAt: Date.now() }), /已应用/);
  assert.match(banner('legacy', { changedFiles: ['a', 'b'] }), /2 个文件改动/);
});

test('交接文本只在 Git 工作区确实干净时写无改动', async () => {
  const dir = fs.mkdtempSync(path.join(temp, 'handoff-git-'));
  const handoff = async () => (await api('/api/handoff', params(dir, { convId: 'conv-git-handoff', sessionId: '' }))).data.message;
  assert.match(await handoff(), /\[当前 Git 改动文件\]\n.*未统计文件改动/);
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir }).status, 0);
  assert.match(await handoff(), /\[当前 Git 改动文件\]\n无\n/);
  fs.writeFileSync(path.join(dir, 'sample.txt'), 'text');
  assert.match(await handoff(), /\?\? sample\.txt/);
});

test('控制台默认绑定 auto，并返回 CLI 能力', async () => {
  const options = await api('/api/options');
  assert.equal(options.data.defaultPermission, 'auto');
  const status = await api(statusQuery('conv-permission-default'));
  assert.equal(status.data.cliCapabilities.promptAcceptsPermissionFlags, false);
  const bound = await api('/api/bind', { workspace: current, convId: 'conv-permission-default', model });
  assert.equal(bound.status, 200, JSON.stringify(bound.data));
  assert.equal(bound.data.binding.permissionMode, 'auto');
});

test('省略权限时保留已绑定或项目记忆中的 yolo', async () => {
  const dir = fs.mkdtempSync(path.join(temp, 'permission-project-'));
  const target = { workspace: dir, convId: 'conv-keep-yolo', model };
  const initial = await api('/api/bind', { ...target, permissionMode: 'yolo' });
  assert.equal(initial.data.binding.permissionMode, 'yolo');
  for (const convId of [target.convId, 'conv-keep-yolo-next']) {
    const response = await api('/api/bind', { ...target, convId });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    assert.equal(response.data.binding.permissionMode, 'yolo');
  }
});

test('权限选择器随 CLI 能力显示并提交正确权限', async (t) => {
  if (!process.env.PLAYWRIGHT_CORE || !process.env.CHROME_PATH) return t.skip('set PLAYWRIGHT_CORE and CHROME_PATH to run browser regression');
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript((workspace) => { window.sidecar = { conversationId: 'ui-permission', getWorkspaceUris: async () => [new URL('file://' + workspace).href], fetch: window.fetch.bind(window), agent: { sendMessage: async () => {} } }; }, current);
  let supported = false, bound = true;
  const submit = async () => {
    // A click can resolve before Playwright handles the network route. Read
    // this click's request and finish its refresh before changing permissions.
    const [response] = await Promise.all([
      page.waitForResponse('**/api/bind'),
      page.locator('#apply').click(),
    ]);
    assert.equal(response.status(), 200);
    await page.waitForFunction(() => document.querySelector('#notice').dataset.tone === 'success');
    return response.request().postDataJSON();
  };
  await page.route('**/api/status?**', async (route) => {
    const response = await route.fetch(); const body = await response.json();
    body.cliCapabilities = { promptAcceptsPermissionFlags: supported };
    body.binding = bound ? { model, permissionMode: 'yolo' } : null;
    body.defaults = { model, permissionMode: 'yolo' };
    return route.fulfill({ response, json: body });
  });
  await page.route('**/api/bind', route => route.fulfill({ json: { ok: true, message: 'done' } }));
  await page.goto(base);
  await page.waitForFunction(() => document.getElementById('workspace').textContent.includes('当前工作目录'));
  assert.equal(await page.locator('#permissionSelector').isHidden(), true);
  assert.equal(await page.isDisabled('#apply'), true);
  assert.equal(await page.isVisible('#permissionChange'), true);
  assert.equal(await page.isHidden('#contextDraft'), true);
  await page.check('#confirmAuto');
  assert.equal(await page.isVisible('#contextDraft'), true);
  await page.click('#revertDraft');
  assert.equal(await page.isChecked('#confirmAuto'), false);
  assert.equal(await page.isDisabled('#apply'), true);
  await page.check('#confirmAuto');
  await page.selectOption('#model', effortModel);
  assert.equal(await page.isChecked('#confirmAuto'), false);
  await page.selectOption('#model', model);
  await page.check('#confirmAuto');
  await page.check('#showAll');
  await page.click('[data-session-id="other"] .session-main');
  assert.equal(await page.isChecked('#confirmAuto'), false);
  assert.equal(await page.isHidden('#permissionChange'), true);
  await page.uncheck('#showAll');
  assert.equal(await page.isDisabled('#apply'), true);
  await page.check('#confirmAuto');
  assert.equal((await submit()).permissionMode, 'auto');
  bound = false;
  await page.locator('#refresh').click();
  await page.waitForFunction(() => document.getElementById('lock').textContent === '未锁定');
  assert.equal(await page.isVisible('#permissionChange'), true);
  assert.equal(await page.isChecked('#confirmAuto'), false);
  assert.equal(await page.isDisabled('#apply'), true);
  supported = true;
  await page.locator('#refresh').click();
  await page.waitForSelector('#permissionSelector:not([hidden])');
  assert.equal(await page.locator('input[name=permission]:checked').inputValue(), 'yolo');
  const yolo = await submit();
  assert.equal(yolo.permissionMode, 'yolo');
  assert.equal(yolo.bindingRevision, 'none');
  await page.locator('input[name=permission][value=auto]').check();
  assert.equal((await submit()).permissionMode, 'auto');
});

/* --------------------------------------------------------------------------
 * 以下为重构后新增的回归用例：接口结构化改动、会话预览、三标签交互。
 * 现有用例一律不改，新用例只追加在文件末尾。
 * ------------------------------------------------------------------------ */

function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => spawnSync('git', ['--no-optional-locks', ...args], { cwd: dir, encoding: 'utf8' });
  assert.equal(git('init', '-q', '-b', 'main').status, 0, 'git init');
  fs.writeFileSync(path.join(dir, 'tracked.txt'), '第一行\n第二行\n第三行\n');
  fs.writeFileSync(path.join(dir, 'removed.txt'), '这一行会被删掉\n');
  assert.equal(git('add', '-A').status, 0, 'git add');
  assert.equal(git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init').status, 0, 'git commit');
  // M：已跟踪文件被改写
  fs.writeFileSync(path.join(dir, 'tracked.txt'), '第一行\n第二行改成新内容\n第三行\n');
  // D：已跟踪文件被删除
  fs.rmSync(path.join(dir, 'removed.txt'));
  // A：新增并已进暂存区
  fs.writeFileSync(path.join(dir, 'staged-new.txt'), '暂存区新增的一行\n');
  assert.equal(git('add', 'staged-new.txt').status, 0, 'git add staged-new');
  // ?：未跟踪文本文件，应生成 + 行预览
  fs.writeFileSync(path.join(dir, 'untracked.txt'), '未跟踪的第一行\n未跟踪的第二行\n');
  // ?：未跟踪二进制文件，应标记 binary 并跳过正文
  fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x00]));
  return dir;
}

test('/api/diff 返回结构化 summary 与 files，并保留原有字段', async () => {
  const repo = makeRepo(path.join(temp, 'repo'));
  const res = await api('/api/diff?' + new URLSearchParams({ workspace: repo }));
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const data = res.data;

  // 原有字段必须原样保留
  assert.equal(data.ok, true);
  assert.equal(data.isRepo, true);
  assert.equal(data.branch, 'main');
  assert.match(data.head, /^[0-9a-f]{40}$/);
  assert.ok(data.status.includes('tracked.txt'), data.status);
  assert.ok(data.diffStat.includes('tracked.txt'), data.diffStat);

  assert.deepEqual(data.summary, { files: 5, added: 4, deleted: 2 });
  assert.equal(data.truncated, false);
  assert.equal(data.files.length, 5);

  const byPath = new Map(data.files.map((f) => [f.path, f]));
  const tracked = byPath.get('tracked.txt');
  assert.deepEqual({ status: tracked.status, added: tracked.added, deleted: tracked.deleted, binary: tracked.binary }, { status: 'M', added: 1, deleted: 1, binary: false });
  assert.ok(tracked.patch.includes('@@'), tracked.patch);
  assert.ok(tracked.patch.includes('+第二行改成新内容'), tracked.patch);

  const removed = byPath.get('removed.txt');
  assert.deepEqual({ status: removed.status, added: removed.added, deleted: removed.deleted }, { status: 'D', added: 0, deleted: 1 });

  const staged = byPath.get('staged-new.txt');
  assert.deepEqual({ status: staged.status, added: staged.added, deleted: staged.deleted }, { status: 'A', added: 1, deleted: 0 });

  const untracked = byPath.get('untracked.txt');
  assert.equal(untracked.status, '?');
  assert.equal(untracked.binary, false);
  assert.deepEqual({ added: untracked.added, deleted: untracked.deleted }, { added: 2, deleted: 0 });
  assert.ok(untracked.patch.includes('+未跟踪的第一行'), untracked.patch);
  assert.ok(untracked.patch.includes('+未跟踪的第二行'), untracked.patch);

  const binary = byPath.get('blob.bin');
  assert.equal(binary.status, '?');
  assert.equal(binary.binary, true, '带 NUL 字节的未跟踪文件应判为二进制');
  assert.equal(binary.patch, '', '二进制文件不附带正文');
  assert.deepEqual({ added: binary.added, deleted: binary.deleted }, { added: 0, deleted: 0 });

  // 非 Git 仓库：结构完整但全空
  const plain = (await api('/api/diff?' + new URLSearchParams({ workspace: current }))).data;
  assert.deepEqual(plain.summary, { files: 0, added: 0, deleted: 0 });
  assert.deepEqual(plain.files, []);
  assert.equal(plain.truncated, false);
  assert.equal(plain.isRepo, false);
});

test('子目录 Diff 按真实文件名统计，支持空格、重命名、制表符及未跟踪目录', async () => {
  const repo = makeRepo(path.join(temp, 'repo-paths'));
  const dir = path.join(repo, '子 项目');
  fs.mkdirSync(dir);
  const git = (...args) => {
    const proc = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir });
    assert.equal(proc.status, 0, String(proc.stderr));
  };
  const original = '旧 文件.txt', renamed = '新 文件.txt', changed = '方案 -> 下一版.txt';
  fs.writeFileSync(path.join(dir, original), 'line 1\nline 2\nline 3\n');
  fs.writeFileSync(path.join(dir, changed), 'before\n');
  git('add', '.');
  git('commit', '-qm', 'nested');
  git('mv', original, renamed);
  fs.appendFileSync(path.join(dir, renamed), 'line 4\n');
  fs.writeFileSync(path.join(dir, changed), 'after\n');
  fs.mkdirSync(path.join(dir, '未跟踪'));
  const extra = '未跟踪/多\t行.txt';
  fs.writeFileSync(path.join(dir, extra), '第一行\n第二行\n');
  const res = await api('/api/diff?' + new URLSearchParams({ workspace: dir }));
  const files = new Map(res.data.files.map((f) => [f.path, f]));
  assert.deepEqual([...files.keys()].sort(), [changed, renamed, extra].sort());
  assert.deepEqual(res.data.summary, { files: 3, added: 4, deleted: 1 });
  assert.match(files.get(changed).patch, /\+after/);
  assert.match(files.get(renamed).patch, /rename from/);
  assert.match(files.get(extra).patch, /\+第二行/);
});

test('大文件 Diff 按 UTF-8 字节限制预览，标明未跟踪文件行数只统计了一部分', async () => {
  const repo = makeRepo(path.join(temp, 'repo-budget'));
  const file = path.join(repo, '大文件.txt');
  fs.writeFileSync(file, '中文内容\n'.repeat(12000));
  const query = '/api/diff?' + new URLSearchParams({ workspace: repo });
  const untracked = (await api(query)).data;
  assert.equal(untracked.partial, true);
  assert.equal(untracked.files.find((f) => f.path === '大文件.txt').partial, true);
  assert.equal(spawnSync('git', ['add', '大文件.txt'], { cwd: repo }).status, 0);
  const staged = (await api(query)).data;
  assert.equal(staged.truncated, true);
  assert.equal(staged.files.find((f) => f.path === '大文件.txt').added, 12000);
  assert.ok(staged.files.reduce((total, f) => total + Buffer.byteLength(f.patch), 0) <= 128 * 1024);
});

test('/api/session-preview 返回最近问答与上次模型，并拒绝非法与不存在的会话', async () => {
  // 追加一个 15 轮的长会话，用来验证 turns 被限制在 1..12
  const deepDir = path.join(home, 'sessions', 'fixtures', 'deep');
  fs.mkdirSync(path.join(deepDir, 'agents/main'), { recursive: true });
  const events = [];
  for (let i = 1; i <= 15; i += 1) {
    events.push({ type: 'turn.prompt', turnId: i, time: i * 2, origin: { kind: 'user' }, input: [{ type: 'text', text: `第 ${i} 轮提问` }] });
    events.push({ type: 'context.append_loop_event', time: i * 2 + 1, event: { turnId: i, type: 'content.part', part: { type: 'text', text: `第 ${i} 轮回答` } } });
  }
  fs.writeFileSync(path.join(deepDir, 'agents/main', 'wire.jsonl'), events.map(JSON.stringify).join('\n'));
  const fixtureFile = path.join(temp, 'sessions.json');
  const fixtures = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
  fixtures.push({ id: 'deep', title: 'Deep', workDir: other, sessionDir: deepDir });
  fs.writeFileSync(fixtureFile, JSON.stringify(fixtures));

  const preview = await api('/api/session-preview?' + new URLSearchParams({ id: 'other', turns: '6' }));
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.ok, true);
  assert.equal(preview.data.id, 'other');
  assert.equal(preview.data.title, 'Other');
  assert.equal(preview.data.workDir, other);
  assert.equal(preview.data.turns.length, 1);
  assert.ok(preview.data.turns[0].user.includes('用户第一段'), preview.data.turns[0].user);
  assert.ok(preview.data.turns[0].assistant.includes('助手第一段'), preview.data.turns[0].assistant);
  assert.ok('lastModel' in preview.data);

  // turns 夹到 1..12
  assert.equal((await api('/api/session-preview?id=deep&turns=99')).data.turns.length, 12);
  assert.equal((await api('/api/session-preview?id=deep&turns=3')).data.turns.length, 3);
  assert.equal((await api('/api/session-preview?id=deep&turns=1')).data.turns.length, 1);
  const tail = (await api('/api/session-preview?id=deep&turns=1')).data.turns[0];
  assert.equal(tail.user, '第 15 轮提问', '取的是最近几轮');
  assert.equal((await api('/api/session-preview?id=deep&turns=0')).data.turns.length, 1);
  assert.equal((await api('/api/session-preview?id=deep&turns=abc')).data.turns.length, 6);

  // 非法 ID（含路径穿越）与不存在的会话一律 400
  for (const id of ['../../etc/passwd', '../deep', 'deep/../other', '']) {
    const bad = await api('/api/session-preview?' + new URLSearchParams({ id }));
    assert.equal(bad.status, 400, id);
    assert.equal(bad.data.ok, false, id);
    assert.ok(bad.data.error, id);
  }
  const missing = await api('/api/session-preview?id=session-does-not-exist');
  assert.equal(missing.status, 400);
  assert.equal(missing.data.error, '找不到所选历史会话');
});

test('控制台草稿脏态：初始不误报，改模型或思考档位后提示并可一键还原', async (t) => {
  if (!process.env.PLAYWRIGHT_CORE || !process.env.CHROME_PATH) return t.skip('set PLAYWRIGHT_CORE and CHROME_PATH to run browser regression');
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  writeState((s) => {
    s.runs = {}; s.activeRun = null; s.lastRun = null; s.workspaceDefaults = {};
    s.conversations = {
      'conv-ui-draft': {
        convId: 'conv-ui-draft', workspace: current, projectName: 'current', model: effortModel,
        permissionMode: 'auto', effort: 'low', mode: 'kimi', sessionId: 'current', sessionTitle: 'Current',
        boundAt: Date.now(), updatedAt: Date.now(),
      },
    };
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript((workspace) => { window.sidecar = { conversationId: 'ui-draft', getWorkspaceUris: async () => [new URL('file://' + workspace).href], fetch: window.fetch.bind(window), agent: { sendMessage: async () => {} } }; }, current);
  await page.goto(base);
  await page.waitForSelector('[data-session-id="current"]');
  // 历史显示的是另一个模型，保留绑定供交接，但不能静默续聊或替换为新会话。
  assert.equal(await page.isDisabled('#apply'), true);
  assert.equal(await page.isChecked('[data-session-id="current"] input'), true);
  assert.equal(await page.isEnabled('#handoff'), true);
  await page.waitForFunction(() => document.getElementById('workspace').textContent.startsWith('当前工作目录：'));
  await page.waitForSelector('#effort input[type=radio]:not([disabled])');

  // 刚打开什么都没碰：不能误报有未应用更改
  assert.equal(await page.locator('#model').inputValue(), effortModel);
  assert.equal(await page.locator('#effort input:checked').inputValue(), 'low');
  assert.equal(await page.locator('#contextDraft').isHidden(), true, '初始加载不应误报脏态');
  assert.equal(await page.locator('#apply').textContent(), '原位续聊并同步');

  // 改思考档位 → 脏态 + 主按钮文案切换
  await page.locator('#effort label').filter({ hasText: 'xhigh' }).click();
  assert.equal(await page.locator('#effort input:checked').inputValue(), 'xhigh');
  assert.equal(await page.locator('#contextDraft').isVisible(), true);
  assert.equal(await page.locator('#apply').textContent(), '应用新配置');
  await page.locator('#revertDraft').click();
  assert.equal(await page.locator('#contextDraft').isHidden(), true);
  assert.equal(await page.locator('#effort input:checked').inputValue(), 'low');
  assert.equal(await page.locator('#apply').textContent(), '原位续聊并同步');
  assert.equal(await page.isDisabled('#apply'), true);
  assert.equal(await page.isChecked('[data-session-id="current"] input'), true);

  // 改模型 → 脏态 → 还原回生效模型
  await page.locator('#model').selectOption(model);
  assert.equal(await page.locator('#contextDraft').isVisible(), true);
  assert.equal(await page.locator('#effortHint').textContent(), '当前模型不支持切换思考档位');
  await page.locator('#revertDraft').click();
  assert.equal(await page.locator('#contextDraft').isHidden(), true);
  assert.equal(await page.locator('#model').inputValue(), effortModel);
  assert.equal(await page.locator('#effort input:checked').inputValue(), 'low');
});

test('控制台跨模型冲突可一键切回原模型，预览不会误选会话', async (t) => {
  if (!process.env.PLAYWRIGHT_CORE || !process.env.CHROME_PATH) return t.skip('set PLAYWRIGHT_CORE and CHROME_PATH to run browser regression');
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  writeState((s) => { s.runs = {}; s.activeRun = null; s.lastRun = null; s.conversations = {}; s.workspaceDefaults = {}; });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript((workspace) => { window.sidecar = { conversationId: 'ui-mismatch', getWorkspaceUris: async () => [new URL('file://' + workspace).href], fetch: window.fetch.bind(window), agent: { sendMessage: async () => {} } }; }, current);
  // 路由要带尾部通配：真实请求是 /api/sessions?workspace=…&all=1，不带通配匹配不到查询串
  await page.route('**/api/sessions*', async (route) => {
    const response = await route.fetch(); const body = await response.json();
    for (const s of body.sessions) if (s.id === 'other') s.lastModel = { known: true, alias: effortModel, modelId: 'fake-effort', isLocal: false };
    return route.fulfill({ response, json: body });
  });
  await page.goto(base);
  await page.waitForFunction(() => document.getElementById('workspace').textContent.startsWith('当前工作目录：'));
  assert.equal(await page.locator('#model').inputValue(), model);

  await page.locator('#showAll').check();
  const other = page.locator('#sessions .session[data-session-id="other"]');
  await other.waitFor();
  const fresh = page.locator('#sessions .session[data-session-id=""]');

  // 点「预览」：弹出会话预览，且不会把该会话选中
  await other.locator('.session-preview').click();
  await page.waitForSelector('#previewDialog[open]');
  await page.waitForFunction(() => document.getElementById('previewBody').textContent.includes('用户第一段'));
  assert.equal(await other.locator('input').isChecked(), false, '点预览不能误选该会话');
  assert.equal(await fresh.locator('input').isChecked(), true, '原来的选择保持不变');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('previewDialog').open);

  // 跨模型冲突保留选择，等待显式决定。
  await other.click();
  await page.getByText(/与当前模型不同/).waitFor();
  assert.equal(await other.locator('input').isChecked(), true);
  assert.equal(await page.isDisabled('#apply'), true);
  assert.equal(await fresh.locator('input').isChecked(), false);
  assert.equal(await page.locator('#useSessionModel').isVisible(), true);
  assert.equal(await page.locator('#forceRow').isVisible(), true);

  // 一键切回该会话原模型：模型与选中项同时恢复，冲突提示消失
  await page.locator('#useSessionModel').click();
  assert.equal(await page.locator('#model').inputValue(), effortModel);
  assert.equal(await other.locator('input').isChecked(), true);
  assert.equal(await page.locator('#mismatchBox').isHidden(), true);
  assert.equal(await page.locator('#forceRow').isHidden(), true);
});

test('控制台标签页键盘导航、文件级 Diff 与环境健康浮层', async (t) => {
  if (!process.env.PLAYWRIGHT_CORE || !process.env.CHROME_PATH) return t.skip('set PLAYWRIGHT_CORE and CHROME_PATH to run browser regression');
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  const repo = makeRepo(path.join(temp, 'repo-ui'));
  // 再补一个「深路径 + 超长补丁行」的文件：一次核对路径前缀省略与横向滚动不撑爆卡片。
  // 必须先 git add 让它进入索引——整个目录都是未跟踪时 git status 会把它折叠成「?? sidecars/」。
  fs.mkdirSync(path.join(repo, 'sidecars/kimi-console'), { recursive: true });
  const deepFile = path.join(repo, 'sidecars/kimi-console/console.js');
  fs.writeFileSync(deepFile, 'export const build = () => null;\n');
  assert.equal(spawnSync('git', ['--no-optional-locks', 'add', 'sidecars/kimi-console/console.js'], { cwd: repo, encoding: 'utf8' }).status, 0, 'git add 深路径文件');
  fs.writeFileSync(deepFile, `export const build = () => ({ marker: '${'long-line-'.repeat(40)}' });\nexport const done = true;\n`);
  const localModel = { alias: 'Splash/local-qwen4u', displayName: '本地 Qwen4U', provider: 'Splash', providerType: 'openai', baseUrl: 'http://127.0.0.1:8001/v1', model: 'local-qwen4u', maxContextSize: 262144, supportEfforts: [], defaultEffort: null, capabilities: [], isLocal: true, kind: 'local' };
  const health = { checkedAt: Date.now(), cli: true, config: true, configError: '', login: 'unknown', loginNote: '回归夹具', local: false };
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript((workspace) => { window.sidecar = { conversationId: 'ui-diff', getWorkspaceUris: async () => [new URL('file://' + workspace).href], fetch: window.fetch.bind(window), agent: { sendMessage: async () => {} } }; }, repo);
  await page.route('**/api/options', async (route) => {
    const response = await route.fetch(); const body = await response.json();
    body.models.push(localModel);
    return route.fulfill({ response, json: body });
  });
  await page.route('**/api/health', async (route) => route.fulfill({ json: { ok: true, ...health } }));
  await page.route('**/api/status?**', async (route) => {
    const response = await route.fetch(); const body = await response.json();
    body.health = health;
    return route.fulfill({ response, json: body });
  });
  await page.goto(base);
  await page.waitForFunction(() => document.getElementById('workspace').textContent.startsWith('当前工作目录：'));

  // 标签页：方向键 / Home / End
  await page.locator('#tab-config').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.locator('#tab-task').getAttribute('aria-selected'), 'true');
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.locator('#tab-diff').getAttribute('aria-selected'), 'true');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.locator('#tab-task').getAttribute('aria-selected'), 'true');
  await page.keyboard.press('Home');
  assert.equal(await page.locator('#tab-config').getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('#panel-task').isHidden(), true);
  await page.keyboard.press('End');
  assert.equal(await page.locator('#tab-diff').getAttribute('aria-selected'), 'true');

  // 文件级 Diff
  await page.waitForSelector('#diffFiles details.diff-file');
  assert.equal(await page.locator('#diffCount').textContent(), '6');
  assert.equal(await page.locator('#diffBranch').textContent(), 'main');
  assert.equal(await page.locator('#diff').isHidden(), true, '有文件级数据时隐藏文本兜底');
  await page.click('#diffToggleAll');
  await page.waitForFunction(() => [...document.querySelectorAll('#diffFiles pre')].every(p => !p.textContent.includes('正在读取')));
  await page.click('#diffToggleAll');
  const files = await page.evaluate(() => [...document.querySelectorAll('#diffFiles details.diff-file')].map((d) => ({
    status: d.querySelector('.diff-status').textContent,
    tone: d.querySelector('.diff-status').dataset.status,
    name: d.querySelector('.diff-name').textContent,
    added: d.querySelector('.diff-nums .diff-count').textContent,
    deleted: d.querySelector('.diff-nums .diff-count-del').textContent,
    addLines: d.querySelectorAll('.diff-line[data-type="add"]').length,
    delLines: d.querySelectorAll('.diff-line[data-type="del"]').length,
    code: d.querySelector('.diff-code').textContent,
  })));
  const byName = new Map(files.map((f) => [f.name, f]));
  assert.equal(files.length, 6);
  assert.deepEqual([byName.get('tracked.txt').status, byName.get('tracked.txt').tone, byName.get('tracked.txt').added, byName.get('tracked.txt').deleted], ['M', 'M', '+1', '-1']);
  assert.ok(byName.get('tracked.txt').addLines >= 1 && byName.get('tracked.txt').delLines >= 1, '改动行有增有删');
  assert.deepEqual([byName.get('removed.txt').status, byName.get('removed.txt').added, byName.get('removed.txt').deleted], ['D', '+0', '-1']);
  assert.deepEqual([byName.get('staged-new.txt').status, byName.get('staged-new.txt').added], ['A', '+1']);
  assert.deepEqual([byName.get('untracked.txt').status, byName.get('untracked.txt').added], ['?', '+2']);
  assert.ok(byName.get('untracked.txt').code.includes('+未跟踪的第一行'), byName.get('untracked.txt').code);
  assert.equal(byName.get('blob.bin').code, '二进制文件，不展示内容。');

  // 复制路径不触发展开折叠
  const first = page.locator('#diffFiles details.diff-file').first();
  assert.equal(await first.evaluate((d) => d.open), false);
  await first.locator('summary .btn-quiet').click();
  assert.equal(await first.evaluate((d) => d.open), false, '复制路径不能顺带展开折叠');

  // 「全部展开」维护 aria-expanded
  await page.locator('#diffToggleAll').click();
  assert.equal(await page.locator('#diffToggleAll').getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('#diffFiles details.diff-file').first().evaluate((d) => d.open), true);

  // 防回归：展开含超长补丁行的文件后，绝不能把卡片撑爆，横向滚动只发生在 .diff-code 内部
  const probe = () => page.evaluate(() => {
    const card = document.querySelector('#panel-diff .card');
    const target = [...document.querySelectorAll('#diffFiles details.diff-file')].find((d) => d.querySelector('.diff-path')?.title === 'sidecars/kimi-console/console.js');
    const code = target.querySelector('.diff-code');
    const copyBtn = target.querySelector('summary .btn-quiet');
    const dir = target.querySelector('.diff-dir');
    const name = target.querySelector('.diff-name');
    return {
      fileRight: Math.round(target.getBoundingClientRect().right),
      cardRight: Math.round(card.getBoundingClientRect().right),
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      codeScrolls: code.scrollWidth > code.clientWidth,
      copyBtnRight: Math.round(copyBtn.getBoundingClientRect().right),
      dirEllipsis: getComputedStyle(dir).textOverflow === 'ellipsis',
      dirClipped: dir.scrollWidth > dir.clientWidth,
      nameClipped: name.scrollWidth > name.clientWidth,
    };
  });
  const wide = await probe();
  assert.ok(wide.fileRight <= wide.cardRight + 1, `diff-file 右缘 ${wide.fileRight} 不应超过卡片右缘 ${wide.cardRight}`);
  assert.ok(wide.pageOverflow <= 0, `整页不应横向溢出：${wide.pageOverflow}px`);
  assert.equal(wide.codeScrolls, true, '横向滚动应发生在 .diff-code 内部');
  assert.ok(wide.copyBtnRight <= wide.cardRight + 1, `复制路径按钮不应被裁切：${wide.copyBtnRight} > ${wide.cardRight}`);
  assert.equal(wide.dirEllipsis, true, '前缀目录用省略号截断');
  assert.equal(wide.nameClipped, false, '末尾文件名必须完整可见');

  // 压窄视口：前缀目录真正被省略，文件名仍完整，卡片依旧不被撑爆
  await page.setViewportSize({ width: 300, height: 900 });
  await page.waitForTimeout(200);
  const narrow = await probe();
  assert.equal(narrow.dirClipped, true, '窄栏下前缀目录应被省略');
  assert.equal(narrow.nameClipped, false, '窄栏下末尾文件名仍完整');
  assert.ok(narrow.fileRight <= narrow.cardRight + 1, `窄栏 diff-file 右缘 ${narrow.fileRight} 不应超过卡片右缘 ${narrow.cardRight}`);
  assert.ok(narrow.pageOverflow <= 0, `窄栏整页不应横向溢出：${narrow.pageOverflow}px`);
  assert.ok(narrow.copyBtnRight <= narrow.cardRight + 1, `窄栏复制路径按钮不应被裁切：${narrow.copyBtnRight} > ${narrow.cardRight}`);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.waitForTimeout(150);

  // 环境健康浮层与本地模型行内警告
  await page.locator('#tab-config').click();
  await page.locator('#healthTrigger').click();
  await page.waitForFunction(() => document.getElementById('healthPopover').matches(':popover-open'));
  assert.equal(await page.locator('#localHealthNote').textContent(), '本地 8001 未响应');
  assert.equal(await page.locator('#localDot').getAttribute('data-tone'), 'bad');
  assert.equal(await page.locator('#cliDot').getAttribute('data-tone'), 'ok');
  assert.equal(await page.locator('#localModelWarning').isHidden(), true, '云端模型不该出现本地服务警告');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('healthPopover').matches(':popover-open'));

  await page.locator('#model').selectOption(localModel.alias);
  assert.equal(await page.locator('#localModelWarning').isVisible(), true, '选本地模型且服务未响应时要给出行内警告');
  assert.equal(await page.locator('#effortHint').textContent(), '当前模型不支持切换思考档位');
});

test('思考档位 medium 按钮显示为 med，提交给 /api/bind 的仍是原始值 medium', async (t) => {
  if (!process.env.PLAYWRIGHT_CORE || !process.env.CHROME_PATH) return t.skip('set PLAYWRIGHT_CORE and CHROME_PATH to run browser regression');
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  // 不改共享夹具配置：用一个带 medium 档位的模型走 /api/options 注入
  const mediumModel = { alias: 'kimi-code/k3-medium', displayName: 'Kimi K3 中档', provider: 'kimi-code', providerType: 'openai', baseUrl: 'https://example.invalid', model: 'fake-medium', maxContextSize: 262144, supportEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium', capabilities: [], isLocal: false, kind: 'cloud' };
  const posts = [];
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript((workspace) => { window.sidecar = { conversationId: 'ui-effort-label', getWorkspaceUris: async () => [new URL('file://' + workspace).href], fetch: window.fetch.bind(window), agent: { sendMessage: async () => {} } }; }, current);
  await page.route('**/api/options', async (route) => {
    const response = await route.fetch(); const body = await response.json();
    body.models.push(mediumModel);
    return route.fulfill({ response, json: body });
  });
  await page.route('**/api/bind', async (route) => { posts.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true, message: 'done' } }); });
  await page.goto(base);
  await page.waitForFunction(() => document.getElementById('workspace').textContent.startsWith('当前工作目录：'));
  await page.locator('#model').selectOption(mediumModel.alias);
  await page.waitForSelector('#effort input[type=radio]:not([disabled])');

  // 按钮文案：medium 缩写为 med，其余档位原样
  assert.deepEqual(await page.locator('#effort label').allTextContents(), ['沿用原档位', 'low', 'med', 'high']);
  // radio.value 严格保留原始档位值
  assert.deepEqual(await page.locator('#effort input[type=radio]').evaluateAll((els) => els.map((e) => e.value)), ['default', 'low', 'medium', 'high']);
  // 悬停可看全称；未缩写的档位不加 title
  assert.equal(await page.locator('#effort label').nth(2).getAttribute('title'), 'medium');
  assert.equal(await page.locator('#effort label').nth(1).getAttribute('title'), null);

  // 先切到 low，再点 med：选中项的 value 必须是 medium
  await page.locator('#effort label').filter({ hasText: 'low' }).click();
  assert.equal(await page.locator('#effort input:checked').inputValue(), 'low');
  await page.locator('#effort label').filter({ hasText: 'med' }).click();
  assert.equal(await page.locator('#effort input:checked').inputValue(), 'medium');
  assert.equal(await page.locator('#effort input:checked').count(), 1);

  // 提交给 /api/bind 的 effort 仍是原始值 medium
  const before = posts.length;
  await page.locator('#apply').click();
  for (let i = 0; i < 200 && posts.length === before; i++) await wait(10);
  assert.equal(posts.at(-1).effort, 'medium');
  assert.equal(posts.at(-1).model, mediumModel.alias);
});

test('旧版侧车返回非 JSON（如纯文本 404）时给出易懂提示，不把 JSON 解析报错甩给用户', async (t) => {
  if (!process.env.PLAYWRIGHT_CORE || !process.env.CHROME_PATH) return t.skip('set PLAYWRIGHT_CORE and CHROME_PATH to run browser regression');
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript((workspace) => { window.sidecar = { conversationId: 'ui-legacy-sidecar', getWorkspaceUris: async () => [new URL('file://' + workspace).href], fetch: window.fetch.bind(window), agent: { sendMessage: async () => {} } }; }, current);
  // 旧版侧车不认识 /api/update*：一律回纯文本 404
  await page.route(/\/api\/update/, (route) => route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' }));
  await page.goto(base);
  await page.waitForFunction(() => document.getElementById('workspace').textContent.startsWith('当前工作目录：'));

  // 后台静默检查失败不能弹任何提示
  assert.equal(await page.locator('#updateDialog').evaluate((d) => d.open), false);
  assert.equal(await page.locator('#notice').textContent(), '');

  await page.locator('#versionTrigger').click();
  await page.waitForSelector('#updateRetry', { timeout: 5000 });
  const text = await page.locator('#updateBody').textContent();
  assert.match(text, /控制台后台尚未重启加载新版接口，请重启 Antigravity 或重载插件后再试/);
  assert.doesNotMatch(text, /Unexpected token|is not valid JSON|SyntaxError/);
});

async function consolePage(t, id) {
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 800 } });
  page.setDefaultTimeout(5000);
  await page.addInitScript(({ workspace, id }) => {
    window.sidecar = {
      conversationId: id, getWorkspaceUris: async () => [workspace],
      onWorkspaceChange: (callback) => { window.changeWorkspace = callback; },
      fetch: window.fetch.bind(window), agent: { sendMessage: async () => {} },
    };
  }, { workspace: current, id });
  await page.route('**/api/health', (route) => route.fulfill({ json: { ok: true, cli: true, config: true, local: true } }));
  return page;
}
const browserOnly = { skip: !(process.env.PLAYWRIGHT_CORE && process.env.CHROME_PATH) };

test('旧后台没有内联协作脚本时显示重载提示，不留一个卡在加载中的空壳', browserOnly, async t => {
  const page = await consolePage(t, 'old-layout');
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const script = fs.readFileSync(path.join(root, 'sidecars/kimi-console/team.js'), 'utf8');
  const body = await (await fetch(base)).text();
  assert.ok(body.includes(script));
  await page.route(base, route => route.fulfill({ contentType: 'text/html; charset=utf-8',
    body: body.replace(script, '/*__TEAM__*/') }));
  await page.goto(base);
  assert.match(await page.locator('main').innerText(), /重载插件/);
  assert.equal(await page.locator('button:visible:enabled').count(), 0);
  assert.deepEqual(errors, []);
});

test('Git 读取失败时改动页保留错误原因，重新读取成功后清除', browserOnly, async t => {
  const page = await consolePage(t, 'diff-error');
  let failed = true;
  await page.route('**/api/diff?**', route => route.fulfill({ json: failed
    ? { ok: false, error: 'Git 状态读取超时' }
    : { ok: true, isRepo: true, files: [] } }));
  await page.goto(base);
  await page.click('#tab-diff');
  await page.waitForFunction(() => document.getElementById('notice').textContent.includes('Git 状态读取超时'));
  await page.click('#noticeClose');
  assert.match(await page.innerText('#diff'), /Git 状态读取超时/);
  assert.doesNotMatch(await page.innerText('#diffSummary'), /暂无改动|0 个文件/);
  failed = false;
  await page.click('#diffRefresh');
  await page.waitForFunction(() => document.getElementById('diffSummary').textContent.includes('0 个文件'));
  assert.equal(await page.innerText('#diff'), '暂无改动');
});

function sourceRepo(name) {
  const dir = path.join(temp, name);
  fs.mkdirSync(dir);
  for (const args of [['init', '-q', '-b', 'main'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'base', '--allow-empty']]) {
    const result = spawnSync('git', args, { cwd: dir, env });
    assert.equal(result.status, 0, String(result.stderr));
  }
  return dir;
}

test('Tower 检查只读，子目录给出根目录，拒绝相对路径和隔离副本，绑定时复核', async () => {
  const repo = sourceRepo('tower-api');
  const sub = path.join(repo, 'src');
  fs.mkdirSync(sub);
  const check = async workspace => (await api('/api/tower/check', { workspace })).data;
  assert.equal((await check('relative')).ok, false);
  assert.equal((await check('')).ok, false);
  assert.match((await check(path.join(temp, 'gone'))).reason, /不存在/);
  const copy = path.join(state, 'antigravity-tower', 'run-repo');
  fs.mkdirSync(copy, { recursive: true });
  assert.match((await check(copy)).reason, /隔离副本/);
  assert.deepEqual((await check(sub)).candidates, [repo]);
  const checked = await check(repo);
  assert.equal(checked.ready, true);
  const changed = await api('/api/bind', params(repo, { execution: 'tower', convId: 'conv-block-tower',
    towerBase: { ref: 'different-branch', head: checked.head } }));
  assert.equal(changed.data.blocked?.code, 'TOWER_WORKSPACE');
  assert.match(changed.data.error, /分支或提交已变化/);
  fs.writeFileSync(path.join(repo, 'draft'), 'keep');
  const result = await api('/api/bind', params(repo, { execution: 'tower', convId: 'conv-block-tower' }));
  assert.equal(result.data.blocked.code, 'TOWER_WORKSPACE');
  assert.match(result.data.error, /未提交/);
  assert.equal(fs.readFileSync(path.join(repo, 'draft'), 'utf8'), 'keep');
  assert.ok(!(await api(statusQuery('conv-block-tower'))).data.binding);
});

test('Tower 在文档项目提前提示，选择同级源码库后才绑定，刷新保留并支持还原', browserOnly, async t => {
  const repo = sourceRepo('源码 fork');
  writeState(s => { s.workspaceDefaults[repo] = { model, permissionMode: 'yolo' }; });
  const page = await consolePage(t, 'tower-choice');
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base);
  await page.waitForSelector('#apply:enabled');
  await page.evaluate(() => { window.sidecar.agent.sendMessage = async text => { window.sent = text; }; });
  await page.locator('#executionSelector label').filter({hasText:'Tower'}).click();
  await page.waitForSelector('#towerResult[data-tone=bad]');
  assert.match(await page.textContent('#towerResult'), /不是 Git 工作区|仓库根目录/);
  assert.equal(await page.isDisabled('#apply'), true);
  assert.equal(fs.existsSync(path.join(current, '.git')), false);
  if (process.env.TOWER_SHOT) await page.locator('#towerDirectory').screenshot({path: process.env.TOWER_SHOT + '-before.png'});
  await page.selectOption('#towerRepo', repo);
  await page.waitForSelector('#apply:enabled');
  assert.equal(await page.textContent('#towerPath'), repo);
  assert.match(await page.textContent('#towerResult'), /可用 · main/);
  assert.equal(await page.isVisible('#towerChange'), true);
  assert.equal(await page.inputValue('[name=permission]:checked'), 'yolo');
  assert.ok(!(await api(statusQuery('conv-tower-choice'))).data.binding);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  if (process.env.TOWER_SHOT) await page.locator('#towerDirectory').screenshot({path: process.env.TOWER_SHOT + '-after.png'});
  await page.click('#apply');
  await page.waitForFunction(dir => window.sent?.includes('路径：' + dir) && window.sent.includes('执行模式：tower'), repo);
  const { binding, hostWorkspace, workspace } = (await api(statusQuery('conv-tower-choice'))).data;
  assert.equal(hostWorkspace, current);
  assert.equal(binding.workspace, repo);
  assert.equal(workspace, repo);
  assert.equal(binding.execution, 'tower');
  assert.equal(binding.permissionMode, 'yolo');
  assert.ok(!binding.sessionId && !binding.towerRunId);
  await page.reload();
  await page.waitForSelector('#towerResult[data-tone=ok]');
  assert.equal(await page.inputValue('#towerRepo'), repo);
  await page.selectOption('#towerRepo', current);
  await page.waitForSelector('#towerResult[data-tone=bad]');
  await page.click('#revertDraft');
  await page.waitForSelector('#towerResult[data-tone=ok]');
  assert.equal(await page.inputValue('#towerRepo'), repo);
  assert.deepEqual(errors, []);
});

test('Tower 自填路径丢弃迟到结果，切回普通模式不带入草稿路径', browserOnly, async t => {
  const repo = sourceRepo('tower-manual');
  const page = await consolePage(t, 'tower-race');
  await page.goto(base);
  await page.waitForSelector('#apply:enabled');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/api/tower/check', async route => {
    if (route.request().postDataJSON().workspace !== current) return route.continue();
    await gate;
    await route.fulfill({ json: { ok:true, ready:false, candidates:[], workspace:current, reason:'迟到结果' } });
  });
  const first = page.waitForRequest('**/api/tower/check');
  await page.locator('#executionSelector label').filter({hasText:'Tower'}).click();
  await first;
  await page.selectOption('#towerRepo', '');
  await page.fill('#towerCustom', repo);
  assert.equal(await page.isDisabled('#apply'), true);
  await page.waitForSelector('#towerResult[data-tone=ok]');
  const late = page.waitForResponse(r => r.url().endsWith('/api/tower/check'));
  release();
  await (await late).finished();
  assert.equal(await page.textContent('#towerPath'), repo);
  await page.fill('#towerCustom', 'relative');
  assert.equal(await page.isDisabled('#apply'), true);
  await page.waitForSelector('#towerResult[data-tone=bad]');
  await page.locator('#executionSelector label').filter({hasText:'普通'}).click();
  await page.click('#apply');
  await page.waitForFunction(() => document.querySelector('#lock').textContent === '已锁定');
  assert.equal((await api(statusQuery('conv-tower-race'))).data.binding.workspace, current);
});

test('任务状态卡不把非 Git 的占位空数组显示为零改动', browserOnly, async (t) => {
  const page = await consolePage(t, 'git-count');
  let git;
  await page.route('**/api/status?**', (route) => route.fulfill({ json: {
    ok: true, workspace: current, defaults: { model },
    lastRun: { runId: 'git-count', status: 'done', git },
  } }));
  const card = async (snapshot) => {
    git = snapshot;
    await page.goto(base);
    await page.click('#tab-task');
    await page.waitForFunction(() => document.getElementById('run').textContent.includes('已完成'));
    return page.locator('[aria-label="实时任务状态"]').innerText();
  };
  const plain = await card({ isRepo: false, changedFiles: [] });
  assert.doesNotMatch(plain, /0 个文件/);
  assert.match(plain, /未统计文件改动/);
  assert.match(await card({ isRepo: true, changedFiles: [] }), /0 个文件/);
  assert.match(await card({ changedFiles: ['a'] }), /1 个文件/);
});

test('停止确认期间原任务已结束，不能停止新任务', browserOnly, async (t) => {
  const page = await consolePage(t, 'stop-race');
  let runId = 'first';
  const stops = [];
  await page.route('**/api/status?**', (route) => route.fulfill({ json: {
    ok: true, workspace: current, defaults: { model }, activeRun: liveRun(runId, 'conv-stop-race', { step: runId }),
  } }));
  await page.route('**/api/stop', (route) => {
    stops.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, message: '已停止' } });
  });
  await page.goto(base);
  await page.click('#tab-task');
  await page.click('#stop');
  runId = 'second';
  await page.waitForFunction(() => document.querySelector('#run').textContent.includes('second'));
  await page.click('#stopConfirm');
  await page.waitForFunction(() => document.querySelector('#notice').textContent !== '');
  assert.equal(stops.length, 0);
  assert.match(await page.textContent('#notice'), /原任务已结束/);
});

test('强制续聊只对确认的会话生效，搜索后不能提交隐藏的跨目录会话', browserOnly, async (t) => {
  const page = await consolePage(t, 'force-scope');
  const posts = [];
  await page.route('**/api/sessions?**', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    for (const session of json.sessions) session.lastModel = { known: true, alias: effortModel };
    return route.fulfill({ json });
  });
  await page.route('**/api/bind', (route) => {
    posts.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, message: 'done' } });
  });
  await page.goto(base);
  await page.waitForSelector('[data-session-id="current"]');
  await page.selectOption('#model', model);
  await page.check('#showAll');
  await page.click('[data-session-id="other"] .session-main');
  await page.check('#force');
  await page.click('[data-session-id="blank"] .session-main');
  assert.equal(await page.isChecked('#force'), false);
  assert.equal(await page.isChecked('[data-session-id="blank"] input'), true);
  assert.equal(await page.isDisabled('#apply'), true);
  await page.check('#force');
  await page.fill('#search', 'none-found');
  await page.waitForFunction(() => document.querySelector('#searchCount').textContent === '0 条');
  assert.equal(await page.isDisabled('#apply'), true);
  assert.equal(await page.isDisabled('#handoff'), true);
  assert.equal(await page.isChecked('#force'), false);
  await page.click('[data-session-id=""] .session-main');
  await page.click('#apply');
  await page.waitForFunction(() => document.querySelector('#notice').dataset.tone === 'success');
  assert.equal(posts.at(-1).sessionId, '');
  assert.equal(posts.at(-1).forceResume, false);
  assert.equal(posts.at(-1).workspace, current);
});

test('任务结束后同一会话自动刷新，切换到新会话清空旧对话', browserOnly, async (t) => {
  const page = await consolePage(t, 'finish');
  let done = false, fresh = false;
  await page.route('**/api/status?**', (route) => route.fulfill({ json: {
    ok: true, workspace: current, defaults: { model },
    binding: { model, workspace: current, sessionId: fresh ? null : 'current' },
    activeRun: done ? null : liveRun('task1', 'conv-finish', { sessionId: 'current' }),
    lastRun: done ? { status: 'done', runId: 'task1', sessionId: 'current', finishedAt: 100 } : null,
  } }));
  await page.route('**/api/session-preview?**', (route) => route.fulfill({ json: {
    ok: true, turns: [{ user: '问题', assistant: done ? '最新回答' : '旧回答' }],
  } }));
  await page.goto(base);
  await page.click('#tab-task');
  await page.getByText('旧回答').waitFor();
  done = true;
  await page.getByText('最新回答').waitFor();
  fresh = true;
  await page.click('#refresh');
  await page.waitForFunction(() => document.querySelector('#conversation').textContent.includes('绑定或运行'));
  assert.equal(await page.isChecked('[data-session-id=""] input'), true);
});

test('后台已经交接但消息发送失败时可手动取回原文，提交中两个操作互斥', browserOnly, async (t) => {
  const page = await consolePage(t, 'delivery');
  let release;
  await page.route('**/api/handoff', async (route) => {
    await new Promise((resolve) => { release = resolve; });
    return route.fulfill({ json: { ok: true, message: '交接正文\n第二行' } });
  });
  await page.goto(base);
  await page.waitForSelector('[data-session-id="current"]');
  await page.evaluate(() => { window.sidecar.agent.sendMessage = async () => { throw new Error('发送失败'); }; });
  await page.click('#handoff');
  for (let i = 0; !release && i < 100; i++) await wait(10);
  const blocked = await page.isDisabled('#apply');
  release();
  assert.equal(blocked, true);
  await page.waitForSelector('#deliveryDialog[open]');
  assert.equal(await page.inputValue('#deliveryText'), '交接正文\n第二行');
  assert.match(await page.textContent('#deliveryDialog'), /已解除绑定/);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#apply:enabled');
});

test('升级过程中版本号已变化，仍需等待启用结果，失败不能提前显示成功', browserOnly, async (t) => {
  const page = await consolePage(t, 'update-result');
  let checks = 0;
  await page.route('**/api/update/status', (route) => {
    checks++;
    const failed = checks >= 3;
    return route.fulfill({ json: {
      ok: true, currentVersion: checks === 1 ? '0.1.2' : '0.9.0',
      state: { fromVersion: '0.1.2', targetVersion: '0.9.0', status: failed ? 'failed' : 'running',
        stage: failed ? 'failed' : 'installing', error: failed ? '模拟启用失败' : '' },
    } });
  });
  await page.goto(base);
  await page.click('#versionTrigger');
  await page.waitForSelector('#updateRetry, #updateReload');
  assert.match(await page.textContent('#updateBody'), /模拟启用失败/);
});

test('切换工作区时丢弃旧请求的 Diff 与问答，清除旧项目会话', browserOnly, async (t) => {
  const page = await consolePage(t, 'switch-workspace');
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const arrived = new Set();
  await page.route('**/api/status?**', (route) => {
    const workspace = new URL(route.request().url()).searchParams.get('workspace');
    return route.fulfill({ json: { ok: true, workspace, defaults: { model }, binding: workspace === current ? { model, sessionId: 'current' } : null } });
  });
  await page.route('**/api/diff?**', async (route) => {
    const old = new URL(route.request().url()).searchParams.get('workspace') === current;
    if (old) { arrived.add('diff'); await pending; }
    return route.fulfill({ json: { ok: true, isRepo: true, files: [], branch: old ? 'old' : 'new' } });
  });
  await page.route('**/api/session-preview?**', async (route) => {
    arrived.add('preview');
    await pending;
    return route.fulfill({ json: { ok: true, turns: [{ user: '旧项目问答' }] } });
  });
  await page.goto(base);
  await page.waitForSelector('[data-session-id="current"]');
  for (let i = 0; arrived.size < 2 && i < 100; i++) await wait(10);
  assert.equal(arrived.size, 2);
  await page.evaluate((workspace) => window.changeWorkspace([workspace]), other);
  await page.waitForSelector('[data-session-id="other"]');
  await page.waitForFunction(() => document.getElementById('diffBranch').textContent === 'new');
  const stale = Promise.all([page.waitForResponse(/api\/session-preview/), page.waitForResponse(/api\/diff\?/)]);
  release();
  await Promise.all((await stale).map((response) => response.finished()));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.textContent('#diffBranch'), 'new');
  assert.doesNotMatch(await page.textContent('#conversation'), /旧项目问答/);
  assert.equal(await page.locator('[data-session-id="current"]').count(), 0);
});


test('历史分页保留首屏外选择，wire 和配置变化使元信息失效', async () => {
  const fixture = path.join(temp, 'sessions.json');
  const index = path.join(home, 'session_index.jsonl');
  const original = fs.readFileSync(fixture, 'utf8');
  const originalConfig = fs.readFileSync(configPath, 'utf8');
  const wire = path.join(home, 'sessions/fixtures/untitled/agents/main/wire.jsonl');
  const originalWire = fs.readFileSync(wire, 'utf8');
  try {
    const more = Array.from({ length: 65 }, (_, i) => ({ id: `page${String(i).padStart(2, '0')}`, title: `page${i}`, workDir: current, updatedAt: 1000000 - i }));
    fs.writeFileSync(fixture, JSON.stringify([...JSON.parse(original), ...more]));
    fs.writeFileSync(index, '{}\n');
    const query = new URLSearchParams({ workspace: current, all: '0', limit: '10', offset: '0', include: 'page64' });
    const first = (await api('/api/sessions?' + query)).data;
    assert.equal(first.total, 66); assert.equal(first.hasMore, true);
    assert.ok(first.sessions.some((s) => s.id === 'page64'));
    query.set('offset', '10');
    const second = (await api('/api/sessions?' + query)).data;
    assert.ok(second.sessions.some((s) => s.id === 'page64'));
    assert.notEqual(first.sessions.find((s) => s.id !== 'page64').id, second.sessions.find((s) => s.id !== 'page64').id);
    const all = new URLSearchParams({ workspace: other, all: '0', q: '更新之后的首句', limit: '10' });
    assert.equal((await api('/api/sessions?' + all)).data.total, 0);
    const event = { type: 'turn.prompt', turnId: 9, time: 1, origin: { kind: 'user' }, input: [{ type: 'text', text: '更新之后的首句' }] };
    fs.writeFileSync(wire, [event, { type: 'turn.ended', replyModel: { model: 'fake', provider: 'kimi-code' } }].map(JSON.stringify).join('\n'));
    const changed = (await api('/api/sessions?' + all)).data.sessions[0];
    assert.equal(changed.lastPrompt, '更新之后的首句');
    assert.equal(changed.lastModel.alias, model);
    fs.writeFileSync(configPath, originalConfig.replace('model = "fake"', 'model = "changed-model"'));
    const updated = (await api('/api/sessions?' + all)).data.sessions[0];
    assert.equal(updated.lastModel.modelId, 'fake'); assert.equal(updated.lastModel.alias, null);
  } finally {
    fs.writeFileSync(fixture, original); fs.writeFileSync(configPath, originalConfig); fs.writeFileSync(wire, originalWire);
    fs.writeFileSync(index, '{"deleted":true}\n');
  }
});

// The fake CLI waits until the stop handler has replied or a hard timeout expires.
for (const [name, command, route] of [['环境体检', 'doctor', '/api/health'], ['CLI 能力探测', '--version', '/api/options']]) {
  test(`耗时的${name}不阻塞停止操作，并发请求复用一次探测`, async (t) => {
    const file = env.KIMI_BIN, original = fs.readFileSync(file, 'utf8');
    const marker = path.join(temp, 'hold-' + command);
    const pause = `
if (process.argv[2] === ${JSON.stringify(command)}) {
  const key = ${JSON.stringify(marker)};
  fs.appendFileSync(key, '1');
  const end = Date.now() + 2500;
  while (!fs.existsSync(key + '.release') && Date.now() < end)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
}
`;
    fs.writeFileSync(file, original.replace("const fs = require('fs');", s => s + pause));
    if (command === 'doctor') await api('/api/options');
    const checks = [api(route), api(route)];
    let elapsed;
    try {
      for (let n = 0; n < 250 && !fs.existsSync(marker); n++) await wait(10);
      assert.ok(fs.existsSync(marker), name + ' 未执行');
      const start = Date.now();
      const stopped = await api('/api/stop', { workspace: current, convId: 'conv-slow-probe' });
      assert.equal(stopped.status, 200);
      if (command === 'doctor') assert.equal((await api(statusQuery('conv-slow-probe'))).status, 200);
      elapsed = Date.now() - start;
      t.diagnostic(name + '期间请求耗时 ' + elapsed + ' ms');
    } finally {
      fs.writeFileSync(marker + '.release', 'done');
      await Promise.allSettled(checks);
      fs.writeFileSync(file, original);
    }
    for (const result of await Promise.all(checks)) assert.equal(result.status, 200);
    assert.ok(elapsed < 1200, '停止操作不应等待' + name);
    assert.equal(fs.readFileSync(marker, 'utf8'), '1');
  });
}

test('缓慢历史读取不会阻塞状态与停止请求', async () => {
  const fixture = path.join(temp, 'sessions.json'), slow = fixture + '.slow';
  const index = path.join(home, 'session_index.jsonl');
  fs.writeFileSync(slow, '1'); fs.writeFileSync(index, '{"slow":true}\n');
  try {
    const loading = api('/api/sessions?' + new URLSearchParams({ workspace: current, all: '1', limit: '10' }));
    for (let i = 0; i < 100 && !fs.existsSync(slow + '.started'); i++) await wait(10);
    assert.equal(fs.realpathSync(fs.readFileSync(slow + '.started', 'utf8')), fs.realpathSync(home), '全局历史读取不能占用派活工作区');
    const start = Date.now();
    const status = await api(statusQuery('conv-slow-isolated'));
    const stopped = await api('/api/stop', { workspace: current, convId: 'conv-slow-isolated' });
    assert.equal(status.status, 200); assert.equal(stopped.status, 200);
    assert.ok(Date.now() - start < 1000, '状态与停止不等待慢历史读取');
    assert.equal((await loading).status, 200);
    const pageStart = Date.now();
    const next = await api('/api/sessions?' + new URLSearchParams({ workspace: current, all: '1', limit: '1', offset: '1' }));
    assert.equal(next.status, 200);
    assert.ok(Date.now() - pageStart < 1000, '下一页复用列表快照，不再启动慢历史扫描');
  } finally { for (const file of [slow, slow + '.started']) fs.rmSync(file, { force: true }); fs.writeFileSync(index, '{"slow":false}\n'); }
});

test('跨目录绑定以生效目录展示任务，目录被删除后仍可交接并恢复宿主目录', async () => {
  const gone = path.join(temp, 'gone-project'); fs.mkdirSync(gone, { recursive: true });
  writeState((s) => { s.conversations['conv-cross-recovery'] = { convId: 'conv-cross-recovery', workspace: gone, projectName: 'gone', model, sessionId: '' }; s.runs = {}; });
  let status = (await api('/api/status?' + new URLSearchParams({ workspace: current, convId: 'conv-cross-recovery' }))).data;
  assert.equal(status.workspace, gone); assert.equal(status.hostWorkspace, current); assert.equal(status.workspaceExists, true);
  fs.rmSync(gone, { recursive: true });
  assert.equal(fs.existsSync(gone), false);
  status = (await api('/api/status?' + new URLSearchParams({ workspace: current, convId: 'conv-cross-recovery' }))).data;
  assert.equal(status.workspace, gone); assert.equal(status.workspaceExists, false);
  const handoff = await api('/api/handoff', { workspace: gone, convId: 'conv-cross-recovery', sessionId: '' });
  assert.equal(handoff.status, 200, JSON.stringify(handoff.data));
  status = (await api('/api/status?' + new URLSearchParams({ workspace: current, convId: 'conv-cross-recovery' }))).data;
  assert.equal(status.workspace, current); assert.equal(status.binding, null);
});

test('浏览器显示生效目录，草稿不影响任务或 Diff，解除绑定后回宿主', browserOnly, async (t) => {
  writeState((s) => { s.conversations['conv-ui-cross'] = { convId: 'conv-ui-cross', workspace: other, projectName: 'other', model, sessionId: 'other' }; s.workspaceDefaults[current] = { model: effortModel, permissionMode: 'auto', effort: 'low' }; s.runs = {}; });
  const page = await consolePage(t, 'ui-cross');
  await page.goto(base);
  await page.waitForSelector('[data-session-id="other"]');
  await page.waitForFunction((dir) => document.getElementById('contextDir').title === dir, other);
  assert.match(await page.textContent('#workspace'), new RegExp(other.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  await page.check('#showAll');
  await page.waitForSelector('[data-session-id="current"]');
  await page.click('[data-session-id="current"] .session-main');
  assert.equal(await page.locator('#contextDir').getAttribute('title'), other);
  await page.click('#revertDraft');
  await page.waitForFunction(() => document.querySelector('[data-session-id="other"] input')?.checked);
  await page.click('#handoff');
  await page.waitForFunction((dir) => document.getElementById('contextDir').title === dir, current);
  assert.equal(await page.locator('#contextDir').getAttribute('title'), current);
  assert.equal(await page.locator('#model').inputValue(), effortModel);
  assert.equal(await page.locator('#effort input:checked').inputValue(), 'low');
  assert.equal(await page.isChecked('[data-session-id=""] input'), true);
  assert.equal(await page.isHidden('#contextDraft'), true);
});

test('体检命令指向实际侧车目录，正确引用空格、单引号及美元符号', async () => {
  const unusual = path.join(temp, "plugin space '$literal");
  fs.mkdirSync(path.join(unusual, 'sidecars'), { recursive: true });
  fs.mkdirSync(path.join(unusual, 'skills/kimi'), { recursive: true });
  fs.cpSync(path.join(root, 'sidecars/kimi-console'), path.join(unusual, 'sidecars/kimi-console'), { recursive: true });
  fs.cpSync(path.join(root, 'skills/kimi/scripts'), path.join(unusual, 'skills/kimi/scripts'), { recursive: true });
  // update-plugin imports the installer helpers from the plugin's scripts directory.
  fs.cpSync(path.join(root, 'scripts'), path.join(unusual, 'scripts'), { recursive: true });
  const socket = net.createServer(); await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port; await new Promise((resolve) => socket.close(resolve));
  const child = spawn(process.execPath, [path.join(unusual, 'sidecars/kimi-console/server.mjs')], { cwd: unusual, env: { ...env, PORT: String(port) }, stdio: 'ignore' });
  try {
    let response;
    for (let i = 0; i < 100; i++) { try { response = await fetch(`http://127.0.0.1:${port}/api/options`); break; } catch { await wait(50); } }
    assert.ok(response, '特殊路径下的侧车应启动');
    const { doctorCommand } = await response.json();
    const parsed = spawnSync('/bin/bash', ['-c', `set -- ${doctorCommand}\nprintf '%s\n' "$1" "$2"`], { encoding: 'utf8' });
    assert.equal(parsed.status, 0);
    assert.deepEqual(parsed.stdout.trim().split('\n'), ['bash', path.join(unusual, 'scripts/doctor.sh')]);
  } finally { if (child.exitCode === null) { child.kill(); await new Promise((resolve) => child.once('exit', resolve)); } }
});

test('独立服务拒绝跨站、伪造 Host 和缺少防伪请求头的状态变更', async () => {
  const request = headers => fetch(base + '/api/extend', { method: 'POST', headers, body: '{}' });
  const crossSite = await request({ origin: 'https://attacker.example', 'content-type': 'text/plain', 'x-kimi-console-request': '1' });
  assert.equal(crossSite.status, 403);
  const forgedHost = await new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: Number(new URL(base).port) }, () => {
      socket.write('POST /api/extend HTTP/1.1\r\nHost: attacker.example\r\nContent-Type: text/plain\r\nX-Kimi-Console-Request: 1\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}');
    });
    let response = '';
    socket.on('data', chunk => { response += chunk; });
    socket.on('end', () => resolve(Number(response.match(/^HTTP\/\d(?:\.\d)? (\d+)/)?.[1])));
    socket.on('error', reject);
  });
  assert.equal(forgedHost, 403);
  const missingHeader = await request({ origin: base, 'content-type': 'application/json' });
  assert.equal(missingHeader.status, 403);
  const valid = await request({ origin: base, 'content-type': 'application/json', 'x-kimi-console-request': '1' });
  assert.equal(valid.status, 400);
  assert.match((await valid.json()).error, /缺少当前对话 ID/);
});

test('分页界面保留首屏外绑定，可加载更多并兼容旧接口', browserOnly, async (t) => {
  const fixture = path.join(temp, 'sessions.json'), index = path.join(home, 'session_index.jsonl');
  const original = fs.readFileSync(fixture, 'utf8');
  const more = Array.from({ length: 65 }, (_, i) => ({ id: `ui-page${String(i).padStart(2, '0')}`, title: `ui page ${i}`, workDir: current, updatedAt: 1000000 - i }));
  fs.writeFileSync(fixture, JSON.stringify([...JSON.parse(original), ...more])); fs.writeFileSync(index, '{"ui":true}\n');
  writeState((s) => { s.conversations['conv-ui-pages'] = { convId: 'conv-ui-pages', workspace: current, projectName: 'current', model, sessionId: 'ui-page64' }; });
  t.after(() => { fs.writeFileSync(fixture, original); fs.writeFileSync(index, '{"ui":false}\n'); });
  const page = await consolePage(t, 'ui-pages');
  await page.goto(base);
  await page.waitForSelector('[data-session-id="ui-page64"]');
  assert.equal(await page.isChecked('[data-session-id="ui-page64"] input'), true);
  assert.equal(await page.isDisabled('#apply'), true, '缺少历史记录时不能自动续聊');
  assert.equal(await page.isHidden('#contextDraft'), true);
  assert.match(await page.textContent('#mismatch'), /无法核验/);
  assert.equal(await page.isVisible('#sessionsMore'), true);
  await page.click('#sessionsMore');
  await page.waitForSelector('[data-session-id="ui-page35"]');
  assert.equal(await page.isChecked('[data-session-id="ui-page64"] input'), true);
  await page.fill('#search', 'ui page 45');
  await page.waitForFunction(() => document.getElementById('searchCount').textContent === '1 条');
  await page.waitForSelector('[data-session-id="ui-page45"]');
  assert.equal(await page.locator('[data-session-id="ui-page64"]').count(), 0);
  await page.route('**/api/sessions?**', (route) => route.fulfill({ json: { ok: true, sessions: [{ id: 'legacy', title: '旧版', workDir: current, isCurrentProject: true, workDirExists: true }] } }));
  await page.fill('#search', '');
  await page.waitForSelector('[data-session-id="legacy"]');
  assert.equal(await page.isHidden('#sessionsMore'), true);
});

test('交接期间新绑定不被清除，兼容旧版无 revision 记录', async () => {
  const slow = path.join(temp, 'sessions.json.slow');
  writeState((s) => { s.conversations['conv-handoff-race'] = { convId: 'conv-handoff-race', workspace: current, model, sessionId: 'current' }; });
  fs.writeFileSync(slow, '1');
  try {
    const pending = api('/api/handoff', { workspace: current, convId: 'conv-handoff-race', sessionId: 'current' });
    for (let i = 0; i < 100 && !fs.existsSync(slow + '.started'); i++) await wait(10);
    assert.ok(fs.existsSync(slow + '.started'));
    writeState((s) => { s.conversations['conv-handoff-race'] = { convId: 'conv-handoff-race', workspace: other, model, sessionId: 'other', revision: 'new-binding' }; });
    const result = await pending;
    assert.equal(result.status, 409); assert.match(result.data.error, /绑定已变更/);
    const status = (await api(statusQuery('conv-handoff-race'))).data;
    assert.equal(status.binding.revision, 'new-binding'); assert.equal(status.workspace, other);
  } finally { for (const file of [slow, slow + '.started']) fs.rmSync(file, { force: true }); }
});

test('表单打开后另一对话改为 yolo，提交时不能用隐藏的旧 auto 覆盖', browserOnly, async (t) => {
  const id = 'conv-unbound-permission';
  const target = params(current, { convId: 'conv-change-project-mode' });
  const restore = await api('/api/bind', target);
  assert.equal(restore.data.binding.permissionMode, 'auto');
  t.after(async () => { await api('/api/bind', target); });
  const page = await consolePage(t, id);
  await page.goto(base);
  await page.waitForSelector('#apply:enabled');
  assert.equal(await page.isHidden('#permissionSelector'), true);
  assert.equal(await page.isHidden('#permissionChange'), true);
  // 等浏览器发出原表单，再变更项目设置，排除轮询时序干扰。
  await page.route('**/api/bind', async route => {
    const changed = await api('/api/bind', { ...target, permissionMode: 'yolo' });
    assert.equal(changed.data.binding.permissionMode, 'yolo');
    await route.continue();
  });
  const response = page.waitForResponse(r => r.url().endsWith('/api/bind'));
  await page.click('#apply');
  const result = await response;
  assert.equal(Object.hasOwn(result.request().postDataJSON(), 'permissionMode'), false);
  assert.equal((await result.json()).binding.permissionMode, 'yolo');
  await page.waitForSelector('#permissionChange');
  assert.equal(await page.isDisabled('#apply'), true);
});

test('隐藏权限时从 auto 项目切到 yolo 项目，绑定保留目标权限且改用 auto 须单独确认', browserOnly, async (t) => {
  const id = 'conv-cross-permission';
  const initial = await api('/api/bind', params(current, { convId: id, sessionId: 'current' }));
  assert.equal(initial.data.binding.permissionMode, 'auto');
  const target = await api('/api/bind', params(other, { convId: 'conv-target-yolo', permissionMode: 'yolo' }));
  assert.equal(target.data.binding.permissionMode, 'yolo');
  const page = await consolePage(t, id);
  await page.goto(base);
  await page.waitForSelector('[data-session-id="current"] input:checked');
  await page.check('#showAll');
  await page.click('[data-session-id="other"] .session-main');
  assert.equal(await page.isHidden('#permissionSelector'), true);
  assert.match(await page.textContent('#sessionDirHint'), /沿用目标项目的权限/);
  const response = page.waitForResponse(r => r.url().endsWith('/api/bind'));
  await page.click('#apply');
  const result = await response;
  assert.equal(Object.hasOwn(result.request().postDataJSON(), 'permissionMode'), false);
  assert.equal((await result.json()).binding.permissionMode, 'yolo');
  await page.waitForSelector('[data-session-id="other"] input:checked');
  await page.waitForSelector('#permissionChange');
  assert.equal(await page.isChecked('#confirmAuto'), false);
  assert.equal(await page.isDisabled('#apply'), true);
  const after = (await api(statusQuery(id))).data;
  assert.equal(after.workspace, other);
  assert.equal(after.binding.permissionMode, 'yolo');
  assert.equal(after.defaults.permissionMode, 'yolo');
  await page.check('#confirmAuto');
  const explicit = page.waitForResponse(r => r.url().endsWith('/api/bind'));
  await page.click('#apply');
  assert.equal((await (await explicit).json()).binding.permissionMode, 'auto');
});

test('搜索无结果再清空仍交接原历史，只有主动新开才提交空会话', browserOnly, async (t) => {
  const id = 'conv-search-handoff';
  const bindCurrent = async () => {
    const initial = await api('/api/bind', params(current, { convId: id, sessionId: 'current' }));
    assert.equal(initial.status, 200, JSON.stringify(initial.data));
    return initial.data.binding;
  };
  const page = await consolePage(t, id);
  const binding = await bindCurrent();
  await page.goto(base);
  const selected = page.locator('[data-session-id="current"] input');
  await selected.waitFor();
  assert.equal(await selected.isChecked(), true);
  await page.fill('#search', '一条也搜不到');
  await page.waitForFunction(() => document.getElementById('searchCount').textContent === '0 条');
  assert.equal(await page.isChecked('[data-session-id=""] input'), false);
  assert.equal(await page.isHidden('#contextDraft'), true);
  await page.click('#searchClear');
  await selected.waitFor();
  assert.equal(await selected.isChecked(), true);
  assert.equal(await page.isHidden('#contextDraft'), true);
  const handoff = async () => {
    const response = page.waitForResponse(r => r.url().endsWith('/api/handoff'));
    await page.click('#handoff');
    const result = await response;
    const data = await result.json();
    assert.equal(result.status(), 200, JSON.stringify(data));
    await page.waitForFunction(() => document.getElementById('lock').textContent === '未锁定');
    assert.equal((await api(statusQuery(id))).data.binding, null);
    return { body: result.request().postDataJSON(), packet: data.packet };
  };
  const original = await handoff();
  assert.equal(original.body.bindingRevision, binding.revision);
  assert.equal(original.body.sessionId, 'current');
  assert.equal(original.packet.title, 'Current');
  assert.match(original.packet.text, /助手第一段/);
  const next = await bindCurrent();
  await page.reload();
  await selected.waitFor();
  await page.click('[data-session-id=""] .session-main');
  const fresh = await handoff();
  assert.equal(fresh.body.bindingRevision, next.revision);
  assert.equal(fresh.body.sessionId, '');
  assert.equal(fresh.packet.summary.turns.length, 0);
  assert.doesNotMatch(fresh.packet.text, /助手第一段/);
});

test('旧窗口交接不能覆盖另一窗口刚创建或重新绑定的会话', async () => {
  const convId = 'conv-stale-handoff';
  const data = params(current, { convId, sessionId: 'current' });
  const first = (await api('/api/bind', data)).data.binding;
  const next = (await api('/api/bind', data)).data.binding;
  for (const bindingRevision of ['none', first.revision]) {
    const res = await api('/api/handoff', { ...data, bindingRevision });
    assert.equal(res.status, 409);
    assert.match(res.data.error, /绑定已变更/);
    assert.equal((await api(statusQuery(convId))).data.binding.revision, next.revision);
  }
});

async function approvedSession(t, id) {
  const wire = path.join(home, 'sessions/fixtures/other/agents/main/wire.jsonl');
  const original = fs.readFileSync(wire, 'utf8');
  fs.appendFileSync(wire, '\n' + JSON.stringify({ type: 'turn.ended', turnId: 1, replyModel: { provider: 'kimi-code', model: 'fake-effort' } }));
  t.after(() => fs.writeFileSync(wire, original));
  const initial = await api('/api/bind', { workspace: other, convId: id, model, permissionMode: 'auto', sessionId: 'other', forceResume: true });
  assert.equal(initial.status, 200, JSON.stringify(initial.data));
  assert.ok(initial.data.binding.forceResumeApproval);
  return initial;
}

test('已确认跨模型续聊可重复同步，改目标后确认不沿用', browserOnly, async (t) => {
  const id = 'conv-ui-approved';
  const initial = await approvedSession(t, id);
  const page = await consolePage(t, 'ui-approved');
  const posts = [];
  page.on('request', (req) => { if (req.url().endsWith('/api/bind')) posts.push(req.postDataJSON()); });
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(base);
  await page.waitForFunction(() => document.getElementById('mismatch').textContent.includes('已确认下一次'));
  assert.equal(await page.isChecked('[data-session-id="other"] input'), true);
  assert.equal(await page.isHidden('#forceRow'), true);
  await page.click('#apply');
  await page.waitForFunction(() => document.getElementById('notice').dataset.tone === 'success');
  assert.equal(posts.at(-1).sessionId, 'other'); assert.equal(posts.at(-1).forceResume, false);
  assert.equal(posts.at(-1).resumeApprovalId, initial.data.binding.forceResumeApproval.id);
  assert.equal(posts.at(-1).bindingRevision, initial.data.binding.revision);
  assert.equal(posts.at(-1).modelRoute, initial.data.binding.route);
  const rebound = (await api('/api/status?' + new URLSearchParams({ workspace: current, convId: id }))).data.binding;
  assert.equal(rebound.forceResumeApproval.id, initial.data.binding.forceResumeApproval.id);
  await page.click('[data-session-id=""] .session-main');
  await page.click('#apply');
  for (let i = 0; i < 100 && posts.length < 2; i++) await wait(10);
  assert.equal(posts.at(-1).sessionId, ''); assert.equal(posts.at(-1).forceResume, false);
  assert.equal(posts.at(-1).resumeApprovalId, undefined);
  assert.deepEqual(errors, []);
});

for (const change of ['线路变更', '授权已消费']) {
  test(`${change}时旧页面无法代为重新确认，刷新后需明确勾选`, browserOnly, async (t) => {
    const id = 'conv-ui-stale-' + (change === '线路变更' ? 'route' : 'approval');
    const initial = (await approvedSession(t, id)).data.binding;
    const page = await consolePage(t, id);
    await page.goto(base);
    await page.waitForFunction(() => document.getElementById('mismatch').textContent.includes('已确认下一次'));
    if (change === '线路变更') {
      const original = fs.readFileSync(configPath, 'utf8');
      t.after(() => fs.writeFileSync(configPath, original));
      fs.writeFileSync(configPath, original.replace('example.invalid', 'another.invalid'));
    } else {
      writeState(s => { s.conversations[id].forceResumeApproval = null; });
    }
    const submit = async () => {
      const reply = page.waitForResponse(r => r.url().endsWith('/api/bind'));
      await page.click('#apply');
      const result = await reply;
      return { body: result.request().postDataJSON(), data: await result.json() };
    };
    const blocked = await submit();
    assert.equal(blocked.body.forceResume, false);
    assert.equal(blocked.body.resumeApprovalId, initial.forceResumeApproval.id);
    assert.equal(blocked.data.blocked.code, change === '线路变更' ? 'MODEL_ROUTE_CHANGED' : 'RESUME_APPROVAL_CHANGED');
    await page.waitForFunction(() => document.getElementById('notice').dataset.tone === 'error');
    assert.equal((await api(statusQuery(id))).data.binding.revision, initial.revision);
    assert.equal(await page.isVisible('#forceRow'), true);
    assert.equal(await page.isChecked('#force'), false);
    assert.equal(await page.isDisabled('#apply'), true);
    assert.equal(await page.isChecked('[data-session-id="other"] input'), true);
    assert.doesNotMatch(await page.textContent('#mismatch'), /已确认下一次/);
    if (change === '线路变更') assert.match(await page.textContent('#mismatch'), /线路已变更.*another\.invalid/);
    await page.check('#force');
    const confirmed = await submit();
    assert.equal(confirmed.body.forceResume, true);
    assert.equal(confirmed.body.resumeApprovalId, undefined);
    assert.equal(confirmed.data.ok, true, JSON.stringify(confirmed.data));
    const next = confirmed.data.binding.forceResumeApproval;
    assert.notEqual(next.id, initial.forceResumeApproval.id);
    assert.equal(next.route, confirmed.body.modelRoute);
    if (change === '线路变更') assert.notEqual(next.route, initial.route);
  });
}

test('无效思考档位不误报且不随表单提交，拒绝会话不限制新会话', browserOnly, async (t) => {
  const page = await consolePage(t, 'ui-effort-reason');
  const posts = [];
  await page.route('**/api/options', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    data.models.find((item) => item.alias === effortModel).effortUnavailableReason = '配置已关闭思考';
    return route.fulfill({ response, json: data });
  });
  writeState((s) => { s.conversations['conv-ui-effort-reason'] = { convId: 'conv-ui-effort-reason', workspace: current, model: effortModel, effort: 'high', sessionId: '' }; });
  await page.route('**/api/bind', (route) => { posts.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true, message: 'done' } }); });
  await page.goto(base);
  await page.waitForFunction(() => document.getElementById('effortHint').textContent.includes('配置已关闭思考'));
  await page.locator('#effort label').filter({ hasText: 'low' }).click();
  assert.equal(await page.isDisabled('#apply'), true);
  assert.match(await page.textContent('#effortHint'), /沿用原档位/);
  await page.locator('#effort label').filter({ hasText: '沿用原档位' }).click();
  assert.doesNotMatch(await page.textContent('#contextConfig'), /思考 high/);
  assert.match(await page.textContent('#contextConfig'), /沿用原档位/);
  await page.click('#apply');
  for (let i = 0; i < 100 && !posts.length; i++) await wait(10);
  assert.equal(posts.at(-1).effort, '');
  await page.unroute('**/api/options');
  // Reopening uses a model that supports task-level effort; rejected history is off.
  const second = await consolePage(t, 'ui-effort-rejected');
  await second.route('**/api/sessions?**', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    for (const item of data.sessions) if (item.id === 'other') { item.lastModel = { known: true, alias: model }; item.effortSessionReason = '历史会话的思考状态为 off'; }
    return route.fulfill({ response, json: data });
  });
  await second.goto(base); await second.waitForSelector('[data-session-id="current"]');
  await second.selectOption('#model', effortModel);
  await second.locator('#effort label').filter({ hasText: 'high' }).last().click();
  assert.equal(await second.locator('#effort input:checked').inputValue(), 'xhigh');
  await second.check('#showAll'); await second.click('[data-session-id="other"] .session-main');
  assert.equal(await second.isChecked('[data-session-id="other"] input'), true);
  assert.equal(await second.isDisabled('#apply'), true);
  assert.equal(await second.isEnabled('#effort input[value="high"]'), true);
  await second.check('#force');
  assert.equal(await second.isEnabled('#effort input[value="high"]'), true);
  assert.match(await second.textContent('#effortHint'), /历史会话的思考状态为 off/);
  await second.uncheck('#force');
  assert.equal(await second.locator('#effort input:checked').inputValue(), 'xhigh');
});

test('未绑定且默认模型不存在时，用首个可用模型作为表单及还原基线', browserOnly, async (t) => {
  const page = await consolePage(t, 'ui-no-default');
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  const alternate = 'kimi-code/second-available';
  await page.route('**/api/options', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    const first = data.models.find((m) => m.alias === effortModel);
    data.models = [first, { ...first, alias: alternate, displayName: alternate }];
    return route.fulfill({ response, json: data });
  });
  await page.route('**/api/status?**', (route) => route.fulfill({ json: { ok: true, workspace: current, binding: null, defaults: { model, permissionMode: 'auto' }, activeRun: null } }));
  await page.goto(base);
  await page.waitForFunction(() => document.getElementById('workspace').textContent.startsWith('当前工作目录：'));
  assert.equal(await page.locator('#model').inputValue(), effortModel);
  assert.equal(await page.isHidden('#contextDraft'), true);
  assert.doesNotMatch(await page.textContent('#contextConfig'), /k3\.1-pro/);
  await page.selectOption('#model', alternate);
  assert.equal(await page.isVisible('#contextDraft'), true);
  await page.click('#revertDraft');
  assert.equal(await page.locator('#model').inputValue(), effortModel);
  assert.equal(await page.isHidden('#contextDraft'), true);
  assert.deepEqual(errors, []);
});

test('320px 窄屏六档按钮可完整显示', browserOnly, async (t) => {
  const page = await consolePage(t, 'ui-narrow-effort');
  await page.setViewportSize({ width: 320, height: 800 });
  await page.route('**/api/options', async (route) => {
    const response = await route.fetch(); const data = await response.json();
    const item = data.models.find((m) => m.alias === effortModel);
    item.supportEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];
    return route.fulfill({ response, json: data });
  });
  await page.goto(base); await page.waitForSelector('[data-session-id="current"]');
  await page.selectOption('#model', effortModel);
  assert.equal(await page.locator('#effort label').count(), 6);
  const fit = await page.locator('#effort label').evaluateAll((labels) => labels.map((label) => {
    const text = label.lastChild, range = document.createRange(); range.selectNodeContents(text);
    const a = label.getBoundingClientRect(), b = range.getBoundingClientRect();
    return { text: text.textContent, fits: b.left >= a.left - 1 && b.right <= a.right + 1 };
  }));
  assert.ok(fit.every((item) => item.fits), JSON.stringify(fit));
});

test('本地模型可选全部声明档位，换档时可明确沿用旧会话或新开，原会话不丢失', browserOnly, async (t) => {
  const originalConfig = fs.readFileSync(configPath, 'utf8');
  const wire = path.join(home, 'sessions/fixtures/current/agents/main/wire.jsonl');
  const originalWire = fs.readFileSync(wire, 'utf8');
  const alias = 'Splash/local-qwen4u';
  const qwen = `
[providers.Splash]
type = "openai"
base_url = "http://127.0.0.1:8001/v1"
[models."Splash/local-qwen4u"]
provider = "Splash"
model = "local/qwen4u"
display_name = "Qwen4-35B Uncensored"
support_efforts = ["low", "high", "xhigh"]
default_effort = "high"
`;
  fs.writeFileSync(configPath, originalConfig + qwen);
  fs.appendFileSync(wire, '\n' + JSON.stringify({ type: 'profile.bind', modelAlias: alias, thinkingEffort: 'high' }) + '\n');
  t.after(() => {
    fs.writeFileSync(configPath, originalConfig);
    fs.writeFileSync(wire, originalWire);
  });
  writeState((s) => {
    s.conversations['conv-local-mode'] = {
      convId: 'conv-local-mode',
      workspace: current,
      model: alias,
      sessionId: 'current',
      effort: 'high',
    };
  });
  const page = await consolePage(t, 'local-mode');
  await page.setViewportSize({ width: 320, height: 790 });
  const posts = [];
  page.on('request', (req) => {
    if (req.url().endsWith('/api/bind')) posts.push(req.postDataJSON());
  });
  await page.goto(base);
  await page.waitForSelector('[data-session-id="current"]');
  assert.deepEqual(await page.locator('#effort label').allTextContents(), ['沿用原档位', 'low', 'high', 'xhigh']);
  assert.equal(await page.isEnabled('#apply'), true);
  await page.locator('#effort label').filter({ hasText: 'xhigh' }).click();
  assert.equal(await page.isDisabled('#apply'), true);
  assert.match(await page.textContent('#effortHint'), /high.*xhigh.*新开/);
  assert.equal(await page.isChecked('[data-session-id="current"] input'), true);
  assert.equal(posts.length, 0);
  await page.click('#keepEffort');
  assert.equal(await page.isChecked('#effort input[value="default"]'), true);
  assert.equal(await page.isEnabled('#apply'), true);
  await page.click('#apply');
  await page.waitForFunction(() => document.getElementById('notice').dataset.tone === 'success');
  assert.equal(posts[0].sessionId, 'current');
  assert.equal(posts[0].effort, 'default');
  await page.locator('#effort label').filter({ hasText: 'xhigh' }).click();
  await page.click('#newEffortSession');
  assert.equal(await page.isChecked('[data-session-id=""] input'), true);
  assert.equal(await page.isChecked('#effort input[value="xhigh"]'), true);
  assert.equal(posts.length, 1, '选择新会话不应直接提交');
  await page.click('#apply');
  await page.waitForFunction(() => document.getElementById('notice').dataset.tone === 'success');
  assert.equal(posts[1].sessionId, '');
  assert.equal(posts[1].effort, 'xhigh');
  const status = (await api(statusQuery('conv-local-mode'))).data;
  assert.equal(status.binding.effort, 'xhigh');
  assert.equal(status.binding.sessionId, null);
  assert.equal(fs.readFileSync(configPath, 'utf8'), originalConfig + qwen);
  assert.ok(fs.readFileSync(wire, 'utf8').includes('profile.bind'));
});

test('CLI 原地升级后重新获取档位能力，保留尚未应用的模型和档位', browserOnly, async (t) => {
  const page = await consolePage(t, 'effort-upgrade');
  const alias = effortModel;
  let checks = 0,
    upgraded = false;
  await page.route('**/api/options', async (route) => {
    const response = await route.fetch(),
      data = await response.json();
    checks++;
    data.binSignature = upgraded ? 'after' : 'before';
    data.models.find((m) => m.alias === alias).resumeEffortMode = upgraded ? 'flag' : 'config';
    await route.fulfill({ response, json: data });
  });
  await page.route('**/api/status?**', async (route) => {
    const response = await route.fetch(),
      data = await response.json();
    data.cliCapabilities.binSignature = upgraded ? 'after' : 'before';
    await route.fulfill({ response, json: data });
  });
  await page.route('**/api/sessions?**', async (route) => {
    const response = await route.fetch(),
      data = await response.json();
    for (const item of data.sessions)
      if (item.id === 'current') {
        item.sessionEffort = 'high';
        item.lastModel = { known: true, alias };
      }
    await route.fulfill({ response, json: data });
  });
  await page.goto(base);
  await page.waitForSelector('[data-session-id="current"]');
  await page.selectOption('#model', alias);
  await page.click('[data-session-id="current"] .session-main');
  await page.locator('#effort label').filter({ hasText: 'xhigh' }).click();
  assert.ok(await page.isVisible('#effortChoices'));
  upgraded = true;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForFunction(() => document.getElementById('effortChoices').hidden);
  assert.ok(checks >= 2);
  assert.equal(await page.inputValue('#model'), alias);
  assert.equal(await page.isChecked('#effort input[value="xhigh"]'), true);
  assert.equal(await page.isEnabled('#apply'), true);
});

function activityFixture(id) {
  const convId = 'conv-' + id;
  const file = path.join(home, 'sessions', 'fixtures', id, 'agents/main/wire.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const start = Date.now() - 30000;
  const prompt = '# 任务书：检查帮助页面\n\n## 目标\n- **保留导航**\n- `/' + '长路径'.repeat(600) + '`\n最后一行 <img src=x>';
  const run = liveRun(id, convId, {
    sessionId: id, startedAt: start, logs: [{ kind: 'tool', text: 'Read help.html' }, { kind: 'stderr', text: '示例日志' }],
  });
  writeState((s) => {
    s.conversations[convId] = { workspace: current, model, sessionId: id };
    s.runs = { [id]: run };
    s.activeRun = run;
    s.lastRun = null;
  });
  let time = start + 10;
  const append = (...items) => fs.appendFileSync(file, items.map((item) => {
    const row = item.type.startsWith('turn.') || item.type === 'prompt.steered'
      ? item : { type: 'context.append_loop_event', event: { ...(item.type === 'tool.result' ? {} : { turnId: '1' }), ...item } };
    return JSON.stringify({ time: time++, ...row }) + '\n';
  }).join(''));
  const say = (text) => ({ type: 'content.part', part: { type: 'text', text } });
  const call = (toolCallId, name, args) => ({ type: 'tool.call', toolCallId, name, args });
  const result = (toolCallId, output, isError = false) => ({ type: 'tool.result', toolCallId, result: { output, isError, durationMs: 20 } });
  append(
    { type: 'turn.prompt', time: start - 100, turnId: 0, origin: { kind: 'user' }, input: '历史问题' },
    { ...say('历史答复'), turnId: '0' },
    { type: 'turn.ended', time: start - 50, turnId: 0, reason: 'completed' },
    { type: 'turn.prompt', turnId: 1, origin: { kind: 'user' }, input: [
      { type: 'text', text: '注入噪音', meta: { source: 'prompt hook' } },
      { type: 'text', text: '<system-reminder>系统提示</system-reminder>' + prompt },
    ] },
    { type: 'content.part', part: { type: 'think', text: '不展示的内容' } },
    say('我先检查导航。'), call('r', 'Read', { path: '/docs/help.html' }),
    call('b', 'Bash', { command: 'node check.js' }), result('b', '导航不存在', true),
    result('r', '内部文件全文'),
  );
  const route = '/api/session-preview?' + new URLSearchParams({ id, view: 'activity', workspace: current, convId });
  return { route, file, prompt, append, call, result, say };
}

test('协作记录按实际顺序配对并行工具、追问和子 Agent 回信，不混入思考、注入块或普通文件内容', async () => {
  const { route, prompt, append, call, result, say, file } = activityFixture('activity');
  const first = (await api(route)).data;
  assert.equal(first.delegated, true);
  assert.equal(first.rounds.length, 2);
  assert.equal(first.events[0].text, prompt);
  assert.deepEqual(first.events.map((e) => e.type), ['prompt', 'assistant', 'tool', 'tool']);
  assert.deepEqual(first.events.slice(-2).map((e) => e.status), ['done', 'error']);
  assert.equal(first.events.at(-1).error, '导航不存在');
  assert.doesNotMatch(JSON.stringify(first), /注入噪音|系统提示|不展示的内容|内部文件全文/);
  assert.equal((await api(route + '&version=' + first.version)).data.unchanged, true);
  assert.equal((await api(route.replace('conv-activity', 'conv-stranger'))).status, 400);
  assert.equal((await api(route.replace('id=activity', 'id=other'))).status, 400);
  const earlier = (await api(route + '&turnId=0')).data;
  assert.equal(earlier.delegated, false);
  assert.deepEqual(earlier.events.map((e) => e.text), ['历史问题', '历史答复']);
  assert.equal((await api(route + '&turnId=unknown')).status, 400);
  append(
    call('a', 'Agent', { subagent_type: 'reviewer', prompt: '复核链接' }),
    call('q', 'AskUserQuestion', { questions: [{ question: '保留原入口吗？', options: [{ label: '保留' }] }] }),
    result('q', '保留'), result('a', [{ type: 'text', text: '已复核' }]),
    { type: 'prompt.steered', content: [{ type: 'text', text: '先看移动端' }] },
    call('bg', 'Agent', { run_in_background: true, prompt: '继续检查' }), result('bg', '任务已启动'),
    say('入口已保留。'), { type: 'turn.ended', turnId: 1, reason: 'completed' },
  );
  const next = (await api(route + '&version=' + first.version)).data;
  assert.equal(next.reason, 'completed');
  assert.deepEqual(next.events.slice(4, 9).map((e) => [e.type, e.peer, e.text]), [
    ['request', 'reviewer', '复核链接'], ['request', '用户', '保留原入口吗？\n保留'],
    ['response', '用户', '保留'], ['response', 'reviewer', '已复核'], ['steer', undefined, '先看移动端'],
  ]);
  assert.equal(next.events.at(-2).receipt, true);
  assert.equal(next.events.at(-1).text, '入口已保留。');
  fs.appendFileSync(file, '{"type":"turn.prompt","turnId":2,');
  assert.equal((await api(route)).data.rounds.length, 2);
  fs.appendFileSync(file, '"origin":{"kind":"user"},"input":"第三轮"}\n');
  const third = (await api(route)).data;
  assert.equal(third.rounds.length, 3);
  assert.equal(third.delegated, false);
  assert.equal(third.events[0].text, '第三轮');
});

test('任务页右侧派活、左侧回复，窄屏展开不溢出，实时更新保留展开状态，回看历史独立于绑定', browserOnly, async (t) => {
  const { append, say } = activityFixture('activity-ui');
  const page = await consolePage(t, 'activity-ui');
  await page.setViewportSize({ width: 320, height: 780 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base);
  await page.click('#tab-task');
  const prompt = page.locator('#conversation [data-kind="prompt"]');
  const assistant = page.locator('#conversation [data-kind="assistant"]').first();
  await prompt.waitFor();
  assert.ok((await prompt.locator('.activity-mark').boundingBox()).x > 250);
  assert.ok((await assistant.locator('.activity-mark').boundingBox()).x < 50);
  assert.match(await prompt.innerText(), /Antigravity/);
  assert.doesNotMatch(await prompt.innerText(), /最后一行/);
  await prompt.locator('summary').click();
  await prompt.getByText(/最后一行/).waitFor();
  assert.equal(await prompt.locator('img').count(), 0);
  assert.equal(await prompt.locator('li strong').textContent(), '保留导航');
  assert.equal(await page.evaluate(() => document.querySelector('#main').scrollWidth), 320);
  append(say('已经找到入口。'));
  await page.getByText('已经找到入口。').waitFor();
  assert.equal(await prompt.locator('details').getAttribute('open'), '');
  await prompt.locator('summary').click();
  await page.locator('.action-group > summary').click();
  await page.locator('.action-line').last().locator('summary').click();
  await page.getByText('导航不存在').waitFor();
  await page.locator('[name="activityScope"][value="chat"]').click();
  assert.equal(await page.locator('#conversation .action-group').count(), 0);
  await page.locator('[name="activityScope"][value="tools"]').click();
  assert.equal(await page.locator('#conversation .message').count(), 0);
  assert.equal(await page.locator('#conversation .action-line').count(), 2);
  await page.locator('[name="activityScope"][value="all"]').click();
  await page.selectOption('#activityRound', '0');
  await page.getByText('历史答复').waitFor();
  assert.doesNotMatch(await page.innerText('#conversation'), /Antigravity|检查导航/);
  append(say('导航已更新。'), { type: 'turn.ended', turnId: 1, reason: 'completed' });
  writeState((s) => {
    const run = s.runs['activity-ui'];
    Object.assign(run, { status: 'done', finishedAt: Date.now(), git: { changedFiles: ['help.html'] } });
    s.lastRun = run;
    s.activeRun = null;
  });
  await page.waitForFunction(() => document.querySelector('#stop').hidden);
  assert.equal(await page.inputValue('#activityRound'), '0');
  await page.selectOption('#activityRound', '');
  await page.getByText('最终回复').waitFor();
  assert.match(await page.innerText('#runChangesCount'), /本轮改动 1 个文件/);
  assert.equal(await page.locator('#taskLogs').getAttribute('open'), null);
  await page.click('#taskLogs summary');
  await page.locator('[name="logScope"][value="error"]').click();
  assert.equal(await page.innerText('#logList'), '示例日志');
  assert.deepEqual(errors, []);
});

test('协作记录长轮次保留中间问答，子任务在操作筛选里计一次，切回全部不重复', browserOnly, async (t) => {
  const { append, say, call, result } = activityFixture('activity-roles');
  append(
    say('准备复查'), call('a', 'Agent', { subagent_type: '审查 Agent', prompt: '请复查' }),
    result('a', '检查通过'), say('正在确认'), call('q', 'AskUserQuestion', { questions: [{ question: '保留吗？' }] }),
    result('q', '确定保留'), say('已完成'), { type: 'turn.ended', turnId: 1, reason: 'completed' },
  );
  const page = await consolePage(t, 'activity-roles');
  await page.goto(base);
  await page.click('#tab-task');
  const box = page.locator('#conversation');
  await box.locator('.earlier-events > summary').click();
  await box.getByText('检查通过').waitFor();
  assert.equal(await box.locator('[data-kind="response"] .activity-mark').first().innerText(), '审');
  assert.equal(await box.locator('[data-kind="response"] .activity-mark').last().innerText(), '答');
  await page.locator('[name="activityScope"][value="chat"]').click();
  assert.equal(await box.getByText('请复查').count(), 1);
  assert.equal(await box.locator('.action-line').count(), 0);
  await page.locator('[name="activityScope"][value="tools"]').click();
  assert.equal(await box.locator('.action-line').count(), 4);
  assert.match(await box.innerText(), /派发子任务/);
  assert.match(await box.innerText(), /向用户提问/);
  await page.locator('[name="activityScope"][value="all"]').click();
  assert.equal(await box.getByText('请复查').count(), 1);
  assert.equal(await box.getByText('检查通过').count(), 1);
});

async function focusOpenPatch(page, code) {
  // Chrome 展开 details 动画期间可暂时拒绝聚焦。确保任务结束前确实已聚焦。
  await page.waitForFunction((node) => {
    node.focus({ preventScroll: true });
    return node === document.activeElement;
  }, await code.elementHandle());
  return code.evaluate((node) => { node.scrollTop = 80; return node.scrollTop; });
}

test('补丁按需加载时，任务结束后同一路径从工作区转入本次任务仍保留焦点和滚动', browserOnly, async (t) => {
  const page = await consolePage(t, 'lazy-focus');
  const run = liveRun('lazy-task', 'conv-lazy-focus', { sessionId: 'current' });
  const file = 'both.md';
  let done = false;
  await page.route('**/api/status?**', (route) => route.fulfill({ json: {
    ok: true, workspace: current, defaults: { model }, binding: { model, workspace: current, sessionId: 'current' },
    activeRun: done ? null : run,
    lastRun: done ? { ...run, status: 'done', finishedAt: Date.now(), git: { isRepo: true, changedFiles: [file] } } : null,
  } }));
  await page.route('**/api/diff?**', (route) => {
    const q = new URL(route.request().url()).searchParams;
    const runId = q.get('runId') || undefined;
    const patch = Array.from({ length: 80 }, (_, i) => `+${runId ? '本次任务' : '工作区'} ${i}`).join('\n');
    const item = q.get('file') === file ? { path: file, patch } : { path: file, status: 'M', lazy: true };
    return route.fulfill({ json: { ok: true, runId, isRepo: true, files: [item] } });
  });
  await page.goto(base);
  await page.click('#tab-diff');
  await page.click('#diffFiles summary');
  const code = page.locator('#diffFiles pre');
  await code.getByText('+工作区 4', { exact: true }).waitFor();
  const offset = await focusOpenPatch(page, code);
  assert.ok(offset > 0);
  done = true;
  await code.getByText('+本次任务 4', { exact: true }).waitFor();
  assert.equal(await code.evaluate((node) => node === document.activeElement), true);
  assert.equal(await code.evaluate((node) => node.scrollTop), offset);
});

test('后台任务不抢标签页或输入焦点，状态卡区分本轮改动与工作区 Diff', browserOnly, async (t) => {
  const page = await consolePage(t, 'nonintrusive-task');
  await page.setViewportSize({ width: 320, height: 800 });
  page.setDefaultTimeout(11000);
  const run = liveRun('quiet-task', 'conv-nonintrusive-task', { sessionId: 'current' });
  let activeRun = null, lastRun = null, sessionId = 'current';
  await page.route('**/api/status?**', (route) => route.fulfill({ json: {
    ok: true, workspace: current, defaults: { model },
    binding: { model, workspace: current, sessionId }, activeRun, lastRun,
  } }));
  await page.route('**/api/diff?**', (route) => {
    const files = [{ path: 'preexisting.md', status: 'M', added: 80, deleted: 0,
      patch: Array.from({ length: 80 }, (_, i) => '+任务前已存在的改动 ' + i).join('\n') }];
    if (lastRun) files.push({ path: 'updated.md', status: 'M', added: 1, patch: '+本轮新改动' });
    return route.fulfill({ json: { ok: true, isRepo: true, workspace: current, branch: 'main',
      files, summary: { files: files.length, added: lastRun ? 81 : 80, deleted: 0 } } });
  });
  await page.goto(base);
  await page.locator('#runEmpty').waitFor({ state: 'attached' });
  await page.waitForFunction(() => document.getElementById('lock').textContent === '已锁定');
  const search = page.locator('#search');
  await search.fill('我的会话筛选');
  activeRun = run;
  await page.waitForFunction(() => document.getElementById('run').textContent.startsWith('运行中'));
  assert.equal(await page.locator('#tab-config').getAttribute('aria-selected'), 'true');
  assert.equal(await search.inputValue(), '我的会话筛选');
  assert.equal(await search.evaluate((node) => node === document.activeElement), true);
  assert.equal(await page.locator('#taskTabStatus').textContent(), '运行中');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);

  await page.click('#tab-diff');
  const priorFile = page.locator('#diffFiles details').filter({ hasText: 'preexisting.md' });
  await priorFile.locator('summary').click();
  const code = priorFile.locator('pre');
  const patchOffset = await focusOpenPatch(page, code);
  assert.ok(patchOffset > 0);
  activeRun = null;
  lastRun = { ...run, status: 'done', step: '已完成', finishedAt: Date.now(),
    git: { changedFiles: ['updated.md', 'nested/report.txt'] } };
  await page.waitForFunction(() => document.getElementById('run').textContent === '已完成');
  assert.equal(await page.locator('#tab-diff').getAttribute('aria-selected'), 'true');
  await page.locator('#diffFiles').getByText('updated.md', { exact: true }).waitFor();
  assert.equal(await priorFile.evaluate((node) => node.open), true);
  assert.equal(await code.evaluate((node) => node === document.activeElement), true);
  assert.equal(await code.evaluate((node) => node.scrollTop), patchOffset);
  assert.equal(await page.locator('#taskTabStatus').textContent(), '已完成');

  await page.click('#tab-task');
  const changes = page.locator('#runChanges');
  assert.equal(await changes.locator('summary').textContent(), '本轮改动 2 个文件');
  await changes.locator('summary').click();
  assert.deepEqual(await changes.locator('li').allTextContents(), ['updated.md', 'nested/report.txt']);
  await page.waitForFunction(() => document.getElementById('runChanges').innerText.includes('工作区 Diff 包含所有未提交改动'));
  await changes.getByRole('button', { name: '查看工作区 Diff' }).click();
  assert.equal(await page.locator('#tab-diff').getAttribute('aria-selected'), 'true');
  await page.locator('#diffFiles').getByText('preexisting.md', { exact: true }).waitFor();
  assert.equal(await changes.getByText('preexisting.md', { exact: true }).count(), 0);

  // 正查改动时另一任务开始，也不能切页。
  activeRun = liveRun('next-quiet-task', 'conv-nonintrusive-task', { sessionId: 'current' });
  await page.waitForFunction(() => document.getElementById('run').textContent.startsWith('运行中'));
  assert.equal(await page.locator('#tab-diff').getAttribute('aria-selected'), 'true');
  await page.click('#tab-task');
  assert.equal(await changes.isHidden(), true);

  activeRun = null;
  sessionId = 'other';
  await page.waitForFunction(() => !document.getElementById('run').textContent.startsWith('运行中'));
  assert.equal(await changes.isHidden(), true, '不能把上个会话的改动放进新会话');
});

test('跨轮后台命令从启动到失败，退出码、手动停止、超时均不伪报完成', async () => {
  const { readActivity } = await import('../sidecars/kimi-console/activity.mjs');
  const { appendTaskReport } = await import('../skills/kimi/scripts/kimi-lib.mjs');
  const dir = path.join(home, 'sessions', 'fixtures', 'bg-state');
  fs.mkdirSync(path.join(dir, 'agents/main'), { recursive: true });
  const file = path.join(dir, 'agents/main/wire.jsonl');
  const add = e => fs.appendFileSync(file, JSON.stringify(e) + '\n');
  add({ type:'turn.prompt', turnId:0, time:1, origin:{kind:'user'},input:'review' });
  const infos = ['failed','killed','timed_out','completed'].map((status,i) => {
    const info={ taskId:'id'+i, kind:'process', detached:true, parentToolCallId:'call'+i, startedAt:2 };
    add({ type:'context.append_loop_event',time:2,event:{type:'tool.call',turnId:0,name:'Bash',toolCallId:info.parentToolCallId,args:{command:'npm test',run_in_background:true}} });
    add({ type:'task.started',time:2,info });
    add({ type:'context.append_loop_event',time:3,event:{type:'tool.result',toolCallId:info.parentToolCallId,result:{isError:false,output:'private'}} });
    return {...info,status,endedAt:8,exitCode:i===0?7:0};
  });
  add({type:'usage.record',time:4,model,usageScope:'turn',usage:{inputOther:420,output:44,inputCacheRead:144,inputCacheCreation:90}});
  add({type:'usage.record',time:5,model,usageScope:'other',usage:{inputOther:5,output:5}});
  const view = () => readActivity(dir, '0', []);
  const initial=view();
  assert.deepEqual(initial.events.slice(1).map(e=>e.status),Array(4).fill('running'));
  assert.equal(initial.usage.tokens,698);
  add({type:'turn.prompt',turnId:1,time:6,origin:{kind:'task'},input:'notice'});
  for (const info of infos.reverse()) add({type:'task.terminated',time:8,info});
  const ended=view();
  assert.notEqual(ended.version, initial.version);
  assert.deepEqual(ended.events.slice(1).map(e=>e.status),['error','stopped','timeout','done']);
  assert.equal(ended.events[1].exitCode,7);
  assert.equal(ended.events[1].durationMs,6);
  assert.ok(!JSON.stringify(ended).includes('private'));
  const prev=process.env.KIMI_CODE_HOME;
  try {
    process.env.KIMI_CODE_HOME=home;
    const report=appendTaskReport({ sessionId:'bg-state',startedAt:1,finishedAt:9,status:'done' });
    assert.deepEqual(report.background,{failed:3,running:0,done:1});
    assert.match(report.step,/待核查/);
    assert.match(report.warnings[0],/3 项/);
  } finally { if(prev===undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME=prev; }
});

test('交接保留最初目标、追加要求、末尾结论和失败验证，后台通知不占用人类轮次', async () => {
  const { buildHandoff } = await import('../sidecars/kimi-console/handoff.mjs');
  const root=path.join(temp,'handoff-long'),agent=path.join(root,'agents/main');
  fs.mkdirSync(agent,{recursive:true});
  const events=[
    {type:'turn.prompt',time:1,turnId:0,origin:{kind:'user'},input:'最初目标'},
    {type:'prompt.steered',time:2,content:'追加要求不得推送'},
    {type:'context.append_loop_event',event:{type:'tool.call',name:'Bash',turnId:0,toolCallId:'check',args:{command:'npm test'}}},
    {type:'context.append_loop_event',event:{type:'tool.result',toolCallId:'check',result:{isError:true,output:'不要公开测试正文'}}},
    {type:'context.append_loop_event',event:{type:'content.part',turnId:0,part:{type:'text',text:'过程'.repeat(1500)+'最终失败结论'}}},
  ];
  for(let i=1;i<=6;i++){
    events.push({type:'turn.prompt',turnId:i,origin:{kind:'task'},input:'任务通知'},
      {type:'context.append_loop_event',event:{type:'content.part',turnId:i,part:{type:'text',text:'通知回复'}}});
  }
  fs.writeFileSync(path.join(agent,'wire.jsonl'),events.map(JSON.stringify).join('\n'));
  const packet=buildHandoff({id:'handoff-long',sessionDir:root},null,root,{models:[]},
    {status:'timeout',git:{isRepo:true,changedFiles:['test.js']},timeoutReason:'idle'});
  for (const term of ['最初目标','追加要求不得推送','最终失败结论','npm test · 未通过','test.js','待办']) assert.ok(packet.text.includes(term),term);
  assert.ok(!packet.text.includes('不要公开测试正文'));
  assert.equal(packet.summary.turns.length,1);
});

test('延时拒绝重复点击和跨对话请求，续跑拒绝已被替换的任务', async () => {
  const dir=fs.mkdtempSync(path.join(temp,'actions-'));
  const now=Date.now(), convId='conv-check-timer', runId='run-check-timer';
  const item=liveRun(runId,convId,{workspace:dir,sessionId:'current',permissionMode:'auto',model,
    supervisorPid:process.pid,deadlineAt:now+120000,idleMs:60000,lastActivityAt:now});
  writeState(s=>{
    s.conversations[convId]={workspace:dir,sessionId:'current',permissionMode:'auto',model};
    s.runs={[runId]:item};s.activeRun=item;s.lastRun=null;
  });
  const payload={workspace:dir,convId,runId,deadlineAt:item.deadlineAt};
  assert.equal((await api('/api/extend',{...payload,convId:'conv-other'})).status,400);
  const requests=await Promise.all([api('/api/extend',payload),api('/api/extend',payload)]);
  assert.deepEqual(requests.map(r=>r.status).sort(),[200,400]);
  assert.equal((await api('/api/continue',payload)).status,400);
  writeState(s=>{s.runs[runId].status='timeout';s.runs[runId].finishedAt=Date.now();s.activeRun=null;s.lastRun=s.runs[runId];});
  assert.match((await api('/api/continue',payload)).data.message,/继续任务 run-check-timer/);
  assert.equal((await api('/api/continue',{...payload,runId:'run-other'})).status,400);
  writeState(s=>{s.conversations[convId].sessionId='other';});
  assert.equal((await api('/api/continue',payload)).status,400);
});

test('本次任务和全工作区按需预览；原有修改、任务内提交、任务后修改与目录越界', async () => {
  const lib = await import('../skills/kimi/scripts/kimi-lib.mjs');
  const { captureDirty, storeRunPatches } = await import('../skills/kimi/scripts/run-patches.mjs');
  const actual = makeRepo(path.join(temp,'review-diff'));
  const dir = path.join(temp,'review-diff-link');
  fs.symlinkSync(actual, dir, 'dir');
  const file = path.join(dir,'tracked.txt');
  const committed = path.join(dir,'receipt.txt');
  const git = (...args) => {
    const result = spawnSync('git', ['-c','user.name=fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false',...args], {cwd:dir,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
  };
  const before = lib.gitSnapshot(dir);
  const images = captureDirty(dir,before.status);
  const fp = lib.fingerprintDirtyFiles(dir,before.status);
  fs.appendFileSync(file, '本轮新增\n');
  fs.writeFileSync(committed, '本轮已提交\n');
  git('add','receipt.txt');
  git('commit','-qm','receipt','--','receipt.txt');
  const runId='run-diff-check',convId='conv-review-diff';
  const run={runId,convId,workspace:dir,status:'done',sessionId:'current',finishedAt:Date.now(),
    git: lib.summarizeRunGit(dir,before,lib.gitSnapshot(dir),fp)};
  const saved=process.env.KIMI_COLLABORATOR_STATE_HOME;
  try {
    process.env.KIMI_COLLABORATOR_STATE_HOME=state;
    fs.mkdirSync(lib.paths().logsDir,{recursive:true});
    storeRunPatches(run,images);
  } finally { if(saved==null) delete process.env.KIMI_COLLABORATOR_STATE_HOME; else process.env.KIMI_COLLABORATOR_STATE_HOME=saved; }
  writeState(s=>{s.runs={[runId]:run};s.lastRun=run;s.activeRun=null;s.conversations[convId]={workspace:dir,sessionId:run.sessionId};});
  const diff = extra => api('/api/diff?' + new URLSearchParams({workspace:dir,convId,runId,lazy:'1',...extra}));
  const task=await diff({});
  assert.deepEqual(task.data.files.map(x=>x.path).sort(),['receipt.txt','tracked.txt']);
  assert.ok(task.data.files.every(f=>f.lazy&&!f.patch));
  const delta=(await diff({file:'tracked.txt'})).data.files[0];
  assert.match(delta.patch,/\+本轮新增/);
  assert.doesNotMatch(delta.patch,/\+第二行改成新内容/);
  assert.match((await diff({runId:'',file:'tracked.txt'})).data.files[0].patch,/\+第二行改成新内容/);
  assert.match((await diff({file:'receipt.txt'})).data.files[0].patch,/\+本轮已提交/);
  fs.writeFileSync(committed,'后来的编辑\n');
  const later=(await diff({file:'receipt.txt'})).data.files[0];
  assert.match(later.note,/任务结束后/);
  assert.equal(later.patch,undefined);
  for (const invalid of [{file:'untracked.txt'}, {file:'../outside'}, {convId:'other'}, {runId:'other'}])
    assert.equal((await diff(invalid)).status,400);
});

test('工作区 Diff 支持符号链接项目中的未跟踪文件预览', async () => {
  const { workspaceDiff } = await import('../sidecars/kimi-console/diff.mjs');
  const actual = makeRepo(path.join(temp, 'workspace-diff-target'));
  const linked = path.join(temp, 'workspace-diff-link');
  fs.symlinkSync(actual, linked, 'dir');
  fs.writeFileSync(path.join(actual, 'untracked.txt'), '未跟踪内容\n');
  const result = workspaceDiff({ dir: linked, lazy: true, file: 'untracked.txt' });
  assert.match(result.files[0].patch, /\+未跟踪内容/);
});

test('用户启用 Git 颜色或分支标题时，控制台仍只展示真实改动和纯文本补丁', async () => {
  const repo = makeRepo(path.join(temp, 'git-display'));
  const diff = async () => {
    const response = await api('/api/diff?' + new URLSearchParams({ workspace: repo }));
    assert.equal(response.status, 200);
    return response.data;
  };
  const baseline = await diff();
  for (const [setting, value] of [['color.status', 'always'], ['color.diff', 'always'], ['status.branch', 'true']]) {
    assert.equal(spawnSync('git', ['config', '--local', setting, value], { cwd: repo }).status, 0);
  }
  const formatted = await diff();
  assert.deepEqual(formatted.summary, { files: 5, added: 4, deleted: 2 });
  assert.deepEqual(formatted.files, baseline.files);
  assert.equal(formatted.status, baseline.status);
  assert.equal(formatted.diffStat, baseline.diffStat);
});

test('v0.4 协作设置、子任务详情、用量、独立副本和跨会话隔离',async t=>{
  if(!process.env.PLAYWRIGHT_CORE||!process.env.CHROME_PATH) return t.skip('set PLAYWRIGHT_CORE and CHROME_PATH');
  const {chromium}=await import(process.env.PLAYWRIGHT_CORE);
  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:360,height:880}});
  page.setDefaultTimeout(6000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(dir=>{ window.sidecar={conversationId:'team-ui',getWorkspaceUris:async()=>[new URL('file://'+dir).href],fetch:window.fetch.bind(window),agent:{sendMessage:async text=>window.lastMessage=text}}; },current);
  const convId='conv-team-ui',runId='run-ui-smoke';
  await page.goto(base);
  await page.waitForFunction(()=>!document.querySelector('#apply').disabled);
  await page.locator('#executionSelector label').filter({hasText:'Swarm'}).click();
  await page.fill('#concurrency','3');
  await page.fill('#teamBudget','85000');
  await page.fill('#teamBudget','');
  assert.equal(await page.isDisabled('#apply'), true);
  await page.fill('#teamBudget','85000');
  await page.click('#apply');
  await page.waitForFunction(()=>window.lastMessage?.includes('执行模式：swarm'));
  const result=(await api(statusQuery(convId))).data;
  assert.equal(result.binding.execution,'swarm');
  assert.equal(result.binding.concurrency,3);
  assert.equal(result.binding.budget,85000);
  assert.equal(result.binding.budgetBasis,'net');
  assert.equal((await fetch(base+'/api/team/start',{method:'POST',headers:{'x-kimi-console-request':'1'}})).status,404);
  await page.locator('#executionSelector label').filter({hasText:'Tower'}).click();
  assert.match(await page.textContent('#modeHint'),/不保证上限/);
  await page.click('#revertDraft');
  assert.equal(await page.locator('input[name=execution]:checked').inputValue(),'swarm');
  const dir=path.join(state,'antigravity-teams',runId);
  fs.mkdirSync(dir,{recursive:true});
  const content={execution:'tower',runId,phase:'等待验收',interactions:[],finishedAt:Date.now(),
    missions:[{id:'M1',title:'消息同步',kind:'build',branch:'feat/message',agents:[{id:'agent-1',kind:'reviewer',name:'独立审查'}],status:'merged',tasks:[{text:'更新工具事件',done:true}]}],
    tasks:[{kind:'subagent',id:'sub-1',agent:'agent-0',status:'ended',outcome:'completed',name:'检查会话归属',model:'test/model',result:'<iframe>保留为纯文本</iframe>'}],
    usage:{total:1600,rows:[{source:'estimated',input:1300,output:300,read:0,write:0,agent:'agent-0',requests:1}]}};
  fs.writeFileSync(path.join(dir,'team.json'),JSON.stringify(content));
  writeState(s=>{s.runs[runId]=liveRun(runId,convId,{execution:'tower',towerKey:runId,status:'done',finishedAt:Date.now(),git:{isRepo:true,changedFiles:[]}});});
  assert.equal((await api('/api/team?'+new URLSearchParams({workspace:current,convId:'someone-else',runId}))).status,400);
  await page.reload();
  await page.click('#tab-task');
  await page.waitForSelector('#teamPanel:not([hidden])');
  await page.locator('#teamPanel summary').filter({hasText:'检查会话归属'}).click();
  await page.locator('#teamPanel summary').filter({hasText:'消息同步'}).click();
  await page.getByText(/审查 · 独立审查/).waitFor({state:'visible'});
  assert.match(await page.innerText('#teamBody'),/独立审查/);
  assert.match(await page.innerText('#teamBody'),/含估算/);
  assert.match(await page.innerText('#teamBody'),/保留为纯文本/);
  assert.equal(await page.locator('#teamPanel iframe').count(),0);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  assert.deepEqual(errors,[]);
  if(process.env.KIMI_UI_SHOT) {
    await page.locator('#teamPanel').screenshot({path:process.env.KIMI_UI_SHOT});
    await page.click('#tab-config');
    await page.locator('#executionSelector label').filter({hasText:'Tower'}).click();
    await page.locator('#executionSelector').screenshot({path:process.env.KIMI_UI_SHOT+'.settings.png'});
  }
  // Tower 运行结束时原仓库没有修改。确认应用后应直接看到工作区补丁，无需手动刷新。
  assert.equal(spawnSync('git',['init','-q'],{cwd:current,env}).status,0);
  await page.route('**/api/team/manage',async route=>{
    const {action}=route.request().postDataJSON();
    if(action==='diff') return route.fulfill({json:{ok:true,diff:{files:['tower-result.txt'],digest:'preview'}}});
    assert.equal(action,'apply');
    fs.writeFileSync(path.join(current,'tower-result.txt'),'verified');
    writeState(s=>{s.runs[runId].appliedAt=Date.now();});
    await route.fulfill({json:{ok:true}});
  });
  await page.click('#tab-task');
  await page.getByRole('button',{name:'查看最终 Diff'}).click();
  await page.getByRole('button',{name:'确认应用到原项目'}).click();
  await page.waitForFunction(()=>document.querySelector('#teamBody').textContent.includes('已应用'));
  await page.click('#tab-diff');
  await page.locator('#diffFiles').getByText('tower-result.txt',{exact:true}).waitFor();
  assert.equal(await page.locator('#diffScopes').isVisible(),false);
  assert.deepEqual(errors,[]);
  for(const key of ['appliedAt','cleanedAt']){
    writeState(s=>{s.runs[runId][key]=Date.now();});
    content.usage.rows[0].source='unknown';
    fs.writeFileSync(path.join(dir,'team.json'),JSON.stringify(content));
    await page.reload();
    await page.click('#tab-task');
    const expect=key==='appliedAt'?'已应用':'已移入废纸篓';
    await page.waitForFunction(x=>document.querySelector('#teamBody').textContent.includes(x),expect);
    const body=await page.innerText('#teamBody');
    assert.doesNotMatch(body,/等待验收|含估算/);
    assert.match(body,/来源未标明/);
    assert.doesNotMatch(await page.innerText('#run'),/等待验收/);
  }
});

test('同一对话有协作任务时，切到其他项目交接也不能清掉原绑定', async () => {
  const id = 'conv-team-busy-handoff';
  const runId = 'run-busy-handoff';
  writeState(s => {
    s.conversations[id] = { convId: id, workspace: current, execution: 'swarm', revision: 'busy' };
    s.runs[runId] = liveRun(runId, id, { execution: 'swarm' });
  });
  try {
    const response = await api('/api/handoff', { workspace: other, convId: id, sessionId: 'other', bindingRevision: 'busy' });
    assert.equal(response.status, 400);
    assert.match(response.data.error, /任务/);
    assert.equal((await api(statusQuery(id))).data.binding.revision, 'busy');
  } finally {
    writeState(s => { delete s.runs[runId]; delete s.conversations[id]; });
  }
});

test('模型选项只返回可展示的来源，完整地址仍参与线路校验', async () => {
  const original = fs.readFileSync(configPath, 'utf8');
  const before = (await api('/api/options')).data.models[0];
  try {
    fs.writeFileSync(configPath, original.replace('https://example.invalid', 'https://user:fixture-secret@example.invalid:9443/private-path?key=fixture-value'));
    const { data } = await api('/api/options');
    assert.equal(data.models[0].baseUrl, 'https://example.invalid:9443');
    assert.notEqual(data.models[0].route, before.route);
    assert.doesNotMatch(JSON.stringify(data), /fixture-secret|fixture-value|private-path/);
  } finally { fs.writeFileSync(configPath, original); }
});

test('协作记录损坏或会话错配时仍可交接，不能混入其他任务摘要', async () => {
  for (const variant of ['broken', 'session', 'binding', 'valid']) {
    const convId = 'conv-snapshot-' + variant, runId = 'run-snapshot-' + variant;
    const folder = path.join(state, 'antigravity-teams', runId);
    fs.mkdirSync(folder, { recursive: true });
    const run = liveRun(runId, convId, { status: 'done', execution: 'tower', towerKey: runId,
      finishedAt: Date.now(), sessionId: 'session_ok', finalMessage: '任务本身的结论' });
    writeState(s => {
      s.conversations[convId] = { convId, workspace: current, towerRunId: runId, execution: 'tower', model };
      s.runs[runId] = { ...run, convId: variant === 'binding' ? 'conv-other' : convId };
    });
    fs.writeFileSync(path.join(folder, 'team.json'), JSON.stringify({
      runId, startedAt: run.startedAt, execution: 'tower', finishedAt: run.finishedAt,
      sessionId: variant === 'session' ? 'session_different' : run.sessionId,
      phase: '协作详情原文', tasks: [], missions: variant === 'broken' ? {} : [], interactions: [],
    }));
    if (variant !== 'binding') {
      const { data } = await api('/api/team?' + new URLSearchParams({ workspace: current, runId, convId }));
      assert.equal(!!data.team, variant === 'valid', variant);
    }
    const result = await api('/api/handoff', params(current, { convId, sessionId: '' }));
    assert.equal(result.status, 200, variant);
    assert.equal(result.data.message.includes('协作详情原文'), variant === 'valid', variant);
    assert.equal(result.data.message.includes('任务本身的结论'), variant !== 'binding', variant);
  }
});

test('已结束且缺少协作快照时提示缺失，切换工作区立即清空上一次的任务', browserOnly, async t => {
  const convId = 'conv-team-missing';
  const runId = 'run-missing-team';
  writeState(s => {
    s.runs[runId] = liveRun(runId, convId, { status: 'failed', execution: 'swarm', finishedAt: Date.now() });
  });
  const page = await consolePage(t, 'team-missing');
  await page.goto(base);
  await page.click('#tab-task');
  await page.waitForSelector('#teamPanel:not([hidden]) #teamBody p');
  assert.match(await page.innerText('#teamBody'), /缺失|未找到/);
  assert.doesNotMatch(await page.innerText('#teamBody'), /等待主控/);
  await page.evaluate(() => window.changeWorkspace([]));
  assert.equal(await page.isVisible('#teamPanel'), false);
  assert.equal(await page.textContent('#teamBody'), '');
});

test('协作漏答保留已填内容，弹窗中指出首个空题，改正后只提交一次', browserOnly, async t => {
  const page = await consolePage(t, 'question-validation');
  const activeRun = liveRun('run-qa', 'conv-question-validation', { execution: 'swarm' });
  await page.route('**/api/status?**', route => route.fulfill({ json: {
    ok: true, workspace: current, defaults: { model }, activeRun, teams: [activeRun],
  } }));
  const questions = [1, 2].map(i => ({
    id: 'q' + i, question: '选择方案' + i, allow_other: i === 2, multi_select: i === 2,
    options: [{ id: 'A', label: '甲' }, { id: 'B', label: '乙' }],
  }));
  await page.route('**/api/team?**', route => route.fulfill({ json: { ok: true, newest: true,
    team: { ...activeRun, phase: '等待你的决定', missions: [], tasks: [], interactions: [
      { kind: 'question', interaction_id: 'q', request: { questions } },
    ] } } }));
  const posts = [];
  await page.route('**/api/team/control', route => {
    posts.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  await page.setViewportSize({ width: 320, height: 500 });
  await page.goto(base);
  await page.click('#tab-task');
  const dialog = page.locator('#teamDialog');
  const submit = dialog.getByRole('button', { name: '提交回答' });
  await page.getByRole('button', { name: '回答问题' }).click();
  const fields = dialog.locator('select');
  await fields.first().selectOption('B');
  await submit.click();
  assert.equal(posts.length, 0);
  const alert = dialog.getByRole('alert');
  assert.equal(await alert.isVisible(), true);
  assert.match(await alert.innerText(), /第 2 个问题/);
  assert.equal(await fields.last().evaluate(node => node === document.activeElement), true);
  assert.equal(await fields.last().getAttribute('aria-invalid'), 'true');
  assert.equal(await fields.first().inputValue(), 'B');
  assert.equal(await page.textContent('#notice'), '');
  if (process.env.KIMI_UI_GUARDS) await page.screenshot({ path: path.join(process.env.KIMI_UI_GUARDS, 'question-error.png') });
  await dialog.locator('textarea').fill('自定义');
  assert.equal(await alert.isVisible(), false);
  await submit.click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(posts.map(p => p.answers), [{ q1: { kind: 'single', option_id: 'B' }, q2: { kind: 'other', text: '自定义' } }]);
});

test('窄屏应用和清理后标签单行可见，完整动作保留在状态卡及读屏提示', browserOnly, async t => {
  const page = await consolePage(t, 'compact-result');
  const lastRun = liveRun('run-applied', 'conv-compact-result', { execution: 'tower', towerKey: 'run-applied',
    status: 'done', finishedAt: Date.now(), appliedAt: Date.now(), step: '已完成' });
  await page.route('**/api/status?**', route => route.fulfill({ json: { ok: true, workspace: current,
    defaults: { model }, lastRun, activeRun: null } }));
  await page.route('**/api/diff?**', route => route.fulfill({ json: { ok: true, workspace: current, isRepo: true,
    files: [{ path: 'result.txt', status: 'M', added: 1, patch: '+ok' }], summary: { files: 1, added: 1, deleted: 0 } } }));
  for (const cleaned of [false, true]) {
    if (cleaned) lastRun.cleanedAt = Date.now();
    await page.goto(base);
    await page.click('#tab-task');
    await page.locator('#diffCount').waitFor();
    const full = cleaned ? '已移入废纸篓' : '成果已应用至原项目';
    await page.waitForFunction(text => document.querySelector('#run').textContent.includes(text), full);
    assert((await page.textContent('#taskAnnouncement')).includes(full));
    for (const width of [320, 375, 430, 550]) {
      await page.setViewportSize({ width, height: 820 });
      const metrics = await page.evaluate(() => {
        const tab = document.querySelector('.tablist');
        return { fits: tab.scrollWidth <= tab.clientWidth && document.documentElement.scrollWidth <= innerWidth,
          single: [...tab.querySelectorAll('.tab, .tab-count')].every(el => el.offsetHeight <= 34 && el.scrollHeight <= el.clientHeight + 1) };
      });
      assert.deepEqual(metrics, { fits: true, single: true }, 'width=' + width + ' cleaned=' + cleaned);
      if (process.env.KIMI_UI_GUARDS && width <= 375) await page.screenshot({
        path: path.join(process.env.KIMI_UI_GUARDS, 'tabs-' + width + '-' + cleaned + '.png'),
      });
    }
  }
});

test('窄屏显示待复核、被拒工具与回执缺失，子任务成功数不会掩盖问题', browserOnly, async t => {
  const page = await consolePage(t, 'team-review');
  const issues = { total: 1, denied: 1, items: [{ agent: 'main', tool: 'Write', reason: '用户拒绝' }],
    message: '用户拒绝 1 次。请核对未完成的操作。' };
  const lastRun = liveRun('run-team-review', 'conv-team-review', { execution: 'swarm', status: 'failed',
    step: '待复核', finishedAt: Date.now(), intercepted: true, team: { issues, usageIncomplete: true },
    apiError: { code: 'KAP_PERMISSION_DENIED', message: issues.message } });
  const team = { ...lastRun, phase: '待复核', issues, missions: [], interactions: [],
    tasks: [1, 2].map(i => ({ id: 'sub' + i, name: 'check' + i, kind: 'subagent', outcome: 'completed', status: 'ended' })),
    usage: { metered: true, received: 1, missing: 1, incomplete: true, total: 9748, budgetUsed: 9108, cacheRead: 640,
      rows: [{ input: 9060, output: 48, read: 640, write: 0, source: 'provider', requests: 1, agent: '未归属', model }] } };
  await page.route('**/api/status?**', route => route.fulfill({ json: {
    ok: true, workspace: current, defaults: { model }, lastRun, activeRun: null, teams: [lastRun],
  } }));
  await page.route('**/api/team?**', route => route.fulfill({ json: { ok: true, newest: true, team } }));
  await page.setViewportSize({ width: 320, height: 860 });
  await page.goto(base);
  await page.click('#tab-task');
  await page.locator('#teamBody summary').filter({ hasText: '未成功的操作' }).click();
  await page.locator('#teamBody summary').filter({ hasText: '已知用量' }).click();
  await page.locator('#teamBody details[data-key="usage"][open] p').filter({ hasText: '未归属' }).waitFor();
  assert.equal(await page.innerText('#taskTabStatus'), '待复核');
  assert.match(await page.innerText('#runDiagnosticsText'), /回执不全/);
  const text = await page.innerText('#teamBody');
  for (const part of ['待复核', '2 / 2', 'main · Write · 用户拒绝', '缺少 1 份', '实际用量未知', '未归属'])
    assert(text.includes(part), text);
  assert.doesNotMatch(text, /全部完成|已完成|含估算/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  if (process.env.KIMI_UI_GUARDS) await page.locator('#teamPanel').screenshot({
    path: path.join(process.env.KIMI_UI_GUARDS, 'review-320.png'),
  });
});
